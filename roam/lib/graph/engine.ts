// ARTEX-style multi-agent graph engine: 1 planner loop + N worker slot loops per run.
// Pure TypeScript with no host/Chord imports: queue state lives in GraphBackend, only loop handles,
// active-intent markers, wake signals and trigger sets live in memory.

import type { CreateRunInput, GraphBackend, SessionExecutor, SessionTurnResult } from "./backend.ts";
import { buildPlannerInstructions, buildWorkerInstructions, buildWrapUpPrompt, formatScopeForPrompt } from "./rules.ts";
import type { AddIntentsResult, NodeRow, RunRow, TodoStatus } from "./types.ts";

export interface CyberEngineOptions {
	backend: GraphBackend;
	exec: SessionExecutor;
	debounceMs?: number;
	reconcileMs?: number;
	leaseGraceMs?: number;
	retryBackoffMs?: number;
	wrapUpTurns?: number;
	/** How long to keep re-issuing a stop the executor has not confirmed (default 3000). */
	stopGraceMs?: number;
	/** Interval between stop re-issues while unconfirmed (default 200). */
	stopRetryMs?: number;
	logger?: (line: string) => void;
	sessionFilter?: string;
}

type IntentAction = {
	outcomeState: "done" | "exhausted" | "blocked" | "stopped" | "open";
	lastText: string;
	reason?: string;
};

const TERMINAL_RUN_STATUSES = new Set(["done", "failed", "timeout", "stopped"]);
const MAX_JS_TIME = 8.64e15;
const NO_MODEL_NOTE = "会话未选择模型（no_model）：Planner/Worker 无法调用模型，请先给会话/任务选择模型后再启动蜂群";

/**
 * The worker host answers {stopped:false} both when the abort could not be delivered and when no turn is live
 * any more, so the engine cannot tell a missed stop from a finished one; executors on the older void contract are
 * taken as confirmed.
 */
function stopConfirmed(answer: unknown): boolean {
	if (!answer || typeof answer !== "object") return true;
	return (answer as { stopped?: unknown }).stopped !== false;
}

/** The worker host only steers a live turn and answers {ok:false} otherwise; void answers mean delivered. */
function steerDelivered(answer: unknown): boolean {
	if (!answer || typeof answer !== "object") return true;
	return (answer as { ok?: unknown }).ok !== false;
}

/** One reason to run or halt a worker turn, as decided by `executionGate`. */
type ExecutionGate =
	| { kind: "gone" }
	| { kind: "halt"; action: IntentAction }
	| { kind: "proceed"; run: RunRow; node: NodeRow; parents: NodeRow[] };

export class CyberGraphEngine {
	readonly backend: GraphBackend;
	private readonly exec: SessionExecutor;
	private readonly debounceMs: number;
	private readonly reconcileMs: number;
	private readonly leaseGraceMs: number;
	private readonly retryBackoffMs: number;
	private readonly wrapUpTurns: number;
	private readonly stopGraceMs: number;
	private readonly stopRetryMs: number;
	private readonly logger: ((line: string) => void) | undefined;
	private readonly sessionFilter: string | undefined;

	private readonly abort = new AbortController();
	private readonly plannerLoops = new Map<string, Promise<void>>();
	private readonly workerLoops = new Map<string, Map<number, Promise<void>>>();
	private readonly loopPromises = new Set<Promise<void>>();
	private readonly activeIntents = new Map<string, { runId: string; conversation: string; session: string }>();
	private readonly triggers = new Map<string, Set<string>>();
	private readonly runSignals = new Map<string, Set<() => void>>();
	private readonly notifyVersions = new Map<string, number>();
	private readonly extraTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly leaseTimers = new Set<ReturnType<typeof setInterval>>();
	private reconcileTimer: ReturnType<typeof setInterval> | null = null;
	private reconciling = false;
	private startPromise: Promise<void> | null = null;
	private disposed = false;

	constructor(options: CyberEngineOptions) {
		this.backend = options.backend;
		this.exec = options.exec;
		this.debounceMs = options.debounceMs ?? 1200;
		this.reconcileMs = options.reconcileMs ?? 2000;
		this.leaseGraceMs = options.leaseGraceMs ?? 30000;
		this.retryBackoffMs = options.retryBackoffMs ?? 3000;
		this.wrapUpTurns = options.wrapUpTurns ?? 8;
		this.stopGraceMs = options.stopGraceMs ?? 3000;
		this.stopRetryMs = options.stopRetryMs ?? 200;
		this.logger = options.logger;
		this.sessionFilter = options.sessionFilter;
	}

	private log(line: string): void {
		try {
			this.logger?.(line);
		} catch {
			// logger failures must never break engine loops
		}
	}

	async start(): Promise<void> {
		if (this.startPromise) return this.startPromise;
		this.startPromise = this.doStart();
		return this.startPromise;
	}

