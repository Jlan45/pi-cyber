import assert from "node:assert/strict";
import test from "node:test";
import type { CreateRunInput, SessionExecutor, SessionTurnResult } from "../roam/lib/graph/backend.ts";
import { CyberGraphEngine, type CyberEngineOptions } from "../roam/lib/graph/engine.ts";
import type { NodeRow } from "../roam/lib/graph/types.ts";
import { MemoryGraphBackend } from "./helpers/memory-graph-backend.ts";

interface OpenCall {
	session: string;
	runId: string;
	nodeId?: string;
	role: "worker" | "planner";
	instructions: string;
	maxTurns: number;
	existingConversation?: string;
}

interface TurnCall {
	session: string;
	conversation: string;
	text: string;
	requestId: string;
	timeoutMs?: number;
}

interface FakeConversation {
	instructions: string;
	role: "worker" | "planner";
	nodeId?: string;
	maxTurns: number;
	turns: string[];
}

interface TurnContext {
	conversation: string;
	role: "worker" | "planner";
	nodeId?: string;
	text: string;
}

type TurnHandler = (args: TurnCall, ctx: TurnContext) => Promise<SessionTurnResult> | SessionTurnResult;

class FakeSessionExecutor implements SessionExecutor {
	readonly conversations = new Map<string, FakeConversation>();
	readonly openCalls: OpenCall[] = [];
	readonly turnCalls: TurnCall[] = [];
	readonly steerCalls: Array<{ session: string; conversation: string; text: string; requestId: string }> = [];
	readonly stopCalls: Array<{ session: string; conversation: string }> = [];
	readonly pendingTurns: Array<{
		conversation: string;
		text: string;
		resolve: (result: SessionTurnResult) => void;
	}> = [];
	private nextConv = 0;
	handler: TurnHandler = () => ({ status: "done", reason: "done", detail: "", text: "完成" });

	async openConversation(input: OpenCall): Promise<{ conversation: string }> {
		this.openCalls.push(structuredClone(input));
		let id = input.existingConversation ?? "";
		if (!id || !this.conversations.has(id)) {
			this.nextConv += 1;
			id = `conv-${this.nextConv}`;
		}
		const existing = this.conversations.get(id);
		this.conversations.set(id, {
			instructions: input.instructions,
			role: input.role,
			...(input.nodeId !== undefined
				? { nodeId: input.nodeId }
				: existing?.nodeId !== undefined
					? { nodeId: existing.nodeId }
					: {}),
			maxTurns: input.maxTurns,
			turns: existing?.turns ?? [],
		});
		return { conversation: id };
	}

	async runTurn(input: TurnCall): Promise<SessionTurnResult> {
		this.turnCalls.push(structuredClone(input));
		const conv = this.conversations.get(input.conversation);
		conv?.turns.push(input.text);
		const role = conv?.role ?? "worker";
		const nodeId = conv?.nodeId;
		let resolveExternal!: (result: SessionTurnResult) => void;
		const external = new Promise<SessionTurnResult>((resolve) => {
			resolveExternal = resolve;
		});
		const entry = { conversation: input.conversation, text: input.text, resolve: resolveExternal };
		this.pendingTurns.push(entry);
		try {
			const fromHandler = Promise.resolve().then(() =>
				this.handler(input, {
					conversation: input.conversation,
					role,
					...(nodeId !== undefined ? { nodeId } : {}),
					text: input.text,
				}),
			);
			return await Promise.race([fromHandler, external]);
		} finally {
			const idx = this.pendingTurns.indexOf(entry);
			if (idx >= 0) this.pendingTurns.splice(idx, 1);
		}
	}

	async steer(input: { session: string; conversation: string; text: string; requestId: string }): Promise<void> {
		this.steerCalls.push({ ...input });
	}

	async stopConversation(input: { session: string; conversation: string }): Promise<void> {
		this.stopCalls.push({ ...input });
		for (const pending of [...this.pendingTurns]) {
			if (pending.conversation === input.conversation) {
				pending.resolve({ status: "unanswered", reason: "aborted", detail: "stopped by user", text: "partial" });
			}
		}
	}

	resolvePending(matchTextOrConv: string, result: SessionTurnResult): number {
		let count = 0;
		for (const pending of [...this.pendingTurns]) {
			if (pending.conversation === matchTextOrConv || pending.text.includes(matchTextOrConv)) {
				pending.resolve(result);
				count++;
			}
		}
		return count;
	}

