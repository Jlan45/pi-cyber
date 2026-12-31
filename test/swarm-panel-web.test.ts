import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityRow, EdgeRow, IntentOutcome, NodeRow } from "../roam/lib/graph/types.ts";
import {
	assetIdsToInput,
	buildSwarmTree,
	describeActivityStep,
	layoutSwarmGraph,
	buildLineageRows,
	filterIntentNodes,
	formatOutcomeBrief,
	INTENT_STATE_LABELS,
	intentStateLabel,
	OUTCOME_STATUS_LABELS,
	outcomeLabel,
	RUN_STATUS_LABELS,
	runStatusLabel,
} from "../roam/lib/web/graph-web.ts";

function mkNode(partial: Partial<NodeRow> = {}): NodeRow {
	return {
		id: "node-1",
		run: "run-1",
		num: 1,
		kind: "intent",
		state: "open",
		summary: "默认意图摘要",
		priority: 5,
		owner: "",
		origin: "planner",
		assetIds: [],
		parentIds: [],
		dedupKey: "",
		blockedReason: "",
		outcome: null,
		conversation: "conv-1",
		control: "",
		attempts: 0,
		leaseUntil: 0,
		steers: 0,
		createdAt: 1000,
		updatedAt: 1000,
		completedAt: 0,
		...partial,
	};
}

function mkOutcome(partial: Partial<IntentOutcome> = {}): IntentOutcome {
	return {
		status: "verified",
		summary: "确认存在弱口令",
		evidencePaths: ["evidence/a.txt"],
		stepIds: [1, 2],
		wrote: { facts: 2, findings: 1, assets: 3 },
		closedAt: 2000,
		...partial,
	};
}

function mkEdge(partial: Partial<EdgeRow> & Pick<EdgeRow, "src" | "dst" | "rel">): EdgeRow {
	return {
		id: `edge-${partial.src}-${partial.dst}-${partial.rel}`,
		run: "run-1",
		createdAt: 1000,
		...partial,
	};
}

describe("graph-web labels", () => {
	it("maps known intent/run/outcome labels and falls back to raw strings", () => {
		assert.equal(Object.keys(INTENT_STATE_LABELS).length, 8);
		assert.equal(Object.keys(RUN_STATUS_LABELS).length, 7);
		assert.equal(Object.keys(OUTCOME_STATUS_LABELS).length, 9);

		assert.equal(intentStateLabel("open"), "待领取");
		assert.equal(intentStateLabel("running"), "执行中");
		assert.equal(intentStateLabel("exhausted"), "预算耗尽");
		assert.equal(intentStateLabel("custom_state"), "custom_state");

		assert.equal(runStatusLabel("created"), "已创建");
		assert.equal(runStatusLabel("running"), "运行中");
		assert.equal(runStatusLabel("timeout"), "已超时");
		assert.equal(runStatusLabel("mystery"), "mystery");

		assert.equal(outcomeLabel("verified"), "已实证");
		assert.equal(outcomeLabel("ruled_out"), "已排除");
		assert.equal(outcomeLabel("deferred_budget"), "预算顺延");
		assert.equal(outcomeLabel("other"), "other");
	});
});

describe("formatOutcomeBrief", () => {
	it("handles missing outcome for running vs settled states", () => {
		assert.equal(formatOutcomeBrief(mkNode({ state: "running", outcome: null })), "正在执行…");
		assert.equal(formatOutcomeBrief(mkNode({ state: "done", outcome: undefined })), "未结算");
		assert.equal(formatOutcomeBrief(mkNode({ state: "blocked" })), "未结算");
	});

	it("formats outcome status, summary and wrote counts including ruled_out", () => {
		const verified = formatOutcomeBrief(mkNode({ state: "done", outcome: mkOutcome() }));
		assert.equal(verified, "已实证：确认存在弱口令（写回 事实2/漏洞1/资产3）");

		const ruledOut = formatOutcomeBrief(
			mkNode({
				state: "done",
				outcome: mkOutcome({
					status: "ruled_out",
					summary: "该端点不存在注入",
					wrote: { facts: 0, findings: 0, assets: 1 },
				}),
			}),
		);
		assert.equal(ruledOut, "已排除：该端点不存在注入（写回 事实0/漏洞0/资产1）");
	});
});

