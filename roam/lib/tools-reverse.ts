import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import { defineTool, type HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { Type } from "typebox";
import type { CyberStateData } from "../contract.ts";
import { type CyberHeld, nearestCyber, readCyberState, withCyberEdit } from "./cyber-access.ts";
import { copyIntoDirEnv, readJsonEnv, writeJsonEnv } from "./env-fs.ts";
import { PENTEST_TOOLS_CONFIG, REVERSE_TOOLS_CONFIG } from "./generated-assets.ts";
import type { RoamMcpPool } from "./mcp-pool.ts";
import type { RefreshBus } from "./refresh-bus.ts";
import { cyberDirectTool, requireEnv, type ToolApiSurface, textReply } from "./tool-kit.ts";
import { resolveToolPathsEnv, workspaceToolPathsFile } from "./tool-paths-env.ts";
import type { CyberToolConfig } from "./tool-templates.ts";
import { mcpNamespaceFor } from "./tool-templates.ts";
import { expandRemotePath } from "./workspace-env.ts";

export const REVERSE_TOOL_CONFIGS: readonly CyberToolConfig[] = [
	...(REVERSE_TOOLS_CONFIG.tools ?? []),
	...(PENTEST_TOOLS_CONFIG.tools ?? []).filter(
		(t) => !(REVERSE_TOOLS_CONFIG.tools ?? []).some((r) => r.name === t.name),
	),
];

const NAME_ALIASES: Record<string, string> = {
	ida: "ida-pro",
	ida_pro: "ida-pro",
	idapro: "ida-pro",
	ghidra: "ghidra",
	r2: "rizin",
	rizin: "rizin",
	jadx: "jadx",
	apk: "apk",
	apktool: "apk",
	ipa: "ipa",
};

export function findReverseToolConfigIn(
	configs: readonly CyberToolConfig[],
	rawName: string | undefined,
): CyberToolConfig | undefined {
	if (!rawName?.trim()) return undefined;
	const key = rawName.trim().toLowerCase();
	const resolved = NAME_ALIASES[key] ?? key;
	return (
		configs.find((c) => c.name.toLowerCase() === resolved) ??
		configs.find((c) => c.name.toLowerCase().startsWith(resolved))
	);
}

export async function loadToolConfigsEnv(
	env: import("@earendil-works/pi-roam/v1/worker").ExecutionEnv,
	workspaceDir: string,
	context: Context,
): Promise<CyberToolConfig[]> {
	const custom = await readJsonEnv<{ tools?: CyberToolConfig[] }>(
		env,
		posix.join(workspaceDir, ".cyber", "tools.json"),
		{},
		context,
	);
	const customTools = Array.isArray(custom.tools) ? custom.tools.filter((c) => c && typeof c.name === "string") : [];
	const merged = [...REVERSE_TOOL_CONFIGS];
	for (const c of customTools) {
		const i = merged.findIndex((m) => m.name === c.name);
		if (i >= 0) merged[i] = c;
		else merged.push(c);
	}
	return merged;
}

export function pickTarget(state: CyberStateData, targetArg?: string): { targetPath?: string; targetName?: string } {
	if (!state.targets.length) return {};
	if (targetArg?.trim()) {
		const q = targetArg.trim().toLowerCase();
		const hit =
			state.targets.find(
				(t) =>
					t.name.toLowerCase() === q || t.path.toLowerCase() === q || posix.basename(t.path).toLowerCase() === q,
			) ?? state.targets.find((t) => t.name.toLowerCase().includes(q));
		if (!hit)
			throw new Error(`未找到目标 "${targetArg}"，已登记样本: ${state.targets.map((t) => t.name).join(", ")}`);
		return { targetPath: hit.path, targetName: hit.name };
	}
	const latest = state.targets.at(-1)!;
	return { targetPath: latest.path, targetName: latest.name };
}

export function mcpPoolToolsFromPool(pool: RoamMcpPool): HarnessTool[] {
	return pool.listNamespaceTools().map((item): HarnessTool => {
		const reg = {
			name: item.fullName,
			namespace: { name: item.namespace, description: `Reverse MCP server ${item.server}` },
			description: `[${item.server}] ${item.description || item.name}`,
			parameters:
				item.inputSchema && typeof item.inputSchema === "object"
					? item.inputSchema
					: { type: "object", properties: {} },
			structuredOutputSchema: { type: "object" },
			replay: "unsafe" as const,
			execute: async (args: Record<string, unknown>, _api: unknown, context: Context) => {
				const raw = (await pool.callTool(
					item.server,
					"tools/call",
					{ name: item.name, arguments: args },
					context,
				)) as Record<string, unknown>;
				const content = Array.isArray(raw.content) ? raw.content : [{ type: "text", text: JSON.stringify(raw) }];
				const isErr = raw.isError === true;
				return {
					...(isErr ? { isError: true } : {}),
					output: content,
					structuredOutput: raw,
				};
			},
		};
		return defineTool(reg as never) as unknown as HarnessTool;
	});
}

export function mcpNamespacesForPart(pool: RoamMcpPool) {
	const seen = new Set<string>();
	const out: Array<{ name: string; description: string }> = [];
	for (const item of pool.listNamespaceTools()) {
		if (!seen.has(item.namespace)) {
			seen.add(item.namespace);
			out.push({ name: item.namespace, description: `Reverse MCP tools from ${item.server}` });
		}
	}
	return out;
}

export function makeReverseTools(pool: RoamMcpPool, bus: RefreshBus, things: readonly CyberHeld[]) {
	const stateFor = async (context: Context) => {
		const held = nearestCyber(things);
		if (!held) throw new Error("请先通过 cyber_enter 进入逆向工作区。");
		return readCyberState(held.thing, context);
	};
	const startOpts = async (
		env: ReturnType<typeof requireEnv>,
		cfg: CyberToolConfig,
		state: CyberStateData,
		api: ToolApiSurface,
		targetArg: string | undefined,
		extraPaths: Record<string, string> | undefined,
		context: Context,
	) => {
		const wsDir = state.workspaceDir || env.cwd;
		const target = pickTarget(state, targetArg);
		const paths = await resolveToolPathsEnv(env, wsDir, context, extraPaths);
		return {
			cfg,
			runtimeCtx: {
				cwd: env.cwd,
				workspaceDir: wsDir,
				sessionId: String(api.conversationId),
				...(target.targetPath ? { targetPath: target.targetPath } : {}),
				...(target.targetName ? { targetName: target.targetName } : {}),
			},
			paths,
			toolsRootDir: posix.join(wsDir, ".cyber-tools"),
			env,
		};
	};

	const lifecycleTool = cyberDirectTool({
		name: "reverse_tool",
		description:
			"管理逆向 MCP 工具的生命周期与诊断（status / check / start / stop / reload）。start 会在会话所在机器上启动对应 stdio MCP 并等待 JSON-RPC 握手和 tools/list 完成；成功后其工具以 mcp__<server>__<tool> 出现在 Code Mode 命名空间中（ida-pro 对应 mcp__ida_pro）。切换 target 会重启该工具进程。也可在工作区 .cyber/tools.json 添加自定义 stdio MCP 配置（{ tools: [{ name, startCommand, mcp? }] }）后用 start 启动。",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("status"),
				Type.Literal("check"),
				Type.Literal("start"),
				Type.Literal("stop"),
				Type.Literal("reload"),
			]),
			name: Type.Optional(
				Type.String({
					description: "工具名称：ida-pro / ghidra / rizin / jadx / apk / ipa（start/stop/reload 必填）",
				}),
			),
			target: Type.Optional(Type.String({ description: "要分析的已登记样本名（省略则用最近登记的样本）" })),
			timeout_sec: Type.Optional(Type.Number({ description: "check 或等待超时秒数（5-600）" })),
			tool_paths: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description:
						"可选临时工具路径覆盖（如 ghidraMcpJar、jadxJar、rizinMcp），持久保存用工作区 .cyber/tool-paths.json",
				}),
			),
		}),
		run: async (params, api, context: Context) => {
			const env = requireEnv(api);
			const state = await stateFor(context);
			const catalog = await loadToolConfigsEnv(env, state.workspaceDir || env.cwd, context);
			if (params.action === "status") {
				const live = pool.status();
				const byName = new Map(live.map((s) => [s.name, s]));
				const lines: string[] = [];
				for (const cfg of catalog) {
					const st = byName.get(cfg.name);
					if (st) {
						lines.push(
							`- ${cfg.name} [${st.status}] namespace=${st.namespace} 工具数=${st.toolCount}${st.lastError ? ` 错误=${st.lastError}` : ""}`,
						);
						if (st.toolCount > 0)
							lines.push(
								`  可用工具: ${st.tools.slice(0, 30).join(", ")}${st.toolCount > 30 ? ` ...(+${st.toolCount - 30})` : ""}`,
							);
					} else {
						lines.push(`- ${cfg.name} [stopped]（未启动）— ${cfg.description}`);
					}
				}
				const unlisted = live.filter((s) => !catalog.some((c) => c.name === s.name));
				for (const st of unlisted)
					lines.push(`- ${st.name} [${st.status}] namespace=${st.namespace} 工具数=${st.toolCount}`);
				return textReply(
					`逆向 MCP 状态（工作区 ${state.workspaceDir || env.cwd}）：\n${lines.join("\n")}\n\n提示：启动后在 Code Mode 中用 tools.${mcpNamespaceFor("ghidra")}.<tool>(...) 调用；工具路径覆盖文件: ${workspaceToolPathsFile(state.workspaceDir || env.cwd)}`,
					JSON.parse(JSON.stringify(live)) as never,
				);
			}

			if (params.action === "check") {
				const configs = params.name
					? [findReverseToolConfigIn(catalog, params.name)].filter((c): c is CyberToolConfig => Boolean(c))
					: [...catalog];
				if (configs.length === 0) return textReply(`未知逆向工具 "${params.name}"`, undefined, true);
				const reports: string[] = [];
				for (const cfg of configs) {
					const opts = await startOpts(env, cfg, state, api, params.target, params.tool_paths, context);
					const report = await pool.check(
						cfg.name,
						{ ...opts, ...(params.timeout_sec ? { timeoutSec: params.timeout_sec } : {}) },
						context,
					);
					reports.push(report);
				}
				bus.emit();
				return textReply(reports.join("\n\n---\n\n"), { checked: configs.map((c) => c.name) });
			}

			const cfg = findReverseToolConfigIn(catalog, params.name);
			if (!cfg)
				return textReply(
					`未知或未指定的逆向工具 "${params.name ?? "(空)"}"，可选: ${catalog.map((c) => c.name).join(", ")}`,
					undefined,
					true,
				);

			if (params.action === "stop") {
				await pool.stop(cfg.name, context);
				bus.emit();
				return textReply(`已停止 MCP 服务器 ${cfg.name}。`, { name: cfg.name, status: "stopped" });
			}

			const opts = await startOpts(env, cfg, state, api, params.target, params.tool_paths, context);
			try {
				const res =
					params.action === "reload"
						? await pool.reload(
								cfg.name,
								{ ...opts, ...(params.timeout_sec ? { timeoutSec: params.timeout_sec } : {}) },
								context,
							)
						: await pool.start(
								cfg.name,
								{ ...opts, ...(params.timeout_sec ? { timeoutSec: params.timeout_sec } : {}) },
								context,
							);
				bus.emit();
				return textReply(res.text, {
					name: cfg.name,
					status: res.status,
					namespace: mcpNamespaceFor(cfg.name),
					tools: res.tools,
				});
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textReply(
					`启动/重载 ${cfg.name} 失败: ${msg}\n可运行 reverse_tool({ action: "check", name: "${cfg.name}" }) 获取分阶段诊断，或在 ${workspaceToolPathsFile(state.workspaceDir || env.cwd)} 配置缺失的 tool-paths。`,
					{ name: cfg.name, error: msg },
					true,
				);
			}
		},
	});

	const addTargetTool = cyberDirectTool({
		name: "reverse_add_target",
		description: "将待逆向的二进制文件或目录包复制到当前 Cyber 工作区的 targets/ 并登记，供逆向 MCP 使用。",
		parameters: Type.Object({
			target_path: Type.String({ description: "待逆向的二进制文件或目录包路径（支持绝对路径、相对工作区或 ~/）" }),
		}),
		run: async (params, api, context: Context) => {
			const env = requireEnv(api);
			const state = await stateFor(context);
			const wsDir = state.workspaceDir || env.cwd;
			const source = await expandRemotePath(env, params.target_path, env.cwd, context);
			const copied = await copyIntoDirEnv(env, source, env.cwd, posix.join(wsDir, "targets"), context);
			const manifestPath = posix.join(wsDir, ".cyber", "manifest.json");
			const manifest = await readJsonEnv<Record<string, unknown>>(env, manifestPath, {}, context);
			const prev = Array.isArray(manifest.targets) ? (manifest.targets as unknown[]) : [];
			const entry = {
				name: copied.name,
				path: copied.path,
				kind: copied.kind,
				sourcePath: copied.sourcePath,
				addedAt: new Date().toISOString(),
			};
			await writeJsonEnv(env, manifestPath, { ...manifest, targets: [...prev, entry] }, context);
			const held = nearestCyber(things)!;
			await withCyberEdit(held.thing, context, (ref, ctx) => ref.addTarget({ target: entry }, ctx));
			return textReply(
				`已登记逆向目标:\n- 名称: ${entry.name}\n- 工作区副本: ${entry.path}\n- 原始路径: ${entry.sourcePath}`,
				JSON.parse(JSON.stringify(entry)) as never,
			);
		},
	});

	const ghidraWaitTool = cyberDirectTool({
		name: "ghidra_wait_ready",
		description:
			"阻塞等待当前 Ghidra 初步自动分析完成。遇到 MCP 返回 [NOT_READY] 或 analyzing 时调用一次；完成后返回 get_program_info 摘要。不要改让用户干等。",
		parameters: Type.Object({
			timeout_sec: Type.Optional(
				Type.Number({ description: "最长等待秒数，默认 300，最大 3600", minimum: 10, maximum: 3600 }),
			),
		}),
		run: async (params, _api, context: Context) => {
			await stateFor(context);
			const timeoutMs = Math.min(3600, Math.max(10, params.timeout_sec ?? 300)) * 1000;
			const deadline = Date.now() + timeoutMs;
			let lastText = "";
			while (Date.now() < deadline) {
				context.abortSignal?.throwIfAborted();
				try {
					const raw = (await pool.callTool(
						"ghidra",
						"tools/call",
						{ name: "get_program_info", arguments: {} },
						context,
					)) as { content?: Array<{ text?: string }> };
					lastText = (raw.content ?? []).map((c) => c.text ?? "").join("\n");
					if (!/NOT_READY|analyzing|not ready|正在分析/i.test(lastText)) {
						return textReply(`Ghidra 已就绪：\n${lastText.slice(0, 6000)}`, {
							ready: true,
							text: lastText.slice(0, 4000),
						});
					}
				} catch (err) {
					lastText = err instanceof Error ? err.message : String(err);
					if (!/NOT_READY|analyzing|not ready|program.*null|no.*program/i.test(lastText)) {
						return textReply(
							`查询 Ghidra 状态失败: ${lastText}（确认 ghidra MCP 已通过 reverse_tool start 启动）`,
							{ ready: false, error: lastText },
							true,
						);
					}
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(done, 5000);
					function done() {
						clearTimeout(timer);
						context.abortSignal?.removeEventListener("abort", done);
						resolve();
					}
					context.abortSignal?.addEventListener("abort", done, { once: true });
				});
			}
			return textReply(
				`等待 Ghidra 分析超过 ${Math.round(timeoutMs / 1000)}s 仍未就绪，最后状态: ${lastText.slice(0, 500)}`,
				{ ready: false },
				true,
			);
		},
	});

	return [addTargetTool, lifecycleTool, ghidraWaitTool];
}
