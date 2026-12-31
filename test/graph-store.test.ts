import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type Context, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import type { CyberScope } from "../roam/lib/core/scope-core.ts";
import type { CreateRunInput } from "../roam/lib/graph/backend.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import { formatRunMarkdown } from "../roam/lib/graph/export.ts";
import { type GraphStoreBackend, graphBackendFromStore } from "../roam/lib/graph/store-adapter.ts";
import type { IntentInput, NodeRow } from "../roam/lib/graph/types.ts";
import { stageRoamPlugin } from "./stage-roam.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let t: TestServer | undefined;
let stageRoot = "";
let backend: GraphStoreBackend;
let rawCall: (method: string, input: unknown) => Promise<unknown>;

before(
	async () => {
		const staged = stageRoamPlugin(ROOT);
		stageRoot = staged.stageRoot;
		t = await testServer({ plugins: [staged.stagedDir] }, context);
		const storeRef = await t.host.get(CyberGraphStore, {}, context);
		backend = graphBackendFromStore(
			() => storeRef,
			() => context,
		);
		rawCall = async (method, input) => {
			const fn = (storeRef as unknown as Record<string, (a: { input: unknown }, c: Context) => Promise<unknown>>)[
				method
			];
			assert.ok(fn, `method ${method} served`);
			return fn({ input }, context);
		};
	},
	{ timeout: 120_000 },
);

after(async () => {
	try {
		await t?.close(context);
	} finally {
		if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
		t = undefined;
	}
});

function makeScope(inScope: string[], outOfScope: string[] = []): CyberScope {
	return {
		engagement: "graph-store-test",
		authorization: "explicit",
		in_scope: inScope,
		out_of_scope: outOfScope,
		notes: "",
		enforcement: "confirm",
		noise_profile: "balanced",
	};
}

let seqCounter = 0;
function uniq(label: string): string {
	seqCounter++;
	return `${label}-${Date.now().toString(36)}-${seqCounter}`;
}

async function newRun(
	label: string,
	overrides?: Partial<CreateRunInput> & { scope?: CyberScope },
): Promise<{ runId: string; originFactId: string; goalIds: string[]; seedIntentIds: string[]; domain: string }> {
	const id = uniq(label);
	const domain = `${id}.example.com`;
	const scope = overrides?.scope ?? makeScope([`*..${domain}`.replace("*..", "*.")]);
	const res = await backend.createRun({
		id,
		session: `session-${id}`,
		goal: `测试任务目标 ${label}`,
		mode: "pentest",
		scope,
		workspaceDir: `/tmp/${id}`,
		maxWorkers: 3,
		maxTurns: 0,
		intentTimeoutSeconds: 180,
		maxRetries: 2,
		heartbeatSeconds: 60,
		stopMode: "exhaust_frontier",
		...overrides,
	});
	return { ...res, domain };
}

function intentsOf(nodes: NodeRow[]): NodeRow[] {
	return nodes.filter((n) => n.kind === "intent").sort((a, b) => a.num - b.num);
}

it("1. canonical 资产去重、num 稳定与引用解析", async () => {
	const { runId, domain } = await newRun("canon");
	const u1 = `https://api.${domain}/login/`;
	const first = await backend.insertAssets({
		runId,
		items: [{ type: "endpoint", url: u1, method: "get" }],
	});
	assert.equal(first.created, 1);
	assert.equal(first.updated, 0);
	assert.equal(first.ids.length, 1);
	assert.equal(first.nums.length, 1);

	const second = await backend.insertAssets({
		runId,
		items: [{ type: "endpoint", url: `https://api.${domain}/login`, method: "GET" }],
	});
	assert.equal(second.created, 0);
	assert.equal(second.updated, 1);
	assert.equal(second.ids[0], first.ids[0], "末尾斜杠与大小写规范化后 canonical id 相同");
	assert.equal(second.nums[0], first.nums[0], "重复资产 num 保持不变");

	const post = await backend.insertAssets({
		runId,
		items: [{ type: "endpoint", url: `https://api.${domain}/login`, method: "POST" }],
	});
	assert.notEqual(post.ids[0], first.ids[0], "不同 method 是不同 endpoint");
	assert.notEqual(post.nums[0], first.nums[0]);

	const resolved = await backend.resolveAssetRefs({
		runId,
		refs: [first.ids[0]!, `#${first.nums[0]}`, first.nums[0]!, post.nums[0]!, "not-exists-asset"],
	});
	assert.deepEqual(resolved.ids.sort(), [first.ids[0], post.ids[0]].sort());
	assert.deepEqual(resolved.missing, ["not-exists-asset"]);

	await backend.insertAssets({ runId, items: [{ type: "subdomain", domain: `www.${domain}` }] });
	const bySub = await backend.resolveAssetRefs({ refs: [`www.${domain}`] });
	assert.equal(bySub.assets.length, 1);
	assert.equal(bySub.missing.length, 0);
});

