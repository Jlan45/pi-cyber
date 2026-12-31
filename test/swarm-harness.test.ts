import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { CyberSessionKind } from "../roam/contract.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import type { NodeRow, RunRow } from "../roam/lib/graph/types.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
// Deliberately NO builtInPlugin("subagents"): proves the unified engine runs its own multi-agent loops.
const HARNESS_BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

let t: TestServer | undefined;
let h: TestHarness | undefined;
let tempRoot = "";
let stageRoot = "";

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		try {
			await t?.close(context);
		} finally {
			if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
			if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
			h = undefined;
			t = undefined;
		}
	}
});

async function readGraph<T>(fn: (store: Record<string, (a: { input: unknown }, c: Context) => Promise<unknown>>, ctx: Context) => Promise<T>): Promise<T> {
	assert.ok(t);
	return t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as Record<
			string,
			(a: { input: unknown }, c: Context) => Promise<unknown>
		>;
		return fn(store, ctx as unknown as Context);
	}, context);
}

async function poll<T>(label: string, ms: number, read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
	const deadline = Date.now() + ms;
	let last: T | undefined;
	while (Date.now() < deadline) {
		last = await read();
		if (ok(last)) return last;
		await new Promise((r) => setTimeout(r, 300));
	}
	throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 1200)}`);
}

const spares = (n: number) =>
	Array.from({ length: n }, (_, i) => fauxAssistantMessage([fauxText(`已完成方向核查 #${i}：无漏洞，记录并结束。`)]));

