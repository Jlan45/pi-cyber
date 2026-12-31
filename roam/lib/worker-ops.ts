// Background GUI operation runner: executes queued GUI ops (MCP lifecycle, swarm control) directly on the session
// worker without an orchestrator model turn, and projects bounded plain-JSON view models back via applyWorkerReport.

import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	conversationId,
	conversationKey,
	type InputAuthor,
	type LocationInput,
} from "@earendil-works/pi-roam/v1/harness";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { CyberGuiData, CyberStateData, McpServerView, SwarmBoardView, WorkerGuiReport } from "../contract.ts";
import { cyberPlugin } from "../plugin.ts";
import type { EnvBlackboard } from "./blackboard-env.ts";
import { BOARD_NAMESPACE } from "./blackboard-tools.ts";
import { buildRoamWorkerPrompt, getRoleMeta, isValidRoleForMode } from "./core/role-core.ts";
import { formatScopePromptSection } from "./core/scope-core.ts";
import { type CyberHeld, withCyberEdit } from "./cyber-access.ts";
import {
	type McpOpPayload,
	OP,
	type SwarmCancelPayload,
	type SwarmDirectivePayload,
	type SwarmDispatchPayload,
	type SwarmProposalPayload,
	type SwarmRefreshPayload,
} from "./op-types.ts";
import type { SwarmRoamRuntime, SwarmRunRecord, SwarmWorkerBinding } from "./swarm-runtime.ts";
import { resolveToolPathsEnv } from "./tool-paths-env.ts";
import type { CyberToolConfig } from "./tool-templates.ts";
import { mcpNamespaceFor } from "./tool-templates.ts";
import { findReverseToolConfigIn, loadToolConfigsEnv, pickTarget } from "./tools-reverse.ts";

type ConversationIdParam = Parameters<OpenHarness["durable"]["conversation"]>[0];
type SubmissionIdParam = Parameters<OpenHarness["durable"]["submission"]>[0];
type RootHandle = Awaited<ReturnType<OpenHarness["durable"]["root"]>>;
type RootAgent = Awaited<ReturnType<RootHandle["agent"]>>;
const LOOP_SLEEP_MS = 800;
const LIVE_SWARM_SYNC_MS = 1500;

const BOARD_USAGE = [
	"【黑板协作方式（在 Code Mode 脚本内调用）】",
	`通过命名空间 ${BOARD_NAMESPACE} 调用（如 tools.${BOARD_NAMESPACE}__board_post({ ... })，先用 api("${BOARD_NAMESPACE}") 查看签名）：`,
	"- board_post({ kind: 'fact'|'lead'|'proposal', topic, summary, key?, data?, confidence?, evidence_ref?, next_action?, target_role?, action?, target?, rationale? })",
	"- board_claim({ resource_key, ttl_sec?, note? }) / board_release({ resource_key, outcome? })",
	"- board_query({ topic?, key?, types?, since_seq?, limit? }) / board_delta({ topics? })",
	"重要中间结论写入黑板；你的最终文本答复会作为汇报显示在 GUI 蜂群面板上。",
].join("\n");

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

function lastAssistantText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i] as { role?: unknown; content?: unknown } | null;
		if (!m || m.role !== "assistant") continue;
		if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
		if (Array.isArray(m.content)) {
			const texts = m.content
				.map((p) =>
					p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
						? (p as { text: string }).text
						: "",
				)
				.filter(Boolean);
			const joined = texts.join("\n").trim();
			if (joined) return joined;
		}
	}
	return "";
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

function cachedBoard(runtime: SwarmRoamRuntime, run: SwarmRunRecord): EnvBlackboard | undefined {
	return runtime.boards.get(`${run.workspaceDir}::${run.runId}`);
}