it("2. createRun 建 origin fact 与 goals，addIntents 父类型校验与默认父边", async () => {
	const created = await backend.createRun({
		id: uniq("create"),
		session: "sess-create",
		goal: "拿下内网域控",
		goals: ["初始访问", "权限提升"],
		mode: "pentest",
		scope: makeScope([]),
		workspaceDir: "/tmp/create-test",
		maxWorkers: 2,
		maxTurns: 0,
		intentTimeoutSeconds: 120,
		maxRetries: 1,
		heartbeatSeconds: 60,
		stopMode: "goal_met",
		seedIntents: [{ summary: "扫描暴露面", assetIds: [], priority: 7 }],
	});
	assert.equal(created.goalIds.length, 2);
	assert.equal(created.seedIntentIds.length, 1);

	const originDetail = await backend.nodeDetail({ runId: created.runId, nodeId: created.originFactId });
	assert.equal(originDetail.node?.kind, "fact");
	assert.equal(originDetail.node?.state, "origin");
	assert.equal(originDetail.node?.summary, "拿下内网域控");

	const allNodes = await backend.listNodes({ runId: created.runId });
	const goals = allNodes.filter((n) => n.kind === "goal");
	assert.deepEqual(
		goals.map((g) => g.summary),
		["初始访问", "权限提升"],
	);
	const seedNode = allNodes.find((n) => n.id === created.seedIntentIds[0])!;
	assert.equal(seedNode.origin, "seed");
	const seedDetail = await backend.nodeDetail({ runId: created.runId, nodeId: seedNode.id });
	assert.ok(
		seedDetail.parents.some((p) => p.id === created.originFactId),
		"seed intent 默认挂 origin fact",
	);

	const fact = await backend.recordFact({ runId: created.runId, summary: "发现 22 端口开放", detail: "ssh banner" });
	const batch = await backend.addIntents({
		runId: created.runId,
		items: [
			{ summary: "挂在 intent 上（应拒绝）", parentIds: [seedNode.id] },
			{ summary: "挂在 goal 上（应拒绝）", parentIds: [created.goalIds[0]!] },
			{ summary: "基于事实横向", parentIds: [fact.id] },
			{ summary: "空父默认挂根", priority: 99 },
			{ summary: "   " },
		],
	});
	assert.equal(batch.created, 2);
	assert.equal(batch.ids[0], "");
	assert.equal(batch.ids[1], "");
	assert.equal(batch.ids[4], "");
	assert.equal(batch.ids[2]!.length > 0, true);
	assert.equal(batch.ids[3]!.length > 0, true);
	assert.deepEqual(batch.errors.map((e) => e.index).sort(), [0, 1, 4]);

	const derived = await backend.nodeDetail({ runId: created.runId, nodeId: batch.ids[2]! });
	assert.ok(
		derived.parents.some((p) => p.id === fact.id),
		"fact 父节点产生 derived_from 父关系",
	);
	const afterBatch = await backend.listNodes({ runId: created.runId });
	const defIntent = afterBatch.find((n) => n.id === batch.ids[3])!;
	assert.deepEqual(defIntent.parentIds, [created.originFactId]);
	assert.equal(defIntent.priority, 10, "priority 超上限被 clamp 到 10");
	const detailDefault = await backend.nodeDetail({ runId: created.runId, nodeId: defIntent.id });
	assert.ok(detailDefault.parents.some((p) => p.id === created.originFactId));
});

it("3. scope 门禁拒绝越界锚点资产并支持批量部分成功", async () => {
	const domainBase = uniq("scope");
	const domain = `${domainBase}.example.com`;
	const scopedRun = await newRun("scope", {
		scope: makeScope([`*.${domain}`], [`admin.${domain}`]),
	});

	const seeds = await backend.insertAssets({
		runId: scopedRun.runId,
		items: [
			{ type: "subdomain", domain: `admin.${domain}` },
			{ type: "subdomain", domain: `www.${domain}` },
			{ type: "root_domain", domain: `evil-${scopedRun.runId.slice(-6)}.net` },
		],
	});
	const adminId = seeds.ids[0]!;
	const wwwId = seeds.ids[1]!;
	const evilId = seeds.ids[2]!;

	const res = await backend.addIntents({
		runId: scopedRun.runId,
		items: [
			{ summary: "探测后台弱口令", assetIds: [adminId] },
			{ summary: "探测外部资产", assetIds: [evilId] },
			{ summary: "探测 www 站点", assetIds: [wwwId] },
		],
	});
	assert.equal(res.ids[0], "", "out_of_scope 显式排除资产被拒");
	assert.equal(res.ids[1], "", "不在 in_scope 的外部资产被拒");
	assert.ok(res.ids[2], "范围内 www 资产通过");
	assert.equal(res.created, 1);
	assert.equal(res.errors.length, 2);
	assert.ok(res.errors[0]!.message.includes("锚点资产不在授权 scope 内"));
	const node = (await backend.nodeDetail({ runId: scopedRun.runId, nodeId: res.ids[2]! })).node!;
	assert.deepEqual(node.assetIds, [wwwId]);
});

