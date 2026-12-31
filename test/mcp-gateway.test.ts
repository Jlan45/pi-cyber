import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isWorkerMcpReadAllowed,
	McpConcurrencyGate,
} from "../roam/lib/graph/mcp-gateway.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("McpConcurrencyGate: limit 1 serializes 10 concurrent tasks in strict FIFO order", async () => {
	const gate = new McpConcurrencyGate(1);
	let active = 0;
	let maxActive = 0;
	const order: number[] = [];
	let peakPending = 0;

	const tasks = Array.from({ length: 10 }, (_, i) =>
		gate.withPermit("ida", async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			order.push(i);
			await sleep(3);
			active -= 1;
			return i * 2;
		}),
	);
	peakPending = gate.pendingCount("ida");
	const results = await Promise.all(tasks);

	assert.equal(maxActive, 1);
	assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	assert.deepEqual(results, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
	assert.equal(gate.runningCount("ida"), 0);
	assert.equal(gate.pendingCount("ida"), 0);
	assert.ok(peakPending >= 8, `expected pending queue while tasks run, got ${peakPending}`);
});

test("McpConcurrencyGate: different servers run concurrently without blocking each other", async () => {
	const gate = new McpConcurrencyGate(1);
	let active = 0;
	let maxGlobalActive = 0;
	const perServerActive = new Map<string, number>();
	const perServerMax = new Map<string, number>();

	const runOne = (server: string, idx: number) =>
		gate.withPermit(server, async () => {
			active += 1;
			maxGlobalActive = Math.max(maxGlobalActive, active);
			const now = (perServerActive.get(server) ?? 0) + 1;
			perServerActive.set(server, now);
			perServerMax.set(server, Math.max(perServerMax.get(server) ?? 0, now));
			await sleep(15 + (idx % 3));
			perServerActive.set(server, now - 1);
			active -= 1;
			return server;
		});

	const results = await Promise.all([
		runOne("ida", 0),
		runOne("ghidra", 0),
		runOne("ida", 1),
		runOne("ghidra", 1),
	]);
	assert.deepEqual(results.sort(), ["ghidra", "ghidra", "ida", "ida"]);
	assert.ok(maxGlobalActive >= 2, `expected cross-server parallelism, maxGlobalActive=${maxGlobalActive}`);
	assert.equal(perServerMax.get("ida"), 1);
	assert.equal(perServerMax.get("ghidra"), 1);
});

test("McpConcurrencyGate: releases permit after fn throws and supports dynamic limit", async () => {
	const gate = new McpConcurrencyGate(1);
	let active = 0;
	let maxActive = 0;

	await assert.rejects(
		gate.withPermit("srv", async () => {
			throw new Error("boom");
		}),
		/boom/,
	);

	const results = await Promise.all([
		gate.withPermit(
			"srv",
			async () => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				await sleep(10);
				active -= 1;
				return 1;
			},
			3,
		),
		gate.withPermit("srv", async () => "next-ok"),
	]);
	assert.deepEqual(results, [1, "next-ok"]);
	assert.equal(gate.runningCount("srv"), 0);
	assert.equal(gate.pendingCount("srv"), 0);
});

test("isWorkerMcpReadAllowed: allows explicit read-only prefixes and rejects mutating/non-whitelist tools", () => {
	const allowed = [
		"mcp__ida__decompile_function",
		"mcp__ida__get_string",
		"mcp__ghidra__xrefs_to",
		"mcp__jadx__search_methods",
		"mcp__ida__list_functions",
		"mcp__ida__read_memory",
		"mcp__ida__ping",
	];
	for (const name of allowed) {
		const res = isWorkerMcpReadAllowed(name);
		assert.equal(res.allowed, true, `${name} should be allowed: ${res.reason ?? ""}`);
		assert.ok(res.server && res.method);
	}

	const denied = [
		"mcp__ida__rename_symbol",
		"mcp__ida__set_comment",
		"mcp__ida__patch_bytes",
		"mcp__ida__execute_script",
		"mcp__ida__run_script",
		"mcp__ida__write_memory",
		"mcp__ida__delete_function",
		"mcp__ida__frobnicate",
	];
	for (const name of denied) {
		const res = isWorkerMcpReadAllowed(name);
		assert.equal(res.allowed, false, `${name} should be denied`);
		assert.ok(typeof res.reason === "string" && res.reason.length > 0);
	}

	assert.equal(isWorkerMcpReadAllowed("bash").allowed, false);
	assert.equal(isWorkerMcpReadAllowed("mcp__ida").allowed, false);
});
