import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Context, type ThingId } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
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
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { CyberSessionKind } from "../roam/contract.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import { plannerRoleMarker, workerRoleMarker } from "../roam/lib/graph/rules.ts";
import type { AssetRow, EdgeRow, NodeRow, RunRow } from "../roam/lib/graph/types.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

const pluginAuthor: InputAuthor = {
	kind: "plugin",
	plugin: "jlan45.cyber" as Extract<InputAuthor, { kind: "plugin" }>["plugin"],
	name: "graph-tools-test",
};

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

type StoreWire = Record<string, (a: { input: unknown }, c: Context) => Promise<unknown>>;

async function runConversationTurn(open: OpenHarness, convKey: string, prompt: string, reqId: string) {
	const subId = await open.submit(convKey as never, { text: prompt, requestId: reqId, author: pluginAuthor }, context);
	const sub = await open.durable.submission(subId, context);
	assert.ok(sub, "submission exists");
	return sub.wait(context);
}

it("graph worker/planner conversations get cyber_graph tools, run them via server RPC, enforce role guards and record traces", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-graph-tools-"));
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-graph-tools-stage-"));
	const staged = join(stageRoot, "pi-cyber");
	mkdirSync(staged, { recursive: true });
	cpSync(join(ROOT, "package.json"), join(staged, "package.json"));
	cpSync(join(ROOT, "roam"), join(staged, "roam"), { recursive: true });
	mkdirSync(join(staged, "src"), { recursive: true });
	cpSync(join(ROOT, "src/shared"), join(staged, "src/shared"), { recursive: true });
	mkdirSync(join(staged, "node_modules"), { recursive: true });
	cpSync(join(ROOT, "node_modules/typebox"), join(staged, "node_modules/typebox"), { recursive: true });

	t = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const things = await thingsStore(t.host, context);
	const thisDevice = (await things.placesIn(things.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice);

	// Default fixture settings: session's model comes from fixture so h.respond drives all its conversations deterministically.
	h = await testHarness(
		t,
		{
			plugins: [staged, ...BUILTINS],
			location: { machine: thisDevice.thing as unknown as MachineId, folder: tempRoot as never },
		},
		context,
	);

	const made = await things.make(
		{
			kind: CyberSessionKind.name,
			name: "Graph tools harness",
			workspace: h.workspace,
			input: { mode: "pentest" },
			by: { kind: "plugin", plugin: "jlan45.cyber" },
		} as never,
		context,
	);
	const cyberThingId = (typeof made === "object" && made && "thing" in made ? (made as { thing: ThingId }).thing : made) as ThingId;
	await things.setRole(
		{
			workspace: h.workspace,
			thing: cyberThingId,
			party: { kind: "agent", session: h.session },
			role: "editor",
			source: { kind: "plugin", plugin: "jlan45.cyber" },
			by: { kind: "plugin", plugin: "jlan45.cyber" },
		} as never,
		context,
	);
	await h.held(cyberThingId, () => true, context);

	const open = await h.harness(context);
	// Wait until Cyber part is active on root agent so new conversations snapshot Cyber extension in their defaults.
	const root0 = await open.durable.root(context);
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const agent = await root0.agent(context);
		if (agent.tools.some((tool) => tool.name === "cyber_graph_overview")) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	{
		const agent = await root0.agent(context);
		assert.ok(agent.tools.some((tool) => tool.name === "cyber_graph_overview"), "Cyber graph tools active on session worker");
	}

	// Create a run row directly in store and mark paused so no background engine loops consume the faux queue.
	const scope = {
		engagement: "gt-harness",
		authorization: "explicit",
		in_scope: ["example.com"],
		out_of_scope: [],
		notes: "",
		noise_profile: "balanced",
	};
	const setup = await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		const created = (await store.createRun!(
			{
				input: {
					id: crypto.randomUUID(),
					session: String(h!.session),
					goal: "验证图工具链路",
					mode: "pentest",
					scope,
					workspaceDir: tempRoot,
					maxWorkers: 1,
					maxTurns: 12,
					intentTimeoutSeconds: 60,
					maxRetries: 0,
					heartbeatSeconds: 600,
					stopMode: "exhaust_frontier",
					seedIntents: [{ summary: "分析登录接口参数" }],
				},
			},
			ctx,
		)) as { runId: string; seedIntentIds: string[] };
		await store.updateRun!({ input: { runId: created.runId, patch: { status: "paused", paused: true } } }, ctx);
		return created;
	}, context);
	const runId = setup.runId;
	const nodeId = setup.seedIntentIds[0]!;

	// --- Worker conversation on this testHarness worker ---
	const wConv = await open.durable.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				instructions: `${workerRoleMarker(runId, nodeId)}\n你是蜂群 Worker，按角色纪律使用 cyber_graph_* 工具写回结果。`,
				maxTurns: 12,
			},
		},
		context,
	);
	const wKey = String(conversationKey(wConv.id));
	{
		const wa = await wConv.agent(context);
		assert.ok(wa.tools.some((t) => t.name === "cyber_graph_record_fact"), "worker conversation has cyber_graph_record_fact in agent.tools");
	}
	await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		await store.setNodeConversation!({ input: { runId, nodeId, conversation: wKey } }, ctx);
	}, context);

	h.respond([
		fauxAssistantMessage([
			fauxToolCall("cyber_graph_insert_assets", {
				assets: [{ type: "endpoint", url: "https://example.com/login", method: "POST" }],
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([
			fauxToolCall("cyber_graph_record_fact", {
				summary: "登录表单带 CSRF token 字段 csrf_tok",
				detail: "GET /login 返回隐藏字段",
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([
			fauxToolCall("cyber_graph_submit_outcome", {
				status: "explored",
				reason: "已探明登录表单字段，未发现直接注入点",
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已完成登录接口探查")]),
	]);
	const rec1 = await runConversationTurn(open, wKey, "开始执行意图", "w-t1");
	assert.equal(rec1.status, "done", `worker turn1 settled: ${JSON.stringify(rec1)}`);

	// Worker turn 2: forbidden tools must be blocked by beforeTool guard (also via real ToolTask).
	h.respond([
		fauxAssistantMessage([fauxToolCall("swarm_start", { goal: "worker乱启蜂群" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("cyber_graph_add_intent", { summary: "worker自派方向" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("pentest_set_scope", { in_scope: ["evil.invalid"] })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("pentest_set_execution", { action: "use", name: "local" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("护栏测试完毕")]),
	]);
	const rec2 = await runConversationTurn(open, wKey, "尝试被禁操作", "w-t2");
	assert.equal(rec2.status, "done");

	// Planner conversation on this testHarness worker.
	const pConv = await open.durable.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				instructions: `${plannerRoleMarker(runId)}\n你是蜂群 Planner，只使用规划工具。`,
				maxTurns: 12,
			},
		},
		context,
	);
	const pKey = String(conversationKey(pConv.id));
	await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		await store.updateRun!({ input: { runId, patch: { plannerConversation: pKey } } }, ctx);
	}, context);

	const factIdPreview = await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		const nodes = (await store.listNodes!({ input: { runId, kind: "fact" } }, ctx)) as NodeRow[];
		return nodes.find((n) => n.state === "confirmed")!.id;
	}, context);

	h.respond([
		fauxAssistantMessage([
			fauxToolCall("cyber_graph_add_intent", {
				summary: "基于CSRF表单事实验证越权修改密码",
				parent_ids: [factIdPreview],
				priority: 7,
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("cyber_graph_record_fact", { summary: "planner试图替worker写事实" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo planner-should-not-run" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Planner 已派发新方向")]),
	]);
	const recP = await runConversationTurn(open, pKey, "规划下一轮", "p-t1");
	assert.equal(recP.status, "done");

	const afterAll = await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		const nodes = (await store.listNodes!({ input: { runId, limit: 100 } }, ctx)) as NodeRow[];
		const edges = (await store.listEdges!({ input: { runId } }, ctx)) as EdgeRow[];
		const assets = (await store.listAssets!({ input: { query: "example.com/login" } }, ctx)) as AssetRow[];
		const tr = (await store.getTrace!({ input: { runId, node: nodeId, limit: 300 } }, ctx)) as { steps: Array<{ kind: string; tool: string }> };
		const runs = (await store.listRuns!({ input: { limit: 50 } }, ctx)) as RunRow[];
		return { nodes, edges, assets, tr, runs };
	}, context);

	const facts = afterAll.nodes.filter((n) => n.kind === "fact" && n.state === "confirmed");
	assert.equal(facts.length, 1, `only worker wrote the 1 confirmed fact (planner record_fact blocked): ${JSON.stringify(facts.map((f) => f.summary))}`);
	assert.ok(facts[0]!.summary.includes("CSRF"));
	assert.ok(afterAll.assets.some((a) => a.type === "endpoint" && a.method === "POST"), "insert_assets created canonical POST endpoint");
	assert.ok(afterAll.edges.some((e) => e.src === nodeId && e.rel === "yields" && e.dst === facts[0]!.id), "intent --yields--> fact edge written");
	const wNode = afterAll.nodes.find((n) => n.id === nodeId)!;
	assert.equal(wNode.outcomeNote?.status, "explored", "worker submit_outcome wrote outcomeNote");

	const intents = afterAll.nodes.filter((n) => n.kind === "intent");
	assert.equal(intents.length, 2, `only planner added 1 new intent (worker add_intent blocked): ${JSON.stringify(intents.map((i) => i.summary))}`);
	const newIntent = intents.find((n) => n.id !== nodeId)!;
	assert.equal(newIntent.priority, 7);
	assert.deepEqual(newIntent.parentIds, [facts[0]!.id]);
	assert.ok(afterAll.edges.some((e) => e.src === facts[0]!.id && e.dst === newIntent.id && e.rel === "derived_from"));
	assert.ok(!afterAll.runs.some((r) => r.goal === "worker乱启蜂群"), "worker swarm_start blocked");

	const tracedTools = afterAll.tr.steps.filter((s) => s.kind === "tool_result").map((s) => s.tool);
	assert.ok(
		tracedTools.includes("cyber_graph_record_fact") &&
			tracedTools.includes("cyber_graph_insert_assets") &&
			tracedTools.includes("swarm_start") &&
			tracedTools.includes("pentest_set_scope"),
		`afterTool recorded full tool call trace incl blocked attempts: ${tracedTools.join(",")}`,
	);
});