it("4. 代码级幂等去重、allowRepeat 与停止后/重跑语义", async () => {
	const { runId, domain } = await newRun("dedup");
	const assets = await backend.insertAssets({ runId, items: [{ type: "root_domain", domain: `dedup.${domain}` }] });
	const aId = assets.ids[0]!;
	const items: IntentInput[] = [{ summary: "枚举子域名与端口", assetIds: [aId], priority: 5 }];
	const r1 = await backend.addIntents({ runId, items });
	assert.equal(r1.created, 1);
	assert.equal(r1.duplicates.length, 0);
	const id1 = r1.ids[0]!;

	const r2 = await backend.addIntents({ runId, items });
	assert.equal(r2.created, 0);
	assert.deepEqual(r2.ids, [id1]);
	assert.deepEqual(r2.duplicates, [id1]);
	assert.equal(r2.errors.length, 0);

	const rRepeat = await backend.addIntents({ runId, items: [{ ...items[0]!, allowRepeat: true }] });
	assert.equal(rRepeat.created, 1);
	assert.notEqual(rRepeat.ids[0], id1);

	// 批次内重复同样去重
	const rBatch = await backend.addIntents({ runId, items: [{ summary: "新方向探测" }, { summary: "新方向探测" }] });
	assert.equal(rBatch.created, 1);
	assert.equal(rBatch.ids[0], rBatch.ids[1]);
	assert.deepEqual(rBatch.duplicates, [rBatch.ids[0]]);

	// open 直接 stop 落 stopped 并生成 outcome，随后可 retry 回 open
	await backend.setNodeConversation({ runId, nodeId: id1, conversation: "conv-keep-dedup" });
	const stopRes = await backend.intentControl({ runId, nodeId: id1, action: "stop", message: "方向作废" });
	assert.equal(stopRes.ok, true);
	assert.equal(stopRes.state, "stopped");
	assert.equal(stopRes.needAbort, false);
	const stoppedNode = (await backend.nodeDetail({ runId, nodeId: id1 })).node!;
	assert.equal(stoppedNode.state, "stopped");
	assert.equal(stoppedNode.outcome?.reason, "方向作废");

	// 已有 intent 停止后不再占用 open/running 活跃去重位（先把 allowRepeat 建的活跃副本也停掉）
	await backend.intentControl({ runId, nodeId: rRepeat.ids[0]!, action: "stop" });
	const rAfterStop = await backend.addIntents({ runId, items });
	assert.equal(rAfterStop.created, 1);
	assert.notEqual(rAfterStop.ids[0], id1);

	const retry = await backend.intentControl({ runId, nodeId: id1, action: "retry" });
	assert.equal(retry.ok, true);
	assert.equal(retry.state, "open");
	assert.equal(retry.conversation, "conv-keep-dedup", "非 freshConversation 保留原会话");
	const retryFresh = await backend.intentControl({
		runId,
		nodeId: rRepeat.ids[0]!,
		action: "retry",
		freshConversation: true,
	});
	assert.equal(retryFresh.conversation, "");
});

it("5. 并发 claimNext 唯一认领、draining 与 paused 停止领取", async () => {
	const { runId } = await newRun("claim");
	await backend.addIntents({
		runId,
		items: Array.from({ length: 15 }, (_, i) => ({ summary: `并发测试意图 ${i}`, priority: i % 6 })),
	});

	const results = await Promise.all(
		Array.from({ length: 10 }, (_, i) =>
			backend.claimNext({ runId, owner: `worker-${i}`, leaseMs: 60_000, maxAttempts: 5 }),
		),
	);
	const nonNull = results.filter((n): n is NodeRow => n !== null);
	assert.equal(nonNull.length, 10);
	assert.equal(new Set(nonNull.map((n) => n.id)).size, 10, "并发认领不会领到同一条 intent");
	for (let i = 0; i < 10; i++) {
		assert.equal(results[i]!.owner, `worker-${i}`);
		assert.equal(results[i]!.state, "running");
		assert.equal(results[i]!.attempts, 1);
	}
	const openAfter = await backend.listNodes({ runId, kind: "intent", states: ["open"] });
	assert.equal(openAfter.length, 5);

	await backend.updateRun({ runId, patch: { draining: true } });
	const duringDrain = await backend.claimNext({ runId, owner: "worker-drain", leaseMs: 60_000 });
	assert.equal(duringDrain, null, "draining 时即使还有 open 意图也停止领取");

	await backend.updateRun({ runId, patch: { draining: false, paused: true } });
	assert.equal(await backend.claimNext({ runId, owner: "worker-p", leaseMs: 60_000 }), null, "run paused 时停止领取");
	await backend.updateRun({ runId, patch: { paused: false } });

	const active = (await rawCall("listActiveRuns", {})) as Array<{ id: string }>;
	assert.ok(
		active.some((r) => r.id === runId),
		"listActiveRuns 返回 running run",
	);
});

