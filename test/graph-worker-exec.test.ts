import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context, RegistryValue } from "@earendil-works/pi-roam/v1";
import type { Holding, KnownSettings, OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { CyberSessionKind, DEFAULT_CYBER_STATE } from "../roam/contract.ts";
import type { CyberScope } from "../roam/lib/core/scope-core.ts";
import { GRAPH_TOOL_NAMES, makeGraphAgentTools } from "../roam/lib/graph/agent-tools.ts";
import {
	decideGraphBeforeTool,
	makeGraphGuardHooks,
	PLANNER_ALLOWED_TOOLS,
} from "../roam/lib/graph/guard-hooks.ts";
import {
	parseGraphRoleMarker,
	plannerRoleMarker,
	workerRoleMarker,
} from "../roam/lib/graph/rules.ts";
import { makeWorkerExecHandlers, SWARM_AGENT_NAME_PREFIX, swarmAgentName } from "../roam/lib/graph/worker-exec.ts";
import { showsCyberSlashHelp } from "../roam/worker.ts";

const TEST_CONTEXT = {
	abortSignal: undefined,
	telemetry: {},
	value: () => undefined,
} as unknown as Context;

const PENTEST_SCOPE: CyberScope = {
	engagement: "test",
	authorization: "explicit",
	in_scope: ["allowed.com", "*.allowed.com"],
	out_of_scope: ["bad.com"],
	notes: "",
	noise_profile: "balanced",
	enforcement: "block",
};

const PLANNER_MARKER = { role: "planner" as const, runId: "r-plan" };
const WORKER_MARKER = { role: "worker" as const, runId: "r-work", nodeId: "node-1" };

test("decideGraphBeforeTool: null marker passes everything through", () => {
	assert.equal(decideGraphBeforeTool({ marker: null, toolName: "bash", args: { command: "id" } }), undefined);
	assert.equal(
		decideGraphBeforeTool({ marker: null, toolName: "cyber_graph_add_intent", args: {} }),
		undefined,
	);
});

test("decideGraphBeforeTool: planner allows only the 13 planning/trace tools", () => {
	assert.equal(PLANNER_ALLOWED_TOOLS.length, 13);
	for (const toolName of PLANNER_ALLOWED_TOOLS) {
		assert.equal(decideGraphBeforeTool({ marker: PLANNER_MARKER, toolName, args: {} }), undefined, toolName);
	}
	for (const toolName of [
		"bash",
		"write",
		"read",
		"mcp__x__get_y",
		"cyber_graph_insert_assets",
		"cyber_graph_record_fact",
		"cyber_graph_add_finding",
		"cyber_graph_submit_outcome",
	]) {
		const res = decideGraphBeforeTool({ marker: PLANNER_MARKER, toolName, args: {} });
		assert.ok(res?.block && res.block.length > 0, `planner should block ${toolName}`);
	}
});

test("decideGraphBeforeTool: worker allows writeback/trace tools and read-only MCP, blocks planner/control tools", () => {
	for (const toolName of [
		"cyber_graph_record_fact",
		"cyber_graph_submit_outcome",
		"cyber_graph_insert_assets",
		"cyber_graph_add_finding",
		"cyber_graph_search_traces",
		"cyber_graph_get_trace",
		"mcp__ida__decompile_function",
		"read",
	]) {
		assert.equal(decideGraphBeforeTool({ marker: WORKER_MARKER, toolName, args: {} }), undefined, toolName);
	}
	for (const toolName of [
		"swarm_dispatch",
		"swarm_cancel",
		"swarm_directive",
		"pentest_set_scope",
		"reverse_tool",
		"cyber_off",
		"cyber_enter",
		"cyber_graph_add_intent",
		"cyber_graph_steer_work",
		"cyber_graph_kill_work",
		"cyber_graph_prove_goal",
		"cyber_graph_update_todos",
		"mcp__ida__rename_symbol",
		"mcp__ida__execute_script",
		"mcp__ida__frobnicate",
	]) {
		const res = decideGraphBeforeTool({ marker: WORKER_MARKER, toolName, args: {} });
		assert.ok(res?.block && res.block.length > 0, `worker should block ${toolName}`);
	}
});

test("decideGraphBeforeTool: worker bash pentest scope and reverse sample guards apply", () => {
	const outOfScope = decideGraphBeforeTool({
		marker: WORKER_MARKER,
		toolName: "bash",
		args: { command: "nmap bad.com" },
		mode: "pentest",
		scope: PENTEST_SCOPE,
	});
	assert.ok(outOfScope?.block.includes("越界"), outOfScope?.block);

	const outOfScopeExplicit = decideGraphBeforeTool({
		marker: WORKER_MARKER,
		toolName: "bash",
		args: { command: "curl https://evil.example.net/a" },
		mode: "pentest",
		scope: PENTEST_SCOPE,
	});
	assert.ok(outOfScopeExplicit?.block);

	const inScope = decideGraphBeforeTool({
		marker: WORKER_MARKER,
		toolName: "bash",
		args: { command: "curl https://sub.allowed.com/api" },
		mode: "pentest",
		scope: PENTEST_SCOPE,
	});
	assert.equal(inScope, undefined);

	const reverseExec = decideGraphBeforeTool({
		marker: WORKER_MARKER,
		toolName: "bash",
		args: { command: "./targets/sample.bin" },
		mode: "reverse",
		workspaceDir: "/tmp/ws",
	});
	assert.ok(reverseExec?.block);

	const reverseStatic = decideGraphBeforeTool({
		marker: WORKER_MARKER,
		toolName: "bash",
		args: { command: "file targets/sample.bin" },
		mode: "reverse",
		workspaceDir: "/tmp/ws",
	});
	assert.equal(reverseStatic, undefined);
});

test("parseGraphRoleMarker round-trips worker and planner markers", () => {
	const w = workerRoleMarker("run-123", "node-456");
	assert.deepEqual(parseGraphRoleMarker(`${w}\n你是 worker`), {
		role: "worker",
		runId: "run-123",
		nodeId: "node-456",
	});
	const p = plannerRoleMarker("run-789");
	assert.deepEqual(parseGraphRoleMarker(`${p}\n你是 planner`), { role: "planner", runId: "run-789" });
	assert.equal(parseGraphRoleMarker("no marker"), null);
	assert.equal(parseGraphRoleMarker(undefined), null);
});

test("makeGraphAgentTools returns exactly the 17 unique cyber_graph_* tools", () => {
	const tools = makeGraphAgentTools("s1");
	assert.equal(tools.length, 17);
	const names = tools.map((t) => (t as unknown as { name: string }).name);
	assert.deepEqual([...names].sort(), [...GRAPH_TOOL_NAMES].sort());
	assert.equal(new Set(names).size, 17);
	for (const name of names) assert.ok(name.startsWith("cyber_graph_"), name);
});

test("graph guard hooks: beforeTool reads marker from agent instructions and afterTool records every tool call", async () => {
	const recorded: Array<Record<string, unknown>> = [];
	const written = new Map<string, string>();
	const fakeEnv = {
		cwd: "/ws",
		createDir: async () => ({ ok: true, value: undefined }),
		writeFile: async (path: string, content: string) => {
			written.set(path, content);
			return { ok: true, value: undefined };
		},
	};

	const [beforeHook, afterHook] = makeGraphGuardHooks({
		sessionId: "s1",
		currentState: () => ({
			...DEFAULT_CYBER_STATE,
			mode: "pentest",
			workspaceDir: "/ws",
			inScope: ["allowed.com"],
			outOfScope: ["bad.com"],
			enforcement: "block",
		}),
		resolveEnv: async () => fakeEnv as never,
		recordActivity: async (payload) => {
			recorded.push(payload);
			return { ok: true };
		},
	});

	const beforeHandler = (
		beforeHook as unknown as {
			handlers: { beforeTool: (c: object, a: object, ctx: Context) => Promise<{ block?: string } | undefined> };
		}
	).handlers.beforeTool;
	const afterHandler = (
		afterHook as unknown as {
			handlers: {
				afterTool: (c: object, r: object, a: object, ctx: Context) => Promise<{ isError?: boolean }>;
			};
		}
	).handlers.afterTool;

	const workerApi = {
		conversationId: "conv-w1",
		agent: async () => ({ instructions: `${workerRoleMarker("run-1", "n-1")}\nworker prompt` }),
	};

	const blocked = await beforeHandler(
		{ name: "bash", id: "tc-1", arguments: { command: "nmap bad.com" } },
		workerApi,
		TEST_CONTEXT,
	);
	assert.ok(blocked?.block);

	const graphWrite = await beforeHandler(
		{ name: "cyber_graph_record_fact", id: "tc-2", arguments: { summary: "ok" } },
		workerApi,
		TEST_CONTEXT,
	);
	assert.equal(graphWrite, undefined);

	// Non-marker main session conversation is untouched and unrecorded.
	const mainApi = { conversationId: "conv-main", agent: async () => ({ instructions: "main" }) };
	assert.equal(
		await beforeHandler({ name: "bash", id: "m1", arguments: { command: "id" } }, mainApi, TEST_CONTEXT),
		undefined,
	);
	await afterHandler(
		{ name: "bash", id: "m1", arguments: { command: "id" } },
		{ output: [{ type: "text", text: "uid=0" }] },
		mainApi,
		TEST_CONTEXT,
	);
	assert.equal(recorded.length, 0);

	// Normal tool result recorded in full detail.
	const small = { output: [{ type: "text", text: "hello output" }] };
	const returnedSmall = await afterHandler(
		{ name: "cyber_graph_record_fact", id: "tc-3", arguments: { summary: "s" } },
		small,
		workerApi,
		TEST_CONTEXT,
	);
	assert.equal(returnedSmall, small);
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]?.run, "run-1");
	assert.equal(recorded[0]?.node, "n-1");
	assert.equal(recorded[0]?.kind, "tool_result");
	assert.equal(recorded[0]?.tool, "cyber_graph_record_fact");
	assert.match(String(recorded[0]?.detail), /hello output/);
	assert.equal(recorded[0]?.detailRef, undefined);

	// Large result spills to evidence/traces/<run>/<node>/ log file and records detailRef.
	const big = { output: [{ type: "text", text: "x".repeat(20_000) }] };
	await afterHandler(
		{ name: "bash", id: "tc-4", arguments: { command: "cat big" } },
		big,
		workerApi,
		TEST_CONTEXT,
	);
	assert.equal(recorded.length, 2);
	const ref = recorded[1]?.detailRef;
	assert.equal(typeof ref, "string");
	assert.match(String(ref), /^\/ws\/evidence\/traces\/run-1\/n-1\/tool-.*\.log$/);
	assert.ok(written.get(String(ref))?.includes("x".repeat(20_000)));
});

