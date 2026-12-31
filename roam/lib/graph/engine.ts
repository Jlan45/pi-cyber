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

export class CyberGraphEngine {
	readonly backend: GraphBackend;
	private readonly exec: SessionExecutor;
	private readonly debounceMs: number;
	private readonly reconcileMs: number;
	private readonly leaseGraceMs: number;
	private readonly retryBackoffMs: number;
	private readonly wrapUpTurns: number;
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
		return {
			runId,
			originFactId: res.originFactId,
			goalIds: res.goalIds,
			seedIntentIds: res.seedIntentIds,
		};
	}

	async runControl(input: {
		runId: string;
		action: "pause" | "resume" | "drain" | "stop";
	}): Promise<{ status: string }> {
		const { runId, action } = input;
		if (action === "pause") {
			const updated = await this.backend.updateRun({ runId, patch: { status: "paused", paused: true } });
			const run = updated ?? (await this.backend.getRun({ runId }));
			if (run) {
				const running = await this.backend.listNodes({ runId, kind: "intent", states: ["running"], limit: 5000 });
				for (const node of running) {
					if (node.conversation) {
						try {
							await this.exec.stopConversation({ session: run.session, conversation: node.conversation });
						} catch (err) {
							this.log(`pause stopConversation ${node.id}: ${String(err)}`);
						}
					}
				}
				if (run.plannerConversation) {
					try {
						await this.exec.stopConversation({ session: run.session, conversation: run.plannerConversation });
					} catch (err) {
						this.log(`pause planner stopConversation: ${String(err)}`);
					}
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
		for (const node of intents) {
			try {
				const res = await this.backend.intentControl({
					runId,
					nodeId: node.id,
					action: "stop",
					message: "任务手动停止",
				});
				const conversation = res.conversation || node.conversation;
				if (res.needAbort && conversation && run) {
					try {
						await this.exec.stopConversation({ session: run.session, conversation });
					} catch (err) {
						this.log(`stop conversation ${node.id}: ${String(err)}`);
					}
				}
				// CAS double-safety: settleIntent only mutates state === "running" nodes.
				if (!this.disposed) {
					const settled = await this.backend.settleIntent({
						runId,
						nodeId: node.id,
						owner: "",
						outcomeState: "stopped",
						reason: "手动停止",
					});
					if (settled.changed) this.addTriggers(runId, [node.id]);
				}
			} catch (err) {
				this.log(`stop intent ${node.id}: ${String(err)}`);
			}
		}
		const plannerConv = run?.plannerConversation ?? before?.plannerConversation ?? "";
		if (plannerConv && run) {
			try {
				await this.exec.stopConversation({ session: run.session, conversation: plannerConv });
			} catch (err) {
				this.log(`stop planner conversation: ${String(err)}`);
			}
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
			try {
				await this.exec.stopConversation({ session: run.session, conversation: res.conversation });
			} catch (err) {
				this.log(`controlIntent stopConversation ${intentId}: ${String(err)}`);
			}
		}

		if (action === "pause" || action === "stop") {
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

		if (action === "steer" && message && run) {
			let conversation = res.conversation;
			if (!conversation) {
				const detail = await this.backend.nodeDetail({ runId, nodeId: intentId });
				conversation = detail.node?.conversation ?? "";
			}
			if (conversation) {
				try {
					await this.exec.steer({
						session: run.session,
						conversation,
						text: message,
						requestId: crypto.randomUUID(),
					});
				} catch (err) {
					this.log(`steer ${intentId}: ${String(err)}`);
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
		return { ...res };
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

	private async runOneIntent(runId: string, slotName: string, claimed: NodeRow): Promise<void> {
		let finalAction: IntentAction | null = null;
		let conversation = claimed.conversation || "";
		let leaseTimer: ReturnType<typeof setInterval> | null = null;
		let leaseMs = 0;
		const claimedAttempts = claimed.attempts;

		try {
			const initialRun = await this.backend.getRun({ runId });
			const initialDetail = await this.backend.nodeDetail({ runId, nodeId: claimed.id });
			const freshNode = initialDetail.node;
			if (!initialRun || !freshNode || freshNode.state !== "running" || freshNode.attempts !== claimedAttempts)
				return;
			if (initialRun.status !== "running" && !initialRun.paused) {
				finalAction = { outcomeState: "stopped", lastText: "", reason: "任务已结束" };
			} else if (initialRun.paused || initialRun.status === "paused") {
				finalAction = { outcomeState: "open", lastText: "", reason: "任务暂停" };
			}

			if (!finalAction) {
				leaseMs = (initialRun.intentTimeoutSeconds + 30) * 1000 + this.leaseGraceMs;
				const refs = await this.backend.resolveAssetRefs({ runId, refs: freshNode.assetIds });
				const instructions = buildWorkerInstructions({
					run: initialRun,
					intent: freshNode,
					assets: refs.assets,
					parentFacts: initialDetail.parents,
					scopeText: formatScopeForPrompt(initialRun.scope),
				});

				const opened = await this.exec.openConversation({
					session: initialRun.session,
					runId,
					nodeId: freshNode.id,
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
				let steerNotes = "";
				if (freshNode.steers > 0) {
					try {
						const tr = await this.backend.getTrace({ runId, node: freshNode.id, limit: 2000 });
						const userNotes = tr.steps.filter((st) => st.kind === "user" && st.summary.trim()).slice(-3);
						if (userNotes.length > 0) {
							steerNotes = `\n【人工补充/纠偏要点（请纳入本次执行）】\n${userNotes.map((u) => `- ${u.summary}`).join("\n")}\n`;
						}
					} catch {
						// Best-effort steer context
					}
				}
				const initialPrompt = `${resumePrefix}${steerNotes}开始执行你的意图 #${freshNode.num}：${freshNode.summary}\n（总目标：${initialRun.goal}）。聚焦这一条意图，完成写回后调用 cyber_graph_submit_outcome 交代结局并汇报。`;
				let lastReason = "";

				for (let retry = 0; retry <= initialRun.maxRetries; retry++) {
					if (this.signal().aborted) return;
					const curRun = await this.backend.getRun({ runId });
					const curDetail = await this.backend.nodeDetail({ runId, nodeId: freshNode.id });
					const curNode = curDetail.node ?? freshNode;
					if (!curRun || curNode.state !== "running" || curNode.attempts !== claimedAttempts) return;

					if (
						curRun.status === "stopped" ||
						curRun.status === "done" ||
						curRun.status === "failed" ||
						curRun.status === "timeout" ||
						curNode.control === "cancel"
					) {
						finalAction = {
							outcomeState: "stopped",
							lastText: "",
							reason:
								curRun.status === "done"
									? "目标已达成（prove_goal），任务完成取消剩余在跑意图"
									: "任务/意图被终止",
						};
						break;
					}
					if (
						curRun.paused ||
						curRun.status === "paused" ||
						curNode.control === "pause" ||
						curRun.status !== "running"
					) {
						finalAction = { outcomeState: "open", lastText: "", reason: "任务或意图暂停退回队列" };
						break;
					}

					const prompt =
						retry === 0
							? initialPrompt
							: `上一次尝试因外部错误中断（${lastReason}），请基于当前已有上下文继续完成你的意图；已写回的不要重复写，完成后调用 cyber_graph_submit_outcome。`;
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
		for (const node of active) {
			try {
				const res = await this.backend.intentControl({
					runId: run.id,
					nodeId: node.id,
					action: "stop",
					message: "目标达成取消",
				});
				const conversation = res.conversation || node.conversation;
				if (conversation && (res.needAbort || node.state === "running")) {
					try {
						await this.exec.stopConversation({ session: run.session, conversation });
					} catch (err) {
						this.log(`goal_met stopConversation ${node.id}: ${String(err)}`);
					}
				}
				if (!this.disposed && !this.abort.signal.aborted) {
					await this.backend.settleIntent({
						runId: run.id,
						nodeId: node.id,
						owner: "",
						outcomeState: "stopped",
						reason: "目标达成",
					});
				}
			} catch (err) {
				this.log(`goal_met cancel intent ${node.id}: ${String(err)}`);
			}
		}
		this.notifyRun(run.id);
	}

	private async plannerLoop(runId: string): Promise<void> {
		let first = true;
		let consecutivePlannerFails = 0;
		let observedNotifyVersion = this.notifyVersion(runId);
		while (!this.signal().aborted) {
			try {
				const beforeWait = await this.backend.getRun({ runId });
				if (!beforeWait || TERMINAL_RUN_STATUSES.has(beforeWait.status)) return;
				const heartbeatMs = Math.max(50, beforeWait.heartbeatSeconds * 1000);

				if (first || this.notifyVersion(runId) !== observedNotifyVersion) {
					first = false;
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

				const roundNo = run.roundNo + 1;
				run = (await this.backend.updateRun({ runId, patch: { roundNo } })) ?? { ...run, roundNo };
				overview = await this.backend.overview({ runId, triggerIds: drainedTriggers });
				const activeHints = overview.activeHints.map((h) => ({ id: h.id }));
				const roundStart = Date.now();

				const instructions = buildPlannerInstructions({
					run,
					scopeText: formatScopeForPrompt(run.scope),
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
					// A conversation with no model can never answer; retrying burns rounds and hides the real cause.
					if (/^no_model\b/i.test(plannerFailReason)) {
						await this.backend.updateRun({
							runId,
							patch: {
								status: "failed",
								completedAt: Date.now(),
								note: "会话未选择模型（no_model）：Planner/Worker 无法调用模型，请先给会话/任务选择模型后再启动蜂群",
							},
						});
						this.notifyRun(runId);
						return;
					}
					consecutivePlannerFails += 1;
					this.log(
						`planner turn failed (${consecutivePlannerFails}/5) on run ${runId}; keeping hints and backoff retry`,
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
