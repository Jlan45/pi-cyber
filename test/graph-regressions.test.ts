import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { kindServer, type KindServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import type { CyberScope } from "../roam/lib/core/scope-core.ts";
import { CyberSessionKind } from "../roam/contract.ts";
import type { SessionExecutor, SessionTurnResult } from "../roam/lib/graph/backend.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import { CyberGraphEngine } from "../roam/lib/graph/engine.ts";
import { graphBackendFromStore } from "../roam/lib/graph/store-adapter.ts";
import { isWorkerMcpReadAllowed, mcpServerConcurrencyLimit } from "../roam/lib/graph/mcp-gateway.ts";
import { cyberPlugin } from "../roam/plugin.ts";
import cyberServer from "../roam/server.ts";
import { MemoryGraphBackend } from "./helpers/memory-graph-backend.ts";
import { stageRoamPlugin } from "./stage-roam.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await cond()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("waitFor timed out");
}

const defaultScope = () => ({
	engagement: "reg",
	authorization: "explicit",
	in_scope: [],
	out_of_scope: [],
	notes: "",
	noise_profile: "balanced",
	}) as CyberScope;

function makeScriptedExec(handler: (input: { role?: string; text: string; conversation: string }) => SessionTurnResult | Promise<SessionTurnResult>) {
	const calls: Array<{ role: string; conversation: string; text: string }> = [];
	let seq = 0;
	const exec: SessionExecutor = {
		openConversation: async (input) => {
			const conv = input.existingConversation || `conv-${++seq}`;
			return { conversation: conv };
		},
		runTurn: async (input) => {
			calls.push({ role: input.conversation.startsWith("plan") ? "planner" : "unknown", conversation: input.conversation, text: input.text });
			// Determine role from conversation marker stored separately: use map below via text or prefix
			const isPlanner = plannerConvs.has(input.conversation);
			return handler({ role: isPlanner ? "planner" : "worker", text: input.text, conversation: input.conversation });
		},
		steer: async () => {},
		stopConversation: async () => {},
		archiveRun: async () => {},
		archiveIntent: async () => {},
	};
	const plannerConvs = new Set<string>();
	const origOpen = exec.openConversation;
	exec.openConversation = async (input) => {
		const out = await origOpen(input);
		if (input.role === "planner") plannerConvs.add(out.conversation);
		return out;
	};
	return { exec, calls };
}