	turnsForNode(nodeId: string): TurnCall[] {
		const ids = new Set<string>();
		for (const [id, conv] of this.conversations) if (conv.nodeId === nodeId) ids.add(id);
		return this.turnCalls.filter((t) => ids.has(t.conversation));
	}

	plannerTurns(): TurnCall[] {
		const plannerConvs = new Set<string>();
		for (const [id, conv] of this.conversations) if (conv.role === "planner") plannerConvs.add(id);
		return this.turnCalls.filter((t) => plannerConvs.has(t.conversation));
	}
}

const SCOPE: CreateRunInput["scope"] = {
	engagement: "engine-test",
	authorization: "explicit",
	in_scope: ["example.com"],
	out_of_scope: [],
	notes: "",
	noise_profile: "balanced",
};

function makeRunInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput & { runId: string } {
	const id = overrides.id ?? crypto.randomUUID();
	return {
		id,
		runId: id,
		session: overrides.session ?? "sess-graph-test",
		goal: overrides.goal ?? "验证引擎目标",
		...(overrides.goals !== undefined ? { goals: overrides.goals } : {}),
		mode: overrides.mode ?? "pentest",
		scope: overrides.scope ?? SCOPE,
		workspaceDir: overrides.workspaceDir ?? "/tmp/engine-test",
		maxWorkers: overrides.maxWorkers ?? 2,
		maxTurns: overrides.maxTurns ?? 20,
		intentTimeoutSeconds: overrides.intentTimeoutSeconds ?? 5,
		maxRetries: overrides.maxRetries ?? 2,
		heartbeatSeconds: overrides.heartbeatSeconds ?? 3600,
		stopMode: overrides.stopMode ?? "exhaust_frontier",
		...(overrides.seedIntents !== undefined ? { seedIntents: overrides.seedIntents } : {}),
	};
}

function makeEngine(
	backend: MemoryGraphBackend,
	exec: SessionExecutor,
	overrides: Partial<CyberEngineOptions> = {},
): CyberGraphEngine {
	return new CyberGraphEngine({
		backend,
		exec,
		debounceMs: 10,
		reconcileMs: 25,
		leaseGraceMs: 100,
		retryBackoffMs: 10,
		wrapUpTurns: 4,
		...overrides,
	});
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 4000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await cond()) return;
		await delay(20);
	}
	assert.equal(await cond(), true, `waitFor 超时 (${timeoutMs}ms): ${label}`);
}

async function getIntent(backend: MemoryGraphBackend, runId: string, idOrSummary: string): Promise<NodeRow> {
	const nodes = await backend.listNodes({ runId, kind: "intent", limit: 5000 });
	const found = nodes.find((n) => n.id === idOrSummary || n.summary === idOrSummary);
	assert.ok(found, `intent 未找到: ${idOrSummary}`);
	return found;
}

test("1. 多 worker 真并行且同一 intent 绝不并发重复执行", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const active = new Set<string>();
	let maxConcurrent = 0;
	let overlap = false;
	const executions = new Map<string, number>();

	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner" || !ctx.nodeId) return { status: "done", reason: "done", detail: "", text: "plan" };
		const id = ctx.nodeId;
		if (active.has(id)) overlap = true;
		active.add(id);
		executions.set(id, (executions.get(id) ?? 0) + 1);
		maxConcurrent = Math.max(maxConcurrent, active.size);
		await delay(60);
		active.delete(id);
		return { status: "done", reason: "done", detail: "", text: `完成 ${id}` };
	};

	const started = await engine.startRun(
		makeRunInput({
			maxWorkers: 2,
			seedIntents: [
				{ summary: "方向 A：端口与服务枚举" },
				{ summary: "方向 B：Web 目录探测" },
				{ summary: "方向 C：认证机制分析" },
				{ summary: "方向 D：子域名收集" },
			],
		}),
	);

	await waitFor(
		async () => {
			const nodes = await backend.listNodes({ runId: started.runId, kind: "intent", states: ["done"] });
			return nodes.length === 4;
		},
		4000,
		"4 个 intent 全部 done",
	);

	assert.equal(overlap, false, "同一 intent 不应重叠执行");
	assert.equal(maxConcurrent, 2, "maxWorkers=2 应真并行跑满 2 个槽位");
	for (const id of started.seedIntentIds) {
		assert.equal(executions.get(id), 1, `intent ${id} 只应执行一次`);
	}
});

