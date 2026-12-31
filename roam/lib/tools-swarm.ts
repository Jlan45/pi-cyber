import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import type { SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import { Type } from "typebox";
import { formatScopePromptSection } from "../../src/shared/scope-core.ts";
import { buildRoamWorkerPrompt, getRoleMeta, isValidRoleForMode } from "../../src/shared/swarm/role-core.ts";
import type { CyberStateData } from "../contract.ts";
import type { EnvBlackboard } from "./blackboard-env.ts";
import { BOARD_NAMESPACE } from "./blackboard-tools.ts";
import { type CyberHeld, nearestCyber, readCyberState, withCyberEdit } from "./cyber-access.ts";
import type { SwarmRoamRuntime, SwarmRunRecord, SwarmWorkerBinding } from "./swarm-runtime.ts";
import { cyberDirectTool, requireEnv, type ToolApiSurface, textReply } from "./tool-kit.ts";

interface ToolDeps {
	objects: SessionObjects;
	things: readonly CyberHeld[];
}

const BOARD_USAGE = [
	"【黑板协作方式（在 Code Mode 脚本内调用）】",
	`通过命名空间 ${BOARD_NAMESPACE} 调用（如 tools.${BOARD_NAMESPACE}__board_post({ ... })，先用 api("${BOARD_NAMESPACE}") 查看签名）：`,
	"- board_post({ kind: 'fact'|'lead'|'proposal', topic, summary, key?, data?, confidence?, evidence_ref?, next_action?, target_role?, action?, target?, rationale? })",
	"- board_claim({ resource_key, ttl_sec?, note? }) / board_release({ resource_key, outcome? })",
	"- board_query({ topic?, key?, types?, since_seq?, limit? }) / board_delta({ topics? })（增量查看其他 worker 新发现与 Coordinator 指令）",
	"重要中间结论务必写入黑板和证据文件，不要只留在对话里；你的最终文本答复将作为汇报推送给 Coordinator。",
].join("\n");

function activeWorkers(run: SwarmRunRecord): SwarmWorkerBinding[] {
	return [...run.workers.values()].filter((w) => w.status === "starting" || w.status === "running");
}

function parseModelChoice(raw?: string, thinking?: string) {
	if (!raw?.trim()) return undefined;
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined; // ambiguous bare id: inherit session model safely
	const thinkingValue =
		thinking === "off" ||
		thinking === "minimal" ||
		thinking === "low" ||
		thinking === "medium" ||
		thinking === "high" ||
		thinking === "xhigh"
			? thinking
			: "medium";
	return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1), thinking: thinkingValue };
}

function workerAllowlist(binding: SwarmWorkerBinding, runtime: SwarmRoamRuntime): string[] {
	const boardNs = BOARD_NAMESPACE;
	const mcpNs = [...new Set(runtime.pool.listNamespaceTools().map((t) => t.namespace))];
	if (binding.mode === "pentest") {
		return [
			"bash",
			"read",
			"write",
			"edit",
			"pentest_check_scope",
			"pentest_record_assets",
			"pentest_record_coverage",
			"pentest_record_finding",
			"codemode",
			boardNs,
		];
	}
	// Reverse workers: static bash commands (guarded by beforeTool hook), read and board + read-only MCP namespaces.
	return ["bash", "read", "write", "codemode", boardNs, ...mcpNs];
}