test("swarmAgentName: unique names per run, planner by role, worker by intent number (node id tail without one)", () => {
	assert.equal(swarmAgentName("planner", "run0f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f"), "swarm 2c3d4e5f planner");
	assert.equal(swarmAgentName("worker", "run0f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f", { num: 3 }), "swarm 2c3d4e5f #3");
	assert.equal(
		swarmAgentName("worker", "run0f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f", { nodeId: "node9a8b7c6d-1111-2222-3333-444455556666" }),
		"swarm 2c3d4e5f #55556666",
	);
	assert.equal(swarmAgentName("worker", "r-short"), "swarm r-short #unknown");
	assert.ok(swarmAgentName("planner", "r1").startsWith(SWARM_AGENT_NAME_PREFIX));
});

test("showsCyberSlashHelp: main conversation and Cyber-session branches yes, swarm planner/worker conversations never", () => {
	const settings = {
		known: true,
		ended: false,
		main: "1",
		model: null,
		location: null,
		conversations: new Map([
			["5", { name: `${SWARM_AGENT_NAME_PREFIX}abcdef12 planner` }],
			["6", { name: `${SWARM_AGENT_NAME_PREFIX}abcdef12 #2` }],
		]),
	} as unknown as KnownSettings;
	const cyberHeld = { things: new Map([[CyberSessionKind.name, [{ thing: "t1" }]]]) } as unknown as Holding;
	const noCyberHeld = { things: new Map() } as unknown as Holding;

	// Main conversation: with or without a Cyber thing in the session.
	assert.equal(showsCyberSlashHelp({ conversationId: 1, agent: { instructions: "main" } }, cyberHeld, settings), true);
	assert.equal(showsCyberSlashHelp({ conversationId: 1 }, noCyberHeld, settings), true);
	assert.equal(showsCyberSlashHelp({ conversationId: 1 }, undefined, settings), true);
	// Before the registry is followed, only the role marker tells a swarm conversation.
	assert.equal(showsCyberSlashHelp({ conversationId: 7 }, noCyberHeld, undefined), true);
	assert.equal(
		showsCyberSlashHelp({ conversationId: 7, agent: { instructions: workerRoleMarker("r", "n") } }, cyberHeld, undefined),
		false,
	);
	// A branch of a session holding a Cyber thing.
	assert.equal(showsCyberSlashHelp({ conversationId: 7, agent: { instructions: "" } }, cyberHeld, settings), true);
	// A branch of a session without a Cyber thing.
	assert.equal(showsCyberSlashHelp({ conversationId: 7 }, noCyberHeld, settings), false);
	// Swarm conversations: by role marker, and by their subagent registration.
	assert.equal(
		showsCyberSlashHelp({ conversationId: 9, agent: { instructions: `${workerRoleMarker("r", "n")}\nworker` } }, cyberHeld, settings),
		false,
	);
	assert.equal(
		showsCyberSlashHelp({ conversationId: 9, agent: { instructions: `${plannerRoleMarker("r")}\nplanner` } }, cyberHeld, settings),
		false,
	);
	assert.equal(showsCyberSlashHelp({ conversationId: 5, agent: { instructions: "" } }, cyberHeld, settings), false);
	assert.equal(showsCyberSlashHelp({ conversationId: 6 }, cyberHeld, settings), false);
});