test("2. 事件驱动唤醒 planner（非心跳）且 prompt 包含触发变动", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	let workerFinishedAt = 0;
	let targetIntentId = "";
	const triggerPrompts: Array<{ at: number; text: string }> = [];
	const runInput = makeRunInput({
		maxWorkers: 1,
		heartbeatSeconds: 3600,
		seedIntents: [{ summary: "探测 Web 服务指纹" }],
	});
	const runId = runInput.id;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner") {
			if (_args.text.includes("本次触发本轮的实际变动")) {
				triggerPrompts.push({ at: Date.now(), text: _args.text });
			}
			return { status: "done", reason: "done", detail: "", text: "planner 无新增" };
		}
		await backend.recordFact({
			runId,
			summary: "发现 nginx 1.24 服务",
			fromNodeId: ctx.nodeId,
			callerConversation: ctx.conversation,
		});
		workerFinishedAt = Date.now();
		return { status: "done", reason: "done", detail: "", text: "已写回指纹事实" };
	};

	const started = await engine.startRun(runInput);
	targetIntentId = started.seedIntentIds[0]!;
	await waitFor(() => workerFinishedAt > 0, 2000, "worker 完成并写回事实");
	await waitFor(
		() => triggerPrompts.some((p) => p.text.includes(targetIntentId)),
		1000,
		"planner 在 1s 内被事件唤醒且看到触发 intent",
	);

	const hit = triggerPrompts.find((p) => p.text.includes(targetIntentId));
	assert.ok(hit);
	assert.ok(hit.at >= workerFinishedAt && hit.at - workerFinishedAt < 1000, "触发轮应紧跟 worker 完成而非 3600s 心跳");
});

test("3. intent 会话固定与暂停退回后续跑恢复原会话", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	let callNo = 0;
	const seenExisting: Array<string | undefined> = [];
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner" || !ctx.nodeId) return { status: "done", reason: "done", detail: "", text: "plan" };
		callNo++;
		if (callNo === 1) return new Promise<SessionTurnResult>(() => {});
		return { status: "done", reason: "done", detail: "", text: "续跑完成" };
	};
	const origOpen = exec.openConversation.bind(exec);
	exec.openConversation = async (input: OpenCall) => {
		if (input.role === "worker") seenExisting.push(input.existingConversation);
		return origOpen(input);
	};

	const { runId, seedIntentIds } = await engine.startRun(
		makeRunInput({ maxWorkers: 1, stopMode: "goal_met", seedIntents: [{ summary: "长耗时漏洞验证" }] }),
	);
	const intentId = seedIntentIds[0]!;
	await waitFor(() => callNo === 1, 2000, "首轮 worker 开始执行");
	const before = await getIntent(backend, runId, intentId);
	assert.notEqual(before.conversation, "");

	await engine.runControl({ runId, action: "pause" });
	await waitFor(
		async () => (await getIntent(backend, runId, intentId)).state === "open",
		2000,
		"暂停后退回 open",
	);
	const pausedNode = await getIntent(backend, runId, intentId);
	assert.equal(pausedNode.conversation, before.conversation, "暂停退回必须保留会话");

	await engine.runControl({ runId, action: "resume" });
	await waitFor(
		async () => (await getIntent(backend, runId, intentId)).state === "done",
		2000,
		"resume 后执行完成",
	);
	const doneNode = await getIntent(backend, runId, intentId);
	assert.equal(doneNode.conversation, before.conversation);
	assert.ok(seenExisting.length >= 2);
	assert.equal(seenExisting[seenExisting.length - 1], before.conversation, "续跑 openConversation 传原 conversation");
	const workerTurns = exec.turnCalls.filter((c) => c.conversation === before.conversation);
	assert.equal(workerTurns.length, 2);
	assert.ok(workerTurns[1]!.text.includes("【续跑】"));
});