async function pumpQueue(
	api: ToolApiSurface,
	runtime: SwarmRoamRuntime,
	run: SwarmRunRecord,
	state: CyberStateData,
	context: Context,
): Promise<void> {
	while (run.status === "running" && activeWorkers(run).length < run.maxConcurrency && run.queue.length > 0) {
		const nextId = run.queue.shift()!;
		const binding = run.workers.get(nextId);
		if (!binding || binding.status !== "queued") continue;
		binding.status = "starting";
		const meta = getRoleMeta(run.mode, binding.role as never);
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
			instructions: `${meta.instructions}\n任务说明：${binding.prompt}`,
			workspaceDir: run.workspaceDir,
			...(scopeText ? { scopeText } : {}),
			...(binding.subScope ? { subScope: binding.subScope } : {}),
			...(binding.targetName ? { targetName: binding.targetName } : {}),
			...(binding.focusArea ? { focusArea: binding.focusArea } : {}),
			boardHint: BOARD_USAGE,
		});
		const taskText = [`[SWARM RUN ${run.runId}] 总目标: ${run.goal}`, systemPrompt, "", BOARD_USAGE].join("\n\n");
		const model = parseModelChoice(binding.model, binding.thinkingLevel);
		const spawnArgs: Record<string, unknown> = {
			name: binding.agentName,
			task: taskText,
			context: "fresh",
			tools: workerAllowlist(binding, runtime),
		};
		if (model) spawnArgs.model = model;

		const res = (await withTimeout(
			api.executeTool("pi__subagents__tools__spawn", spawnArgs, context, {
				key: `spawn-${run.runId}-${binding.workerId}`,
				progress: false,
			}),
			20_000,
			`子代理 spawn 超过 20s 未完成（${binding.workerId}）`,
		).catch((err: unknown) => ({
			isError: true,
			output: [{ text: err instanceof Error ? err.message : String(err) }],
		}))) as {
			isError?: boolean;
			structuredOutput?: { name?: string; conversation?: string } | unknown;
			output?: Array<{ text?: string }>;
		};
		const so = res.structuredOutput as { conversation?: unknown; name?: unknown; note?: unknown } | undefined;
		const convId = typeof so?.conversation === "string" ? so.conversation : undefined;
		if (res.isError || !convId) {
			binding.status = "failed";
			binding.lastReport = `启动子代理失败: ${res.output?.map((o) => o.text ?? "").join(" ") || "subagents spawn refused（请确认会话已开启 Subagents 工具）"}`;
			continue;
		}
		if (so?.note) binding.lastReport = String(so.note);
		binding.agentName = typeof so?.name === "string" ? so.name : binding.agentName;
		binding.status = "running";
		runtime.registerConversation(convId, binding);
	}
}

async function refreshStates(api: ToolApiSurface, run: SwarmRunRecord, context: Context): Promise<void> {
	for (const w of run.workers.values()) {
		if (w.status !== "running" && w.status !== "starting") continue;
		try {
			const res = (await api.executeTool("pi__subagents__tools__answer", { name: w.agentName }, context, {
				key: `ans-${run.runId}-${w.workerId}-${Date.now()}`,
				progress: false,
			})) as { isError?: boolean; structuredOutput?: { state?: string; text?: string } };
			const so = res.structuredOutput;
			if (!so || res.isError) continue;
			if (so.state === "idle") {
				w.status = "completed";
				w.lastReport = so.text?.trim() || "(worker 已完成，未返回文本摘要)";
			} else if (so.state === "failed") {
				w.status = "failed";
				w.lastReport = so.text?.trim() || "(worker 失败)";
			} else if (so.state === "stopped") {
				w.status = "cancelled";
				w.lastReport = so.text?.trim() || "(worker 已停止)";
			} else {
				w.status = "running";
				if (so.text?.trim()) w.lastReport = `进行中: ${so.text.trim().slice(0, 200)}`;
			}
		} catch {
			// Keep last known state on transient read errors.
		}
	}
}

function formatRunStatus(run: SwarmRunRecord, board: EnvBlackboard): string {
	const snap = board.getSnapshot();
	const lines = [
		`Swarm Run: ${run.runId}`,
		`- 模式: ${run.mode} | 状态: ${run.status} | 总目标: ${run.goal}`,
		`- Worker: 共 ${run.workers.size}，排队 ${run.queue.length}，活跃 ${activeWorkers(run).length}`,
		`- 黑板: facts=${snap.facts.length} conflicts=${snap.conflicts.length} leads=${snap.leads.length} proposals=${snap.proposals.length} directives=${snap.directives.length}`,
		"",
		...(run.workers.size
			? [...run.workers.values()].map(
					(w) =>
						`- ${w.workerId} [${w.role}] ${w.status}: ${w.title}${w.lastReport ? `\n  最新: ${w.lastReport.slice(0, 300)}` : ""}`,
				)
			: ["- (无 worker)"]),
	];
	if (snap.conflicts.length > 0) {
		lines.push(
			"",
			"冲突事实键:",
			...snap.conflicts.slice(0, 10).map((c) => `- ${c.key} (事件 ${c.seqs.join(", ")})`),
		);
	}
	return lines.join("\n");
}