it("E1: stale attempt settleIntent and touchLease cannot overwrite a newer claim (memory + Chord store)", async () => {
	// 1) Memory backend fence
	const mem = new MemoryGraphBackend();
	const created = await mem.createRun({
		id: crypto.randomUUID(),
		session: "s1",
		goal: "g",
		mode: "pentest",
		scope: defaultScope(),
		workspaceDir: "/tmp",
		maxWorkers: 1,
		maxTurns: 5,
		intentTimeoutSeconds: 60,
		maxRetries: 1,
		heartbeatSeconds: 600,
		stopMode: "exhaust_frontier",
		seedIntents: [{ summary: "d1" }],
	});
	const first = await mem.claimNext({ runId: created.runId, owner: "work#1", leaseMs: 1000 });
	assert.ok(first && first.attempts === 1);
	// Simulate lease recovery -> open -> reclaimed by work#2 (attempt 2)
	await mem.recoverExpiredLeases({ runId: created.runId, now: Date.now() + 100_000, maxAttempts: 100 });
	const second = await mem.claimNext({ runId: created.runId, owner: "work#2", leaseMs: 10_000 });
	assert.ok(second && second.attempts === 2);

	const staleSettle = await mem.settleIntent({
		runId: created.runId,
		nodeId: first!.id,
		owner: "work#1",
		expectedAttempts: 1,
		outcomeState: "done",
	});
	assert.equal(staleSettle.changed, false);
	await mem.touchLease({ runId: created.runId, nodeId: first!.id, leaseUntil: 1, owner: "work#1" });
	const stillSecond = (await mem.nodeDetail({ runId: created.runId, nodeId: first!.id })).node!;
	assert.equal(stillSecond.state, "running");
	assert.equal(stillSecond.attempts, 2);

	// 2) Real Chord store fence + note stepIds priority + retry attempt reset + proveGoal first-open
	const staged = stageRoamPlugin(ROOT, "pi-cyber-reg-store-");
	try {
		const t = await testServer({ plugins: [staged.stagedDir] }, context);
		try {
			const ref = await t.host.get(CyberGraphStore, {}, context);
			const store = graphBackendFromStore(() => ref, () => context);
			const r2 = await store.createRun({
				id: crypto.randomUUID(),
				session: "s2",
				goal: "g2",
				goals: ["主目标A", "次级目标B"],
				mode: "pentest",
				scope: defaultScope(),
				workspaceDir: "/tmp",
				maxWorkers: 1,
				maxTurns: 5,
				intentTimeoutSeconds: 60,
				maxRetries: 1,
				heartbeatSeconds: 600,
				stopMode: "goal_met",
				seedIntents: [{ summary: "intent-x" }],
			});
			const nId = r2.seedIntentIds[0]!;
			await store.claimNext({ runId: r2.runId, owner: "work#1", leaseMs: 1000 });
			await store.recoverExpiredLeases({ runId: r2.runId, now: Date.now() + 999_999, maxAttempts: 100 });
			const reclaimed = await store.claimNext({ runId: r2.runId, owner: "work#2", leaseMs: 10_000 });
			assert.equal(reclaimed?.attempts, 2);
			const stale = await store.settleIntent({ runId: r2.runId, nodeId: nId, owner: "work#1", expectedAttempts: 1, outcomeState: "done" });
			assert.equal(stale.changed, false);
			const freshNode = (await store.nodeDetail({ runId: r2.runId, nodeId: nId })).node!;
			assert.equal(freshNode.state, "running");

			// note stepIds preserved into final outcome on settle
			await store.submitOutcomeNote({ runId: r2.runId, nodeId: nId, status: "ruled_out", reason: "排除原因", stepIds: [42, 77] });
			const settled = await store.settleIntent({ runId: r2.runId, nodeId: nId, owner: "work#2", expectedAttempts: 2, outcomeState: "done" });
			assert.equal(settled.changed, true);
			assert.deepEqual(settled.node?.outcome?.stepIds, [42, 77]);
			assert.equal(settled.node?.outcome?.status, "ruled_out");

			// retry resets attempts to 0 so exhausted attempts never block requeue
			await store.intentControl({ runId: r2.runId, nodeId: nId, action: "retry" });
			const afterRetry = (await store.nodeDetail({ runId: r2.runId, nodeId: nId })).node!;
			assert.equal(afterRetry.state, "open");
			assert.equal(afterRetry.attempts, 0);
			// updatedAt on recover is wall clock, not 8.64e15
			assert.ok(afterRetry.updatedAt < 10_000_000_000_000, `wall clock updatedAt: ${afterRetry.updatedAt}`);

			// proveGoal without goalId marks only the first open goal
			const pg = await store.proveGoal({ runId: r2.runId });
			assert.equal(pg.metIds.length, 1);
			assert.equal(pg.allMet, false);
			assert.equal(pg.openGoals, 1);

			// getTrace query filters before pagination (total reflects all matches, not first page)
			for (let i = 0; i < 8; i++) {
				await store.appendActivity({ runId: r2.runId, node: nId, kind: "text", summary: i >= 5 ? `needle-hit-${i}` : "普通输出", detail: "" });
			}
			const filtered = await store.getTrace({ runId: r2.runId, node: nId, query: "needle-hit", limit: 1, offset: 0 });
			assert.equal(filtered.total, 3, "total counts all query matches beyond page 1");
			assert.equal(filtered.steps.length, 1);
			const page2 = await store.getTrace({ runId: r2.runId, node: nId, query: "needle-hit", limit: 1, offset: 2 });
			assert.equal(page2.steps[0]?.summary, "needle-hit-7");
		} finally {
			await t.close(context);
		}
	} finally {
		rmSync(staged.stageRoot, { recursive: true, force: true });
	}
});

it("E2: drain with queued open intents never deadlocks; running finishes and remaining open become recorded stopped", async () => {
	const mem = new MemoryGraphBackend();
	let releaseFirst!: () => void;
	const gate = new Promise<void>((r) => (releaseFirst = r));
	const { exec } = makeScriptedExec(async () => {
		await gate;
		return { status: "done", reason: "done", detail: "", text: "done-first" };
	});
	const engine = new CyberGraphEngine({ backend: mem, exec, debounceMs: 10, reconcileMs: 25, retryBackoffMs: 10 });
	try {
		const r = await engine.startRun({
			id: crypto.randomUUID(),
			session: "s",
			goal: "drain 测试",
			mode: "pentest",
			scope: defaultScope(),
			workspaceDir: "/tmp",
			maxWorkers: 1,
			maxTurns: 5,
			intentTimeoutSeconds: 30,
			maxRetries: 0,
			heartbeatSeconds: 3600,
			stopMode: "goal_met",
			seedIntents: [{ summary: "任务1" }, { summary: "排队任务2" }, { summary: "排队任务3" }],
		});
		await waitFor(async () => ((await mem.getRun({ runId: r.runId }))?.status !== undefined) && (await mem.listNodes({ runId: r.runId, kind: "intent", states: ["running"] })).length === 1);
		await engine.runControl({ runId: r.runId, action: "drain" });
		// Queued intents immediately archived stopped so open==0, running finishes and run converges done
		releaseFirst();
		await waitFor(async () => (await mem.getRun({ runId: r.runId }))?.status === "done", 6000);
		const all = await mem.listNodes({ runId: r.runId, kind: "intent" });
		assert.equal(all.filter((n) => n.state === "stopped").length, 2);
		assert.ok(all.every((n) => n.outcome), "every intent has recorded outcome");
	} finally {
		releaseFirst();
		await engine.dispose();
	}
});

