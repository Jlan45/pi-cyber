// Background GUI operation runner: executes queued GUI MCP ops on the session worker and delegates
// legacy queued swarm.* ops to the single Server graph engine (never spawns swarm workers itself).

import { posix } from "node:path";
import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { LocationInput } from "@earendil-works/pi-roam/v1/harness";
import { chord, type ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { CyberGuiData, CyberStateData, McpServerView, SwarmBoardView, WorkerGuiReport } from "../contract.ts";
import { type CyberHeld, withCyberEdit } from "./cyber-access.ts";
import { CyberEngineRpc } from "./graph/contracts.ts";
import {
	type McpOpPayload,
	OP,
	type SwarmCancelPayload,
	type SwarmDirectivePayload,
	type SwarmDispatchPayload,
	type SwarmRefreshPayload,
} from "./op-types.ts";
import type { SwarmRoamRuntime } from "./swarm-runtime.ts";
import { resolveToolPathsEnv } from "./tool-paths-env.ts";
import type { CyberToolConfig } from "./tool-templates.ts";
import { mcpNamespaceFor } from "./tool-templates.ts";
import { findReverseToolConfigIn, loadToolConfigsEnv, pickTarget } from "./tools-reverse.ts";

const LOOP_SLEEP_MS = 800;

export interface WorkerGuiOpsDeps {
	runtime: SwarmRoamRuntime;
	sessionHarnessReg: { value: OpenHarness | undefined };
	effectContext: Context;
	getHeld: () => CyberHeld | undefined;
	isDisposed: () => boolean;
}

interface GuiSnapshot {
	cyber: CyberStateData;
	gui: CyberGuiData;
}

interface McpStartLikeOptions {
	cfg: CyberToolConfig;
	runtimeCtx: {
		cwd: string;
		workspaceDir: string;
		sessionId: string;
		targetPath?: string;
		targetName?: string;
	};
	paths: Record<string, string>;
	toolsRootDir: string;
	env: ExecutionEnv;
}

function makeNotice(text: string, kind: "info" | "error" | "ok" = "ok"): NonNullable<WorkerGuiReport["notice"]> {
	return { text: text.slice(0, 3900), kind, at: new Date().toISOString() };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		timer.unref?.();
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function parsePayload<T>(raw: string): T {
	try {
		return JSON.parse(raw || "{}") as T;
	} catch {
		return {} as T;
	}
}

async function resolveSessionEnv(open: OpenHarness, state: CyberStateData, context: Context): Promise<ExecutionEnv> {
	const locations = Object.values(open.locations.value ?? {});
	let base: (typeof locations)[number] | undefined = locations[0];
	if (!base) {
		const firstKey = Object.keys(open.locations.value ?? {})[0];
		if (firstKey) base = await open.location(firstKey as never, context);
	}
	const folder = state.workspaceDir || base?.folder;
	if (!base?.machine && !state.machineId) throw new Error("会话尚无可用执行位置（machine/location 未就绪）");
	if (!folder) throw new Error("会话尚无工作目录（workspaceDir/location.folder 为空）");

	const primaryMachine = (state.machineId || base?.machine) as LocationInput["machine"];
	const env = await open.env({ machine: primaryMachine, folder: String(folder) }, context);
	if (env) return env;
	if (base?.machine && base.machine !== primaryMachine) {
		const fallback = await open.env({ machine: base.machine, folder: String(folder) }, context);
		if (fallback) return fallback;
	}
	throw new Error(`无法打开执行环境: machine=${String(primaryMachine)} folder=${String(folder)}`);
}

function guiCatalog(base: readonly CyberToolConfig[], gui: CyberGuiData): CyberToolConfig[] {
	const merged = new Map<string, CyberToolConfig>();
	for (const c of base) merged.set(c.name, c);
	for (const c of gui.customMcps) {
		if (!c.enabled || !c.name.trim() || !c.startCommand.trim()) continue;
		merged.set(c.name.trim(), {
			name: c.name.trim(),
			description: "GUI 自定义 MCP",
			startCommand: c.startCommand,
			mcp: { timeout: c.timeoutSec, startupTimeoutSec: 90 },
		});
	}
	// MachineProcesses daemon launches inherit env only when given; provide PATH/HOME defaults so `sh` and tool
	// wrappers spawned via startCommand resolve executables on the session machine.
	const fallbackPath = process.env.PATH || "/usr/bin:/bin:/usr/local/bin";
	const fallbackHome = process.env.HOME || "/tmp";
	return [...merged.values()].slice(0, 60).map((c) => ({
		...c,
		env: { PATH: fallbackPath, HOME: fallbackHome, ...(c.env ?? {}) },
	}));
}

function extraToolPaths(gui: CyberGuiData): Record<string, string> {
	const out: Record<string, string> = {};
	for (const e of gui.toolPaths) {
		if (e.key.trim() && e.value.trim()) out[e.key.trim()] = e.value.trim();
	}
	return out;
}

function findCatalogConfig(
	catalog: readonly CyberToolConfig[],
	rawName: string | undefined,
): CyberToolConfig | undefined {
	if (!rawName?.trim()) return undefined;
	const q = rawName.trim();
	return catalog.find((c) => c.name === q) ?? findReverseToolConfigIn(catalog, q);
}

function resolveMcpTarget(
	state: CyberStateData,
	gui: CyberGuiData,
	targetArg?: string,
): { targetPath?: string; targetName?: string } {
	if (targetArg?.trim()) return pickTarget(state, targetArg.trim());
	if (gui.activeTargetPath.trim()) {
		const hit = state.targets.find(
			(t) => t.path === gui.activeTargetPath.trim() || t.name === gui.activeTargetPath.trim(),
		);
		if (hit) return { targetPath: hit.path, targetName: hit.name };
	}
	return pickTarget(state);
}

async function mcpStartOptions(
	env: ExecutionEnv,
	wsDir: string,
	cfg: CyberToolConfig,
	_runtime: SwarmRoamRuntime,
	target: { targetPath?: string; targetName?: string },
	gui: CyberGuiData,
	heldId: string,
	context: Context,
): Promise<McpStartLikeOptions> {
	const paths = await resolveToolPathsEnv(env, wsDir, context, extraToolPaths(gui));
	return {
		cfg,
		runtimeCtx: {
			cwd: env.cwd,
			workspaceDir: wsDir,
			sessionId: heldId,
			...(target.targetPath ? { targetPath: target.targetPath } : {}),
			...(target.targetName ? { targetName: target.targetName } : {}),
		},
		paths,
		toolsRootDir: posix.join(wsDir, ".cyber-tools"),
		env,
	};
}

function buildMcpServersView(
	runtime: SwarmRoamRuntime,
	catalog: readonly CyberToolConfig[],
	prevRows: readonly McpServerView[],
	overrides: Readonly<Record<string, Partial<McpServerView>>> = {},
): McpServerView[] {
	const live = new Map(runtime.pool.status().map((s) => [s.name, s]));
	const prev = new Map(prevRows.map((r) => [r.name, r]));
	const now = new Date().toISOString();
	const rows: McpServerView[] = [];
	const seen = new Set<string>();
	const names = [...catalog.map((c) => c.name), ...live.keys()];

	for (const name of names) {
		if (seen.has(name) || rows.length >= 60) continue;
		seen.add(name);
		const cfg = catalog.find((c) => c.name === name);
		const st = live.get(name);
		const pr = prev.get(name);
		const ov = overrides[name] ?? {};
		const targetName = runtime.mcpTargetNames.get(name) || ov.targetName || pr?.targetName || "";
		const checkReport = runtime.mcpCheckReports.get(name) || ov.checkReport || pr?.checkReport || "";
		const row: McpServerView = {
			name: name.slice(0, 128),
			description: String(cfg?.description || st?.description || pr?.description || "").slice(0, 1000),
			namespace: (st?.namespace || mcpNamespaceFor(name)).slice(0, 128),
			status: ov.status ?? st?.status ?? "stopped",
			toolCount: Math.max(0, Math.round(ov.toolCount ?? st?.toolCount ?? 0)),
			tools: (ov.tools ?? st?.tools ?? []).map((t) => String(t).slice(0, 200)).slice(0, 200),
			lastError: String(ov.lastError ?? st?.lastError ?? "").slice(0, 4000),
			checkReport: String(checkReport).slice(0, 30000),
			targetName: String(targetName).slice(0, 512),
			updatedAt: now,
		};
		rows.push(row);
	}
	return rows;
}

export function startWorkerGuiOpsLoop(deps: WorkerGuiOpsDeps): void {
	const { runtime, sessionHarnessReg, effectContext, getHeld, isDisposed } = deps;
	let initialMcpSynced = false;
	const alive = () => !isDisposed() && !effectContext.abortSignal?.aborted;

	const report = async (held: CyberHeld, partial: WorkerGuiReport): Promise<boolean> => {
		if (!alive()) return false;
		try {
			await withCyberEdit(held.thing, effectContext, (ref, ctx) => ref.applyWorkerReport(partial, ctx));
			return true;
		} catch {
			return false;
		}
	};

	const readSnapshot = async (held: CyberHeld): Promise<GuiSnapshot> =>
		withCyberEdit(
			held.thing,
			effectContext,
			async (ref) => JSON.parse(JSON.stringify({ cyber: ref.cyber.value, gui: ref.gui.value })) as GuiSnapshot,
		);

	const handleMcpOp = async (
		held: CyberHeld,
		open: OpenHarness,
		snap: GuiSnapshot,
		op: { id: string; kind: string; payload: string },
	): Promise<boolean> => {
		const { cyber: state, gui } = snap;
		const payload = parsePayload<McpOpPayload>(op.payload);
		let env: ExecutionEnv;
		try {
			env = await resolveSessionEnv(open, state, effectContext);
		} catch (err) {
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice(`MCP 操作失败（执行环境未就绪）: ${errorText(err)}`, "error"),
			});
			return true;
		}
		const wsDir = state.workspaceDir || env.cwd;
		let catalog: CyberToolConfig[];
		try {
			const base = await loadToolConfigsEnv(env, wsDir, effectContext);
			catalog = guiCatalog(base, gui);
		} catch (err) {
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice(`读取 MCP 配置失败: ${errorText(err)}`, "error"),
			});
			return true;
		}

		const projectNow = (overrides?: Record<string, Partial<McpServerView>>) =>
			buildMcpServersView(runtime, catalog, gui.mcpServers, overrides);

		if (op.kind === OP.mcpRefresh) {
			await report(held, { doneOpIds: [op.id], mcpServers: projectNow() });
			return true;
		}

		if (op.kind === OP.mcpCheck) {
			const configs = payload.name
				? ([findCatalogConfig(catalog, payload.name)].filter(Boolean) as CyberToolConfig[])
				: [...catalog];
			if (configs.length === 0) {
				await report(held, {
					doneOpIds: [op.id],
					mcpServers: projectNow(),
					notice: makeNotice(`未知 MCP 服务器 "${payload.name ?? ""}"`, "error"),
				});
				return true;
			}
			const checking = new Set(configs.map((c) => c.name));
			const checkingOverrides = () =>
				Object.fromEntries([...checking].map((n) => [n, { status: "checking" as const }]));
			await report(held, { mcpServers: projectNow(checkingOverrides()) });
			const passed: string[] = [];
			for (const cfg of configs) {
				if (!alive()) return true;
				try {
					const target = resolveMcpTarget(state, gui, payload.targetName);
					const opts = await mcpStartOptions(
						env,
						wsDir,
						cfg,
						runtime,
						target,
						gui,
						String(held.thing),
						effectContext,
					);
					const reportText = await runtime.pool.check(cfg.name, opts, effectContext);
					runtime.mcpCheckReports.set(cfg.name, reportText);
					passed.push(cfg.name);
				} catch (err) {
					runtime.mcpCheckReports.set(cfg.name, `检查 ${cfg.name} 失败: ${errorText(err)}`);
				}
				checking.delete(cfg.name);
				await report(held, { mcpServers: projectNow(checkingOverrides()) });
			}
			runtime.bus.emit();
			const finalRows = projectNow();
			const okCount = configs.filter((c) => {
				const row = finalRows.find((r) => r.name === c.name);
				return row && /✓/.test(runtime.mcpCheckReports.get(c.name) ?? "");
			}).length;
			await report(held, {
				doneOpIds: [op.id],
				mcpServers: finalRows,
				notice: makeNotice(
					`MCP 环境检查完成：${okCount}/${configs.length} 通过`,
					okCount === configs.length ? "ok" : "info",
				),
			});
			return true;
		}

		const cfg = findCatalogConfig(catalog, payload.name);
		if (!cfg) {
			await report(held, {
				doneOpIds: [op.id],
				mcpServers: projectNow(),
				notice: makeNotice(`未知 MCP 服务器 "${payload.name ?? "(空)"}"，请先保存自定义 MCP 或刷新目录`, "error"),
			});
			return true;
		}

		if (op.kind === OP.mcpStop) {
			try {
				await runtime.pool.stop(cfg.name, effectContext);
				runtime.bus.emit();
				await report(held, {
					doneOpIds: [op.id],
					mcpServers: projectNow(),
					notice: makeNotice(`已停止 MCP 服务器 ${cfg.name}`),
				});
			} catch (err) {
				await report(held, {
					doneOpIds: [op.id],
					mcpServers: projectNow(),
					notice: makeNotice(`停止 ${cfg.name} 失败: ${errorText(err)}`, "error"),
				});
			}
			return true;
		}

		if (op.kind === OP.mcpStart || op.kind === OP.mcpReload) {
			let target: { targetPath?: string; targetName?: string };
			try {
				target = resolveMcpTarget(state, gui, payload.targetName);
			} catch (err) {
				await report(held, {
					doneOpIds: [op.id],
					mcpServers: projectNow(),
					notice: makeNotice(errorText(err), "error"),
				});
				return true;
			}
			runtime.mcpTargetNames.set(cfg.name, target.targetName ?? "");
			// Show spinner immediately while keeping the op queued until pool operation settles.
			await report(held, { mcpServers: projectNow({ [cfg.name]: { status: "starting" } }) });
			let noticeText = "";
			let noticeKind: "ok" | "error" = "ok";
			try {
				const opts = await mcpStartOptions(
					env,
					wsDir,
					cfg,
					runtime,
					target,
					gui,
					String(held.thing),
					effectContext,
				);
				const res =
					op.kind === OP.mcpReload
						? await runtime.pool.reload(cfg.name, opts, effectContext)
						: await runtime.pool.start(cfg.name, opts, effectContext);
				runtime.bus.emit();
				if (res.status !== "running") {
					noticeKind = "error";
					const tail = runtime.pool.status(cfg.name)[0]?.stderrTail;
					noticeText = `${cfg.name} ${op.kind === OP.mcpReload ? "重载" : "启动"}未成功: ${res.error || res.text}${tail ? ` (stderr: ${tail.slice(-600)})` : ""}`;
				} else {
					noticeText = `MCP ${cfg.name} 已运行（${res.tools.length} 个工具，命名空间 ${mcpNamespaceFor(cfg.name)}）`;
				}
			} catch (err) {
				runtime.bus.emit();
				noticeKind = "error";
				noticeText = `${cfg.name} 操作异常: ${errorText(err)}`;
			}
			await report(held, {
				doneOpIds: [op.id],
				mcpServers: projectNow(),
				notice: makeNotice(noticeText, noticeKind),
			});
			return true;
		}

		await report(held, { doneOpIds: [op.id] });
		return true;
	};

	const engineRpc = async (methodName: string, args: Record<string, unknown>) => {
		const sessionId = String(getHeld()?.workspace ?? "");
		if (!sessionId) throw new Error("当前会话尚无 Cyber 工作区，无法定位服务端引擎");
		return chord(async (c) => {
			const rpc = await c.get(CyberEngineRpc, { session: sessionId as SessionId });
			const fn = (rpc as unknown as Record<string, (a: unknown, ctx: unknown) => Promise<unknown>>)[methodName];
			if (!fn) throw new Error(`CyberEngineRpc 缺少方法 ${methodName}`);
			return fn(args, c);
		}, effectContext);
	};

	// Legacy queued swarm.* ops are pure delegations to the single Server graph engine (no second spawn path).
	const delegateLegacySwarmOp = async (
		held: CyberHeld,
		op: GuiSnapshot["gui"]["pendingOps"][number],
	): Promise<void> => {
		const snap = await readSnapshot(held);
		if (op.kind === OP.swarmDispatch) {
			const payload = parsePayload<SwarmDispatchPayload>(op.payload);
			const tasks = payload.tasks ?? [];
			const summaries = tasks.map((t) => (t.prompt || t.title || "").trim()).filter(Boolean);
			let runId = "";
			const activeSnap = await engineRpc("status", {});
			const activeList = Array.isArray(activeSnap) ? (activeSnap as Array<{ runId: string; status: string }>) : [];
			const activeRunId = activeList.find((r) => r.status === "running")?.runId;
			if (activeRunId) {
				runId = activeRunId;
				for (const summary of summaries) await engineRpc("addIntent", { runId, summary });
			} else {
				const goal = payload.goal?.trim() || summaries[0] || "Cyber swarm engagement";
				const started = (await engineRpc("startRun", {
					input: {
						goal,
						mode: snap.cyber.mode === "reverse" ? "reverse" : "pentest",
						maxWorkers: payload.maxConcurrency ?? 3,
						seedIntents: summaries.map((summary) => ({ summary })),
					},
				})) as { runId?: string };
				runId = String(started.runId ?? "");
			}
			const board: SwarmBoardView = {
				...snap.gui.swarmBoard,
				runId,
				goal: payload.goal || snap.gui.swarmBoard.goal,
				status: "running",
			};
			await report(held, {
				doneOpIds: [op.id],
				swarmBoard: board,
				notice: makeNotice(`已交由服务端双图引擎执行（run ${runId || "已创建"}）`, "ok"),
			});
			return;
		}
		if (op.kind === OP.swarmCancel) {
			const payload = parsePayload<SwarmCancelPayload>(op.payload);
			const runId = payload.runId || snap.gui.swarmBoard.runId;
			if (runId) await engineRpc("runControl", { runId, action: "stop" });
			await report(held, {
				doneOpIds: [op.id],
				...(runId
					? { swarmBoard: { ...snap.gui.swarmBoard, status: "cancelled" as SwarmBoardView["status"] } }
					: {}),
				notice: makeNotice("已请求服务端引擎终止蜂群任务"),
			});
			return;
		}
		if (op.kind === OP.swarmDirective) {
			const payload = parsePayload<SwarmDirectivePayload>(op.payload);
			const runId = payload.runId || snap.gui.swarmBoard.runId;
			if (runId && payload.message) await engineRpc("addHint", { runId, text: payload.message });
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice(
					runId ? "已作为 hint 提示注入服务端 Planner" : "未找到运行中的蜂群 run",
					runId ? "ok" : "error",
				),
			});
			return;
		}
		if (op.kind === OP.swarmRefresh) {
			const payload = parsePayload<SwarmRefreshPayload>(op.payload);
			const runId = payload.runId || snap.gui.swarmBoard.runId;
			await report(held, {
				doneOpIds: [op.id],
				...(runId ? { swarmBoard: { ...snap.gui.swarmBoard, runId } } : {}),
			});
			return;
		}
		await report(held, {
			doneOpIds: [op.id],
			notice: makeNotice("黑板提案流程已由双图直接记录替代，请在 Swarm 图面板查看", "info"),
		});
	};

	const processOneOp = async (held: CyberHeld, open: OpenHarness, snap: GuiSnapshot): Promise<void> => {
		const op = snap.gui.pendingOps[0];
		if (!op) return;
		try {
			if (
				op.kind === OP.mcpRefresh ||
				op.kind === OP.mcpStart ||
				op.kind === OP.mcpStop ||
				op.kind === OP.mcpReload ||
				op.kind === OP.mcpCheck
			) {
				await handleMcpOp(held, open, snap, op);
				return;
			}
			await delegateLegacySwarmOp(held, op);
		} catch (err) {
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice(`操作 ${op.kind} 失败: ${errorText(err)}`, "error"),
			});
		}
	};

	const tick = async (): Promise<void> => {
		const held = getHeld();
		const open = sessionHarnessReg.value;
		if (!held || !open || open.closing || !alive()) return;
		const snap = await readSnapshot(held);
		if (!alive()) return;

		for (const row of snap.gui.mcpServers) {
			if (row.checkReport && !runtime.mcpCheckReports.has(row.name)) {
				runtime.mcpCheckReports.set(row.name, row.checkReport);
			}
			if (row.targetName && !runtime.mcpTargetNames.has(row.name)) {
				runtime.mcpTargetNames.set(row.name, row.targetName);
			}
		}

		if (!initialMcpSynced) {
			initialMcpSynced = true;
			try {
				const env = await resolveSessionEnv(open, snap.cyber, effectContext);
				const base = await loadToolConfigsEnv(env, snap.cyber.workspaceDir || env.cwd, effectContext);
				const catalog = guiCatalog(base, snap.gui);
				const initialView = buildMcpServersView(runtime, catalog, snap.gui.mcpServers);
				if (
					JSON.stringify(initialView.map(({ updatedAt: _u, ...rest }) => rest)) !==
					JSON.stringify(snap.gui.mcpServers.map(({ updatedAt: _u, ...rest }) => rest))
				) {
					await report(held, { mcpServers: initialView });
				}
			} catch {
				// Initial catalog sync is best-effort; explicit ops resolve env and report errors themselves.
			}
		}

		await processOneOp(held, open, snap);
	};

	void (async () => {
		while (alive()) {
			try {
				await tick();
			} catch {
				// Isolated per-iteration failures must never kill the background loop.
			}
			if (!alive()) break;
			await abortableSleep(LOOP_SLEEP_MS, effectContext.abortSignal);
		}
	})();
}
