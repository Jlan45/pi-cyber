import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Context, type ThingId, withTicks } from "@earendil-works/pi-roam/v1";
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
import type { CyberGuiData, CyberStateData, CustomMcpEntry, GuiEngageInput } from "../roam/contract.ts";
import { CyberSessionKind } from "../roam/contract.ts";
import { makeCyberHooks } from "../roam/lib/guards.ts";
import { makeOp } from "../roam/lib/op-types.ts";
import type { SwarmRoamRuntime } from "../roam/lib/swarm-runtime.ts";
import { cyberPlugin } from "../roam/plugin.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HARNESS_BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

interface KindRef {
	cyber?: { value: CyberStateData };
	gui?: { value: CyberGuiData };
	engageGui: (args: GuiEngageInput, ctx: unknown) => Promise<CyberStateData>;
	setCustomMcpsGui: (args: { entries: CustomMcpEntry[] }, ctx: unknown) => Promise<CyberStateData>;
	enqueueOp: (args: { kind: string; payload: string }, ctx: unknown) => Promise<CyberStateData>;
}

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
			cyberThingId = undefined;
		}
	}
});

let cyberThingId: ThingId | undefined;

const BY = { kind: "plugin" as const, plugin: cyberPlugin.name };

async function startFixture() {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-worker-gui-"));
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-worker-gui-stage-"));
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

	const made = await store.make(
		{
			kind: CyberSessionKind.name,
			name: "Cyber GUI ops test",
			workspace: h.workspace,
			input: { mode: "reverse" },
			by: BY,
		},
		context,
	);
	const thingId = (typeof made === "object" && made !== null && "thing" in made
		? (made as { thing: ThingId }).thing
		: made) as ThingId;
	await store.setRole(
		{
			workspace: h.workspace,
			thing: thingId,
			party: { kind: "agent", session: h.session },
			role: "editor",
			source: BY,
			by: BY,
		},
		context,
	);
	await h.held(thingId, () => true, context);
	cyberThingId = thingId;
	return { thisDevice, store, thingId };
}

async function callKind<T>(fn: (ref: KindRef, ctx: Context) => Promise<T>): Promise<T> {
	assert.ok(t && h && cyberThingId, "fixture started");
	return t.host.root(async (ctx) => {
		const raw = await ctx.get(CyberSessionKind.contract, { workspace: h!.workspace, thing: cyberThingId } as never);
		const editRef = withTicks(raw, "edit") ?? raw;
		return fn(editRef as unknown as KindRef, ctx as unknown as Context);
	}, context);
}