describe("buildLineageRows", () => {
	it("links origin fact -> intent -> fact/finding into one readable chain row", () => {
		const origin = mkNode({
			id: "f-origin",
			num: 1,
			kind: "fact",
			state: "origin",
			summary: "初始攻击面 example.com",
		});
		const intent = mkNode({ id: "i-1", num: 2, kind: "intent", state: "done", summary: "探测 Web 服务目录与接口" });
		const fact = mkNode({ id: "f-1", num: 3, kind: "fact", state: "confirmed", summary: "发现后台登录路径 /admin" });
		const finding = mkNode({ id: "v-1", num: 4, kind: "finding", state: "confirmed", summary: "后台弱口令可登录" });
		const edges = [
			mkEdge({ src: origin.id, dst: intent.id, rel: "derived_from" }),
			mkEdge({ src: intent.id, dst: fact.id, rel: "yields" }),
			mkEdge({ src: intent.id, dst: finding.id, rel: "proves" }),
		];

		const rows = buildLineageRows([intent, fact, origin, finding], edges);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]!.id, intent.id);
		assert.equal(rows[0]!.intentId, intent.id);
		assert.match(rows[0]!.text, /初始攻击面 example\.com/);
		assert.match(rows[0]!.text, /→ 意图 #2 \[已完成\] 探测 Web 服务目录与接口/);
		assert.match(rows[0]!.text, /产出：2 项/);
		assert.match(rows[0]!.text, /事实：发现后台登录路径 \/admin/);
		assert.match(rows[0]!.text, /漏洞：后台弱口令可登录/);
	});

	it("handles root intents without upstream/downstream and reports multiple sources", () => {
		const p1 = mkNode({ id: "p1", num: 1, kind: "fact", summary: "来源甲" });
		const p2 = mkNode({ id: "p2", num: 2, kind: "fact", summary: "来源乙" });
		const p3 = mkNode({ id: "p3", num: 3, kind: "fact", summary: "来源丙" });
		const rootIntent = mkNode({ id: "i-root", num: 4, kind: "intent", summary: "根意图", parentIds: [] });
		const multiIntent = mkNode({ id: "i-multi", num: 5, kind: "intent", summary: "多来源意图" });
		const cleanEdges = [
			mkEdge({ src: p1.id, dst: multiIntent.id, rel: "derived_from" }),
			mkEdge({ src: p2.id, dst: multiIntent.id, rel: "derived_from" }),
			mkEdge({ src: p3.id, dst: multiIntent.id, rel: "derived_from" }),
		];

		const rows = buildLineageRows([rootIntent, multiIntent, p1, p2, p3], cleanEdges);
		assert.equal(rows.length, 2);
		assert.match(rows[0]!.text, /^根起点 → 意图 #4/);
		assert.match(rows[0]!.text, /产出：待产出$/);
		assert.match(rows[1]!.text, /来源甲/);
		assert.match(rows[1]!.text, /来源乙/);
		assert.match(rows[1]!.text, /等3个来源/);
	});

	it("sorts intents by num ascending and truncates to maxRows", () => {
		const n1 = mkNode({ id: "i-10", num: 10 });
		const n2 = mkNode({ id: "i-2", num: 2 });
		const n3 = mkNode({ id: "i-5", num: 5 });
		const all = buildLineageRows([n1, n2, n3], []);
		assert.deepEqual(
			all.map((r) => r.id),
			["i-2", "i-5", "i-10"],
		);
		const limited = buildLineageRows([n1, n2, n3], [], 2);
		assert.equal(limited.length, 2);
		assert.deepEqual(
			limited.map((r) => r.id),
			["i-2", "i-5"],
		);
	});
});