it("6. settleIntent 控制优先级与 outcomeNote ruled_out 合并", async () => {
	const { runId } = await newRun("settle");
	const added = await backend.addIntents({
		runId,
		items: [
			{ summary: "意图A pause控制", priority: 10 },
			{ summary: "意图B cancel控制", priority: 9 },
			{ summary: "意图C run暂停退回", priority: 8 },
		],
	});
	const [idA, idB, idC] = added.ids as [string, string, string];

	// A: control pause 优先于 outcomeState done -> paused；resume 后回 open
	await backend.claimNext({ runId, owner: "wa", leaseMs: 60_000 });
	await backend.setNodeConversation({ runId, nodeId: idA, conversation: "conv-pause-a" });
	const pauseCtrl = await backend.intentControl({ runId, nodeId: idA, action: "pause" });
	assert.equal(pauseCtrl.ok, true);
	assert.equal(pauseCtrl.needAbort, true);
	const settleA = await backend.settleIntent({ runId, nodeId: idA, owner: "wa", outcomeState: "done" });
	assert.equal(settleA.changed, true);
	assert.equal(settleA.node?.state, "paused");
	const resumeA = await backend.intentControl({ runId, nodeId: idA, action: "resume" });
	assert.equal(resumeA.ok, true);
	assert.equal(resumeA.state, "open");
	assert.equal(resumeA.conversation, "conv-pause-a", "pause/resume 往返保留会话");
	await backend.intentControl({ runId, nodeId: idA, action: "pause" });

	// B: control cancel 优先 -> stopped
	const claimB = await backend.claimNext({ runId, owner: "wb", leaseMs: 60_000 });
	assert.equal(claimB?.id, idB);
	const stopCtrl = await backend.intentControl({ runId, nodeId: idB, action: "stop" });
	assert.equal(stopCtrl.needAbort, true);
	const settleB = await backend.settleIntent({ runId, nodeId: idB, owner: "wb", outcomeState: "done" });
	assert.equal(settleB.node?.state, "stopped");

	// C: run.paused -> 退回 open 且保留 conversation
	const claimC = await backend.claimNext({ runId, owner: "wc", leaseMs: 60_000 });
	assert.equal(claimC?.id, idC);
	await backend.setNodeConversation({ runId, nodeId: idC, conversation: "conv-keep-c" });
	await backend.updateRun({ runId, patch: { paused: true } });
	const settleC = await backend.settleIntent({ runId, nodeId: idC, owner: "wc", outcomeState: "done" });
	assert.equal(settleC.node?.state, "open");
	assert.equal(settleC.node?.conversation, "conv-keep-c");
	await backend.updateRun({ runId, patch: { paused: false } });

	// outcomeNote 在 running 时提交，settle 后合并进 outcome；wrote 计数准确
	const asset = await backend.insertAssets({
		runId,
		items: [{ type: "root_domain", domain: `neg-${runId.slice(-4)}.test` }],
	});
	const fact = await backend.recordFact({
		runId,
		summary: "80/tcp closed",
		assetIds: [asset.ids[0]],
		fromNodeId: idC,
		worker: "wc",
	});
	assert.ok(fact.id);
	const claimedAgain = await backend.claimNext({ runId, owner: "wc", leaseMs: 60_000 });
	assert.equal(claimedAgain?.id, idC);
	await backend.appendActivity({
		runId,
		node: idC,
		worker: "wc",
		kind: "tool_use",
		tool: "curl",
		summary: "nc probe port 80",
		detail: "Connection refused",
	});
	const noteRes = await backend.submitOutcomeNote({
		runId,
		conversation: "conv-keep-c",
		status: "ruled_out",
		reason: "目标端口关闭，已确认不可利用",
		evidencePaths: ["evidence/port80.txt"],
	});
	assert.equal(noteRes.ok, true);
	const settled = await backend.settleIntent({
		runId,
		nodeId: idC,
		owner: "wc",
		outcomeState: "done",
		lastText: "端口关闭，排除该方向",
	});
	assert.equal(settled.changed, true);
	assert.equal(settled.node?.state, "done");
	assert.equal(settled.node?.outcome?.status, "ruled_out", "note 的 ruled_out 优先于默认 done 推断");
	assert.ok(settled.node?.outcome?.reason?.includes("端口关闭"));
	assert.ok(settled.node?.outcome?.evidencePaths.includes("evidence/port80.txt"));
	assert.equal(settled.node?.outcome?.wrote.facts, 1);
	assert.equal(settled.node?.outcome?.reportedBy, "worker");

	const wrote = await backend.wroteByIntent({ runId, nodeId: idC });
	assert.equal(wrote.facts, 1);

	// 晚到的 submitOutcomeNote 在终态后也会重算 outcome
	const late = await backend.submitOutcomeNote({
		runId,
		nodeId: idC,
		status: "explored",
		reason: "更正：部分端口开放但已记录",
		evidencePaths: ["evidence/p2.txt"],
	});
	assert.equal(late.ok, true);
	const afterLate = (await backend.nodeDetail({ runId, nodeId: idC })).node!;
	assert.equal(afterLate.outcome?.status, "explored");
	assert.equal(afterLate.outcomeNote?.status, "explored");
});