function boardSummaryText(board: EnvBlackboard, limit = 40): string {
	const snap = board.getSnapshot();
	const lines = [
		`黑板快照 (seq=${board.index.currentSeq}): facts=${snap.facts.length}, conflicts=${snap.conflicts.length}, leads=${snap.leads.length}, proposals=${snap.proposals.length}`,
	];
	if (snap.facts.length) {
		lines.push("", "## 事实 (facts)");
		for (const f of snap.facts.slice(-limit))
			lines.push(
				`- #${f.seq} ${f.key}: ${f.summary}${f.conflict ? ` [冲突! 确认x${f.confirmations}]` : f.confirmations > 1 ? ` [确认x${f.confirmations}]` : ""}`,
			);
	}
	if (snap.leads.length) {
		lines.push("", "## 线索 (leads)");
		for (const l of snap.leads.slice(-20))
			lines.push(`- #${l.seq} [${l.priority}] ${l.targetRole ?? "all"}: ${l.summary} -> ${l.nextAction}`);
	}
	if (snap.proposals.length) {
		lines.push("", "## 待审核提案 (proposals — Coordinator 审核后可落地)");
		for (const p of snap.proposals.slice(-20))
			lines.push(`- #${p.seq} [${p.status}] ${p.action} ${p.target}: ${p.rationale}`);
	}
	return lines.join("\n");
}