function pickSwarmRun(runtime: SwarmRoamRuntime, preferredRunId: string): SwarmRunRecord | undefined {
	if (preferredRunId) {
		const hit = runtime.runs.get(preferredRunId);
		if (hit) return hit;
	}
	if (runtime.lastRunId && runtime.runs.has(runtime.lastRunId)) return runtime.runs.get(runtime.lastRunId);
	const all = [...runtime.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
	return all.find((r) => r.status === "running") ?? all[0];
}

function projectSwarmBoard(_runtime: SwarmRoamRuntime, run: SwarmRunRecord, board?: EnvBlackboard): SwarmBoardView {
	const snap = board?.getSnapshot();
	const counts: Record<string, number> = {};
	for (const w of run.workers.values()) counts[w.status] = (counts[w.status] ?? 0) + 1;
	const summaryLines = [
		`Run ${run.runId} [${run.status}] 目标: ${run.goal}`,
		`Worker: 共 ${run.workers.size} (running=${counts.running ?? 0}, completed=${counts.completed ?? 0}, failed=${counts.failed ?? 0}, cancelled=${counts.cancelled ?? 0}, queued=${run.queue.length})`,
	];
	for (const w of [...run.workers.values()].slice(-12)) {
		if (w.lastReport) summaryLines.push(`- ${w.workerId}: ${w.lastReport.slice(0, 240)}`);
	}
	return {
		runId: run.runId.slice(0, 120),
		goal: run.goal.slice(0, 2000),
		status: run.status.slice(0, 32),
		updatedAt: "",
		workers: [...run.workers.values()].slice(-50).map((w) => ({
			workerId: w.workerId.slice(0, 120),
			conversationId: String(w.conversationId ?? "").slice(0, 120),
			role: String(w.role).slice(0, 128),
			title: String(w.title).slice(0, 500),
			status: (w.status === "starting" ? "running" : w.status).slice(0, 32),
			report: String(w.lastReport || "").slice(0, 4000),
		})),
		facts: (snap?.facts ?? []).slice(-150).map((f) => ({
			seq: f.seq,
			key: String(f.key ?? "").slice(0, 500),
			summary: String(f.summary ?? "").slice(0, 4000),
			conflict: Boolean(f.conflict),
			confirmations: Math.max(1, Math.round(f.confirmations || 1)),
			author: String(f.author ?? "").slice(0, 200),
		})),
		leads: (snap?.leads ?? []).slice(-100).map((l) => ({
			seq: l.seq,
			priority: String(l.priority ?? "normal").slice(0, 32),
			targetRole: String(l.targetRole ?? "").slice(0, 128),
			summary: String(l.summary ?? "").slice(0, 4000),
			nextAction: String(l.nextAction ?? "").slice(0, 4000),
		})),
		proposals: (snap?.proposals ?? []).slice(-100).map((p) => ({
			seq: p.seq,
			status: String(p.status ?? "pending").slice(0, 32),
			action: String(p.action ?? "").slice(0, 200),
			target: String(p.target ?? "").slice(0, 1000),
			rationale: String(p.rationale ?? "").slice(0, 4000),
			author: String(p.author ?? "").slice(0, 200),
		})),
		summaryText: summaryLines.join("\n").slice(0, 29000),
	};
}

function stableBoardJson(view: SwarmBoardView): string {
	return JSON.stringify({ ...view, updatedAt: "" });
}

export function startWorkerGuiOpsLoop(deps: WorkerGuiOpsDeps): void {
	const { runtime, sessionHarnessReg, effectContext, getHeld, isDisposed } = deps;
	const stopped = false;
	let selectedRunId = runtime.lastRunId || "";
	let lastSwarmStable = "";
	let lastLiveSyncAt = 0;
	let initialMcpSynced = false;
	let rootModelCache: { agent: RootAgent; at: number } | undefined;

	const pluginAuthor: InputAuthor = {
		kind: "plugin",
		plugin: cyberPlugin.name as Extract<InputAuthor, { kind: "plugin" }>["plugin"],
		name: "cyber-gui",
	};

	const alive = () => !stopped && !isDisposed() && !effectContext.abortSignal?.aborted;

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

	const pushSwarmView = async (
		held: CyberHeld,
		preferredRunId: string,
		opts?: { force?: boolean; extra?: Partial<WorkerGuiReport>; board?: EnvBlackboard },
	): Promise<SwarmBoardView | undefined> => {
		const run = pickSwarmRun(runtime, preferredRunId || selectedRunId);
		if (!run) return undefined;
		if (run.runId) selectedRunId = run.runId;
		const board = opts?.board ?? cachedBoard(runtime, run);
		const view = projectSwarmBoard(runtime, run, board);
		const stable = stableBoardJson(view);
		if (!opts?.force && stable === lastSwarmStable && !opts?.extra) return view;
		view.updatedAt = new Date().toISOString();
		lastSwarmStable = stable;
		await report(held, { ...(opts?.extra ?? {}), swarmBoard: view });
		return view;
	};

	const rootAgent = async (open: OpenHarness) => {
		if (rootModelCache && Date.now() - rootModelCache.at < 30_000) return rootModelCache.agent;
		const root = await open.durable.root(effectContext);
		const agent = await root.agent(effectContext);
		rootModelCache = { agent, at: Date.now() };
		return agent;
	};

	const spawnGuiWorker = async (
		open: OpenHarness,
		run: SwarmRunRecord,
		binding: SwarmWorkerBinding,
		state: CyberStateData,
	): Promise<void> => {
		const meta = isValidRoleForMode(run.mode, binding.role)
			? getRoleMeta(run.mode, binding.role as never)
			: undefined;
		const scopeText =
			run.mode === "pentest"
				? formatScopePromptSection({
						engagement: state.engagementName,
						authorization: state.authorization,
						in_scope: state.inScope,
						out_of_scope: state.outOfScope,
						notes: state.scopeNotes,
						noise_profile: state.noiseProfile,
						enforcement: state.enforcement,
						allow_always: state.allowAlways,
					})
				: undefined;
		const systemPrompt = buildRoamWorkerPrompt({
			mode: run.mode,
			role: binding.role,
			title: binding.title,
			instructions: `${meta?.instructions ?? ""}\n任务说明：${binding.prompt}`.trim(),
			workspaceDir: run.workspaceDir,
			...(scopeText ? { scopeText } : {}),
			...(binding.subScope ? { subScope: binding.subScope } : {}),
			...(binding.targetName ? { targetName: binding.targetName } : {}),
			...(binding.focusArea ? { focusArea: binding.focusArea } : {}),
			boardHint: BOARD_USAGE,
		});
		const text = [
			`[SWARM RUN ${run.runId}] 总目标: ${run.goal}`,
			systemPrompt,
			BOARD_USAGE,
			"请立即开始你的子任务，完成后输出精炼结论作为本次汇报。",
		].join("\n\n");

		const baseAgent = await rootAgent(open);
		const conv = await open.durable.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					...(baseAgent.model ? { model: baseAgent.model } : {}),
					thinkingLevel: baseAgent.thinkingLevel ?? "medium",
					...(binding.maxTurns ? { maxTurns: binding.maxTurns } : {}),
				},
			},
			effectContext,
		);
		binding.guiOwned = true;
		runtime.registerConversation(String(conv.id), binding);
		const subId = await open.submit(
			conversationKey(conv.id),
			{ text, requestId: randomUUID(), author: pluginAuthor },
			effectContext,
		);
		binding.submissionId = String(subId);
		binding.status = "running";
	};

	const activeWorkerCount = (run: SwarmRunRecord): number =>
		[...run.workers.values()].filter((w) => w.status === "starting" || w.status === "running").length;

	const pumpGuiQueues = async (open: OpenHarness, state: CyberStateData): Promise<boolean> => {
		let changed = false;
		for (const run of runtime.runs.values()) {
			if (!runtime.guiRunIds.has(run.runId) || run.status !== "running") continue;
			while (
				run.status === "running" &&
				activeWorkerCount(run) < run.maxConcurrency &&
				run.queue.length > 0 &&
				alive()
			) {
				const nextId = run.queue.shift();
				if (!nextId) break;
				const binding = run.workers.get(nextId);
				if (!binding || binding.status !== "queued") continue;
				binding.status = "starting";
				changed = true;
				try {
					await spawnGuiWorker(open, run, binding, state);
				} catch (err) {
					binding.status = "failed";
					binding.lastReport = `启动 worker 失败: ${errorText(err)}`;
				}
			}
		}
		return changed;
	};

	const refreshDurableWorkers = async (open: OpenHarness): Promise<void> => {
		for (const run of runtime.runs.values()) {
			for (const w of run.workers.values()) {
				const active = w.status === "running" || w.status === "starting";
				if (w.guiOwned && w.submissionId && active) {
					try {
						const sub = await open.durable.submission(
							w.submissionId as unknown as SubmissionIdParam,
							effectContext,
						);
						const rec = sub ? await sub.status(effectContext) : undefined;
						if (w.conversationId) {
							const conv = await open.durable.conversation(
								conversationId(w.conversationId as never),
								effectContext,
							);
							if (conv) {
								const view = await conv.context(effectContext);
								const txt = lastAssistantText((view as { messages?: unknown }).messages);
								if (txt) w.lastReport = txt.slice(0, 4000);
							}
						}
						if (rec?.status === "done") {
							w.status = "completed";
							if (!w.lastReport) w.lastReport = "(worker 已完成，未返回文本摘要)";
						} else if (rec?.status === "unanswered") {
							const recAny = rec as unknown as { reason?: string; detail?: unknown };
							const reasonText = `${recAny.reason ?? ""} ${JSON.stringify(recAny.detail ?? "")}`;
							w.status =
								w.status === "cancelled" || /abort|cancel|stop/i.test(reasonText) ? "cancelled" : "failed";
							if (!w.lastReport) w.lastReport = recAny.reason || "worker 未答复结束";
						}
					} catch {
						// Transient read failure: keep last known worker state.
					}
				} else if (!w.guiOwned && w.conversationId && active) {
					try {
						const conv = await open.durable.conversation(
							conversationId(w.conversationId as never),
							effectContext,
						);
						if (conv) {
							const view = await conv.context(effectContext);
							const txt = lastAssistantText((view as { messages?: unknown }).messages);
							if (txt && txt !== w.lastReport) w.lastReport = txt.slice(0, 4000);
						}
					} catch {
						// Keep last report for LLM-spawned worker on transient errors.
					}
				}
			}

			if (
				runtime.guiRunIds.has(run.runId) &&
				run.status === "running" &&
				run.queue.length === 0 &&
				run.workers.size > 0 &&
				activeWorkerCount(run) === 0
			) {
				const ws = [...run.workers.values()];
				run.status = ws.some((w) => w.status === "completed")
					? "completed"
					: ws.every((w) => w.status === "cancelled")
						? "cancelled"
						: "failed";
				run.finishedAt = new Date().toISOString();
			}
		}
	};

	const boardFor = async (
		open: OpenHarness,
		run: SwarmRunRecord,
		state: CyberStateData,
	): Promise<EnvBlackboard | undefined> => {
		const cached = cachedBoard(runtime, run);
		if (cached) return cached;
		try {
			const env = await resolveSessionEnv(open, state, effectContext);
			return await runtime.board(env, run.workspaceDir, run.runId, effectContext);
		} catch {
			return undefined;
		}
	};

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

	const handleSwarmDispatch = async (
		held: CyberHeld,
		open: OpenHarness,
		snap: GuiSnapshot,
		op: { id: string; payload: string },
	): Promise<void> => {
		const state = snap.cyber;
		const mode = state.mode;
		if (mode !== "pentest" && mode !== "reverse") {
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice("请先进入 pentest 或 reverse 模式再派发蜂群", "error"),
			});
			return;
		}
		const payload = parsePayload<SwarmDispatchPayload>(op.payload);
		const tasks = Array.isArray(payload.tasks) ? payload.tasks.slice(0, 50) : [];
		if (!payload.goal?.trim() || tasks.length === 0) {
			await report(held, { doneOpIds: [op.id], notice: makeNotice("蜂群派发需要 goal 和至少一个 task", "error") });
			return;
		}
		const env = await resolveSessionEnv(open, state, effectContext);
		const wsDir = state.workspaceDir || env.cwd;
		const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
		const runId = `swarm-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
		const maxConcurrency = Math.min(
			5,
			Math.max(1, Math.round(payload.maxConcurrency ?? snap.gui.swarmSettings.maxConcurrency ?? 3)),
		);
		const run: SwarmRunRecord = {
			runId,
			goal: payload.goal,
			mode,
			workspaceDir: wsDir,
			status: "running",
			maxConcurrency: mode === "pentest" && state.noiseProfile === "quiet" ? 1 : maxConcurrency,
			workers: new Map(),
			queue: [],
			startedAt: new Date().toISOString(),
		};
		runtime.runs.set(runId, run);
		runtime.guiRunIds.add(runId);
		runtime.lastWorkspaceDir = wsDir;
		runtime.lastRunId = runId;
		selectedRunId = runId;

		const board = await runtime.board(env, wsDir, runId, effectContext);
		await board.postDirective({
			author: "coordinator",
			message: `本次蜂群总目标: ${payload.goal}`,
			topic: "goal",
			priority: "high",
		});

		const roleCounts = new Map<string, number>();
		for (const t of tasks) {
			const role = String(t.role || "worker").trim();
			const n = (roleCounts.get(role) ?? 0) + 1;
			roleCounts.set(role, n);
			const cleanRole = role.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 30) || "worker";
			let workerId = `${cleanRole}-${n}`.slice(0, 40);
			let suffix = 2;
			while (run.workers.has(workerId)) workerId = `${cleanRole}-${n}-${suffix++}`.slice(0, 40);
			const subScope = t.subScopeText
				? t.subScopeText
						.split(/[\n,;]+/)
						.map((s) => s.trim())
						.filter(Boolean)
				: undefined;
			const binding: SwarmWorkerBinding = {
				workerId,
				agentName: workerId,
				role,
				mode,
				runId,
				subscribedTopics: isValidRoleForMode(mode, role)
					? [...getRoleMeta(mode, role as never).defaultTopics]
					: ["*"],
				title: String(t.title || role).slice(0, 500),
				prompt: String(t.prompt || ""),
				timeoutSec: 180,
				status: "queued",
				lastReport: "",
				guiOwned: true,
				...(subScope && subScope.length > 0 ? { subScope } : {}),
				...(t.targetName ? { targetName: t.targetName } : {}),
				...(t.focusArea ? { focusArea: t.focusArea } : {}),
			};
			run.workers.set(workerId, binding);
			run.queue.push(workerId);
		}

		await pumpGuiQueues(open, state);
		await pushSwarmView(held, runId, {
			force: true,
			board,
			extra: {
				doneOpIds: [op.id],
				notice: makeNotice(`已直接派发蜂群 ${runId}（${run.workers.size} 个 worker，无编排模型回合）`),
			},
		});
	};

	const handleSwarmCancel = async (
		held: CyberHeld,
		open: OpenHarness,
		snap: GuiSnapshot,
		op: { id: string; payload: string },
	): Promise<void> => {
		const payload = parsePayload<SwarmCancelPayload>(op.payload);
		const run = pickSwarmRun(runtime, payload.runId || selectedRunId);
		if (!run) {
			await report(held, { doneOpIds: [op.id], notice: makeNotice("没有可取消的蜂群运行", "info") });
			return;
		}
		selectedRunId = run.runId;
		const board = await boardFor(open, run, snap.cyber);
		const targets = [...run.workers.values()].filter(
			(w) =>
				(w.status === "running" || w.status === "starting" || w.status === "queued") &&
				(!payload.workerId || w.workerId === payload.workerId),
		);
		for (const w of targets) {
			if (w.conversationId) {
				try {
					const conv = await open.durable.conversation(
						conversationId(w.conversationId as never) as ConversationIdParam,
						effectContext,
					);
					if (conv) {
						await Promise.race([conv.abort(effectContext), abortableSleep(12_000, effectContext.abortSignal)]);
					}
				} catch {
					// Still mark binding cancelled and release claims locally.
				}
			}
			try {
				await board?.releaseAllForWorker(w.workerId, "gui_cancelled");
			} catch {
				// Claim release best-effort.
			}
			w.status = "cancelled";
			run.queue = run.queue.filter((id) => id !== w.workerId);
		}
		if (!payload.workerId || activeWorkerCount(run) === 0) {
			run.status = "cancelled";
			run.finishedAt = new Date().toISOString();
		}
		await pushSwarmView(held, run.runId, {
			force: true,
			...(board ? { board } : {}),
			extra: {
				doneOpIds: [op.id],
				notice: makeNotice(
					`已取消 ${targets.length} 个 worker${payload.workerId ? `（${payload.workerId}）` : ""}`,
				),
			},
		});
	};

	const handleSwarmDirective = async (
		held: CyberHeld,
		open: OpenHarness,
		snap: GuiSnapshot,
		op: { id: string; payload: string },
	): Promise<void> => {
		const payload = parsePayload<SwarmDirectivePayload>(op.payload);
		const run = pickSwarmRun(runtime, payload.runId || selectedRunId);
		if (!run || !payload.message?.trim()) {
			await report(held, {
				doneOpIds: [op.id],
				notice: makeNotice(!run ? "找不到目标蜂群 run" : "指令内容为空", "error"),
			});
			return;
		}
		selectedRunId = run.runId;
		const board = await boardFor(open, run, snap.cyber);
		if (board) {
			await board.postDirective({
				author: "coordinator",
				message: payload.message,
				...(payload.targetWorker ? { targetWorker: payload.targetWorker } : {}),
				...(payload.priority ? { priority: payload.priority } : {}),
				topic: "directive",
			});
		}
		const targets = [...run.workers.values()].filter(
			(w) =>
				(w.status === "running" || w.status === "starting") &&
				(!payload.targetWorker || w.workerId === payload.targetWorker),
		);
		let pushed = 0;
		for (const w of targets) {
			if (!w.conversationId) continue;
			try {
				await open.submit(
					conversationKey(conversationId(w.conversationId as never) as ConversationIdParam),
					{
						text: `[COORDINATOR DIRECTIVE] ${payload.message}`,
						requestId: randomUUID(),
						author: pluginAuthor,
						whenBusy: "steer",
					},
					effectContext,
				);
				pushed += 1;
			} catch {
				// Per-worker push failure is non-fatal; directive is still on the board.
			}
		}
		await pushSwarmView(held, run.runId, {
			force: true,
			...(board ? { board } : {}),
			extra: {
				doneOpIds: [op.id],
				notice: makeNotice(`指令已写入黑板并推送给 ${pushed} 个运行中的 worker`),
			},
		});
	};

	const handleSwarmProposal = async (
		held: CyberHeld,
		open: OpenHarness,
		snap: GuiSnapshot,
		op: { id: string; payload: string },
	): Promise<void> => {
		const payload = parsePayload<SwarmProposalPayload>(op.payload);
		const run = pickSwarmRun(runtime, payload.runId || selectedRunId);
		if (!run) {
			await report(held, { doneOpIds: [op.id], notice: makeNotice("找不到蜂群运行", "error") });
			return;
		}
		selectedRunId = run.runId;
		const board = await boardFor(open, run, snap.cyber);
		if (!board) {
			await report(held, { doneOpIds: [op.id], notice: makeNotice("黑板尚未就绪", "error") });
			return;
		}
		const decision = payload.decision === "applied" ? "applied" : "rejected";
		await board.updateProposalStatus(Number(payload.seq), decision);
		await board.saveSnapshot();
		await pushSwarmView(held, run.runId, {
			force: true,
			board,
			extra: {
				doneOpIds: [op.id],
				notice: makeNotice(`提案 #${payload.seq} 已标记为 ${decision}`),
			},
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
			if (op.kind === OP.swarmDispatch) {
				await handleSwarmDispatch(held, open, snap, op);
				return;
			}
			if (op.kind === OP.swarmRefresh) {
				const payload = parsePayload<SwarmRefreshPayload>(op.payload);
				if (payload.runId) selectedRunId = payload.runId;
				await refreshDurableWorkers(open);
				await pushSwarmView(held, selectedRunId, { force: true, extra: { doneOpIds: [op.id] } });
				return;
			}
			if (op.kind === OP.swarmCancel) {
				await handleSwarmCancel(held, open, snap, op);
				return;
			}
			if (op.kind === OP.swarmDirective) {
				await handleSwarmDirective(held, open, snap, op);
				return;
			}
			if (op.kind === OP.swarmProposal) {
				await handleSwarmProposal(held, open, snap, op);
				return;
			}
			await report(held, { doneOpIds: [op.id], notice: makeNotice(`未知 GUI 操作类型: ${op.kind}`, "error") });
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
		if (!alive()) return;

		// Periodic live swarm sync & queue pumping (keeps last finished run visible in GUI).
		try {
			const now = Date.now();
			const hasRuns = runtime.runs.size > 0;
			const boardSaysRunning = snap.gui.swarmBoard.status === "running";
			if (hasRuns || boardSaysRunning) {
				const pumped = await pumpGuiQueues(open, snap.cyber);
				if (now - lastLiveSyncAt >= LIVE_SWARM_SYNC_MS) {
					lastLiveSyncAt = now;
					await refreshDurableWorkers(open);
				}
				if (hasRuns) await pushSwarmView(held, selectedRunId || snap.gui.swarmBoard.runId);
				else if (pumped) await pushSwarmView(held, selectedRunId, { force: true });
			}
		} catch {
			// Never let board sync errors stop the op loop.
		}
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