it("7. recordFact / addFinding 自动 yields 边、findings 表与 coverage 只算 confirmed fact 锚定", async () => {
	const { runId, domain } = await newRun("cover");
	await backend.insertAssets({
		runId,
		items: [
			{ type: "subdomain", domain: `a.${domain}` },
			{ type: "subdomain", domain: `b.${domain}` },
		],
	});
	const assetList = (await backend.listAssets({ query: domain, limit: 50 })).filter((a) =>
		a.domain.endsWith(`.${domain}`),
	);
	assert.equal(assetList.length, 2);
	const aA = assetList.find((a) => a.domain === `a.${domain}`)!;
	const aB = assetList.find((a) => a.domain === `b.${domain}`)!;

	const added = await backend.addIntents({
		runId,
		items: [{ summary: "测试两个子域漏洞", assetIds: [aA.id, aB.id] }],
	});
	const intentId = added.ids[0]!;

	const before = await backend.coverageAssets({ runId });
	assert.equal(before.coverage.totalScopedAssets, 2);
	assert.equal(before.coverage.testedAssets, 0, "只有 intent 锚定时资产不算已测");

	const fact = await backend.recordFact({
		runId,
		summary: `a.${domain} 存在反射型 XSS`,
		assetIds: [aA.id],
		fromNodeId: intentId,
	});
	const finding = await backend.addFinding({
		runId,
		name: "反射型 XSS",
		severity: "medium",
		vulnclass: "CWE-79",
		summary: "搜索参数未过滤直接回显",
		evidence: `<script>alert(1)</script> 原样出现在响应中`,
		report: "## 复现步骤\n1. 打开链接\n2. 弹窗",
		assetIds: [aA.id],
		evidencePaths: ["evidence/xss-1.txt"],
		fromNodeId: intentId,
		worker: "wx",
	});

	const edges = await backend.listEdges({ runId });
	assert.ok(
		edges.some((e) => e.src === intentId && e.rel === "yields" && e.dst === fact.id),
		"recordFact 写 yields 边",
	);
	assert.ok(
		edges.some((e) => e.src === intentId && e.rel === "yields" && e.dst === finding.nodeId),
		"addFinding 写 yields 边",
	);

	const fDetail = await backend.nodeDetail({ runId, nodeId: fact.id });
	assert.ok(
		fDetail.assets.some((a) => a.id === aA.id),
		"fact 节点有 asset 锚点关联",
	);
	assert.ok(
		fDetail.parents.some((p) => p.id === intentId) || edges.some((e) => e.src === intentId && e.dst === fact.id),
	);

	const fRows = await backend.listFindings({ runId });
	assert.equal(fRows.length, 1);
	assert.equal(fRows[0]!.id, finding.id);
	assert.equal(fRows[0]!.evidence, `<script>alert(1)</script> 原样出现在响应中`);
	assert.deepEqual(fRows[0]!.traceNodeIds, [intentId]);

	const after = await backend.coverageAssets({ runId });
	assert.equal(after.coverage.totalScopedAssets, 2);
	assert.equal(after.coverage.testedAssets, 1);
	assert.equal(after.coverage.percent, 50);
	const rowA = after.assets.find((x) => x.asset.id === aA.id)!;
	const rowB = after.assets.find((x) => x.asset.id === aB.id)!;
	assert.equal(rowA.tested, true);
	assert.ok(rowA.factCount >= 1);
	assert.ok(rowA.intentCount >= 1);
	assert.equal(rowB.tested, false);
	const untested = await backend.untestedAssets({ runId });
	assert.deepEqual(
		untested.map((a) => a.id),
		[aB.id],
	);

	// callerConversation 解析来源 intent + resolveCaller
	const intentConvNode = (await backend.nodeDetail({ runId, nodeId: intentId })).node!;
	assert.equal(intentConvNode.conversation, "");
	await backend.setNodeConversation({ runId, nodeId: intentId, conversation: "worker-conv-cover" });
	const viaConv = await backend.recordFact({
		runId,
		summary: "通过 conversation 归属的事实",
		callerConversation: "worker-conv-cover",
	});
	assert.ok(viaConv.id);
	const caller = await backend.resolveCaller({ conversation: "worker-conv-cover" });
	assert.deepEqual(caller, { role: "worker", runId, nodeId: intentId });
	const factsAfter = await backend.listNodes({ runId, kind: "fact", states: ["confirmed"] });
	assert.equal(factsAfter.length, 2);
});