test("4. goal_met 模式 proveGoal 达成后取消在跑 worker 并停止剩余 open intent", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	let secondStarted = false;
	const conversationsByKind: Record<string, string> = {};
	const runInput = makeRunInput({
		stopMode: "goal_met",
		maxWorkers: 2,
		seedIntents: [
			{ summary: "可达成目标的关键利用", priority: 10 },
			{ summary: "另一个长跑 worker 意图", priority: 9 },
			{ summary: "尚未领取的排队意图", priority: 8 },
		],
	});
	const runId = runInput.id;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner") return { status: "done", reason: "done", detail: "", text: "plan" };
		const instructions = exec.conversations.get(ctx.conversation)?.instructions ?? "";
		if (instructions.includes("可达成目标的关键利用")) {
			for (let i = 0; i < 200 && !secondStarted; i++) await delay(5);
			conversationsByKind.prover = ctx.conversation;
			await backend.proveGoal({ runId });
			return { status: "done", reason: "done", detail: "", text: "目标已实证达成" };
		}
		if (instructions.includes("另一个长跑")) {
			secondStarted = true;
			conversationsByKind.long = ctx.conversation;
			return new Promise<SessionTurnResult>(() => {});
		}
		conversationsByKind.extra = ctx.conversation;
		return { status: "done", reason: "done", detail: "", text: "不应执行" };
	};

	await engine.startRun(runInput);
	await waitFor(
		async () => (await backend.getRun({ runId }))?.status === "done",
		4000,
		"goal_met 后 run 变 done",
	);
	await delay(120);

	const nodes = await backend.listNodes({ runId, kind: "intent", limit: 5000 });
	const prover = nodes.find((n) => n.summary.includes("可达成"))!;
	const longNode = nodes.find((n) => n.summary.includes("长跑"))!;
	const queued = nodes.find((n) => n.summary.includes("排队"))!;
	assert.equal(prover.state, "done");
	assert.equal(longNode.state, "stopped", "在跑 worker intent 应为 stopped 而非 done/blocked");
	assert.equal(longNode.outcome?.status, "interrupted");
	assert.equal(queued.state, "stopped", "剩余 open intent 应被停止");
	assert.equal(conversationsByKind.extra, undefined, "剩余 open intent 不应被执行");
	assert.ok(conversationsByKind.long);
	assert.ok(exec.stopCalls.some((c) => c.conversation === conversationsByKind.long));
});

test("5. exhaust_frontier 模式 proveGoal 后不停止，跑完后续 frontier 再收敛 done", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	let goalMetAt = 0;
	const startedMetFlag: Record<string, boolean> = {};
	const runInput = makeRunInput({
		stopMode: "exhaust_frontier",
		maxWorkers: 1,
		goal: "先证明核心目标，再遍历剩余攻击面",
		seedIntents: [
			{ summary: "第一条 核心证明", priority: 10 },
			{ summary: "第二条 分支遍历", priority: 9 },
			{ summary: "第三条 深度遍历", priority: 8 },
		],
	});
	const runId = runInput.id;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner") return { status: "done", reason: "done", detail: "", text: "本轮 0 新方向" };
		const node = await backend.nodeDetail({ runId, nodeId: ctx.nodeId! });
		const summary = node.node?.summary ?? "";
		startedMetFlag[summary] = goalMetAt > 0;
		if (summary.includes("第一条")) {
			await backend.proveGoal({ runId });
			goalMetAt = Date.now();
		}
		await delay(30);
		return { status: "done", reason: "done", detail: "", text: `完成 ${summary}` };
	};

	await engine.startRun(runInput);
	await waitFor(
		async () => (await backend.getRun({ runId }))?.status === "done",
		5000,
		"exhaust_frontier 自动收敛 done",
	);
	const overview = await backend.overview({ runId });
	assert.ok(overview.goals.length > 0 && overview.goals.every((g) => g.state === "met"), "目标应已被标 met");
	const intents = await backend.listNodes({ runId, kind: "intent", limit: 5000 });
	assert.equal(intents.filter((n) => n.state === "done").length, 3);
	assert.equal(startedMetFlag["第二条 分支遍历"], true, "目标达成后第二条仍被领取执行");
	assert.equal(startedMetFlag["第三条 深度遍历"], true, "目标达成后第三条仍被领取执行");
	const run = await backend.getRun({ runId });
	assert.match(run?.note ?? "", /frontier/);
});