	private async doStart(): Promise<void> {
		const active = await this.backend.listActiveRuns();
		for (const run of active) {
			if (this.sessionFilter && run.session !== this.sessionFilter) continue;
			if (run.status !== "running" || this.disposed) continue;
			// Startup orphan recovery: now = 8.64e15 (max JS Date) expires every persisted lease immediately,
			// and maxAttempts = MAX_SAFE_INTEGER guarantees recovery returns intents to open rather than blocking them.
			await this.backend.recoverExpiredLeases({
				runId: run.id,
				now: MAX_JS_TIME,
				maxAttempts: Number.MAX_SAFE_INTEGER,
			});
			await this.ensureLoops(run.id);
			this.notifyRun(run.id);
		}
		if (!this.disposed && !this.reconcileTimer) {
			this.reconcileTimer = setInterval(() => {
				void this.reconcileTick().catch((err: unknown) => this.log(`reconcile error: ${String(err)}`));
			}, this.reconcileMs);
		}
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.abort.abort();
		if (this.reconcileTimer) {
			clearInterval(this.reconcileTimer);
			this.reconcileTimer = null;
		}
		for (const timer of this.extraTimers) clearTimeout(timer);
		this.extraTimers.clear();
		for (const timer of this.leaseTimers) clearInterval(timer);
		this.leaseTimers.clear();
		for (const set of this.runSignals.values()) set.clear();
		this.runSignals.clear();

		const activeConvs = [...this.activeIntents.values()];
		const stopActive = Promise.allSettled(
			activeConvs.map((a) =>
				this.exec.stopConversation({ session: a.session, conversation: a.conversation }).catch(() => {}),
			),
		);
		const pending = [...this.loopPromises, stopActive];
		if (pending.length === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 1500);
		});
		try {
			await Promise.race([Promise.allSettled(pending).then(() => undefined), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private signal(): AbortSignal {
		return this.abort.signal;
	}

	private sleep(ms: number): Promise<void> {
		if (this.abort.signal.aborted || ms <= 0) return Promise.resolve();
		const signal = this.abort.signal;
		return new Promise((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				resolve();
			};
			const onAbort = () => finish();
			const timer = setTimeout(finish, ms);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	/**
	 * Abort the live turn of `conversation` and keep re-issuing the stop every `stopRetryMs` until the executor
	 * confirms it, the worker loop owning `nodeId` has returned (so its turn ended) or `stopGraceMs` elapses.
	 * Resolves to whether the stop was confirmed; never throws.
	 */
	private async stopConversationAndWait(input: {
		session: string;
		conversation: string;
		runId?: string;
		nodeId?: string;
	}): Promise<boolean> {
		const deadline = Date.now() + this.stopGraceMs;
		for (;;) {
			let confirmed = true;
			try {
				const answer: unknown = await this.exec.stopConversation({
					session: input.session,
					conversation: input.conversation,
				});
				confirmed = stopConfirmed(answer);
			} catch (err) {
				confirmed = false;
				this.log(`stopConversation ${input.conversation}: ${String(err)}`);
			}
			if (confirmed) return true;
			if (this.disposed || this.abort.signal.aborted) return false;
			// A worker loop removes its intent from activeIntents once runOneIntent returns, i.e. its turn has ended.
			if (input.nodeId && !this.activeIntents.has(input.nodeId)) return true;
			if (Date.now() >= deadline) return false;
			await this.sleep(this.stopRetryMs);
		}
	}

	/**
	 * Stop one intent of a running/stopped run: mark it cancelled, wait for its live turn to be aborted, then
	 * settle it. settleIntent only mutates state === "running" nodes, so an intent the store already moved to a
	 * terminal state (open/paused ones) or one the worker loop settled itself is left untouched.
	 */
	private async abortAndSettleIntent(
		run: RunRow,
		node: NodeRow,
		messages: { control: string; reason: string },
	): Promise<void> {
		const res = await this.backend.intentControl({
			runId: run.id,
			nodeId: node.id,
			action: "stop",
			message: messages.control,
		});
		const conversation = res.conversation || node.conversation;
		if (res.needAbort && conversation) {
			await this.stopConversationAndWait({
				session: run.session,
				conversation,
				runId: run.id,
				nodeId: node.id,
			});
		}
		if (this.disposed) return;
		const settled = await this.backend.settleIntent({
			runId: run.id,
			nodeId: node.id,
			owner: "",
			outcomeState: "stopped",
			reason: messages.reason,
		});
		if (settled.changed) this.addTriggers(run.id, [node.id]);
	}

	private notifyVersion(runId: string): number {
		return this.notifyVersions.get(runId) ?? 0;
	}

	private notifyRun(runId: string): void {
		this.notifyVersions.set(runId, this.notifyVersion(runId) + 1);
		const listeners = this.runSignals.get(runId);
		if (!listeners || listeners.size === 0) return;
		for (const wake of [...listeners]) {
			try {
				wake();
			} catch (err) {
				this.log(`wake listener error: ${String(err)}`);
			}
		}
	}

	private waitForWake(runId: string, ms: number): Promise<"notify" | "timeout" | "abort"> {
		const signal = this.abort.signal;
		if (signal.aborted) return Promise.resolve("abort");
		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (reason: "notify" | "timeout" | "abort") => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				const set = this.runSignals.get(runId);
				if (set) {
					set.delete(wake);
					if (set.size === 0) this.runSignals.delete(runId);
				}
				resolve(reason);
			};
			const onAbort = () => finish("abort");
			const wake = () => finish("notify");
			let set = this.runSignals.get(runId);
			if (!set) {
				set = new Set();
				this.runSignals.set(runId, set);
			}
			set.add(wake);
			signal.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => finish("timeout"), Math.max(0, ms));
			if (signal.aborted) finish("abort");
		});
	}

	private addTriggers(runId: string, ids: readonly string[]): void {
		if (ids.length === 0) return;
		let set = this.triggers.get(runId);
		if (!set) {
			set = new Set();
			this.triggers.set(runId, set);
		}
		for (const id of ids) set.add(id);
	}

	private drainTriggers(runId: string): string[] {
		const set = this.triggers.get(runId);
		if (!set || set.size === 0) return [];
		const out = [...set];
		set.clear();
		return out;
	}

	private trackLoop(key: string, factory: () => Promise<void>, onDone: (self: Promise<void>) => void): Promise<void> {
		let self: Promise<void>;
		const run = (async () => {
			try {
				await factory();
			} catch (err) {
				this.log(`loop ${key} exited with error: ${String(err)}`);
			}
		})();
		self = run.finally(() => {
			this.loopPromises.delete(self);
			onDone(self);
		});
		this.loopPromises.add(self);
		return self;
	}

	private async ensureLoops(runId: string): Promise<void> {
		if (this.disposed || this.abort.signal.aborted) return;
		const run = await this.backend.getRun({ runId });
		if (!run || run.status !== "running" || this.disposed) return;

		if (!this.plannerLoops.has(runId)) {
			const promise = this.trackLoop(
				`planner:${runId}`,
				() => this.plannerLoop(runId),
				(p) => {
					if (this.plannerLoops.get(runId) === p) this.plannerLoops.delete(runId);
				},
			);
			this.plannerLoops.set(runId, promise);
		}

		let slots = this.workerLoops.get(runId);
		if (!slots) {
			slots = new Map();
			this.workerLoops.set(runId, slots);
		}
		const maxWorkers = Math.max(0, Math.floor(run.maxWorkers));
		for (let index = 1; index <= maxWorkers; index++) {
			if (slots.has(index)) continue;
			const slotIndex = index;
			const promise = this.trackLoop(
				`work#${slotIndex}:${runId}`,
				() => this.workerLoop(runId, slotIndex),
				(p) => {
					const current = this.workerLoops.get(runId);
					if (current?.get(slotIndex) === p) {
						current.delete(slotIndex);
						if (current.size === 0) this.workerLoops.delete(runId);
					}
				},
			);
			slots.set(slotIndex, promise);
		}
	}

	async startRun(input: CreateRunInput & { runId?: string }): Promise<{
		runId: string;
		originFactId: string;
		goalIds: string[];
		seedIntentIds: string[];
	}> {
		const runId = input.runId ?? crypto.randomUUID();
		const { runId: _ignored, ...rest } = input;
		const res = await this.backend.createRun({ ...rest, id: runId });
		const run = await this.backend.getRun({ runId });
		if (run && run.status === "running" && !this.disposed) {
			await this.ensureLoops(runId);
			this.notifyRun(runId);
		}
		// The session's subagent rows keep the newest run's conversations in its bar: a new run archives the rows of
		// the session's earlier runs (their conversations stay; a resumed earlier run registers them again).
		await this.archiveEarlierRuns(input.session, runId);
		return {
			runId,
			originFactId: res.originFactId,
			goalIds: res.goalIds,
			seedIntentIds: res.seedIntentIds,
		};
	}

	async runControl(input: {
		runId: string;
		action: "pause" | "resume" | "drain" | "stop" | "setWorkers";
		maxWorkers?: number;
	}): Promise<{ status: string }> {
		const { runId, action } = input;
		if (action === "setWorkers") {
			// Changes a run's worker slots while it runs (more slots start at once; fewer let their loops end as
			// their intents settle); the run row keeps the new count.
			if (input.maxWorkers === undefined) throw new Error("setWorkers needs maxWorkers");
			const maxWorkers = Math.max(1, Math.floor(input.maxWorkers));
			const updated = await this.backend.updateRun({ runId, patch: { maxWorkers } });
			const run = updated ?? (await this.backend.getRun({ runId }));
			if (run && run.status === "running" && !this.disposed) await this.ensureLoops(runId);
			await this.backend.appendActivity({
				runId,
				kind: "state",
				worker: "engine",
				summary: `并发 Worker 数调整为 ${maxWorkers}`,
			});
			return { status: run?.status ?? "unknown" };
		}
		if (action === "pause") {
			const updated = await this.backend.updateRun({ runId, patch: { status: "paused", paused: true } });
			const run = updated ?? (await this.backend.getRun({ runId }));
			if (run) {
				const running = await this.backend.listNodes({ runId, kind: "intent", states: ["running"], limit: 5000 });
				for (const node of running) {
					if (node.conversation) {
						await this.stopConversationAndWait({
							session: run.session,
							conversation: node.conversation,
							runId,
							nodeId: node.id,
						});
					}
				}
				if (run.plannerConversation) {
					await this.stopConversationAndWait({ session: run.session, conversation: run.plannerConversation });
				}
			}
			this.notifyRun(runId);
			return { status: "paused" };
		}

		if (action === "resume") {
			await this.backend.updateRun({
				runId,
				patch: { status: "running", paused: false, draining: false, completedAt: 0 },
			});
			await this.ensureLoops(runId);
			this.notifyRun(runId);
			return { status: "running" };
		}

		if (action === "drain") {
			await this.backend.updateRun({ runId, patch: { draining: true } });
			const pendingOpen = await this.backend.listNodes({ runId, kind: "intent", states: ["open"], limit: 5000 });
			for (const n of pendingOpen) {
				try {
					await this.backend.intentControl({
						runId,
						nodeId: n.id,
						action: "stop",
						message: "排空停止：未派发方向已归档停止（可手动重跑）",
					});
				} catch (err) {
					this.log(`drain archive open intent ${n.id}: ${String(err)}`);
				}
			}
			this.notifyRun(runId);
			return { status: "draining" };
		}

		const before = await this.backend.getRun({ runId });
		const updated = await this.backend.updateRun({
			runId,
			patch: { status: "stopped", paused: true, completedAt: Date.now(), note: "手动终止" },
		});
		const run = updated ?? before;
		const intents = await this.backend.listNodes({
			runId,
			kind: "intent",
			states: ["running", "open", "paused"],
			limit: 5000,
		});
		// Each intent settles as soon as its own stop is confirmed; running ones may take up to stopGraceMs.
		await Promise.all(
			intents.map(async (node) => {
				if (!run || this.disposed) return;
				try {
					await this.abortAndSettleIntent(run, node, { control: "任务手动停止", reason: "手动停止" });
				} catch (err) {
					this.log(`stop intent ${node.id}: ${String(err)}`);
				}
			}),
		);
		const plannerConv = run?.plannerConversation ?? before?.plannerConversation ?? "";
		if (plannerConv && run) {
			await this.stopConversationAndWait({ session: run.session, conversation: plannerConv });
		}
		this.notifyRun(runId);
		return { status: "stopped" };
	}

	async controlIntent(input: {
		runId: string;
		intentId: string;
		action: "pause" | "resume" | "stop" | "retry" | "steer";
		message?: string;
		freshConversation?: boolean;
	}) {
		const { runId, intentId, action, message, freshConversation } = input;
		const res = await this.backend.intentControl({
			runId,
			nodeId: intentId,
			action,
			...(message !== undefined ? { message } : {}),
			...(freshConversation !== undefined ? { freshConversation } : {}),
		});
		const run = await this.backend.getRun({ runId });

		if (res.needAbort && res.conversation && run) {
			await this.stopConversationAndWait({
				session: run.session,
				conversation: res.conversation,
				runId,
				nodeId: intentId,
			});
		}

		if (action === "pause" || action === "stop") {
			// Fallback for a worker loop that never observes the control flag: armed only once the stop has been
			// confirmed (or stopGraceMs passed), so a live turn normally settles itself with its own lastText first.
			const delay = Math.max(50, Math.min(500, this.reconcileMs * 2));
			const timer = setTimeout(() => {
				this.extraTimers.delete(timer);
				if (this.disposed || this.abort.signal.aborted) return;
				void this.backend
					.settleIntent({
						runId,
						nodeId: intentId,
						owner: "",
						outcomeState: action === "stop" ? "stopped" : "open",
						reason: action === "stop" ? "手动停止" : "暂停退回队列",
					})
					.then((settled) => {
						if (settled.changed && !this.disposed) {
							this.addTriggers(runId, [intentId]);
							this.notifyRun(runId);
						}
					})
					.catch((err: unknown) => this.log(`fallback settle ${intentId}: ${String(err)}`));
			}, delay);
			this.extraTimers.add(timer);
		}

		let steered: boolean | undefined;
		if (action === "steer" && message && run) {
			let conversation = res.conversation;
			if (!conversation) {
				const detail = await this.backend.nodeDetail({ runId, nodeId: intentId });
				conversation = detail.node?.conversation ?? "";
			}
			let delivered = false;
			if (conversation) {
				try {
					const answer: unknown = await this.exec.steer({
						session: run.session,
						conversation,
						text: message,
						requestId: crypto.randomUUID(),
					});
					delivered = steerDelivered(answer);
				} catch (err) {
					this.log(`steer ${intentId}: ${String(err)}`);
				}
			}
			steered = delivered;
			if (!delivered && !this.disposed) {
				// The worker host only steers a live turn. The note is on the node's trace regardless (intentControl
				// recorded it) and the worker re-reads user steps before every turn, so it is not lost; tell the operator
				// it was not read by the running turn instead of silently dropping it.
				try {
					await this.backend.appendActivity({
						runId,
						node: intentId,
						...(conversation ? { conversation } : {}),
						worker: "user",
						kind: "text",
						isError: true,
						summary:
							"纠偏未送达当前 turn（会话没有正在执行的回复）；已记录在意图步骤中，将在该意图下一次 turn 前纳入",
						detail: message,
					});
				} catch (err) {
					this.log(`steer activity ${intentId}: ${String(err)}`);
				}
			}
		}

		if ((action === "resume" || action === "retry") && res.ok) {
			if (run && (run.status === "paused" || run.status === "stopped" || run.status === "done")) {
				await this.backend.updateRun({
					runId,
					patch: { status: "running", paused: false, draining: false, completedAt: 0 },
				});
			}
			await this.ensureLoops(runId);
		}

		this.notifyRun(runId);
		return { ...res, ...(steered !== undefined ? { steerDelivered: steered } : {}) };
	}

	async addManualIntent(input: {
		runId: string;
		summary: string;
		assetIds?: string[];
		priority?: number;
	}): Promise<AddIntentsResult> {
		const { runId, summary, assetIds, priority } = input;
		const res = await this.backend.addIntents({
			runId,
			origin: "manual",
			items: [
				{
					summary,
					...(assetIds !== undefined ? { assetIds } : {}),
					...(priority !== undefined ? { priority } : {}),
				},
			],
		});
		const run = await this.backend.getRun({ runId });
		if (run && res.created > 0 && !this.disposed) {
			this.addTriggers(runId, res.ids);
			if (run.status === "done") {
				await this.backend.updateRun({
					runId,
					patch: { status: "running", paused: false, completedAt: 0, idlePlannerRounds: 0 },
				});
				await this.ensureLoops(runId);
				this.notifyRun(runId);
			} else if (run.status === "running") {
				await this.ensureLoops(runId);
				this.notifyRun(runId);
			}
		}
		return res;
	}

	async addHint(input: { runId: string; text: string }): Promise<{ id: string }> {
		const res = await this.backend.addHint({ runId: input.runId, text: input.text });
		this.notifyRun(input.runId);
		return { id: res.id };
	}

	async goalControl(input: {
		runId: string;
		goalId: string;
		action: "met" | "reopen" | "abandon";
	}): Promise<{ ok: boolean }> {
		const res = await this.backend.controlGoal(input);
		this.notifyRun(input.runId);
		return res;
	}

	async todoControl(input: { runId: string; id: string; status: TodoStatus }) {
		return this.backend.setTodoStatus(input);
	}

	/** Runs whose session subagent rows were archived already. */
	private readonly archivedRuns = new Set<string>();

	/** Archives the subagent rows of the session's runs other than `keep` (planner and workers of each). */
	private async archiveEarlierRuns(session: string, keep: string): Promise<void> {
		try {
			const earlier = await this.backend.listRuns({ session, limit: 50 });
			for (const other of earlier) {
				if (other.id === keep || this.archivedRuns.has(other.id)) continue;
				this.archivedRuns.add(other.id);
				await this.exec.archiveRun({ session, runId: other.id }).catch(() => {});
			}
		} catch {
			// The rows stay; nothing else depends on it.
		}
	}

	private async workerLoop(runId: string, slotIndex: number): Promise<void> {
		const slotName = `work#${slotIndex}`;
		while (!this.signal().aborted) {
			try {
				const run = await this.backend.getRun({ runId });
				if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return;
				if (run.paused || run.status !== "running") {
					await this.waitForWake(runId, Math.min(this.reconcileMs, 1000));
					continue;
				}
				if (slotIndex > run.maxWorkers) return;
				if (run.stopMode === "goal_met") {
					const goals = await this.backend.listNodes({ runId, kind: "goal", limit: 100 });
					if (goals.length > 0 && !goals.some((g) => g.state === "open")) {
						await this.completeGoalMet(run, "目标已达成（prove_goal）");
						return;
					}
				}

				const leaseMs = (run.intentTimeoutSeconds + 30) * 1000 + this.leaseGraceMs;
				const claimed = await this.backend.claimNext({
					runId,
					owner: slotName,
					leaseMs,
					maxAttempts: Math.max(run.maxRetries + 3, 5),
				});
				if (!claimed) {
					if (run.draining) {
						const intents = await this.backend.listNodes({ runId, kind: "intent", limit: 5000 });
						let open = 0;
						let running = 0;
						for (const n of intents) {
							if (n.state === "open") open++;
							else if (n.state === "running") running++;
						}
						if (open === 0 && running === 0) {
							if (!this.disposed) {
								await this.backend.updateRun({
									runId,
									patch: { status: "done", completedAt: Date.now(), note: "排空完成：frontier 已抽干" },
								});
								this.notifyRun(runId);
							}
							return;
						}
					}
					const idleWaitMs = Math.min(1000, Math.max(this.reconcileMs * 2, 50));
					await this.waitForWake(runId, idleWaitMs);
					continue;
				}

				this.activeIntents.set(claimed.id, { runId, conversation: claimed.conversation, session: run.session });
				try {
					await this.runOneIntent(runId, slotName, claimed);
				} catch (err) {
					this.log(`runOneIntent ${claimed.id} error: ${String(err)}`);
				} finally {
					this.activeIntents.delete(claimed.id);
					this.notifyRun(runId);
				}
			} catch (err) {
				this.log(`worker ${slotName} loop error: ${String(err)}`);
				await this.sleep(100);
			}
		}
	}

	/**
	 * Decide whether a claimed intent may run a turn now. Re-reads the run and the node so a pause/stop/drain that
	 * landed while the worker was opening the conversation or sleeping before a retry is honoured before anything
	 * is submitted. `notYetSubmitted` marks the gate before the first turn: an intent claimed just before a drain
	 * was dispatched by nobody, so it is stopped like the open intents the drain archives rather than returned to a
	 * queue that is not claimed from while draining.
	 */
	private async executionGate(input: {
		runId: string;
		nodeId: string;
		attempts: number;
		fallback: NodeRow;
		notYetSubmitted: boolean;
	}): Promise<ExecutionGate> {
		const [run, detail] = await Promise.all([
			this.backend.getRun({ runId: input.runId }),
			this.backend.nodeDetail({ runId: input.runId, nodeId: input.nodeId }),
		]);
		const node = detail.node ?? input.fallback;
		if (!run || node.state !== "running" || node.attempts !== input.attempts) return { kind: "gone" };

		// Draining stops what is still queued (the drain handler archives open intents); an intent already claimed
		// goes on to its turn, so the drain finishes with the work under way instead of never being claimed again.
		const draining = false;
		if (
			run.status === "stopped" ||
			run.status === "done" ||
			run.status === "failed" ||
			run.status === "timeout" ||
			node.control === "cancel" ||
			draining
		) {
			return {
				kind: "halt",
				action: {
					outcomeState: "stopped",
					lastText: "",
					reason: draining
						? "排空停止：意图尚未提交即被排空（可手动重跑）"
						: run.status === "done"
							? "目标已达成（prove_goal），任务完成取消剩余在跑意图"
							: "任务/意图被终止",
				},
			};
		}
		if (run.paused || run.status === "paused" || node.control === "pause" || run.status !== "running") {
			return { kind: "halt", action: { outcomeState: "open", lastText: "", reason: "任务或意图暂停退回队列" } };
		}
		return { kind: "proceed", run, node, parents: detail.parents };
	}

	/**
	 * User steer notes recorded on the node's trace after `afterSeq` (the store appends one per steer), formatted
	 * for a worker prompt. Best effort: a trace read failure yields no notes.
	 */
	private async readSteerNotes(
		runId: string,
		nodeId: string,
		afterSeq: number,
	): Promise<{ text: string; lastSeq: number }> {
		try {
			const tr = await this.backend.getTrace({ runId, node: nodeId, limit: 2000 });
			const notes = tr.steps.filter((st) => st.kind === "user" && st.summary.trim() && st.seq > afterSeq);
			const recent = notes.slice(-3);
			if (recent.length === 0) return { text: "", lastSeq: afterSeq };
			return {
				text: `\n【人工补充/纠偏要点（请纳入本次执行）】\n${recent.map((u) => `- ${u.summary}`).join("\n")}\n`,
				lastSeq: recent[recent.length - 1]?.seq ?? afterSeq,
			};
		} catch {
			// Best-effort steer context
			return { text: "", lastSeq: afterSeq };
		}
	}

	/** Fail the run like the planner path does: a conversation without a model can never answer. */
	private async failRunNoModel(runId: string): Promise<void> {
		if (this.disposed || this.abort.signal.aborted) return;
		try {
			await this.backend.updateRun({
				runId,
				patch: { status: "failed", completedAt: Date.now(), note: NO_MODEL_NOTE },
			});
		} catch (err) {
			this.log(`failRunNoModel ${runId}: ${String(err)}`);
		}
		this.notifyRun(runId);
	}

	/**
	 * claimNext counted the attempt that was just returned to open. No store method restores `attempts` on an
	 * open node, so the intent is requeued the way a manual retry does (attempts reset to 0, conversation kept);
	 * an attempts patch on settleIntent would be the precise fix.
	 */
	private async refundAttempt(runId: string, nodeId: string): Promise<void> {
		try {
			const res = await this.backend.intentControl({ runId, nodeId, action: "retry" });
			if (!res.ok) this.log(`refund attempt ${nodeId}: ${res.message}`);
		} catch (err) {
			this.log(`refund attempt ${nodeId}: ${String(err)}`);
		}
	}

	private async runOneIntent(runId: string, slotName: string, claimed: NodeRow): Promise<void> {
		let finalAction: IntentAction | null = null;
		let conversation = claimed.conversation || "";
		let leaseTimer: ReturnType<typeof setInterval> | null = null;
		let leaseMs = 0;
		const claimedAttempts = claimed.attempts;
		// Set when the attempt must not count (no_model): the intent is returned to open and requeued afterwards.
		let refundAttempt = false;

		try {
			const first = await this.executionGate({
				runId,
				nodeId: claimed.id,
				attempts: claimedAttempts,
				fallback: claimed,
				notYetSubmitted: true,
			});
			if (first.kind === "gone") return;
			if (first.kind === "halt") {
				finalAction = first.action;
			} else {
				const initialRun = first.run;
				const freshNode = first.node;
				leaseMs = (initialRun.intentTimeoutSeconds + 30) * 1000 + this.leaseGraceMs;
				const refs = await this.backend.resolveAssetRefs({ runId, refs: freshNode.assetIds });
				const instructions = buildWorkerInstructions({
					run: initialRun,
					intent: freshNode,
					assets: refs.assets,
					parentFacts: first.parents,
					scopeText: formatScopeForPrompt(initialRun.scope, initialRun.mode),
				});

				const opened = await this.exec.openConversation({
					session: initialRun.session,
					runId,
					nodeId: freshNode.id,
					intentNum: freshNode.num,
					role: "worker",
					instructions,
					maxTurns: initialRun.maxTurns,
					...(freshNode.conversation ? { existingConversation: freshNode.conversation } : {}),
				});
				conversation = opened.conversation;
				if (freshNode.conversation !== conversation && !this.disposed) {
					await this.backend.setNodeConversation({ runId, nodeId: freshNode.id, conversation });
				}

				const touchEveryMs = Math.max(100, (initialRun.intentTimeoutSeconds * 1000) / 3);
				leaseTimer = setInterval(() => {
					if (this.disposed || this.abort.signal.aborted) return;
					void this.backend
						.touchLease({
							runId,
							nodeId: freshNode.id,
							leaseUntil: Date.now() + Math.max(leaseMs, touchEveryMs * 3),
							owner: slotName,
						})
						.catch((err: unknown) => this.log(`touchLease ${freshNode.id}: ${String(err)}`));
				}, touchEveryMs);
				this.leaseTimers.add(leaseTimer);

				const resumePrefix =
					freshNode.attempts > 1
						? "【续跑】这条意图此前已尝试过（可能因暂停、故障或超时重新调度），请利用当前会话已有上下文接着推进，不要从零重复已做过的操作。\n"
						: "";
				const initialPrompt = `${resumePrefix}开始执行你的意图 #${freshNode.num}：${freshNode.summary}\n（总目标：${initialRun.goal}）。聚焦这一条意图，完成写回后调用 cyber_graph_submit_outcome 交代结局并汇报。`;
				let lastReason = "";
				// Highest user-step seq already folded into a prompt; notes that arrive later are added to the next turn.
				let steerSeq = 0;

				for (let retry = 0; retry <= initialRun.maxRetries; retry++) {
					if (this.signal().aborted) return;
					// Gates every turn: the first one (openConversation may have waited seconds, during which the
					// intent could have been paused/stopped or the run drained) and each retry after the backoff sleep.
					const gate = await this.executionGate({
						runId,
						nodeId: freshNode.id,
						attempts: claimedAttempts,
						fallback: freshNode,
						notYetSubmitted: retry === 0,
					});
					if (gate.kind === "gone") return;
					if (gate.kind === "halt") {
						finalAction = gate.action;
						break;
					}
					const curRun = gate.run;
					const curNode = gate.node;

					let prompt =
						retry === 0
							? initialPrompt
							: `上一次尝试因外部错误中断（${lastReason}），请基于当前已有上下文继续完成你的意图；已写回的不要重复写，完成后调用 cyber_graph_submit_outcome。`;
					// Steers that arrived since the previous turn (or that the executor could not deliver because
					// no turn was live) are folded into this prompt instead of being lost.
					if (curNode.steers > 0) {
						const steer = await this.readSteerNotes(runId, freshNode.id, steerSeq);
						steerSeq = steer.lastSeq;
						prompt = `${steer.text}${prompt}`;
					}
					let turn: SessionTurnResult;
					try {
						turn = await this.exec.runTurn({
							session: curRun.session,
							conversation,
							text: prompt,
							requestId: `${freshNode.id}:a${claimedAttempts}:r${retry}:${Date.now()}`,
							timeoutMs: curRun.intentTimeoutSeconds * 1000,
						});
					} catch (err) {
						turn = { status: "unanswered", reason: "executor_error", detail: String(err), text: "" };
					}
					lastReason = turn.reason;

					if (!this.signal().aborted) {
						try {
							await this.backend.appendActivity({
								runId,
								node: freshNode.id,
								conversation,
								worker: slotName,
								kind: "text",
								summary: turn.text ? turn.text.slice(0, 200) : `turn 结束: ${turn.status} (${turn.reason})`,
								detail: turn.text,
								isError: turn.status !== "done",
							});
						} catch (err) {
							this.log(`appendActivity worker ${freshNode.id}: ${String(err)}`);
						}
					}

					const afterRun = await this.backend.getRun({ runId });
					const afterDetail = await this.backend.nodeDetail({ runId, nodeId: freshNode.id });
					const afterNode = afterDetail.node ?? curNode;
					if (afterNode.attempts !== claimedAttempts || afterNode.state !== "running") return;
					if (
						!afterRun ||
						afterRun.status === "stopped" ||
						afterRun.status === "done" ||
						afterRun.status === "failed" ||
						afterRun.status === "timeout" ||
						afterNode.control === "cancel"
					) {
						finalAction = {
							outcomeState: "stopped",
							lastText: turn.text,
							reason:
								afterRun?.status === "done"
									? "目标已达成（prove_goal），任务完成取消剩余在跑意图"
									: "任务/意图被终止",
						};
						break;
					}
					if (afterRun.paused || afterRun.status === "paused" || afterNode.control === "pause") {
						finalAction = { outcomeState: "open", lastText: turn.text, reason: "任务或意图暂停退回队列" };
						break;
					}

					if (/^no_model\b/i.test(turn.reason)) {
						// A conversation with no model can never answer: retrying would burn attempts for nothing.
						// Give this attempt back, return the intent to the queue and fail the run like the planner
						// path does; every worker loop of the run stops on the terminal status.
						refundAttempt = true;
						finalAction = {
							outcomeState: "open",
							lastText: "",
							reason: "会话未选择模型（no_model），意图退回队列且不计入本次尝试",
						};
						await this.failRunNoModel(runId);
						break;
					}

					const isMaxTurns = /max.?turn|turn_limit/i.test(turn.reason);
					const isTimeout = /timeout|deadline/i.test(turn.reason);
					if (isMaxTurns || isTimeout) {
						let wrapText = "";
						const latest = await this.backend.getRun({ runId });
						const latestNode = await this.backend.nodeDetail({ runId, nodeId: freshNode.id });
						const canWrapUp =
							!this.signal().aborted &&
							!!latest &&
							latest.status === "running" &&
							!latest.paused &&
							latestNode.node?.control !== "cancel" &&
							latestNode.node?.control !== "pause" &&
							latestNode.node?.attempts === claimedAttempts;
						if (canWrapUp) {
							try {
								const wrapConv = await this.exec.openConversation({
									session: initialRun.session,
									runId,
									nodeId: freshNode.id,
									role: "worker",
									instructions,
									maxTurns: this.wrapUpTurns,
									existingConversation: conversation,
								});
								const wrapTurn = await this.exec.runTurn({
									session: initialRun.session,
									conversation: wrapConv.conversation,
									text: buildWrapUpPrompt(isMaxTurns ? "max_turns 轮数预算耗尽" : "执行超时"),
									requestId: `${freshNode.id}:wrap:${Date.now()}`,
									timeoutMs: Math.min(initialRun.intentTimeoutSeconds, 120) * 1000,
								});
								wrapText = wrapTurn.text;
								try {
									await this.backend.appendActivity({
										runId,
										node: freshNode.id,
										conversation,
										worker: slotName,
										kind: "text",
										summary: wrapTurn.text ? wrapTurn.text.slice(0, 200) : `wrap-up: ${wrapTurn.status}`,
										detail: wrapTurn.text,
										isError: wrapTurn.status !== "done",
									});
								} catch (err) {
									this.log(`appendActivity wrap-up: ${String(err)}`);
								}
							} catch (err) {
								this.log(`wrap-up ${freshNode.id}: ${String(err)}`);
							}
						}
						finalAction = {
							outcomeState: "exhausted",
							lastText: (wrapText || turn.text || "").trim(),
							reason: isMaxTurns ? "max_turns" : "timeout",
						};
						break;
					}

					if (turn.status === "done") {
						finalAction = { outcomeState: "done", lastText: turn.text };
						break;
					}

					if (retry < initialRun.maxRetries && !this.signal().aborted) {
						await this.sleep(this.retryBackoffMs);
						continue;
					}
					finalAction = {
						outcomeState: "blocked",
						lastText: turn.text,
						reason: `${turn.reason}: ${turn.detail}`.slice(0, 1000),
					};
					break;
				}
			}
		} catch (err) {
			this.log(`intent ${claimed.id} execution error: ${String(err)}`);
			if (!this.signal().aborted) {
				try {
					const run = await this.backend.getRun({ runId });
					finalAction =
						run?.paused || run?.status === "paused"
							? { outcomeState: "open", lastText: "", reason: "异常时任务已暂停" }
							: run && run.status !== "running"
								? { outcomeState: "stopped", lastText: "", reason: "异常时任务已终止" }
								: {
										outcomeState: "blocked",
										lastText: "",
										reason: `引擎执行异常: ${String(err)}`.slice(0, 1000),
									};
				} catch {
					finalAction = {
						outcomeState: "blocked",
						lastText: "",
						reason: `引擎执行异常: ${String(err)}`.slice(0, 1000),
					};
				}
			}
		} finally {
			if (leaseTimer) {
				clearInterval(leaseTimer);
				this.leaseTimers.delete(leaseTimer);
			}
			if (!this.disposed && !this.abort.signal.aborted) {
				try {
					const currentDetail = await this.backend.nodeDetail({ runId, nodeId: claimed.id });
					const currentNode = currentDetail.node;
					if (currentNode?.state === "running" && currentNode.attempts === claimedAttempts) {
						const action: IntentAction = finalAction ?? {
							outcomeState: "blocked",
							lastText: "",
							reason: "未产生明确结局，引擎兜底 blocked",
						};
						const range = await this.backend.activitySeqRange({ runId, node: claimed.id });
						const settled = await this.backend.settleIntent({
							runId,
							nodeId: claimed.id,
							owner: slotName,
							expectedAttempts: claimedAttempts,
							outcomeState: action.outcomeState,
							lastText: action.lastText,
							...(action.reason !== undefined ? { reason: action.reason } : {}),
							...(range.startSeq !== undefined ? { traceStartSeq: range.startSeq } : {}),
							...(range.endSeq !== undefined ? { traceEndSeq: range.endSeq } : {}),
						});
						if (settled.changed) {
							if (refundAttempt && settled.node?.state === "open") await this.refundAttempt(runId, claimed.id);
							this.addTriggers(runId, [claimed.id]);
							this.notifyRun(runId);
						}
					}
				} catch (err) {
					// Settlement errors are logged, never allowed to kill the worker slot loop.
					this.log(`settleIntent ${claimed.id} error: ${String(err)}`);
				}
			}
		}
	}

	private async completeGoalMet(run: RunRow, note: string): Promise<void> {
		if (this.disposed || this.abort.signal.aborted) return;
		await this.backend.updateRun({ runId: run.id, patch: { status: "done", completedAt: Date.now(), note } });
		const active = await this.backend.listNodes({
			runId: run.id,
			kind: "intent",
			states: ["running", "open"],
			limit: 5000,
		});
		await Promise.all(
			active.map(async (node) => {
				if (this.disposed || this.abort.signal.aborted) return;
				try {
					await this.abortAndSettleIntent(run, node, { control: "目标达成取消", reason: "目标达成" });
				} catch (err) {
					this.log(`goal_met cancel intent ${node.id}: ${String(err)}`);
				}
			}),
		);
		this.notifyRun(run.id);
	}

	private async plannerLoop(runId: string): Promise<void> {
		let first = true;
		let consecutivePlannerFails = 0;
		let observedNotifyVersion = this.notifyVersion(runId);
		// What a planner round reacts to: events drained, hints, and the counts of facts, findings and intents. A
		// heartbeat with none of these changed since the last round asks the model nothing (it only counts toward
		// convergence); a run whose facts and findings stop growing while nothing is open or running has stalled and
		// converges rather than asking the planner for directions that keep landing blocked.
		let lastSignature = "";
		let lastProgressSignature = "";
		let stalledRounds = 0;
		while (!this.signal().aborted) {
			try {
				const beforeWait = await this.backend.getRun({ runId });
				if (!beforeWait || TERMINAL_RUN_STATUSES.has(beforeWait.status)) return;
				const heartbeatMs = Math.max(50, beforeWait.heartbeatSeconds * 1000);

				if (this.notifyVersion(runId) !== observedNotifyVersion) {
					// woken by an event
				} else if (first) {
					// the first round runs at once
				} else {
					const reason = await this.waitForWake(runId, heartbeatMs);
					if (reason === "abort" || this.signal().aborted) return;
				}
				observedNotifyVersion = this.notifyVersion(runId);

				if (this.debounceMs > 0) await this.sleep(this.debounceMs);
				if (this.signal().aborted) return;
				const drainedTriggers = this.drainTriggers(runId);

				let run = await this.backend.getRun({ runId });
				if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return;
				if (run.paused || run.status !== "running" || run.draining) continue;

				let overview = await this.backend.overview({ runId, triggerIds: drainedTriggers });
				if (run.stopMode === "goal_met" && !overview.goals.some((g) => g.state === "open")) {
					if (overview.goals.length > 0) {
						const activeCount = overview.counts.open + overview.counts.running;
						await this.completeGoalMet(
							run,
							activeCount === 0 ? "目标均已处理且无剩余活动意图（纯代码收尾）" : "目标已达成（prove_goal）",
						);
						return;
					}
					if (overview.counts.open === 0 && overview.counts.running === 0) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "done",
								completedAt: Date.now(),
								note: "目标均已处理且无剩余活动意图（纯代码收尾）",
							},
						});
						this.notifyRun(runId);
						return;
					}
					continue;
				}
				if (overview.goals.length > 0 && overview.goals.every((g) => g.state === "abandoned")) {
					if (overview.counts.open === 0 && overview.counts.running === 0) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "done",
								completedAt: Date.now(),
								note: "目标均已处理且无剩余活动意图（纯代码收尾）",
							},
						});
						this.notifyRun(runId);
						return;
					}
					continue;
				}

				const signature = JSON.stringify({
					facts: overview.counts.facts,
					findings: overview.counts.findings,
					open: overview.counts.open,
					running: overview.counts.running,
					done: overview.counts.done + overview.counts.exhausted,
					hints: overview.activeHints.length,
					goals: overview.goals.map((g) => g.state),
				});
				// With work under way and nothing changed since the last round, a heartbeat asks the model nothing: the
				// workers' own events wake the planner when they settle. An empty frontier is always put to the planner
				// (only it knows whether directions remain); when its rounds keep landing blocked without a new fact or
				// finding, the run has stalled and converges.
				const quiet = overview.counts.open === 0 && overview.counts.running === 0;
				const nothingNew = !first && drainedTriggers.length === 0 && signature === lastSignature && !quiet;
				if (nothingNew) continue;
				first = false;
				lastSignature = signature;
				const progressSignature = `${overview.counts.facts}/${overview.counts.findings}`;
				if (progressSignature !== lastProgressSignature) {
					lastProgressSignature = progressSignature;
					stalledRounds = 0;
				} else if (quiet) {
					stalledRounds += 1;
					if (stalledRounds >= 4) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "done",
								completedAt: Date.now(),
								note: "连续多轮没有新事实或新漏洞（新方向均未能推进），收敛结束；可手动 add_intent 重开方向",
							},
						});
						this.notifyRun(runId);
						return;
					}
				}
				const roundNo = run.roundNo + 1;
				run = (await this.backend.updateRun({ runId, patch: { roundNo } })) ?? { ...run, roundNo };
				overview = await this.backend.overview({ runId, triggerIds: drainedTriggers });
				const activeHints = overview.activeHints.map((h) => ({ id: h.id }));
				const roundStart = Date.now();

				const instructions = buildPlannerInstructions({
					run,
					scopeText: formatScopeForPrompt(run.scope, run.mode),
				});
				const opened = await this.exec.openConversation({
					session: run.session,
					runId,
					role: "planner",
					instructions,
					maxTurns: 12,
					...(run.plannerConversation ? { existingConversation: run.plannerConversation } : {}),
				});
				const plannerConversation = opened.conversation;
				if (plannerConversation !== run.plannerConversation && !this.disposed) {
					await this.backend.updateRun({ runId, patch: { plannerConversation } });
				}

				await this.backend.appendActivity({
					runId,
					conversation: plannerConversation,
					worker: "planner",
					kind: "round",
					summary: `planner 第 ${roundNo} 轮唤醒（${drainedTriggers.length ? "事件触发" : "心跳巡检"}）`,
				});

				const lead = drainedTriggers.length
					? "刚有具体变动（见下面的【本次触发本轮的实际变动】），据此规划下一步："
					: "本轮是定时巡检/无具体变动信号的唤醒——图不一定有变动。顺带复查在跑意图（跑偏用 steer_work、方向错用 kill_work），判定目标并决定是否补新方向：";
				const hardFloor =
					overview.counts.open === 0 && overview.counts.running === 0
						? "\n【硬底线提醒】当前已没有任何 open 或 running 的意图（frontier 空且无人在跑）。只要目标尚未真正达成且还有未覆盖方向，本轮必须产出至少一个新意图（不能产出 0 导致任务停摆）；只有确认所有路径都已覆盖、确无新方向时才可以不产出新意图。"
						: "";
				const userPrompt = `${lead}${hardFloor}\n\n${overview.text}\n\n用 cyber_graph_add_intent 批量派新方向、cyber_graph_update_todos 更新共享计划、cyber_graph_prove_goal 在实证达成时标记目标。`;

				let plannerTurnOk = false;
				let plannerFailReason = "";
				try {
					const turn = await this.exec.runTurn({
						session: run.session,
						conversation: plannerConversation,
						text: userPrompt,
						requestId: `${runId}:plan:${roundNo}:${Date.now()}`,
						timeoutMs: 120000,
					});
					plannerTurnOk = turn.status === "done";
					plannerFailReason = plannerTurnOk ? "" : `${turn.reason}${turn.detail ? `: ${turn.detail}` : ""}`.trim();
					await this.backend.appendActivity({
						runId,
						conversation: plannerConversation,
						worker: "planner",
						kind: "text",
						summary: turn.text
							? `planner: ${turn.text.slice(0, 180)}`
							: `planner turn: ${turn.status} (${turn.reason})`,
						detail: turn.text,
						isError: turn.status !== "done",
					});
				} catch (err) {
					plannerFailReason = `executor_error: ${String(err)}`;
					this.log(`planner turn error: ${String(err)}`);
					try {
						await this.backend.appendActivity({
							runId,
							conversation: plannerConversation,
							worker: "planner",
							kind: "text",
							isError: true,
							summary: `planner 执行异常: ${String(err)}`.slice(0, 200),
							detail: String(err),
						});
					} catch (appendErr) {
						this.log(`planner error activity: ${String(appendErr)}`);
					}
				}

				if (!plannerTurnOk) {
					// A failed round changed nothing: the next one must run (not count as an idle heartbeat), so the
					// failure path below, not the idle convergence, decides the run's fate.
					lastSignature = "";
					stalledRounds = 0;
					// A conversation with no model can never answer; retrying burns rounds and hides the real cause.
					if (/^no_model\b/i.test(plannerFailReason)) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "failed",
								completedAt: Date.now(),
								note: NO_MODEL_NOTE,
							},
						});
						this.notifyRun(runId);
						return;
					}
					consecutivePlannerFails += 1;
					this.log(
						`planner turn failed (${consecutivePlannerFails}/5) on run ${runId}: ${plannerFailReason.slice(0, 200)}; keeping hints and backoff retry`,
					);
					if (consecutivePlannerFails >= 5) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "failed",
								completedAt: Date.now(),
								note: `planner 连续多次模型/超时失败（最近原因：${plannerFailReason.slice(0, 160) || "unknown"}），已停止自动规划以避免误判收敛（可手动恢复）`,
							},
						});
						this.notifyRun(runId);
						return;
					}
					if (run.idlePlannerRounds !== 0) {
						await this.backend.updateRun({ runId, patch: { idlePlannerRounds: 0 } });
					}
					await this.sleep(Math.min(this.retryBackoffMs * consecutivePlannerFails, 30_000));
					if (!this.disposed && !this.signal().aborted) this.notifyRun(runId);
					continue;
				}
				consecutivePlannerFails = 0;

				if (activeHints.length > 0 && !this.disposed) {
					try {
						await this.backend.consumeHints({
							runId,
							ids: activeHints.map((h) => h.id),
						});
					} catch (err) {
						this.log(`consumeHints: ${String(err)}`);
					}
				}

				const latestRun = await this.backend.getRun({ runId });
				if (!latestRun || latestRun.status !== "running" || latestRun.paused || latestRun.draining) continue;
				run = latestRun;

				const after = await this.backend.overview({ runId });
				const allIntents = await this.backend.listNodes({ runId, kind: "intent", limit: 5000 });
				let newIntentsCreated = 0;
				for (const n of allIntents) {
					if (n.origin === "planner" && n.createdAt >= roundStart - 100) newIntentsCreated++;
				}

				if (run.stopMode === "goal_met" && after.goals.length > 0 && !after.goals.some((g) => g.state === "open")) {
					await this.completeGoalMet(run, "目标已达成（prove_goal）");
					return;
				}

				if (after.counts.open === 0 && after.counts.running === 0 && newIntentsCreated === 0) {
					const idle = run.idlePlannerRounds + 1;
					await this.backend.updateRun({ runId, patch: { idlePlannerRounds: idle } });
					if (idle >= 2) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "done",
								completedAt: Date.now(),
								note: "frontier 已抽干且 planner 连续多轮无新方向，路径遍历收敛完成",
							},
						});
						this.notifyRun(runId);
						return;
					}
					this.notifyRun(runId);
				} else if (run.idlePlannerRounds !== 0) {
					await this.backend.updateRun({ runId, patch: { idlePlannerRounds: 0 } });
				}
			} catch (err) {
				this.log(`planner loop ${runId} error: ${String(err)}`);
				await this.sleep(100);
			}
		}
	}

	private async reconcileTick(): Promise<void> {
		if (this.disposed || this.reconciling || this.signal().aborted) return;
		this.reconciling = true;
		try {
			const activeAll = await this.backend.listActiveRuns();
			const active = this.sessionFilter ? activeAll.filter((r) => r.session === this.sessionFilter) : activeAll;
			for (const run of active) {
				if (run.status !== "running" || this.disposed) continue;
				await this.ensureLoops(run.id);
				const runningNodes = await this.backend.listNodes({
					runId: run.id,
					kind: "intent",
					states: ["running"],
					limit: 5000,
				});
				const now = Date.now();
				const hasExpiredForeignLease = runningNodes.some(
					(n) => n.leaseUntil > 0 && n.leaseUntil < now && !this.activeIntents.has(n.id),
				);
				if (hasExpiredForeignLease && !this.disposed) {
					const rec = await this.backend.recoverExpiredLeases({
						runId: run.id,
						now,
						maxAttempts: Math.max(run.maxRetries + 3, 5),
						excludeIds: runningNodes.filter((n) => this.activeIntents.has(n.id)).map((n) => n.id),
					});
					if (rec.recovered.length > 0 || rec.blocked.length > 0) {
						this.addTriggers(run.id, rec.recovered);
						this.notifyRun(run.id);
					}
				}
			}
		} finally {
			this.reconciling = false;
		}
	}
}
