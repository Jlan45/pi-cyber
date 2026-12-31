// Role guardrails and 100% automatic tool-call trace recording for graph worker and planner conversations.
// Role identity is read from the conversation's persistent agent instructions marker (not model input).

import { posix } from "node:path";
import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, HookApi, ToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import { hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import type { CyberStateData } from "../../contract.ts";
import { wrapUntrustedDataEnvelope } from "../core/pentest-guard.ts";
import { evaluatePentestWorkerBashGuard, evaluateReverseWorkerBashGuard } from "../core/role-core.ts";
import { type CyberScope, defaultScope } from "../core/scope-core.ts";
import { writeTextEnv } from "../env-fs.ts";
import { stateToScope } from "../scope-io.ts";
import { isWorkerMcpReadAllowed } from "./mcp-gateway.ts";
import { parseGraphRoleMarker } from "./rules.ts";

export const PLANNER_ALLOWED_TOOLS = [
	"cyber_graph_overview",
	"cyber_graph_list_findings",
	"cyber_graph_list_assets",
	"cyber_graph_list_untested_assets",
	"cyber_graph_node_detail",
	"cyber_graph_search_traces",
	"cyber_graph_get_trace",
	"cyber_graph_get_worker_output",
	"cyber_graph_add_intent",
	"cyber_graph_prove_goal",
	"cyber_graph_kill_work",
	"cyber_graph_steer_work",
	"cyber_graph_update_todos",
] as const;

const PLANNER_ALLOWED_SET: ReadonlySet<string> = new Set(PLANNER_ALLOWED_TOOLS);

export const WORKER_FORBIDDEN_GRAPH_TOOLS = [
	"cyber_graph_add_intent",
	"cyber_graph_prove_goal",
	"cyber_graph_kill_work",
	"cyber_graph_steer_work",
	"cyber_graph_update_todos",
] as const;

const WORKER_FORBIDDEN_GRAPH_SET: ReadonlySet<string> = new Set(WORKER_FORBIDDEN_GRAPH_TOOLS);

export const WORKER_FORBIDDEN_TOOL_NAMES = [
	"pentest_set_scope",
	"pentest_set_execution",
	"pentest_add_target",
	"pentest_fetch",
	"pentest_record_assets",
	"pentest_record_coverage",
	"pentest_record_finding",
	"pentest_render_report",
	"cyber_off",
	"cyber_enter",
	"reverse_tool",
] as const;

const WORKER_FORBIDDEN_TOOL_SET: ReadonlySet<string> = new Set(WORKER_FORBIDDEN_TOOL_NAMES);

export type GraphRoleMarkerInfo = { role: "worker" | "planner"; runId: string; nodeId?: string } | null;

export function decideGraphBeforeTool(input: {
	marker: GraphRoleMarkerInfo;
	toolName: string;
	args: Record<string, unknown>;
	mode?: "pentest" | "reverse" | "off";
	scope?: CyberScope;
	workspaceDir?: string;
}): { block: string } | undefined {
	const marker = input.marker;
	if (!marker) return undefined;
	const toolName = input.toolName;

	if (marker.role === "planner") {
		if (PLANNER_ALLOWED_SET.has(toolName)) return undefined;
		return {
			block: "Planner 只负责规划意图，只能使用 cyber_graph_* 规划与 trace 检索工具，禁止执行 bash/扫描/文件工具或代替 worker 写探索产物。",
		};
	}

	// Worker guardrails below.
	if (toolName.startsWith("swarm_")) {
		return { block: "Graph worker 禁止派发、取消或指挥其它 Swarm 任务（swarm_* 仅限协调会话使用）。" };
	}
	if (
		(toolName.startsWith("pentest_") && toolName !== "pentest_check_scope") ||
		toolName.startsWith("pi__sessions__")
	) {
		return {
			block: `Graph worker 禁止调用共享状态/会话配置工具 ${toolName}（scope、执行机/目录、目标清单、旧文件证据写入或会话设置不可由 worker 改动）；请使用 cyber_graph_* 写回资产/事实/漏洞与结局。`,
		};
	}
	if (WORKER_FORBIDDEN_TOOL_SET.has(toolName)) {
		return {
			block: `Graph worker 禁止调用 ${toolName}：不能修改 scope、进入/退出 Cyber 模式或变更共享 MCP/reverse 工具生命周期。`,
		};
	}
	if (WORKER_FORBIDDEN_GRAPH_SET.has(toolName)) {
		return {
			block: `Graph worker 禁止调用规划控制工具 ${toolName}（意图规划、目标证明、kill/steer 与 Todo 更新仅限 Planner）。`,
		};
	}

	if (toolName.startsWith("mcp__")) {
		const res = isWorkerMcpReadAllowed(toolName);
		if (!res.allowed) {
			return { block: res.reason ?? "Worker 仅允许调用只读白名单内的 MCP 工具" };
		}
	}

	if (toolName === "bash" && typeof input.args.command === "string" && input.args.command.trim() !== "") {
		const command = input.args.command;
		const mode = input.mode ?? "off";
		const guard =
			mode === "pentest"
				? evaluatePentestWorkerBashGuard({ command, scope: input.scope ?? defaultScope("") })
				: mode === "reverse"
					? evaluateReverseWorkerBashGuard({ command, workspaceDir: input.workspaceDir ?? "" })
					: undefined;
		if (guard && !guard.allowed) {
			return { block: guard.reason ?? "Worker 命令护栏拦截" };
		}
	}

	return undefined;
}

export interface RunGuardInfo {
	mode: "pentest" | "reverse";
	scope: CyberScope;
	workspaceDir: string;
}

export interface GraphGuardDeps {
	sessionId: string;
	currentState: () => CyberStateData | null;
	resolveEnv: (conversationId: string, context: Context) => Promise<ExecutionEnv | undefined>;
	recordActivity: (payload: Record<string, unknown>, context?: Context) => Promise<unknown>;
	runGuardInfo?: (runId: string, context: Context) => Promise<RunGuardInfo>;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		p.then(
			(v) => {
				if (timer) clearTimeout(timer);
				return v;
			},
			() => {
				if (timer) clearTimeout(timer);
				return undefined;
			},
		),
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), ms);
			timer.unref?.();
		}),
	]);
}

