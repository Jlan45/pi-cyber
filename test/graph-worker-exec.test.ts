import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@earendil-works/pi-roam/v1";
import { DEFAULT_CYBER_STATE } from "../roam/contract.ts";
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