test("6. 目标全被 abandon 且无 active 意图时纯代码收尾 done，planner runTurn 为 0", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const created = await backend.createRun(
		makeRunInput({ goal: "多目标验证", goals: ["子目标 1", "子目标 2"], stopMode: "exhaust_frontier", maxWorkers: 1 }),
	);
	for (const goalId of created.goalIds) {
		await backend.controlGoal({ runId: created.runId, goalId, action: "abandon" });
	}
	await engine.start();
	await waitFor(
		async () => (await backend.getRun({ runId: created.runId }))?.status === "done",
		3000,
		"纯代码标 done",
	);
	const run = await backend.getRun({ runId: created.runId });
	assert.match(run?.note ?? "", /纯代码收尾/);
	assert.equal(exec.plannerTurns().length, 0, "纯代码门卫不应调用 planner LLM");
});

test("7. max_turns 触发 wrap-up 收尾轮再落 exhausted 且统计写回成果", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	let wrapPromptSeen = false;
	const runInput = makeRunInput({ maxWorkers: 1, seedIntents: [{ summary: "打满轮数的深测方向" }] });
	const runId = runInput.id;
	exec.handler = async (args, ctx) => {
		if (ctx.role === "planner") return { status: "done", reason: "done", detail: "", text: "plan" };
		if (args.text.includes("收尾")) {
			wrapPromptSeen = true;
			await backend.recordFact({
				runId,
				summary: "收尾阶段写回关键端口事实",
				fromNodeId: ctx.nodeId,
				callerConversation: ctx.conversation,
			});
			return { status: "done", reason: "done", detail: "", text: "收尾写回完成" };
		}
		return { status: "unanswered", reason: "max_turns", detail: "达到最大工具轮数", text: "已发现 8080 开放但未写回" };
	};

	await engine.startRun(runInput);
	await waitFor(
		async () => (await getIntent(backend, runId, "打满轮数的深测方向")).state === "exhausted",
		3000,
		"intent 落 exhausted",
	);
	const node = await getIntent(backend, runId, "打满轮数的深测方向");
	assert.equal(wrapPromptSeen, true, "应触发含「收尾」的 wrap-up prompt");
	assert.equal(node.outcome?.status, "exhausted");
	assert.ok((node.outcome?.wrote.facts ?? 0) >= 1, "wrap-up 写回的事实应计入 wrote.facts");
	const turns = exec.turnsForNode(node.id);
	assert.ok(turns.length >= 2);
	assert.ok(
		turns.every((turn) => turn.conversation === node.conversation),
		"wrap-up 应保持同一 conversation",
	);
});

test("8. 模型错误重试：前两次失败第三次成功 done；永远失败最终 blocked", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const attemptsByNode = new Map<string, number>();
	const runInput = makeRunInput({
		maxWorkers: 1,
		maxRetries: 2,
		seedIntents: [{ summary: "偶发失败的意图", priority: 10 }, { summary: "永远失败的意图", priority: 5 }],
	});
	const runId = runInput.id;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner" || !ctx.nodeId) return { status: "done", reason: "done", detail: "", text: "plan" };
		const n = (attemptsByNode.get(ctx.nodeId) ?? 0) + 1;
		attemptsByNode.set(ctx.nodeId, n);
		const detail = await backend.nodeDetail({ runId, nodeId: ctx.nodeId });
		if (detail.node?.summary.includes("偶发失败")) {
			if (n <= 2) return { status: "unanswered", reason: "provider_error", detail: "upstream 503", text: "" };
			return { status: "done", reason: "done", detail: "", text: "第三次尝试成功完成" };
		}
		return { status: "unanswered", reason: "provider_error", detail: "persistent 500", text: "error" };
	};

	await engine.startRun(runInput);
	await waitFor(
		async () => (await getIntent(backend, runId, "偶发失败的意图")).state === "done",
		4000,
		"偶发失败重试成功",
	);
	await waitFor(
		async () => (await getIntent(backend, runId, "永远失败的意图")).state === "blocked",
		4000,
		"永远失败落 blocked",
	);

	const flaky = await getIntent(backend, runId, "偶发失败的意图");
	assert.equal(attemptsByNode.get(flaky.id), 3);
	const flakyTurns = exec.turnsForNode(flaky.id);
	assert.equal(flakyTurns.length, 3);
	assert.ok(
		flakyTurns.every((turn) => turn.conversation === flaky.conversation),
		"重试复用同一 conversation",
	);

	const bad = await getIntent(backend, runId, "永远失败的意图");
	assert.equal(attemptsByNode.get(bad.id), 3);
	assert.ok(bad.blockedReason.length > 0, "blockedReason 非空");
	assert.ok(bad.blockedReason.includes("provider_error"));
	assert.ok(bad.outcome);
	assert.equal(bad.outcome?.status, "blocked");
});