async function pollUntil<T>(label: string, timeoutMs: number, read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: T | undefined;
	while (Date.now() < deadline) {
		last = await read();
		if (ok(last)) return last;
		await new Promise((r) => setTimeout(r, 300));
	}
	throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 1500)}`);
}

async function engageReverse(thisDeviceThing: string, wsDir: string, name: string): Promise<CyberStateData> {
	return callKind(async (ref, ctx) => {
		try {
			return await ref.engageGui({ mode: "reverse", machine: thisDeviceThing, workspaceDir: wsDir, name }, ctx);
		} catch {
			return await ref.engageGui({ mode: "reverse", machine: "local", workspaceDir: wsDir, name }, ctx);
		}
	});
}

it("worker guards block sibling swarm control and cyber_off for registered worker conversations", async () => {
	const binding = {
		workerId: "w-1",
		agentName: "w-1",
		role: "triage-scout",
		mode: "reverse" as const,
		runId: "r-1",
		subscribedTopics: ["*"],
		title: "t",
		prompt: "p",
		timeoutSec: 60,
		status: "running" as const,
		lastReport: "",
	};
	const runtime = {
		workerOf: (id: string) => (id === "worker-conv" ? binding : undefined),
	} as unknown as SwarmRoamRuntime;
	const [before] = makeCyberHooks({ runtime, currentState: () => null, resolveEnv: async () => undefined });
	const run = (before as unknown as { handlers: { beforeTool: (c: object, a: object, ctx: Context) => Promise<{ block?: string } | undefined> } }).handlers.beforeTool;
	const api = { conversationId: "worker-conv", taskId: "t1", memo: async () => undefined };
	for (const name of ["swarm_dispatch", "swarm_cancel", "swarm_directive", "cyber_off"]) {
		const res = await run({ name, id: "c1", arguments: {} }, api, context);
		assert.ok(res?.block, `${name} blocked for worker`);
	}
	const okRes = await run({ name: "swarm_status", id: "c2", arguments: {} }, api, context);
	assert.equal(okRes, undefined);
});

it("executes GUI MCP start/stop ops on the worker pool, updates gui.mcpServers, and exposes code-mode tools", async () => {
	const { thisDevice } = await startFixture();
	const wsDir = join(tempRoot, "gui-mcp-ws");
	const scriptPath = join(tempRoot, "tiny-gui-ops-mcp.mjs");
	writeFileSync(
		scriptPath,
		`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.id === null) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tiny-test", version: "1.0.0" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping_test", description: "Echo", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "PONG:" + (m.params?.arguments?.value ?? "") }], isError: false } });
});
`,
	);
	mkdirSync(join(wsDir, ".cyber"), { recursive: true });
	writeFileSync(
		join(wsDir, ".cyber", "tools.json"),
		JSON.stringify({
			tools: [
				{
					name: "tiny-test",
					description: "Tiny MCP",
					command: process.execPath,
					args: [scriptPath],
					mcp: { timeout: 30, startupTimeoutSec: 30 },
				},
			],
		}),
	);

	const engaged = await engageReverse(String(thisDevice.thing), wsDir, "gui-mcp-eng");
	assert.equal(engaged.mode, "reverse");

	await callKind(async (ref, ctx) => {
		await ref.setCustomMcpsGui(
			{
				entries: [
					{
						name: "tiny-test",
						startCommand: `'${process.execPath}' '${scriptPath}'`,
						timeoutSec: 30,
						enabled: true,
					},
				],
			},
			ctx,
		);
		return ref.enqueueOp(makeOp.mcpStart("tiny-test"), ctx);
	});

	const readGui = () =>
		callKind(async (ref) => {
			if (!ref.gui?.value) throw new Error("gui state member missing on edit ref");
			return JSON.parse(JSON.stringify(ref.gui.value)) as CyberGuiData;
		});

	const runningGui = await pollUntil(
		"tiny-test MCP running and op cleared",
		25_000,
		async () => {
			const g = await readGui();
			const bad = g.mcpServers.find((s) => s.name === "tiny-test" && s.status === "error");
			if (bad && g.pendingOps.length === 0) throw new Error(`tiny-test error: ${bad.lastError} notice=${g.notice.text}`);
			return { ...g, mcpServers: g.mcpServers.filter((s) => s.status !== "stopped") };
		},
		(g) => g.mcpServers.some((s) => s.name === "tiny-test" && s.status === "running") && g.pendingOps.length === 0,
	);
	const fullGuiAfterStart = await readGui();
	const fullRow = fullGuiAfterStart.mcpServers.find((s) => s.name === "tiny-test")!;
	assert.ok(fullRow.tools.includes("ping_test"), `tools listed: ${fullRow.tools.join(",")}`);
	const row = runningGui.mcpServers.find((s) => s.name === "tiny-test")!;
	assert.ok(row.tools.includes("ping_test"), `tools listed: ${row.tools.join(",")}`);

	h!.respond([
		fauxAssistantMessage(
			[fauxToolCall("codemode", { code: "const r = await tools.mcp__tiny_test__ping_test({ value: 'gui-mcp' }); return JSON.stringify(r);" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Called ping.")]),
	]);
	const r3 = await h!.ask("Call ping_test", context);
	assert.equal(r3.status, "done");
	const pingOut = h!.results().map((r) => r.text).join("\n");
	assert.ok(pingOut.includes("PONG:gui-mcp"), `code-mode MCP tool returned PONG: ${pingOut.slice(0, 1000)}`);

	await callKind(async (ref, ctx) => ref.enqueueOp(makeOp.mcpStop("tiny-test"), ctx));
	await pollUntil(
		"tiny-test MCP stopped and op cleared",
		20_000,
		readGui,
		(g) => g.mcpServers.some((s) => s.name === "tiny-test" && s.status === "stopped") && g.pendingOps.length === 0,
	);
});

it("executes GUI swarm dispatch/directive/refresh/cancel ops via Durable worker conversations without an orchestrator turn", async () => {
	const { thisDevice } = await startFixture();
	const wsDir = join(tempRoot, "gui-swarm-ws");
	const engaged = await engageReverse(String(thisDevice.thing), wsDir, "gui-swarm-eng");
	assert.equal(engaged.mode, "reverse");

	// Pre-load faux answers so worker conversations get model replies without any coordinator chat turn.
	h!.respond(
		Array.from({ length: 10 }, () => fauxAssistantMessage([fauxText("Worker analysis report PONG")])),
	);

	const readGui = () =>
		callKind(async (ref) => {
			if (!ref.gui?.value) throw new Error("gui state member missing on edit ref");
			return JSON.parse(JSON.stringify(ref.gui.value)) as CyberGuiData;
		});

	await callKind(async (ref, ctx) =>
		ref.enqueueOp(
			makeOp.swarmDispatch({
				goal: "GUI 蜂群测试",
				tasks: [{ role: "triage-scout", title: "T1", prompt: "Briefly analyze strings of any static file or reply PONG." }],
				maxConcurrency: 1,
			}),
			ctx,
		),
	);

	const boardGui = await pollUntil(
		"swarmBoard populated and dispatch op cleared",
		20_000,
		readGui,
		(g) => g.swarmBoard.runId.length > 0 && g.swarmBoard.workers.length >= 1 && g.pendingOps.length === 0,
	);
	const runId = boardGui.swarmBoard.runId;
	const workerId = boardGui.swarmBoard.workers[0]!.workerId;
	assert.ok(boardGui.swarmBoard.workers[0]!.conversationId, "worker has conversationId");
	assert.ok(Array.isArray(boardGui.swarmBoard.facts) && Array.isArray(boardGui.swarmBoard.proposals));

	// Verify live report/status sync from worker conversation context.
	await pollUntil(
		"worker report synced with PONG",
		20_000,
		readGui,
		(g) => g.swarmBoard.workers.some((w) => w.workerId === workerId && (w.report.includes("PONG") || w.status === "completed")),
	);

	h!.respond(Array.from({ length: 6 }, () => fauxAssistantMessage([fauxText("Worker directive ack PONG")])));
	await callKind(async (ref, ctx) =>
		ref.enqueueOp(makeOp.swarmDirective({ message: "补充信息", targetWorker: workerId, runId }), ctx),
	);
	await pollUntil("swarmDirective op cleared", 20_000, readGui, (g) => g.pendingOps.length === 0);

	await callKind(async (ref, ctx) => ref.enqueueOp(makeOp.swarmRefresh(runId), ctx));
	await pollUntil("swarmRefresh op cleared", 20_000, readGui, (g) => g.pendingOps.length === 0);

	await callKind(async (ref, ctx) => ref.enqueueOp(makeOp.swarmCancel(runId), ctx));
	const cancelled = await pollUntil(
		"swarm cancelled and op cleared",
		20_000,
		readGui,
		(g) =>
			g.pendingOps.length === 0 &&
			(g.swarmBoard.status === "cancelled" || g.swarmBoard.workers.some((w) => w.status === "cancelled")),
	);
	for (const w of cancelled.swarmBoard.workers) {
		assert.notEqual(w.status, "running");
		assert.notEqual(w.status, "queued");
	}
});