it("8. searchTraces 多 token AND 与 excludeNode、getTrace stepIds 与 activitySeqRange", async () => {
	const { runId } = await newRun("trace");
	const added = await backend.addIntents({ runId, items: [{ summary: "主探测意图" }, { summary: "另一探测意图" }] });
	const [nA, nB] = added.ids as [string, string];
	await backend.setNodeConversation({ runId, nodeId: nA, conversation: "trace-conv-a" });

	await backend.appendActivity({
		runId,
		node: nA,
		conversation: "trace-conv-a",
		worker: "wA",
		kind: "tool_use",
		tool: "bash",
		summary: "SQL 注入初步探测",
		detail: "尝试 union select 报错回显",
	});
	await backend.appendActivity({
		runId,
		node: nA,
		conversation: "trace-conv-a",
		worker: "wA",
		kind: "text",
		summary: "SQL 语法检查",
		detail: "本地整理参数",
	});
	await backend.appendActivity({
		runId,
		node: nA,
		conversation: "trace-conv-a",
		worker: "wA",
		kind: "text",
		summary: "第二条记录",
		detail: "普通响应内容",
	});
	await backend.appendActivity({
		runId,
		node: nB,
		worker: "wB",
		kind: "tool_use",
		tool: "curl",
		summary: "SQL union 结果",
		detail: "他人泄露的数据库名",
	});

	const andHits = await backend.searchTraces({ runId, query: "sql UNION" });
	const andIds = andHits.map((h) => h.seq);
	const allForA = await backend.getTrace({ runId, node: nA });
	const bTrace = await backend.getTrace({ runId, node: nB });
	assert.equal(bTrace.steps.length, 1);
	assert.ok(andIds.includes(bTrace.steps[0]!.seq), "多 token 命中 B 的 SQL union");
	const row1Seq = allForA.steps.find((s) => s.summary.includes("SQL 注入初步探测"))!.seq;
	const row2Seq = allForA.steps.find((s) => s.summary.includes("SQL 语法检查"))!.seq;
	assert.ok(andIds.includes(row1Seq), "AND 查询命中同时含 sql 与 union 的行");
	assert.ok(!andIds.includes(row2Seq), "只含一个 token 的行不应命中");

	const excluded = await backend.searchTraces({ runId, query: "sql union", excludeNode: nB });
	assert.deepEqual(
		excluded.map((h) => h.seq),
		[row1Seq],
	);
	assert.equal(excluded[0]!.nodeSummary, "主探测意图");
	assert.ok(excluded[0]!.snippet.includes("SQL"));
	assert.deepEqual(await backend.searchTraces({ runId, query: "   " }), []);

	const range = await backend.activitySeqRange({ runId, node: nA });
	assert.equal(range.startSeq, allForA.steps[0]!.seq);
	assert.equal(range.endSeq, allForA.steps[allForA.steps.length - 1]!.seq);
	assert.deepEqual(
		range.stepIds,
		allForA.steps.map((s) => s.seq),
	);

	const pickSeqs = [row2Seq, row1Seq].sort((a, b) => a - b);
	const picked = await backend.getTrace({ runId, node: nA, stepIds: pickSeqs, limit: 10 });
	assert.equal(picked.total, 2);
	assert.deepEqual(
		picked.steps.map((s) => s.seq),
		pickSeqs,
	);

	const byConv = await backend.getTrace({ runId, conversation: "trace-conv-a", limit: 100 });
	assert.ok(byConv.steps.every((s) => s.conversation === "trace-conv-a"));
	assert.ok(byConv.total >= 2);

	// tail: true returns the newest `limit` steps (still ascending), so a live run can show its latest work.
	const allTrace = await backend.getTrace({ runId, limit: 500 });
	const tail2 = await backend.getTrace({ runId, limit: 2, tail: true });
	assert.equal(tail2.total, allTrace.total);
	assert.ok(tail2.steps.length <= 2);
	assert.deepEqual(
		tail2.steps.map((s) => s.seq),
		allTrace.steps.slice(-2).map((s) => s.seq),
	);
});