test("8b. planner no_model 立即判 failed（不再空转 5 轮），note 写明未选模型", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec, { retryBackoffMs: 5000 });
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner") {
			return { status: "unanswered", reason: "no_model", detail: "conversation has no model", text: "" };
		}
		return { status: "done", reason: "done", detail: "", text: "unexpected worker" };
	};
	const runInput = makeRunInput({ maxWorkers: 1 });
	const runId = runInput.id;
	await engine.startRun(runInput);
	await waitFor(async () => (await backend.getRun({ runId }))?.status === "failed", 3000, "no_model 立即 failed");
	const run = await backend.getRun({ runId });
	assert.ok((run?.note ?? "").includes("no_model"), `note 含 no_model: ${run?.note}`);
	assert.ok((run?.note ?? "").includes("未选择模型"), `note 写明未选择模型: ${run?.note}`);
	assert.equal(exec.plannerTurns().length, 1, "no_model 不应重试 5 轮");
});

test("9. 忘调 submitOutcome 引擎兜底写 outcome；主动 submitOutcomeNote 保留 ruled_out", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const runInput = makeRunInput({
		maxWorkers: 2,
		seedIntents: [{ summary: "忘记汇报结局", priority: 10 }, { summary: "主动汇报 ruled_out", priority: 9 }],
	});
	const runId = runInput.id;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner" || !ctx.nodeId) return { status: "done", reason: "done", detail: "", text: "plan" };
		const detail = await backend.nodeDetail({ runId, nodeId: ctx.nodeId });
		if (detail.node?.summary.includes("主动汇报")) {
			await backend.submitOutcomeNote({
				runId,
				conversation: ctx.conversation,
				status: "ruled_out",
				reason: "已排除：无注入",
			});
			return { status: "done", reason: "done", detail: "", text: "测试结束" };
		}
		return { status: "done", reason: "done", detail: "", text: "已完成探测但忘记调用 submitOutcome" };
	};

	await engine.startRun(runInput);
	await waitFor(async () => {
		const a = await getIntent(backend, runId, "忘记汇报结局");
		const b = await getIntent(backend, runId, "主动汇报 ruled_out");
		return a.state === "done" && b.state === "done";
	}, 3000, "两条意图完成");

	const a = await getIntent(backend, runId, "忘记汇报结局");
	assert.ok(a.outcome, "引擎应兜底生成 outcome");
	assert.equal(a.outcome?.status, "explored");
	assert.ok(a.outcome?.summary);
	assert.ok(a.outcome?.summary.includes("已完成探测"));
	assert.equal(typeof a.outcome?.wrote.facts, "number");
	assert.equal(typeof a.outcome?.wrote.findings, "number");
	assert.equal(typeof a.outcome?.wrote.assets, "number");
	assert.equal(a.outcome?.reportedBy, "engine");

	const b = await getIntent(backend, runId, "主动汇报 ruled_out");
	assert.equal(b.outcome?.status, "ruled_out");
	assert.ok(b.outcome?.summary.includes("已排除：无注入"));
	assert.equal(b.outcome?.reportedBy, "worker");
});

test("10. steer 发送到对应会话；单 intent stop 后为 stopped 且不被其它 slot 再领", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const handlerCalls = new Map<string, number>();
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner" || !ctx.nodeId) return { status: "done", reason: "done", detail: "", text: "plan" };
		handlerCalls.set(ctx.nodeId, (handlerCalls.get(ctx.nodeId) ?? 0) + 1);
		return new Promise<SessionTurnResult>(() => {});
	};

	const { runId, seedIntentIds } = await engine.startRun(
		makeRunInput({
			maxWorkers: 2,
			seedIntents: [{ summary: "意图甲 steer 目标", priority: 10 }, { summary: "意图乙 并行占位", priority: 9 }],
		}),
	);
	const targetId = seedIntentIds[0]!;
	const otherId = seedIntentIds[1]!;
	await waitFor(
		async () =>
			(await getIntent(backend, runId, targetId)).state === "running" &&
			(await getIntent(backend, runId, otherId)).state === "running",
		2000,
	);
	const before = await getIntent(backend, runId, targetId);
	assert.ok(before.conversation);

	await engine.controlIntent({ runId, intentId: targetId, action: "steer", message: "优先检查鉴权绕过" });
	assert.equal(exec.steerCalls.length, 1);
	assert.equal(exec.steerCalls[0]?.conversation, before.conversation);
	assert.equal(exec.steerCalls[0]?.text, "优先检查鉴权绕过");

	await engine.controlIntent({ runId, intentId: targetId, action: "stop" });
	await waitFor(
		async () => (await getIntent(backend, runId, targetId)).state === "stopped",
		2000,
		"单 intent stop 落 stopped",
	);
	await delay(150);
	const after = await getIntent(backend, runId, targetId);
	assert.equal(after.state, "stopped");
	assert.equal(after.attempts, 1, "stopped intent 不应被再次 claim");
	assert.equal(handlerCalls.get(targetId), 1, "stopped intent 不应再次执行 worker turn");
});