type AgentCall = ["addAgent" | "archiveAgent", Record<string, unknown>];

/** A registry value as the handlers read it: its current value, and a watch that hands it to `until`. */
function fakeRegistry<T>(get: () => T): RegistryValue<T> {
	const watch = async () => ({
		get value() {
			return get();
		},
		closed: new Promise<never>(() => {}),
		start: () => {},
		stop: async () => {},
	});
	return {
		get value() {
			return get();
		},
		watch,
	} as unknown as RegistryValue<T>;
}

test("worker-exec: openConversation registers planner and workers as session subagents; archiveRun/archiveIntent archive them", async () => {
	const runId = "run0f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
	const agentCalls: AgentCall[] = [];
	const configured: Array<{ id: number; agent: Record<string, unknown> }> = [];
	const registry = new Map<string, { name?: string; archived?: true; model?: unknown }>();
	const settings = {
		known: true,
		ended: false,
		main: "1",
		model: null,
		location: null,
		conversations: registry,
	};
	const rootAgent = {
		tools: [{ name: "cyber_graph_overview" }],
		model: { provider: "prov", modelId: "root-model" },
		thinkingLevel: "medium",
	};
	const makeConv = (id: number, model: { provider: string; modelId: string } | undefined) => ({
		id,
		agent: async () => ({ ...rootAgent, model: model ?? rootAgent.model, thinkingLevel: "high" }),
		configure: async (options: Record<string, unknown>) => {
			configured.push({ id, agent: options });
		},
	});
	const conversations = new Map<number, ReturnType<typeof makeConv>>();
	const created: Array<{ agent: { model?: { provider: string; modelId: string }; instructions: string } }> = [];
	let nextId = 100;
	const harness = {
		closing: false,
		ready: async () => {},
		objects: {
			agent: {
				granted: new Set(["read", "spawn", "archive"]),
				addAgent: async (agent: { conversation: string; name: string; model?: unknown }) => {
					agentCalls.push(["addAgent", agent]);
					registry.set(agent.conversation, { name: agent.name, model: agent.model });
				},
				archiveAgent: async (agent: { conversation: string; archived: boolean }) => {
					agentCalls.push(["archiveAgent", agent]);
					const entry = registry.get(agent.conversation);
					if (!entry) throw new Error(`no conversation ${agent.conversation}`);
					if (agent.archived) entry.archived = true;
					else delete entry.archived;
				},
			},
		},
		durable: {
			root: async () => makeConv(1, undefined),
			conversation: async (id: number) => conversations.get(id),
			createConversation: async (options: { agent: { model?: { provider: string; modelId: string }; instructions: string } }) => {
				created.push(options);
				const conv = makeConv(nextId, options.agent.model);
				conversations.set(nextId, conv);
				nextId += 1;
				return conv;
			},
			submission: async () => undefined,
			snapshot: async () => undefined,
		},
		submit: async () => "sub" as never,
	} as unknown as OpenHarness;

	const handlers = makeWorkerExecHandlers({
		harness: fakeRegistry<OpenHarness | undefined>(() => harness),
		settings: fakeRegistry(() => settings as unknown as KnownSettings),
	});
	const base = { runId, instructions: "go", maxTurns: 8 };
	// The wire-typed handlers as the engine calls them (plain arguments, a bare context).
	const exec = handlers as unknown as {
		openConversation: (args: Record<string, unknown>, ctx: Context) => Promise<{ conversation: string }>;
		archiveRun: (args: { runId: string }, ctx: Context) => Promise<{ archived: number }>;
		archiveIntent: (args: { runId: string; conversation: string }, ctx: Context) => Promise<{ archived: number }>;
	};

	// Planner: created, registered as "swarm <run tail> planner" with the conversation's resolved model.
	const planner = await exec.openConversation({ ...base, role: "planner" }, TEST_CONTEXT);
	assert.equal(planner.conversation, "100");
	assert.deepEqual(agentCalls, [
		[
			"addAgent",
			{
				conversation: "100",
				name: "swarm 2c3d4e5f planner",
				model: { provider: "prov", model: "root-model", thinking: "high" },
			},
		],
	]);

	// Worker: its own model and the intent number name it.
	const worker = await exec.openConversation(
		{ ...base, role: "worker", nodeId: "node-1", intentNum: 3, model: { provider: "prov", modelId: "worker-model" } },
		TEST_CONTEXT,
	);
	assert.equal(worker.conversation, "101");
	assert.deepEqual(agentCalls[1], [
		"addAgent",
		{ conversation: "101", name: "swarm 2c3d4e5f #3", model: { provider: "prov", model: "worker-model", thinking: "high" } },
	]);
	// The created conversation carries the instructions with the role marker and the worker's model.
	assert.match(created[1]?.agent.instructions ?? "", /^\[\[pi-cyber-graph:worker run=run0f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f node=node-1\]\]\ngo$/);
	assert.deepEqual(created[1]?.agent.model, { provider: "prov", modelId: "worker-model" });

	// Reuse of a registered conversation: no second registration.
	const reused = await exec.openConversation(
		{ ...base, role: "worker", nodeId: "node-1", intentNum: 3, existingConversation: "101" },
		TEST_CONTEXT,
	);
	assert.equal(reused.conversation, "101");
	assert.equal(agentCalls.length, 2);
	assert.equal(configured.filter((c) => c.id === 101).length, 1);

	// Reuse of an archived one restores it instead of adding it again.
	registry.get("101")!.archived = true;
	await exec.openConversation(
		{ ...base, role: "worker", nodeId: "node-1", intentNum: 3, existingConversation: "101" },
		TEST_CONTEXT,
	);
	assert.deepEqual(agentCalls[2], ["archiveAgent", { conversation: "101", archived: false }]);
	assert.equal(agentCalls.length, 3);

	// A worker without its number: named by the node id's tail, still registered with the resolved model.
	await exec.openConversation({ ...base, role: "worker", nodeId: "node-abcdef12" }, TEST_CONTEXT);
	assert.deepEqual(agentCalls[3], [
		"addAgent",
		{ conversation: "102", name: "swarm 2c3d4e5f #abcdef12", model: { provider: "prov", model: "root-model", thinking: "high" } },
	]);

	// Run end: the engine archives the run; every swarm row of it (planner and workers) is archived, nothing else.
	registry.set("1", { name: "main-named-subagent" });
	const archivedRun = await exec.archiveRun({ runId }, TEST_CONTEXT);
	assert.deepEqual(archivedRun, { archived: 3 });
	assert.deepEqual(
		agentCalls.slice(4).map(([method, args]) => [method, args.conversation, args.archived]),
		[
			["archiveAgent", "100", true],
			["archiveAgent", "101", true],
			["archiveAgent", "102", true],
		],
	);

	// Archiving again (or a run without registrations) is a no-op.
	assert.deepEqual(await exec.archiveRun({ runId }, TEST_CONTEXT), { archived: 0 });
	assert.deepEqual(await exec.archiveRun({ runId: "run-other" }, TEST_CONTEXT), { archived: 0 });

	// One intent archived: only its own conversation's row, and only when it is a swarm row of that run.
	delete registry.get("101")!.archived;
	assert.deepEqual(await exec.archiveIntent({ runId: "run-other", conversation: "101" }, TEST_CONTEXT), { archived: 0 });
	assert.deepEqual(await exec.archiveIntent({ runId, conversation: "101" }, TEST_CONTEXT), { archived: 1 });
	assert.deepEqual(await exec.archiveIntent({ runId, conversation: "1" }, TEST_CONTEXT), { archived: 0 });
	assert.deepEqual(agentCalls.slice(-1).map(([method, args]) => [method, args.conversation, args.archived]), [
		["archiveAgent", "101", true],
	]);
});