it("9. recoverExpiredLeases 过期退回 open 保留会话、超限转 blocked 带 outcome", async () => {
	const { runId } = await newRun("lease");
	const added = await backend.addIntents({
		runId,
		items: [
			{ summary: "租约恢复意图", priority: 10 },
			{ summary: "租约超限意图", priority: 9 },
		],
	});
	const [id1, id2] = added.ids as [string, string];
	await backend.setNodeConversation({ runId, nodeId: id1, conversation: "conv-lease-1" });

	await backend.claimNext({ runId, owner: "w1", leaseMs: 5000, maxAttempts: 10 });
	await backend.claimNext({ runId, owner: "w2", leaseMs: 5000, maxAttempts: 10 });
	const past = Date.now() - 1000;
	await backend.touchLease({ runId, nodeId: id1, leaseUntil: past });
	await backend.touchLease({ runId, nodeId: id2, leaseUntil: past });

	const rec = await backend.recoverExpiredLeases({ runId, now: Date.now(), maxAttempts: 5 });
	assert.deepEqual(rec.recovered.sort(), [id1, id2].sort());
	assert.deepEqual(rec.blocked, []);
	const n1 = (await backend.nodeDetail({ runId, nodeId: id1 })).node!;
	assert.equal(n1.state, "open");
	assert.equal(n1.conversation, "conv-lease-1", "过期恢复保留 conversation");
	assert.equal(n1.leaseUntil, 0);
	assert.equal(n1.owner, "");

	// 只领取 id1 并再次过期，maxAttempts=1 触发超限 blocked
	await backend.intentControl({ runId, nodeId: id2, action: "pause" });
	const c1 = await backend.claimNext({ runId, owner: "w1b", leaseMs: 5000, maxAttempts: 10 });
	assert.equal(c1?.id, id1);
	assert.equal(c1?.attempts, 2);
	await backend.touchLease({ runId, nodeId: id1, leaseUntil: past });
	const blockedRes = await backend.recoverExpiredLeases({ runId, now: Date.now(), maxAttempts: 2 });
	assert.deepEqual(blockedRes.recovered, []);
	assert.deepEqual(blockedRes.blocked, [id1]);
	const b1 = (await backend.nodeDetail({ runId, nodeId: id1 })).node!;
	assert.equal(b1.state, "blocked");
	assert.ok(b1.outcome);
	assert.equal(b1.outcome?.status, "blocked");
	assert.ok(b1.blockedReason.length > 0);
});

it("10. overview / snapshot / exportRun / formatRunMarkdown 纯 JSON 与内容完整", async () => {
	const { runId, domain } = await newRun("export", { goals: ["发现高危漏洞", "内网横向"] });
	const assets = await backend.insertAssets({
		runId,
		items: [{ type: "root_domain", domain }],
		source: "recon",
	});
	const assetId = assets.ids[0]!;
	const added = await backend.addIntents({
		runId,
		items: [
			{ summary: "负结果排除方向", assetIds: [assetId], priority: 8 },
			{ summary: "有效漏洞验证方向", assetIds: [assetId], priority: 9 },
			{ summary: "尚未执行的 open 方向", assetIds: [assetId], priority: 1 },
		],
	});
	const [negId, goodId, openId] = added.ids as [string, string, string];

	// 负结果：done + outcomeNote ruled_out（或 blocked）
	await backend.claimNext({ runId, owner: "w", leaseMs: 60_000 }); // goodId priority 9 先领
	await backend.settleIntent({ runId, nodeId: goodId, owner: "w", outcomeState: "done" });
	await backend.claimNext({ runId, owner: "w", leaseMs: 60_000 }); // negId priority 8
	await backend.submitOutcomeNote({
		runId,
		nodeId: negId,
		status: "ruled_out",
		reason: "端口全部过滤，无攻击面",
		evidencePaths: ["evidence/nmap.txt"],
	});
	const negSettle = await backend.settleIntent({ runId, nodeId: negId, owner: "w", outcomeState: "done" });
	assert.equal(negSettle.node?.outcome?.status, "ruled_out");

	const finding = await backend.addFinding({
		runId,
		name: "弱口令后台",
		severity: "high",
		vulnclass: "CWE-521",
		summary: "admin 弱口令登录成功",
		evidence: "HTTP 302 登录成功响应 Set-Cookie",
		report: "详细报告：默认口令 admin/123456",
		assetIds: [assetId],
		fromNodeId: goodId,
		worker: "worker-export",
		evidencePaths: ["evidence/login.har"],
	});
	const fact = await backend.recordFact({
		runId,
		summary: "后台路径 /admin 存在",
		assetIds: [assetId],
		fromNodeId: goodId,
	});

	const todos = await backend.replaceTodos({
		runId,
		items: [
			{ itemKey: "t1", title: "完成信息收集", status: "completed", factIds: [fact.id] },
			{ itemKey: "t2", title: "横向移动验证", status: "in_progress", dependsOn: ["t1"] },
		],
	});
	assert.equal(todos.length, 2);
	const t2Updated = await backend.setTodoStatus({ runId, id: "t2", status: "completed" });
	assert.equal(t2Updated?.status, "completed");
	assert.equal((await backend.setTodoStatus({ runId, id: `${runId}|t2`, status: "completed" })) !== null, true);

	const hint = await backend.addHint({ runId, text: "注意控制扫描速率", origin: "user" });
	await backend.consumeHints({ runId, ids: [hint.id] });
	const goalNodes = await backend.listNodes({ runId, kind: "goal" });
	const pg = await backend.proveGoal({ runId, goalId: goalNodes[0]!.id });
	assert.deepEqual(pg.metIds, [goalNodes[0]!.id]);
	assert.equal(pg.openGoals, 1);
	assert.equal(pg.allMet, false);
	await backend.controlGoal({ runId, goalId: goalNodes[1]!.id, action: "abandon" });
	const goalState = await backend.runGoalMetState({ runId });
	assert.deepEqual(goalState, { allMet: true, openGoals: 0 });

	await backend.updateRun({ runId, patch: { plannerConversation: `planner-conv-${runId}`, roundNo: 3 } });
	const plannerCaller = await backend.resolveCaller({ conversation: `planner-conv-${runId}` });
	assert.deepEqual(plannerCaller, { role: "planner", runId });

	const ov = await backend.overview({ runId, triggerIds: [fact.id] });
	const snap = await backend.snapshot({ runId });
	const exp = await backend.exportRun({ runId });

	for (const val of [ov, snap, exp]) {
		assert.deepEqual(JSON.parse(JSON.stringify(val)), val, "视图与导出结果必须是纯 JSON 深拷贝可还原对象");
	}
	assert.equal(ov.runId, runId);
	assert.equal(ov.goal, exp.run?.goal);
	assert.ok(ov.text.includes("任务目标"));
	assert.equal(ov.recentTriggers.length, 1);
	assert.equal(ov.recentTriggers[0]!.nodeId, fact.id);
	assert.ok(snap.goals.length >= 1);
	assert.ok(snap.recentActivity.length > 0);
	assert.ok(exp.activityTotal >= snap.recentActivity.length);
	assert.ok(exp.anchors.some((a) => a.asset === assetId));
	assert.ok(exp.coverage.testedAssets >= 1);

	const allIntentIds = intentsOf(exp.nodes).map((n) => n.id);
	assert.deepEqual([...allIntentIds].sort(), [negId, goodId, openId].sort());
	assert.equal(ov.openIntents[0]?.id, openId);

	const md = formatRunMarkdown(exp);
	for (const id of allIntentIds) assert.ok(md.includes(id), `markdown 应包含所有 intent id: ${id}`);
	assert.ok(md.includes("已排除 / 未突破 / 中途耗尽负结果路径汇总"));
	const negSection = md.split("## 已排除 / 未突破 / 中途耗尽负结果路径汇总")[1]!.split("## 已确认漏洞明细")[0]!;
	assert.ok(negSection.includes(negId), "负结果汇总章节包含 ruled_out 意图");
	assert.ok(negSection.includes("端口全部过滤"), "负结果汇总包含排除理由");
	assert.ok(md.includes(finding.id));
	assert.ok(md.includes("HTTP 302 登录成功响应 Set-Cookie"));
	assert.ok(md.includes("默认口令 admin/123456"));
	assert.ok(md.includes(`${goodId} --yields--> ${finding.nodeId}`), "血缘边列表包含 yields 边");
	assert.ok(md.includes(`${exp.run?.originFactId} --derived_from--> ${goodId}`), "血缘边列表包含 derived_from 边");
});