test("11. 崩溃重启孤儿 running 回收重派；done 后人工直投复活；addHint 唤醒并消费", async (t) => {
	const backend = new MemoryGraphBackend();
	const exec = new FakeSessionExecutor();
	const engine = makeEngine(backend, exec);
	t.after(async () => {
		for (const pending of [...exec.pendingTurns]) {
			pending.resolve({ status: "unanswered", reason: "aborted", detail: "test dispose", text: "" });
		}
		await engine.dispose();
	});

	const runInput = makeRunInput({
		maxWorkers: 1,
		heartbeatSeconds: 3600,
		seedIntents: [{ summary: "崩溃前遗留的 running 意图", priority: 10 }],
	});
	const runId = runInput.id;
	const created = await backend.createRun(runInput);
	const legacyIntentId = created.seedIntentIds[0]!;
	await backend.patchNodeForTest(legacyIntentId, {
		state: "running",
		owner: "dead-process",
		leaseUntil: Date.now() + 60_000,
		attempts: 1,
		conversation: "conv-before-crash",
	});

	// 新引擎 start()：即使租约在未来也必须回收孤儿 running 为 open 再重派。
	await engine.start();
	await engine.start(); // 幂等 start，不应重复建循环
	await waitFor(
		async () => (await getIntent(backend, runId, legacyIntentId)).state === "done",
		3000,
		"孤儿 intent 被重派完成",
	);
	const recovered = await getIntent(backend, runId, legacyIntentId);
	assert.equal(recovered.attempts, 2, "回收后应重新 claim 一次");
	const openForLegacy = exec.openCalls.filter((c) => c.nodeId === legacyIntentId);
	assert.equal(openForLegacy.length, 1, "start 幂等，不应重复执行同一 intent");
	assert.equal(openForLegacy[0]?.existingConversation, "conv-before-crash", "崩溃恢复应沿用原 conversation 字符串");

	// 等 run 收敛为 done 后测试 addManualIntent 复活。
	await waitFor(
		async () => (await backend.getRun({ runId }))?.status === "done",
		4000,
		"frontier 收敛 run done",
	);
	let manualRan = 0;
	let plannerSawHint = false;
	exec.handler = async (_args, ctx) => {
		if (ctx.role === "planner") {
			if (_args.text.includes("请重点关注认证逻辑")) plannerSawHint = true;
			return { status: "done", reason: "done", detail: "", text: "planner 已读 hint" };
		}
		manualRan++;
		await delay(60);
		return { status: "done", reason: "done", detail: "", text: "人工直投完成" };
	};
	const manual = await engine.addManualIntent({ runId, summary: "人工直投复活方向", priority: 8 });
	assert.equal(manual.created, 1);
	const hint = await engine.addHint({ runId, text: "请重点关注认证逻辑" });
	const plannerBefore = exec.plannerTurns().length;
	await waitFor(
		() => exec.plannerTurns().length > plannerBefore || plannerSawHint,
		3000,
		"addHint 唤醒 planner",
	);
	await waitFor(() => manualRan >= 1, 3000, "人工直投意图被领取执行");
	await waitFor(async () => {
		const snap = await backend.snapshot({ runId });
		return snap.hints.find((h) => h.id === hint.id)?.state === "consumed";
	}, 3000, "hint 被 planner 消费标 consumed");
	await waitFor(
		async () => (await getIntent(backend, runId, manual.ids[0]!)).state === "done",
		3000,
		"人工直投 intent done",
	);
});