describe("filterIntentNodes", () => {
	it("filters only intent nodes by state and case-insensitive query, sorted by num", () => {
		const nodes: NodeRow[] = [
			mkNode({ id: "i-b", num: 9, state: "running", summary: "扫描 SSH 端口", owner: "Worker-2" }),
			mkNode({ id: "f-1", num: 1, kind: "fact", state: "confirmed", summary: "SSH 开放" }),
			mkNode({
				id: "i-a",
				num: 3,
				state: "running",
				summary: "探测目录",
				owner: "Worker-A",
				outcome: mkOutcome({ status: "explored", summary: "发现隐藏 admin 页面" }),
			}),
			mkNode({ id: "i-c", num: 5, state: "done", summary: "扫描 Web 端口", owner: "Worker-1" }),
		];

		const running = filterIntentNodes(nodes, { state: "running" });
		assert.deepEqual(
			running.map((n) => n.id),
			["i-a", "i-b"],
		);
		assert.equal(filterIntentNodes(nodes, { state: "all" }).length, 3);
		assert.equal(filterIntentNodes(nodes, {}).length, 3);
		assert.equal(filterIntentNodes(nodes, { state: "open" }).length, 0);

		const byOutcome = filterIntentNodes(nodes, { state: "running", query: "ADMIN" });
		assert.deepEqual(
			byOutcome.map((n) => n.id),
			["i-a"],
		);
		const byOwner = filterIntentNodes(nodes, { query: "worker-a" });
		assert.deepEqual(
			byOwner.map((n) => n.id),
			["i-a"],
		);
		const byId = filterIntentNodes(nodes, { query: "I-B" });
		assert.deepEqual(
			byId.map((n) => n.id),
			["i-b"],
		);
		assert.equal(filterIntentNodes(nodes, { query: "   " }).length, 3);
	});
});

describe("assetIdsToInput", () => {
	it("splits English/Chinese commas, spaces and newlines, trims and deduplicates", () => {
		assert.deepEqual(assetIdsToInput(" a-1, a-2，a-3、a-1  a-4\na-5\ta-2 "), ["a-1", "a-2", "a-3", "a-4", "a-5"]);
		assert.deepEqual(assetIdsToInput("a1,a2，a3"), ["a1", "a2", "a3"]);
		assert.deepEqual(assetIdsToInput("   \n , ， "), []);
		assert.deepEqual(assetIdsToInput(""), []);
	});
});


function mkActivity(partial: Partial<ActivityRow> = {}): ActivityRow {
	return {
		id: "act-1",
		run: "run-1",
		seq: 1,
		node: "",
		conversation: "",
		worker: "planner",
		kind: "text",
		tool: "",
		toolUseId: "",
		isError: false,
		summary: "",
		detail: "",
		detailRef: "",
		tokens: 0,
		createdAt: 1000,
		...partial,
	};
}

describe("describeActivityStep", () => {
	const nodes = new Map<string, NodeRow>([
		["node-3", mkNode({ id: "node-3", num: 3, kind: "intent", summary: "扫描登录接口" })],
	]);

	it("maps planner rounds, thoughts, tool calls and state rows to steps with actors", () => {
		const round = describeActivityStep(
			mkActivity({ seq: 1, kind: "round", worker: "planner", summary: "planner 第 2 轮唤醒（心跳巡检）" }),
			nodes,
		);
		assert.equal(round.kind, "planner");
		assert.equal(round.actor, "Planner");
		assert.equal(round.state, "done");
		assert.ok(round.title.includes("第 2 轮"));

		const thought = describeActivityStep(
			mkActivity({
				seq: 2,
				kind: "text",
				worker: "planner",
				summary: "planner: 已派发 2 条方向",
				detail: "已派发 2 条方向\n完整思考…",
			}),
			nodes,
		);
		assert.equal(thought.kind, "thought");
		assert.equal(thought.title, "Planner 规划");
		assert.equal(thought.description, "已派发 2 条方向");
		assert.ok(thought.detail.includes("完整思考"));

		const failedPlanner = describeActivityStep(
			mkActivity({ seq: 3, kind: "text", worker: "planner", summary: "planner turn: unanswered (no_model)" }),
			nodes,
		);
		assert.equal(failedPlanner.state, "failed");
		assert.equal(failedPlanner.kind, "thought");

		const tool = describeActivityStep(
			mkActivity({
				seq: 4,
				kind: "tool_result",
				worker: "work#1",
				node: "node-3",
				tool: "bash",
				summary: 'bash {"command":"curl -s http://x/login"}',
				detail: "参数: {}\n\n结果: ok",
				isError: true,
			}),
			nodes,
		);
		assert.equal(tool.kind, "tool");
		assert.equal(tool.title, "bash 调用");
		assert.equal(tool.actor, "Worker 1 · 意图 #3");
		assert.equal(tool.state, "failed");
		assert.equal(tool.tool, "bash");

		const claimed = describeActivityStep(
			mkActivity({ seq: 5, kind: "state", worker: "work#1", node: "node-3", summary: "认领意图 #3: 扫描登录接口" }),
			nodes,
		);
		assert.equal(claimed.kind, "state");
		assert.equal(claimed.state, "running");
		assert.equal(claimed.actor, "Worker 1 · 意图 #3");

		const settled = describeActivityStep(
			mkActivity({ seq: 6, kind: "state", node: "node-3", summary: "意图 #3 结算 -> done" }),
			nodes,
		);
		assert.equal(settled.state, "done");

		const blocked = describeActivityStep(
			mkActivity({ seq: 7, kind: "state", node: "node-3", summary: "意图 #3 结算 -> blocked" }),
			nodes,
		);
		assert.equal(blocked.state, "failed");

		const hint = describeActivityStep(
			mkActivity({ seq: 8, kind: "user", worker: "user", summary: "重点看登录接口" }),
			nodes,
		);
		assert.equal(hint.kind, "user");
		assert.equal(hint.actor, "人工");
	});
});