it("3. open 意图重试次数用尽后 claimNext 将其置为 blocked，而不是永远跳过（run 才能收敛/drain）", async () => {
	const created = await backend.createRun({
		id: uniq("spent"),
		session: "sess-spent",
		goal: "收敛测试",
		goals: [],
		mode: "pentest",
		scope: makeScope([]),
		workspaceDir: "/tmp/spent-test",
		maxWorkers: 1,
		maxTurns: 0,
		intentTimeoutSeconds: 120,
		maxRetries: 1,
		heartbeatSeconds: 60,
		stopMode: "goal_met",
		seedIntents: [{ summary: "会被反复暂停的意图", assetIds: [], priority: 7 }],
	});
	const intentId = created.seedIntentIds[0]!;
	// 暂停/恢复 5 次：每次认领 +1 attempts，退回 open 不重置，累计到上限。
	for (let i = 0; i < 5; i++) {
		const claimedNow = await backend.claimNext({ runId: created.runId, owner: "w1", leaseMs: 60_000, maxAttempts: 5 });
		assert.ok(claimedNow, `第 ${i + 1} 次应能认领`);
		const back = await backend.settleIntent({
			runId: created.runId,
			nodeId: intentId,
			owner: "w1",
			outcomeState: "open",
			reason: "run 暂停退回队列",
		});
		assert.equal(back.node?.state, "open");
	}
	const claimed = await backend.claimNext({ runId: created.runId, owner: "w1", leaseMs: 60_000, maxAttempts: 5 });
	assert.equal(claimed, null, "没有可认领的意图");
	const node = (await backend.nodeDetail({ runId: created.runId, nodeId: intentId })).node;
	assert.equal(node?.state, "blocked");
	assert.equal(node?.blockedReason, "重试次数用尽");
	assert.ok(node?.outcome, "blocked 带有 outcome");
	const overview = await backend.overview({ runId: created.runId });
	assert.equal(overview.counts.open, 0, "不再有 open 意图卡住收敛");
});