it("E3: planner model errors/timeouts do NOT trigger idle convergence or consume hints; repeated failures mark failed not done", async () => {
	const mem = new MemoryGraphBackend();
	const { exec } = makeScriptedExec(({ role }) =>
		role === "planner"
			? { status: "unanswered", reason: "timeout", detail: "gateway timeout", text: "" }
			: { status: "done", reason: "done", detail: "", text: "ok" },
	);
	const engine = new CyberGraphEngine({ backend: mem, exec, debounceMs: 10, reconcileMs: 25, retryBackoffMs: 120 });
	try {
		const r = await engine.startRun({
			id: crypto.randomUUID(),
			session: "s",
			goal: "planner 容错测试",
			mode: "pentest",
			scope: defaultScope(),
			workspaceDir: "/tmp",
			maxWorkers: 1,
			maxTurns: 5,
			intentTimeoutSeconds: 30,
			maxRetries: 0,
			heartbeatSeconds: 3600,
			stopMode: "exhaust_frontier",
		});
		const hint = await engine.addHint({ runId: r.runId, text: "重要线索不能丢" });
		// Wait long enough for 2+ failed planner turns to have occurred
		await new Promise((r) => setTimeout(r, 500));
		const midRun = (await mem.getRun({ runId: r.runId }))!;
		assert.notEqual(midRun.status, "done", `failed planner turns must never mark run done; status=${midRun.status}`);
		assert.equal(midRun.status, "running", `still retrying planner after ~2 fails at 500ms (status=${midRun.status})`);
		await waitFor(async () => (await mem.getRun({ runId: r.runId }))?.status === "failed", 6000);
		const endRun = (await mem.getRun({ runId: r.runId }))!;
		assert.equal(endRun.status, "failed");
		void hint;
		const hints = (await mem.listNodes({ runId: r.runId, kind: "hint" }))!;
		assert.ok(hints.some((h) => h.state === "active"), "hints from failed planner turns are not consumed");
	} finally {
		await engine.dispose();
	}
});

it("U1: CyberSessionKind graph* run methods reject cross-session runs", async () => {
	const k: KindServer<typeof CyberSessionKind> = await kindServer(
		{ name: cyberPlugin.name, root: ROOT, server: cyberServer },
		CyberSessionKind,
		context,
	);
	try {
		const ann = await k.person("Ann");
		const thingA = await k.thingIn(k.pi, "cyber-a");
		await k.role(k.pi, thingA, { kind: "person", person: ann.person }, "editor");
		const storeRef = await k.host.get(CyberGraphStore, {}, context);
		await k.holding(ann, k.pi, thingA, async (refA, ctx) => {
			await (storeRef as unknown as Record<string, (a: { input: unknown }, c: typeof context) => Promise<unknown>>).createRun!(
				{
					input: {
						id: "run-other-session",
						session: "another-session-id",
						thing: "other-thing",
						goal: "别人会话的任务",
						mode: "pentest",
						scope: defaultScope(),
						workspaceDir: "/tmp",
						maxWorkers: 1,
						maxTurns: 5,
						intentTimeoutSeconds: 60,
						maxRetries: 1,
						heartbeatSeconds: 600,
						stopMode: "exhaust_frontier",
					},
				},
				ctx,
			);
			await assert.rejects(
				async () => (refA as unknown as { graphRunSnapshot: (a: unknown, c: unknown) => Promise<unknown> }).graphRunSnapshot({ runId: "run-other-session" }, ctx),
				/forbidden|不属于/,
			);
			await assert.rejects(
				async () =>
					(refA as unknown as { graphExportMarkdown: (a: unknown, c: unknown) => Promise<unknown> }).graphExportMarkdown(
						{ runId: "run-other-session" },
						ctx,
					),
				/forbidden|不属于/,
			);
			// graphListRuns only lists runs of current workspace session, never "another-session-id"
			const listed = (await (refA as unknown as { graphListRuns: (a: unknown, c: unknown) => Promise<Array<{ id: string }>> }).graphListRuns({}, ctx)) as Array<{ id: string }>;
			assert.ok(!listed.some((r) => r.id === "run-other-session"), "graphListRuns excludes other sessions' runs");
		});
	} finally {
		await k.close();
	}
});

it("W: MCP camelCase read allowlist, replace blacklist and per-server concurrency limits", () => {
	assert.equal(isWorkerMcpReadAllowed("mcp__ida__getFunctionByName").allowed, true);
	assert.equal(isWorkerMcpReadAllowed("mcp__ida__convert_number").allowed, true);
	assert.equal(isWorkerMcpReadAllowed("mcp__ida__check_connection").allowed, true);
	assert.equal(isWorkerMcpReadAllowed("mcp__ida__find_and_replace").allowed, false);
	assert.equal(isWorkerMcpReadAllowed("mcp__ida__renameFunction").allowed, false);
	assert.equal(mcpServerConcurrencyLimit("ida-pro"), 1);
	assert.equal(mcpServerConcurrencyLimit("ghidra"), 1);
	assert.equal(mcpServerConcurrencyLimit("jadx"), 2);
});