describe("buildSwarmTree", () => {
	function edge(src: string, rel: EdgeRow["rel"], dst: string): EdgeRow {
		return { id: `${src}-${rel}-${dst}`, run: "run-1", src, rel, dst, createdAt: 1 };
	}

	it("folds origin fact under the goal and nests intents → facts/findings → derived intents", () => {
		const nodes = [
			mkNode({ id: "goal", num: 1, kind: "goal", state: "open", summary: "总目标" }),
			mkNode({ id: "origin", num: 2, kind: "fact", state: "origin", summary: "总目标" }),
			mkNode({ id: "i1", num: 3, kind: "intent", state: "done", summary: "意图一" }),
			mkNode({ id: "f1", num: 4, kind: "fact", state: "confirmed", summary: "事实一" }),
			mkNode({ id: "v1", num: 5, kind: "finding", state: "confirmed", summary: "漏洞一" }),
			mkNode({ id: "i2", num: 6, kind: "intent", state: "running", summary: "意图二" }),
			mkNode({ id: "h1", num: 7, kind: "hint", state: "active", summary: "提示" }),
			mkNode({ id: "i3", num: 8, kind: "intent", state: "deleted", summary: "已删除" }),
		];
		const edges = [
			edge("origin", "derived_from", "i1"),
			edge("i1", "yields", "f1"),
			edge("i1", "yields", "v1"),
			edge("f1", "derived_from", "i2"),
		];
		const tree = buildSwarmTree(nodes, edges);
		assert.equal(tree.roots.length, 1);
		assert.equal(tree.roots[0]?.node.id, "goal");
		// origin fact folded: its child intent hangs directly under the goal
		const goalKids = tree.roots[0]?.children ?? [];
		assert.deepEqual(
			goalKids.map((c) => c.node.id),
			["i1"],
		);
		const i1 = goalKids[0]!;
		assert.deepEqual(
			i1.children.map((c) => c.node.id),
			["f1", "v1"],
		);
		assert.equal(i1.children[0]?.children[0]?.node.id, "i2");
		assert.equal(tree.counts.goals, 1);
		assert.equal(tree.counts.intents, 2, "deleted intent excluded");
		assert.equal(tree.counts.facts, 1, "origin fact excluded from fact count");
		assert.equal(tree.counts.findings, 1);
		assert.equal(tree.total, 5);
	});

	it("keeps each node once: multiple parents count extraParents and cycles become loop leaves", () => {
		const nodes = [
			mkNode({ id: "goal", num: 1, kind: "goal", state: "open" }),
			mkNode({ id: "origin", num: 2, kind: "fact", state: "origin" }),
			mkNode({ id: "i1", num: 3, kind: "intent", state: "done", summary: "根意图一" }),
			mkNode({ id: "i2", num: 4, kind: "intent", state: "done", summary: "根意图二" }),
			mkNode({ id: "f1", num: 5, kind: "fact", state: "confirmed", summary: "被两条意图派生" }),
			mkNode({ id: "i3", num: 6, kind: "intent", state: "open", summary: "由 f1 派生" }),
		];
		const edges = [
			edge("origin", "derived_from", "i1"),
			edge("origin", "derived_from", "i2"),
			edge("i1", "yields", "f1"),
			edge("i2", "yields", "f1"),
			edge("f1", "derived_from", "i3"),
			// cycle: i3 claims to yield the ancestor fact f1 again
			edge("i3", "yields", "f1"),
		];
		const tree = buildSwarmTree(nodes, edges);
		const goal = tree.roots[0]!;
		const [first, second] = goal.children;
		assert.equal(first?.node.id, "i1");
		assert.equal(second?.node.id, "i2");
		const f1 = first?.children[0];
		assert.equal(f1?.node.id, "f1");
		// f1 is drawn once (under i1); the second parent i2 folds it and counts an extra parent
		assert.equal(f1?.extraParents, 1);
		assert.equal(second?.children.length, 0);
		// f1 -> i3, and i3's edge back to f1 is cut as a loop reference
		const i3 = f1?.children[0];
		assert.equal(i3?.node.id, "i3");
		assert.equal(i3?.children[0]?.loop, true);
		assert.equal(i3?.children[0]?.node.id, "f1");
	});

	it("without goals uses derivation roots and still shows orphan nodes", () => {
		const nodes = [
			mkNode({ id: "origin", num: 1, kind: "fact", state: "origin" }),
			mkNode({ id: "i1", num: 2, kind: "intent", state: "open", summary: "根意图" }),
			mkNode({ id: "orphan", num: 3, kind: "fact", state: "confirmed", summary: "孤立事实" }),
		];
		const tree = buildSwarmTree(nodes, [edge("origin", "derived_from", "i1")]);
		const ids = tree.roots.map((r) => r.node.id);
		assert.deepEqual(ids.sort(), ["i1", "orphan"]);
	});
});