function resultTextOf(result: ToolExecutionResult): string {
	const content = Array.isArray(result.output) ? result.output : [];
	const texts = content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	const nonText = content.filter((part) => part?.type !== "text").length;
	let joined = texts.join("\n");
	if (nonText > 0) {
		joined = `${joined}${joined ? "\n\n" : ""}[附：另有 ${nonText} 个非文本输出块]`;
	}
	return joined;
}

export function makeGraphGuardHooks(deps: GraphGuardDeps) {
	const runInfoCache = new Map<string, { at: number; info: RunGuardInfo }>();
	const getRunInfo = async (runId: string, context: Context): Promise<RunGuardInfo | undefined> => {
		const hit = runInfoCache.get(runId);
		if (hit && Date.now() - hit.at < 2000) return hit.info;
		if (!deps.runGuardInfo) return undefined;
		try {
			const info = await withTimeout(deps.runGuardInfo(runId, context), 4000);
			if (info) runInfoCache.set(runId, { at: Date.now(), info });
			return info;
		} catch {
			return undefined;
		}
	};
	const before = hook(ToolTask, {
		beforeTool: async (
			call: { name: string; arguments: JsonValue | Record<string, unknown> },
			api: HookApi,
			context: Context,
		) => {
			try {
				const agent = await api.agent(context);
				const marker = parseGraphRoleMarker(agent.instructions);
				if (!marker) return undefined;
				const state = deps.currentState();
				const runInfo = marker.role === "worker" ? await getRunInfo(marker.runId, context) : undefined;
				const scope = runInfo ? runInfo.scope : state ? stateToScope(state) : undefined;
				const mode = runInfo
					? runInfo.mode
					: state?.mode === "pentest" || state?.mode === "reverse"
						? state.mode
						: "off";
				const workspaceDir = runInfo ? runInfo.workspaceDir : state?.workspaceDir;
				const args =
					call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
						? (call.arguments as Record<string, unknown>)
						: {};
				return decideGraphBeforeTool({
					marker,
					toolName: call.name,
					args,
					mode,
					...(scope ? { scope } : {}),
					...(workspaceDir !== undefined ? { workspaceDir } : {}),
				});
			} catch {
				return undefined;
			}
		},
	});

	const after = hook(ToolTask, {
		afterTool: async (
			call: { id: string; name: string; arguments: JsonValue | Record<string, unknown> },
			result: ToolExecutionResult,
			api: HookApi,
			context: Context,
		) => {
			try {
				const agent = await api.agent(context);
				const marker = parseGraphRoleMarker(agent.instructions);
				if (!marker) return result;

				let argsText = "{}";
				try {
					argsText = JSON.stringify(call.arguments ?? {});
				} catch {
					argsText = String(call.arguments ?? "");
				}
				const rawResultText = resultTextOf(result);
				const fullDetail = `参数:\n${argsText}\n\n结果:\n${rawResultText}`;
				const detail = fullDetail.slice(0, 60_000);
				let detailRef: string | undefined;

				if (Buffer.byteLength(fullDetail, "utf8") > 16_384) {
					try {
						const env = await deps.resolveEnv(String(api.conversationId), context);
						const runInfo = runInfoCache.get(marker.runId)?.info;
						const state = deps.currentState();
						const baseDir = runInfo?.workspaceDir || state?.workspaceDir || env?.cwd || "";
						if (baseDir && env) {
							const filePath = posix.join(
								baseDir,
								"evidence",
								"traces",
								marker.runId,
								marker.nodeId || "planner",
								`tool-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.log`,
							);
							await writeTextEnv(env, filePath, fullDetail, context);
							detailRef = filePath;
						}
					} catch {
						// Trace spill is best-effort; inline detail still recorded.
					}
				}

				try {
					await withTimeout(
						deps.recordActivity(
							{
								run: marker.runId,
								...(marker.nodeId ? { node: marker.nodeId } : {}),
								conversation: String(api.conversationId),
								worker: marker.role === "planner" ? "planner" : (marker.nodeId ?? "worker"),
								kind: "tool_result",
								tool: call.name,
								toolUseId: call.id,
								isError: result.isError === true,
								summary: `${call.name} ${argsText.slice(0, 240)}`.slice(0, 500),
								detail,
								...(detailRef ? { detailRef } : {}),
							},
							context,
						),
						6000,
					);
				} catch {
					// Never let trace bookkeeping failure break a tool result.
				}

				// Wrap bash output for the model in an untrusted-data envelope AFTER full raw trace capture.
				if (call.name === "bash" && result.isError !== true) {
					const preview = rawResultText.slice(0, 20_000);
					const { wrapped } = wrapUntrustedDataEnvelope("bash", preview);
					const nonText = (Array.isArray(result.output) ? result.output : []).filter((p) => p?.type !== "text");
					return { ...result, output: [{ type: "text" as const, text: wrapped }, ...nonText] };
				}
			} catch {
				// Best-effort trace recording only.
			}
			return result;
		},
	});

	return [before, after];
}