async function pickRun(runtime: SwarmRoamRuntime, runId?: string): Promise<SwarmRunRecord | undefined> {
	if (runId?.trim()) return runtime.runs.get(runId.trim());
	const all = [...runtime.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
	return all.find((r) => r.status === "running") ?? all[0];
}

async function boardForRun(runtime: SwarmRoamRuntime, run: SwarmRunRecord, api: ToolApiSurface, context: Context) {
	return runtime.board(requireEnv(api), run.workspaceDir, run.runId, context);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

async function reportHud(
	thing: CyberHeld["thing"] | undefined,
	runId: string,
	status: CyberStateData["swarmStatus"],
	summary: string,
	context: Context,
): Promise<void> {
	if (!thing) return;
	try {
		await withCyberEdit(thing, context, (ref, ctx) => ref.reportSwarm({ runId, status, summary }, ctx));
	} catch {
		// Best-effort HUD mirror: swarm runs still succeed if the Cyber thing was removed mid-run.
	}
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}

export function makeSwarmCoordinatorTools(runtime: SwarmRoamRuntime, deps: ToolDeps) {
	const stateFor = async (context: Context) => {
		const held = nearestCyber(deps.things);
		if (!held) throw new Error("请先通过 cyber_enter 进入渗透或逆向工作区，再使用 Swarm 蜂群工具。");
		return readCyberState(held.thing, context);
	};

	const dispatchTool = cyberDirectTool({
		name: "swarm_dispatch",
		description:
			"在当前 Cyber 工作区（pentest 或 reverse）派发一组专业分工的 Swarm worker（基于 Pi Roam 原生 Subagents 并发执行），通过共享黑板（fact/claim/lead/proposal）协同并汇总报告。默认异步派发立即返回 runId，完成后子代理会自动汇报唤醒 Coordinator。",
		scope: "main",
		parameters: Type.Object({
			goal: Type.String({ description: "本次蜂群协同的总目标描述" }),
			tasks: Type.Array(
				Type.Object({
					id: Type.Optional(Type.String({ description: "可选自定义 worker ID，默认按角色自动编号" })),
					role: Type.String({
						description:
							"pentest: recon-network | recon-web | surface-analyst | vuln-verifier | evidence-auditor；reverse: triage-scout | layer-analyst | subsystem-analyst | algo-verifier",
					}),
					title: Type.String({ description: "简短子任务标题" }),
					prompt: Type.String({ description: "给该 worker 的清晰任务说明与完成标准" }),
					sub_scope: Type.Optional(
						Type.Array(Type.String(), {
							description: "pentest 可选：限定该 worker 的子范围（须在 scope.json 内）",
						}),
					),
					target_name: Type.Optional(Type.String({ description: "reverse 可选：重点分析的已登记样本名" })),
					focus_area: Type.Optional(Type.String({ description: "reverse 可选：指定负责的函数地址、类或子系统" })),
					subscribed_topics: Type.Optional(Type.Array(Type.String(), { description: "黑板增量订阅主题列表" })),
					max_turns: Type.Optional(Type.Number({ description: "参考最大回合数（提示用途）" })),
					timeout_sec: Type.Optional(Type.Number({ description: "超时秒数参考" })),
					model: Type.Optional(
						Type.String({ description: "可选覆盖模型（建议 provider/model 格式；省略则继承主会话模型）" }),
					),
					thinking_level: Type.Optional(
						Type.Union([
							Type.Literal("off"),
							Type.Literal("minimal"),
							Type.Literal("low"),
							Type.Literal("medium"),
							Type.Literal("high"),
							Type.Literal("xhigh"),
						]),
					),
				}),
				{ minItems: 1, maxItems: 12 },
			),
			max_concurrency: Type.Optional(
				Type.Number({ description: "同时运行的 worker 上限（1-5，默认 3；pentest quiet 档自动为 1）" }),
			),
			default_model: Type.Optional(Type.String({ description: "整批 worker 默认模型（provider/model）" })),
			default_thinking_level: Type.Optional(
				Type.Union([
					Type.Literal("off"),
					Type.Literal("minimal"),
					Type.Literal("low"),
					Type.Literal("medium"),
					Type.Literal("high"),
					Type.Literal("xhigh"),
				]),
			),
			wait: Type.Optional(Type.Boolean({ description: "是否同步等待本批蜂群完成再返回（默认 false 异步派发）" })),
		}),
		run: async (params, api, context: Context) => {
			const env = requireEnv(api);
			const state = await stateFor(context);
			const mode = state.mode;
			if (mode !== "pentest" && mode !== "reverse") throw new Error("Swarm 蜂群只在 pentest 或 reverse 模式可用。");
			const scope = {
				engagement: state.engagementName,
				authorization: state.authorization,
				in_scope: state.inScope,
				out_of_scope: state.outOfScope,
				notes: state.scopeNotes,
				noise_profile: state.noiseProfile,
			};
			if (mode === "pentest" && state.inScope.length === 0) {
				return textReply(
					"渗透蜂群拒绝启动：当前 scope.json 的 in_scope 为空。请先通过 pentest_set_scope 明确授权范围。",
					undefined,
					true,
				);
			}
			for (const t of params.tasks) {
				if (!isValidRoleForMode(mode, t.role)) {
					return textReply(`角色 "${t.role}" 不属于 ${mode} 模式`, undefined, true);
				}
			}
			const noise = scope.noise_profile ?? state.noiseProfile;
			const maxConcurrency =
				noise === "quiet" && mode === "pentest"
					? 1
					: Math.min(5, Math.max(1, Math.round(params.max_concurrency ?? 3)));
			const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
			const runId = `swarm-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
			const run: SwarmRunRecord = {
				runId,
				goal: params.goal,
				mode,
				workspaceDir: state.workspaceDir || env.cwd,
				status: "running",
				maxConcurrency,
				workers: new Map(),
				queue: [],
				startedAt: new Date().toISOString(),
			};
			runtime.lastWorkspaceDir = run.workspaceDir;
			runtime.lastRunId = runId;
			runtime.runs.set(runId, run);
			const board = await runtime.board(env, run.workspaceDir, runId, context);
			await board.postDirective({
				author: "coordinator",
				message: `本次蜂群总目标: ${params.goal}`,
				topic: "goal",
				priority: "high",
			});

			const roleCounts = new Map<string, number>();
			const tag = runId.slice(-4);
			for (const t of params.tasks) {
				const n = (roleCounts.get(t.role) ?? 0) + 1;
				roleCounts.set(t.role, n);
				const cleanId = (t.id?.trim() || `${t.role}-${n}`).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40);
				const workerId = `${cleanId}`;
				const agentName = `cyber-${tag}-${cleanId}`
					.toLowerCase()
					.replace(/[^a-z0-9_-]/g, "-")
					.slice(0, 60);
				const binding: SwarmWorkerBinding = {
					workerId,
					agentName,
					role: t.role,
					mode,
					runId,
					subscribedTopics: t.subscribed_topics ?? [...getRoleMeta(mode, t.role as never).defaultTopics],
					title: t.title,
					prompt: t.prompt,
					timeoutSec: t.timeout_sec ?? 180,
					...(t.sub_scope ? { subScope: t.sub_scope } : {}),
					...(t.target_name ? { targetName: t.target_name } : {}),
					...(t.focus_area ? { focusArea: t.focus_area } : {}),
					...(t.max_turns ? { maxTurns: t.max_turns } : {}),
					...(t.model || params.default_model ? { model: t.model ?? params.default_model } : {}),
					...(t.thinking_level || params.default_thinking_level
						? { thinkingLevel: t.thinking_level ?? params.default_thinking_level }
						: {}),
					status: "queued",
					lastReport: "",
				};
				run.workers.set(workerId, binding);
				run.queue.push(workerId);
			}

			await pumpQueue(api, runtime, run, state, context);
			await refreshStates(api, run, context);
			await runtime.persistRun(env, run, context);
			await reportHud(nearestCyber(deps.things)?.thing, runId, "running", formatRunStatus(run, board), context);

			if (params.wait) {
				return waitOnRun(runtime, run, api, { timeout_sec: 180 }, board, context);
			}
			return textReply(
				`${formatRunStatus(run, board)}\n\n已异步派发。worker 完成后会以子代理消息形式汇报给你；也可用 swarm_status 查看进度、swarm_directive 下发指令、swarm_wait 同步等待汇总。`,
				{ runId, status: run.status } as JsonValue,
			);
		},
	});

	async function waitOnRun(
		runtime: SwarmRoamRuntime,
		run: SwarmRunRecord,
		api: ToolApiSurface,
		opts: { timeout_sec?: number },
		board: EnvBlackboard,
		context: Context,
	) {
		const timeoutMs = Math.min(300, Math.max(1, opts.timeout_sec ?? 180)) * 1000;
		const deadline = Date.now() + timeoutMs;
		const env = requireEnv(api);
		const state = await stateFor(context);
		while (Date.now() < deadline) {
			context.abortSignal?.throwIfAborted();
			await refreshStates(api, run, context);
			await pumpQueue(api, runtime, run, state, context);
			if (run.queue.length === 0 && activeWorkers(run).length === 0) {
				run.status = [...run.workers.values()].some((w) => w.status === "completed") ? "completed" : "failed";
				run.finishedAt = new Date().toISOString();
				await board.postDirective({
					author: "coordinator",
					message: `蜂群运行结束 (${run.status})。`,
					topic: "status",
				});
				await runtime.persistRun(env, run, context);
				const held = nearestCyber(deps.things);
				await reportHud(
					held?.thing,
					run.runId,
					run.status === "completed" ? "completed" : "failed",
					formatRunStatus(run, board),
					context,
				);
				const workerReports = [...run.workers.values()]
					.map((w) => `### ${w.workerId} (${w.role}) [${w.status}]\n${w.lastReport}`)
					.join("\n\n");
				return textReply(
					`蜂群 ${run.runId} 已结束 (${run.status})。\n\n${workerReports}\n\n${boardSummaryText(board, 25)}`,
					{ runId: run.runId, status: run.status } as JsonValue,
				);
			}
			await delay(2500, context.abortSignal);
		}
		return textReply(
			`${formatRunStatus(run, board)}\n\n等待超时（后台 worker 继续运行，完成后会自动汇报；可再次调用 swarm_wait 或 swarm_status）。`,
			{ runId: run.runId, timedOut: true } as JsonValue,
		);
	}

	const statusTool = cyberDirectTool({
		name: "swarm_status",
		description: "查看当前或指定蜂群 runId 的 worker 运行进度、黑板统计与冲突，并推进排队中的 worker 调度。",
		scope: "main",
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "不传则返回当前工作区最近一次运行" })),
		}),
		run: async (params, api, context: Context) => {
			await stateFor(context);
			const run = await pickRun(runtime, params.run_id);
			if (!run) return textReply("当前工作区还没有运行中的蜂群任务。", { runs: 0 });
			const board = await boardForRun(runtime, run, api, context);
			await refreshStates(api, run, context);
			const state = await stateFor(context);
			await pumpQueue(api, runtime, run, state, context);
			if (
				run.status === "running" &&
				run.queue.length === 0 &&
				activeWorkers(run).length === 0 &&
				run.workers.size > 0
			) {
				run.status = [...run.workers.values()].some((w) => w.status === "completed") ? "completed" : "failed";
				run.finishedAt = new Date().toISOString();
			}
			await runtime.persistRun(requireEnv(api), run, context);
			const held = nearestCyber(deps.things);
			await reportHud(
				held?.thing,
				run.runId,
				run.status === "running" ? "running" : run.status === "completed" ? "completed" : "failed",
				formatRunStatus(run, board),
				context,
			);
			return textReply(formatRunStatus(run, board), { runId: run.runId, status: run.status } as JsonValue);
		},
	});

	const blackboardTool = cyberDirectTool({
		name: "swarm_blackboard",
		description: "读取蜂群黑板的快照、冲突、线索、待审提案或按 topic/type/since_seq 过滤的事件列表。",
		scope: "main",
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "不传则取最近一次运行" })),
			types: Type.Optional(
				Type.Array(
					Type.Union([
						Type.Literal("fact"),
						Type.Literal("claim"),
						Type.Literal("release"),
						Type.Literal("lead"),
						Type.Literal("proposal"),
						Type.Literal("directive"),
					]),
				),
			),
			topic: Type.Optional(Type.String()),
			key: Type.Optional(Type.String()),
			since_seq: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
		}),
		run: async (params, api, context: Context) => {
			await stateFor(context);
			const run = await pickRun(runtime, params.run_id);
			if (!run) return textReply("当前还没有黑板记录（尚未派发过蜂群）。", undefined, true);
			const board = await boardForRun(runtime, run, api, context);
			if (params.types || params.topic || params.key || params.since_seq !== undefined) {
				const r = board.query({
					...(params.types ? { types: params.types } : {}),
					...(params.topic ? { topic: params.topic } : {}),
					...(params.key ? { key: params.key } : {}),
					...(params.since_seq !== undefined ? { sinceSeq: params.since_seq } : {}),
					...(params.limit ? { limit: params.limit } : {}),
				});
				const eventsText = r.events
					.map((e) => {
						const x = e as unknown as Record<string, unknown>;
						return `#${e.seq} [${e.type}] ${e.author} topic=${e.topic}: ${x.summary ?? x.message ?? x.action ?? x.resourceKey ?? ""}`;
					})
					.join("\n");
				return textReply(
					`匹配事件 ${r.events.length} 条：\n${eventsText || "(无匹配)"}\n\n${boardSummaryText(board, 15)}`,
					JSON.parse(JSON.stringify(r.events)) as JsonValue,
				);
			}
			return textReply(boardSummaryText(board, 60), { runId: run.runId } as JsonValue);
		},
	});

	const directiveTool = cyberDirectTool({
		name: "swarm_directive",
		description: "向正在运行的蜂群下发 Coordinator 指导指令（同时写入黑板并实时推送给目标 worker）。",
		scope: "main",
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "目标 runId，默认最近一次运行" })),
			message: Type.String({ description: "指导指令内容" }),
			target_worker: Type.Optional(Type.String({ description: "可选目标 workerId，不传则全员广播" })),
			priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("normal")])),
			topic: Type.Optional(Type.String()),
		}),
		run: async (params, api, context: Context) => {
			await stateFor(context);
			const run = await pickRun(runtime, params.run_id);
			if (!run) return textReply("找不到目标蜂群 run。", undefined, true);
			const board = await boardForRun(runtime, run, api, context);
			await board.postDirective({
				author: "coordinator",
				message: params.message,
				...(params.target_worker ? { targetWorker: params.target_worker } : {}),
				...(params.priority ? { priority: params.priority } : {}),
				topic: params.topic ?? "directive",
			});
			const targets = [...run.workers.values()].filter(
				(w) => w.status === "running" && (!params.target_worker || w.workerId === params.target_worker),
			);
			let pushed = 0;
			for (const w of targets) {
				const r = (await api.executeTool(
					"pi__subagents__tools__send",
					{ to: w.agentName, message: `[COORDINATOR DIRECTIVE] ${params.message}` },
					context,
					{ key: `dir-${run.runId}-${w.workerId}-${Date.now()}` },
				)) as { isError?: boolean };
				if (!r.isError) pushed += 1;
			}
			return textReply(
				`指令已写入黑板并实时推送给 ${pushed} 个运行中的 worker${params.target_worker ? `（目标 ${params.target_worker}）` : "（广播）"}。`,
				{ runId: run.runId, pushed },
			);
		},
	});

	const waitTool = cyberDirectTool({
		name: "swarm_wait",
		description:
			"仅在确需同步等待后台蜂群完成才能继续下一步时调用，返回完整黑板汇总与各 worker 汇报；超时不会中止后台蜂群。",
		scope: "main",
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "可选目标 runId，默认最近一次运行" })),
			timeout_sec: Type.Optional(Type.Number({ description: "等待超时秒数（1-300，默认 180）" })),
		}),
		run: async (params, api, context: Context) => {
			await stateFor(context);
			const run = await pickRun(runtime, params.run_id);
			if (!run) return textReply("当前没有可等待的蜂群运行。", undefined, true);
			const board = await boardForRun(runtime, run, api, context);
			return waitOnRun(runtime, run, api, params, board, context);
		},
	});

	const cancelTool = cyberDirectTool({
		name: "swarm_cancel",
		description: "中止运行中的蜂群（整批取消或仅取消指定 worker_id），并释放其黑板资源锁。",
		scope: "main",
		parameters: Type.Object({
			run_id: Type.Optional(Type.String({ description: "目标 runId，默认当前活跃蜂群" })),
			worker_id: Type.Optional(Type.String({ description: "可选仅取消指定 workerId" })),
		}),
		run: async (params, api, context: Context) => {
			await stateFor(context);
			const run = await pickRun(runtime, params.run_id);
			if (!run) return textReply("没有正在运行的蜂群可取消。");
			const board = await boardForRun(runtime, run, api, context);
			const targets = [...run.workers.values()].filter(
				(w) =>
					(w.status === "running" || w.status === "starting" || w.status === "queued") &&
					(!params.worker_id || w.workerId === params.worker_id),
			);
			const cancelled: string[] = [];
			for (const w of targets) {
				await api
					.executeTool("pi__subagents__tools__stop", { name: w.agentName }, context, {
						key: `stop-${run.runId}-${w.workerId}-${Date.now()}`,
					})
					.catch(() => undefined);
				await board.releaseAllForWorker(w.workerId, "worker_cancelled");
				w.status = "cancelled";
				w.lastReport = "已由 Coordinator 取消";
				run.queue = run.queue.filter((id) => id !== w.workerId);
				cancelled.push(w.workerId);
			}
			if (!params.worker_id || activeWorkers(run).length === 0) {
				run.status = "cancelled";
				run.finishedAt = new Date().toISOString();
			}
			await runtime.persistRun(requireEnv(api), run, context);
			const held = nearestCyber(deps.things);
			await reportHud(
				held?.thing,
				run.runId,
				run.status === "cancelled" ? "cancelled" : "running",
				formatRunStatus(run, board),
				context,
			);
			return textReply(`已取消 ${cancelled.length} 个 worker：${cancelled.join(", ") || "(无运行中的目标)"}。`);
		},
	});

	return [dispatchTool, statusTool, blackboardTool, directiveTool, waitTool, cancelTool];
}