it("LLM swarm_* tools and Server engine share one path: multi-agent run converges without subagents plugin", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-engine-e2e-"));
	const wsDir = join(tempRoot, "rev-1");
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-stage-"));
	const staged = join(stageRoot, "pi-cyber");
	mkdirSync(staged, { recursive: true });
	cpSync(join(ROOT, "package.json"), join(staged, "package.json"));
	cpSync(join(ROOT, "roam"), join(staged, "roam"), { recursive: true });
	mkdirSync(join(staged, "src"), { recursive: true });
	cpSync(join(ROOT, "src/shared"), join(staged, "src/shared"), { recursive: true });
	mkdirSync(join(staged, "node_modules"), { recursive: true });
	cpSync(join(ROOT, "node_modules/typebox"), join(staged, "node_modules/typebox"), { recursive: true });

	t = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const store = await thingsStore(t.host, context);
	const thisDevice = (await store.placesIn(store.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice);

	h = await testHarness(
		t,
		{
			plugins: [staged, ...HARNESS_BUILTINS],
			location: { machine: thisDevice.thing as unknown as MachineId, folder: tempRoot as never },
			settings: "agent thing",
		},
		context,
	);

	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_enter", { mode: "reverse", workspace_dir: wsDir })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已进入逆向模式")]),
	]);
	assert.equal((await h.ask("Enter reverse", context)).status, "done");

	// 1) Main model calls swarm_start; engine starts Server planner loop + 2 worker slots on this session's worker.
	h.respond([
		fauxAssistantMessage([
			fauxToolCall("swarm_start", {
				goal: "统一引擎多 Agent 测试",
				mode: "reverse",
				max_workers: 2,
				max_turns_per_intent: 4,
				intent_timeout_seconds: 60,
				seed_intents: ["分析导出函数鉴权逻辑", "还原字符串解密例程"],
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已启动蜂群引擎任务")]),
		...spares(80),
	]);
	const r1 = await h.ask("启动蜂群", context);
	assert.equal(r1.status, "done");
	const toolTexts = h.results().map((r) => r.text).join("\n");
	const m = /runId=([0-9a-zA-Z-]+)/.exec(toolTexts);
	assert.ok(m?.[1], `swarm_start tool result contains runId: ${toolTexts.slice(0, 600)}`);
	const runId = m[1];

	// 2) Without built-in subagents plugin, workers still execute real conversations, settle outcomes, and converge.
	const finalRun = await poll("run converged to done", 60_000, async () => {
		return readGraph(async (s, ctx) => {
			const run = (await s.getRun!({ input: { runId } }, ctx)) as RunRow | null;
			const nodes = (await s.listNodes!({ input: { runId, kind: "intent" } }, ctx)) as NodeRow[];
			return { run, intents: nodes };
		});
	}, (v) => v.run?.status === "done" && v.intents.length === 2 && v.intents.every((n) => n.state === "done" || n.state === "blocked"));

	const intents = finalRun.intents;
	assert.equal(intents.length, 2, "faux planner produces no extra intents");
	assert.ok(intents.every((n) => n.outcome && n.conversation.length > 0), "each intent has outcome and its own session");
	const convs = new Set(intents.map((n) => n.conversation));
	assert.equal(convs.size, 2, "two parallel workers used two distinct conversations");

	// 3) swarm_status tool reads same persisted state; swarm_cancel stops via engine too.
	h.respond([
		fauxAssistantMessage([fauxToolCall("swarm_status", { run_id: runId })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("状态已查询")]),
		...spares(10),
	]);
	assert.equal((await h.ask("查状态", context)).status, "done");
	const statusText = h.results().map((r) => r.text).join("\n");
	assert.ok(statusText.includes(runId), `swarm_status references the same runId: ${statusText.slice(0, 400)}`);

	h.respond([
		fauxAssistantMessage([
			fauxToolCall("swarm_dispatch", {
				goal: "兼容入口第二任务",
				tasks: [{ role: "analyst", title: "t1", prompt: "第三方向投递" }],
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已投递到统一引擎")]),
		...spares(60),
	]);
	const r3 = await h.ask("兼容投递", context);
	assert.equal(r3.status, "done");
	const dispatchText = h.results().map((r) => r.text).join("\n");
	const m2 = /runId=([0-9a-zA-Z-]+)/g.exec(dispatchText.slice(toolTexts.length)) ?? /统一引擎蜂群 runId=([0-9a-zA-Z-]+)/.exec(dispatchText);
	// Second run exists in store: verify a new run id != runId was created by swarm_dispatch.
	const runs = await readGraph(async (s, ctx) => (await s.listRuns!({ input: { limit: 20 } }, ctx)) as RunRow[]);
	const second = runs.find((r) => r.id !== runId && r.goal === "兼容入口第二任务");
	assert.ok(second, `swarm_dispatch created a run on the Server engine (${m2 ? m2[1] : "none"}); runs=${runs.map((r) => r.goal).join(",")}`);

	h.respond([
		fauxAssistantMessage([fauxToolCall("swarm_cancel", { run_id: second.id })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已停止")]),
		...spares(10),
	]);
	assert.equal((await h.ask("停止蜂群", context)).status, "done");
	await poll("second run stopped", 20_000, async () => {
		return readGraph(async (s, ctx) => (await s.getRun!({ input: { runId: second.id } }, ctx)) as RunRow | null);
	}, (r) => r?.status === "stopped");
});

it("swarm_start works in a session that never entered a Cyber mode: review run, silent mode-off Cyber thing", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-review-"));
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-review-stage-"));
	const staged = join(stageRoot, "pi-cyber");
	mkdirSync(staged, { recursive: true });
	cpSync(join(ROOT, "package.json"), join(staged, "package.json"));
	cpSync(join(ROOT, "roam"), join(staged, "roam"), { recursive: true });
	mkdirSync(join(staged, "src"), { recursive: true });
	cpSync(join(ROOT, "src/shared"), join(staged, "src/shared"), { recursive: true });
	mkdirSync(join(staged, "node_modules"), { recursive: true });
	cpSync(join(ROOT, "node_modules/typebox"), join(staged, "node_modules/typebox"), { recursive: true });

	t = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const store = await thingsStore(t.host, context);
	const thisDevice = (await store.placesIn(store.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice);

	// No cyber_enter, no Cyber thing held: a plain session that only has a model.
	h = await testHarness(
		t,
		{
			plugins: [staged, ...HARNESS_BUILTINS],
			location: { machine: thisDevice.thing as unknown as MachineId, folder: tempRoot as never },
			settings: "agent thing",
		},
		context,
	);

	// The model asks for a plain multi-agent review with no mode argument: swarm_start must be offered and start a review run.
	h.respond([
		fauxAssistantMessage([
			fauxToolCall("swarm_start", {
				goal: "全量代码审查：逐模块核验错误处理",
				max_workers: 1,
				max_turns_per_intent: 2,
				intent_timeout_seconds: 60,
				seed_intents: ["核验入口模块的错误分支"],
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已启动审查蜂群")]),
		...spares(60),
	]);
	const r1 = await h.ask("做多 Agent 代码审查", context);
	assert.equal(r1.status, "done");
	const toolTexts = h.results().map((r) => r.text).join("\n");
	assert.ok(!/错误: .*swarm_start/.test(toolTexts), `swarm_start must be offered without a Cyber thing: ${toolTexts.slice(0, 600)}`);
	const m = /runId=([0-9a-zA-Z-]+)/.exec(toolTexts);
	assert.ok(m?.[1], `swarm_start tool result contains runId: ${toolTexts.slice(0, 600)}`);
	assert.ok(toolTexts.includes("mode=review"), `tool result names the review mode: ${toolTexts.slice(0, 600)}`);
	const runId = m[1];

	// The run is a review run recorded against a Cyber thing of this session (made silently with mode "off").
	const run = await readGraph(async (s, ctx) => (await s.getRun!({ input: { runId } }, ctx)) as RunRow | null);
	assert.ok(run, "run persisted");
	assert.equal(run.mode, "review");
	assert.ok(run.thing, `review run is recorded against the session's Cyber thing: ${JSON.stringify(run).slice(0, 300)}`);
	assert.equal(run.session, String(h.session));
	const sessionWorkspace = h.workspace;
	const madeRef = (await t.host.root(async (ctx) => {
		const ref = await ctx.get(
			CyberSessionKind.contract,
			{ workspace: sessionWorkspace, thing: run.thing } as never,
			{ readyTimeout: 3000 },
		);
		return (ref as unknown as { cyber?: { value?: { mode?: string; workspaceDir?: string } } }).cyber?.value;
	}, context)) as { mode?: string; workspaceDir?: string } | undefined;
	assert.equal(madeRef?.mode, "off", "silently made Cyber thing stays in mode off (no Cyber mode entered)");
	assert.ok(!madeRef?.workspaceDir, "no workspace bound on the silently made Cyber thing");

	// Review runs still converge through the same Server engine loops.
	await poll("review run converged", 60_000, async () => {
		return readGraph(async (s, ctx) => {
			const r = (await s.getRun!({ input: { runId } }, ctx)) as RunRow | null;
			const nodes = (await s.listNodes!({ input: { runId, kind: "intent" } }, ctx)) as NodeRow[];
			return { run: r, intents: nodes };
		});
	}, (v) => v.run?.status === "done" && v.intents.length === 1 && (v.intents[0]?.state === "done" || v.intents[0]?.state === "blocked"));
});