describe("layoutSwarmGraph", () => {
	function edge(src: string, rel: EdgeRow["rel"], dst: string): EdgeRow {
		return { id: `${src}-${rel}-${dst}`, run: "run-1", src, rel, dst, createdAt: 1 };
	}

	it("places every drawn node inside the board, deterministic, keeps dots apart and folds origin onto the goal", () => {
		const nodes = [
			mkNode({ id: "goal", num: 1, kind: "goal", state: "open", summary: "目标" }),
			mkNode({ id: "origin", num: 2, kind: "fact", state: "origin", summary: "目标" }),
			mkNode({ id: "i1", num: 3, kind: "intent", state: "done", summary: "意图一" }),
			mkNode({ id: "f1", num: 4, kind: "fact", state: "confirmed", summary: "事实一" }),
			mkNode({ id: "v1", num: 5, kind: "finding", state: "confirmed", summary: "漏洞一" }),
			mkNode({ id: "i2", num: 6, kind: "intent", state: "running", summary: "意图二" }),
			mkNode({ id: "h1", num: 7, kind: "hint", state: "active", summary: "提示" }),
			mkNode({ id: "i3", num: 8, kind: "intent", state: "deleted", summary: "已删除" }),
		];
		const edges = [
			edge("origin", "derived_from", "i1"),
			edge("i1", "yields", "f1"),
			edge("i1", "yields", "v1"),
			edge("f1", "derived_from", "i2"),
		];
		const layout = layoutSwarmGraph(nodes, edges);
		assert.equal(layout.nodes.length, 5, "hint, deleted and origin fact are not drawn");
		assert.equal(layout.positions.size, 5);
		for (const n of layout.nodes) {
			assert.ok(n.id !== "origin" && n.id !== "h1" && n.id !== "i3");
			const p = layout.positions.get(n.id);
			assert.ok(p, `position for ${n.id}`);
			assert.ok(p.x >= 0 && p.x <= layout.width && p.y >= 0 && p.y <= layout.height);
		}
		// origin-fact derivation edge is re-attached to the goal
		assert.ok(layout.edges.some((e) => e.src === "goal" && e.dst === "i1"));
		assert.ok(!layout.edges.some((e) => e.src === "origin"));
		// every pair of dots keeps a clickable distance
		const pts = [...layout.positions.values()];
		for (let i = 0; i < pts.length; i += 1) {
			for (let j = i + 1; j < pts.length; j += 1) {
				const d = Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y);
				assert.ok(d >= 30, `dots too close: ${d}`);
			}
		}
		const again = layoutSwarmGraph(nodes, edges);
		for (const [id, p] of layout.positions) {
			const q = again.positions.get(id);
			assert.deepEqual(q, p, "layout is deterministic");
		}
	});
});
