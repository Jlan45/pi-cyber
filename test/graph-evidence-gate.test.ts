// Evidence-gate regressions: cyber_graph_add_finding must apply the same 5-axis + verbatim-quote proof as
// pentest_record_finding; one-line worker claims may never land in the report's verified section.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Context, type ThingId } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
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
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { DEFAULT_LEDGER_VIEW } from "../roam/contract.ts";
import { CyberSessionKind } from "../roam/contract.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import { workerRoleMarker } from "../roam/lib/graph/rules.ts";
import { stageRoamPlugin } from "./stage-roam.ts";
import {
	encodeGraphProofBlock,
	evaluateGraphFindingProof,
	mergeGraphIntoLedger,
	parseGraphProofBlock,
} from "../roam/lib/graph/merge-evidence.ts";
import type { FindingRow } from "../roam/lib/graph/types.ts";
import {
	checkFindingProofTexts,
	isMeaningfulProofText,
	recordFindingEnv,
	verifyFindingProofEnv,
} from "../roam/lib/ledger-env.ts";
import { readScopeEnv, writeScopeEnv } from "../roam/lib/scope-io.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

const AXES = {
	reachability: "可直接从公网访问 /login，无需内网位置，POST 参数 username 原样进入查询。",
	preconditions: "无需认证；仅需登录页可达且 username 参数可由攻击者控制，默认配置即满足。",
	downstreamControls: "响应头无 WAF 标识，输入中的单引号未被转义，错误页直接回显 SQL 语法。",
	scopeCheck: "api.example.com 在 scope.json in_scope 的 *.example.com 通配范围内，已用 pentest_check_scope 核对。",
	alternativeExplanations: "回显的 session_token 是本次注入新建的会话，非缓存或正常登录；对照请求用错误口令无法登录。",
};
const TRACE = "HTTP/1.1 200 OK\nWelcome admin session_token=xyz789\n";
const QUOTE = "Welcome admin session_token=xyz789";

function mkFinding(id: string, status: string, report: string): FindingRow {
	return {
		id,
		run: "r1",
		node: `node-${id}`,
		name: `漏洞 ${id}`,
		severity: "high",
		vulnclass: "sqli",
		summary: "登录接口 SQL 注入",
		evidence: "POST /login 返回管理员会话",
		report,
		worker: "work#1",
		status,
		assetIds: [],
		evidencePaths: ["evidence/sqli.txt"],
		traceNodeIds: [],
		createdAt: 1700000000000,
		updatedAt: 1700000001000,
	};
}

// ---------- pure gate ----------

it("isMeaningfulProofText rejects short, bare-negation and placeholder axis answers", () => {
	assert.equal(isMeaningfulProofText("a"), false, "one char");
	assert.equal(isMeaningfulProofText("none"), false, "bare negation");
	assert.equal(isMeaningfulProofText("无"), false, "bare Chinese negation");
	assert.equal(isMeaningfulProofText("N/A --- unknown ..."), false, "padded placeholder");
	assert.equal(isMeaningfulProofText("TODO: fill later"), false, "TODO placeholder");
	assert.equal(isMeaningfulProofText(undefined), false);
	assert.equal(isMeaningfulProofText(AXES.reachability), true);
});

it("evaluateGraphFindingProof: weak proofs (one-char axes, one-char quotes, unanchored quote) fail and name what is missing", () => {
	const weak = evaluateGraphFindingProof(
		{
			evidenceQuotes: [{ path: "evidence/sqli.txt", quote: "x" }],
			falsification: { reachability: "a", preconditions: "b", downstreamControls: "c", scopeCheck: "d", alternativeExplanations: "e" },
		},
		{ traceTexts: [TRACE] },
	);
	assert.equal(weak.verified, false);
	assert.equal(weak.issues.filter((i) => i.includes("5 轴证伪门控缺失或过于简略")).length, 5, "all 5 axes flagged");
	assert.ok(weak.issues.some((i) => i.includes("原文引证过短")), "short quote flagged");

	const unanchored = evaluateGraphFindingProof(
		{ evidenceQuotes: [{ path: "evidence/sqli.txt", quote: "THIS_SENTENCE_IS_NOT_IN_ANY_TRACE_OR_FILE!!" }], falsification: AXES },
		{ traceTexts: [TRACE] },
	);
	assert.equal(unanchored.verified, false);
	assert.ok(unanchored.issues.some((i) => i.includes("原文引证未锚定证据")), "unanchored quote flagged");
	assert.equal(unanchored.issues.length, 1, `axes fine, only anchoring fails: ${unanchored.issues.join(" | ")}`);

	const noQuotes = evaluateGraphFindingProof({ evidenceQuotes: [], falsification: AXES }, { traceTexts: [TRACE] });
	assert.equal(noQuotes.verified, false);
	assert.ok(noQuotes.issues.some((i) => i.includes("缺少原文引证")));
});

it("evaluateGraphFindingProof: full proof anchored in a tool_result trace or an evidence file passes", () => {
	const viaTrace = evaluateGraphFindingProof(
		{ evidenceQuotes: [{ path: "", quote: QUOTE }], falsification: AXES },
		{ traceTexts: [TRACE] },
	);
	assert.equal(viaTrace.verified, true, viaTrace.issues.join(" | "));
	assert.deepEqual({ matched: viaTrace.matchedQuotes, total: viaTrace.totalQuotes }, { matched: 1, total: 1 });

	const viaFile = evaluateGraphFindingProof(
		{ evidenceQuotes: [{ path: "evidence/sqli.txt", quote: QUOTE }], falsification: AXES },
		{ traceTexts: ["POST /login HTTP/1.1\nHost: api.example.com\n\n" + TRACE] },
	);
	assert.equal(viaFile.verified, true, viaFile.issues.join(" | "));
});

it("checkFindingProofTexts enforces >=20 chars per axis and per quote", () => {
	const issues = checkFindingProofTexts(AXES, ["short", QUOTE]);
	assert.deepEqual(issues, [`原文引证过短 (<20 字符，需逐字请求/响应片段): "short"`]);
	assert.deepEqual(checkFindingProofTexts(AXES, [QUOTE]), []);
});

// ---------- proof block round trip + merge ----------

it("encode/parseGraphProofBlock round-trips and tolerates malformed blocks", () => {
	const block = { verified: true, issues: [], matchedQuotes: 1, totalQuotes: 1 };
	const text = `## 报告\n\n${encodeGraphProofBlock(block)}`;
	assert.deepEqual(parseGraphProofBlock(text), block);
	assert.equal(parseGraphProofBlock("no block here"), null);
	assert.equal(parseGraphProofBlock("<!-- cyber-graph-proof {not json"), null);
	assert.equal(parseGraphProofBlock("<!-- cyber-graph-proof {\"verified\":\"yes\"} -->"), null);
});

it("mergeGraphIntoLedger: store status confirmed is only verified with a passing proof block; otherwise candidate with issues", () => {
	const legacy = mkFinding("legacy", "confirmed", "## 报告正文");
	const weak = mkFinding("weak", "confirmed", `## 报告正文\n\n${encodeGraphProofBlock({ verified: false, issues: ["5 轴证伪门控缺失或过于简略: 可达性 (reachability)"], matchedQuotes: 0, totalQuotes: 1 })}`);
	const strong = mkFinding("strong", "confirmed", `## 报告正文\n\n${encodeGraphProofBlock({ verified: true, issues: [], matchedQuotes: 1, totalQuotes: 1 })}`);
	const candidate = mkFinding("cand", "candidate", "");
	const base = { ...DEFAULT_LEDGER_VIEW, assets: [], findings: [] };

	const merged = mergeGraphIntoLedger(base, { findings: [legacy, weak, strong, candidate], assets: [] });
	const byId = Object.fromEntries(merged.findings.map((f) => [f.id, f]));

	assert.equal(byId.legacy!.status, "candidate", "legacy one-line claim is never verified");
	assert.ok(byId.legacy!.proofIssuesText.includes("未经证据门控"), byId.legacy!.proofIssuesText);
	assert.equal(byId.weak!.status, "candidate");
	assert.ok(byId.weak!.proofIssuesText.includes("可达性 (reachability)"), "names the missing axis");
	assert.equal(byId.weak!.falsificationText, "");

	assert.equal(byId.strong!.status, "verified");
	assert.equal(byId.strong!.description, "登录接口 SQL 注入\n\n## 报告正文", "proof block stripped from description");
	assert.ok(byId.strong!.falsificationText.includes("5 轴证伪核验通过"));
	assert.equal(byId.strong!.proofIssuesText, "来源 run=r1，finding 节点=node-strong");

	assert.equal(byId.cand!.status, "candidate", "explicit candidate stays candidate");

	const stats = merged.findings.filter((f) => f.status === "verified").length;
	assert.equal(stats, 1, "exactly one verified finding");
});

// ---------- ledger-env (pentest_record_finding) hardening ----------

let wsRoot: string;
afterEach(() => {
	if (wsRoot) rmSync(wsRoot, { recursive: true, force: true });
	wsRoot = undefined as unknown as string;
});

async function makeWorkspace(): Promise<{ env: NodeExecutionEnv; dir: string }> {
	wsRoot = mkdtempSync(join(tmpdir(), "pi-cyber-proof-"));
	const dir = join(wsRoot, "ws");
	mkdirSync(join(dir, "evidence"), { recursive: true });
	mkdirSync(join(dir, "pentest"), { recursive: true });
	const env = new NodeExecutionEnv({ cwd: dir });
	const scope = await readScopeEnv(env, dir, context);
	scope.in_scope = ["example.com", "*.example.com"];
	await writeScopeEnv(env, dir, scope, context);
	writeFileSync(join(dir, "evidence", "sqli.txt"), "POST /login HTTP/1.1\nHost: api.example.com\n\n" + TRACE);
	return { env, dir };
}

const INPUT = {
	title: "SQL Injection Login Bypass",
	severity: "high" as const,
	vuln_class: "sqli",
	target: "https://api.example.com/login",
	description: "Auth bypass via quote in username",
	remediation: "Use parameterized queries",
	evidence_path: "evidence/sqli.txt",
	evidence_quotes: [QUOTE],
	falsification: AXES,
};

const PROOF_INPUT = { target: INPUT.target, evidencePath: INPUT.evidence_path, evidenceQuotes: INPUT.evidence_quotes, falsification: INPUT.falsification };

it("verifyFindingProofEnv / recordFindingEnv: one-char axes, one-char quotes and placeholder axes stay candidate", async () => {
	const { env, dir } = await makeWorkspace();
	const oneCharAxes = await verifyFindingProofEnv(env, dir, { ...PROOF_INPUT, falsification: { reachability: "a", preconditions: "b", downstreamControls: "c", scopeCheck: "d", alternativeExplanations: "e" } }, context);
	assert.equal(oneCharAxes.verified, false);
	assert.equal(oneCharAxes.issues.filter((i) => i.includes("5 轴证伪门控缺失或过于简略")).length, 5);

	const placeholderAxes = await verifyFindingProofEnv(env, dir, { ...PROOF_INPUT, falsification: { reachability: "none", preconditions: "N/A", downstreamControls: "无", scopeCheck: "unknown", alternativeExplanations: "TODO" } }, context);
	assert.equal(placeholderAxes.verified, false);
	assert.equal(placeholderAxes.issues.length, 5, `every placeholder axis flagged: ${placeholderAxes.issues.join(" | ")}`);

	const oneCharQuote = await verifyFindingProofEnv(env, dir, { ...PROOF_INPUT, evidenceQuotes: ["x"] }, context);
	assert.equal(oneCharQuote.verified, false);
	assert.ok(oneCharQuote.issues.some((i) => i.includes("原文引证过短")));

	const rec = await recordFindingEnv(env, dir, { ...INPUT, evidence_quotes: ["x"] }, context);
	assert.equal(rec.finding.status, "candidate");
	assert.ok(rec.proofIssues.some((i) => i.includes("原文引证过短")));
});

it("recordFindingEnv: retest_status=fixed without proof stays candidate; with full proof it becomes fixed", async () => {
	const { env, dir } = await makeWorkspace();
	const weakFixed = await recordFindingEnv(env, dir, { ...INPUT, evidence_quotes: ["x"], retest_status: "fixed", retest_note: "已修复" }, context);
	assert.equal(weakFixed.finding.status, "candidate", "unproven fixed cannot close a finding");
	assert.equal(weakFixed.finding.retestStatus, "fixed");

	const strongFixed = await recordFindingEnv(env, dir, { ...INPUT, retest_status: "fixed" }, context);
	assert.equal(strongFixed.finding.status, "fixed");
	assert.deepEqual(strongFixed.proofIssues, []);
});

it("recordFindingEnv: strong proof is verified", async () => {
	const { env, dir } = await makeWorkspace();
	const rec = await recordFindingEnv(env, dir, INPUT, context);
	assert.equal(rec.finding.status, "verified");
	assert.deepEqual(rec.proofIssues, []);
});


// ---------- end-to-end through the real tool + Chord store ----------

const pluginAuthor: InputAuthor = {
	kind: "plugin",
	plugin: "jlan45.cyber" as Extract<InputAuthor, { kind: "plugin" }>["plugin"],
	name: "graph-evidence-gate-test",
};

let t: TestServer | undefined;
let h: TestHarness | undefined;
let stageRoot = "";

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		try {
			await t?.close(context);
		} finally {
			if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
			h = undefined;
			t = undefined;
		}
	}
});

type StoreWire = Record<string, (a: { input: unknown }, c: Context) => Promise<unknown>>;

async function runTurn(open: OpenHarness, convKey: string, prompt: string, reqId: string) {
	const subId = await open.submit(convKey as never, { text: prompt, requestId: reqId, author: pluginAuthor }, context);
	const sub = await open.durable.submission(subId, context);
	assert.ok(sub, "submission exists");
	return sub.wait(context);
}

it("cyber_graph_add_finding: old args -> candidate with a note; full proof anchored in a tool_result trace -> verified", async () => {
	const staged = stageRoamPlugin(ROOT, "pi-cyber-evidence-gate-");
	stageRoot = staged.stageRoot;
	t = await testServer({ plugins: [staged.stagedDir, TEST_MODEL_PROVIDER] }, context);
	const things = await thingsStore(t.host, context);
	const thisDevice = (await things.placesIn(things.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice);
	const folder = mkdtempSync(join(tmpdir(), "pi-cyber-gate-ws-"));
	h = await testHarness(
		t,
		{ plugins: [staged.stagedDir, ...BUILTINS], location: { machine: thisDevice.thing as unknown as MachineId, folder: folder as never } },
		context,
	);

	const made = await things.make(
		{
			kind: CyberSessionKind.name,
			name: "Evidence gate",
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
	const root0 = await open.durable.root(context);
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const agent = await root0.agent(context);
		if (agent.tools.some((tool) => tool.name === "cyber_graph_overview")) break;
		await new Promise((r) => setTimeout(r, 100));
	}

	const scope = { engagement: "gate", authorization: "explicit", in_scope: ["example.com"], out_of_scope: [], notes: "", noise_profile: "balanced" };
	const setup = await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		const created = (await store.createRun!(
			{
				input: {
					id: crypto.randomUUID(),
					session: String(h!.session),
					goal: "验证证据门控",
					mode: "pentest",
					scope,
					workspaceDir: folder,
					maxWorkers: 1,
					maxTurns: 12,
					intentTimeoutSeconds: 60,
					maxRetries: 0,
					heartbeatSeconds: 600,
					stopMode: "exhaust_frontier",
					seedIntents: [{ summary: "验证登录接口注入" }],
				},
			},
			ctx,
		)) as { runId: string; seedIntentIds: string[] };
		await store.updateRun!({ input: { runId: created.runId, patch: { status: "paused", paused: true } } }, ctx);
		return created;
	}, context);
	const runId = setup.runId;
	const nodeId = setup.seedIntentIds[0]!;

	const wConv = await open.durable.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { instructions: workerRoleMarker(runId, nodeId) + "\n你是蜂群 Worker。", maxTurns: 12 } },
		context,
	);
	const wKey = String(conversationKey(wConv.id));
	await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		await store.setNodeConversation!({ input: { runId, nodeId, conversation: wKey } }, ctx);
	}, context);

	// The worker's bash runs with the session folder as cwd; drop the evidence file there so bash output (recorded as a
	// tool_result trace) and the evidence/ file both contain the verbatim quote.
	mkdirSync(join(folder, "evidence"), { recursive: true });
	writeFileSync(join(folder, "evidence", "sqli.txt"), "POST /login HTTP/1.1\nHost: api.example.com\n\n" + TRACE);

	// Turn 1: a real bash call leaves a tool_result trace in the run's trace library.
	h.respond([fauxAssistantMessage([fauxToolCall("bash", { command: "cat evidence/sqli.txt" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("已读取证据")])]);
	const rec1 = await runTurn(open, wKey, "读取证据", "g-t1");
	assert.equal(rec1.status, "done", JSON.stringify(rec1));

	// Turn 2: old-style one-line claim, then the same finding with full proof anchored in the trace.
	const findingBase = {
		name: "登录接口 SQL 注入",
		severity: "high",
		vulnclass: "sqli",
		summary: "POST /login username 参数注入获得管理员会话",
		evidence: "POST /login 返回 200 与 session_token",
	};
	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_graph_add_finding", findingBase)], { stopReason: "toolUse" }),
		fauxAssistantMessage([
			fauxToolCall("cyber_graph_add_finding", {
				...findingBase,
				name: "登录接口 SQL 注入（含证明）",
				evidence_paths: ["evidence/sqli.txt"],
				evidence_quotes: [{ path: "evidence/sqli.txt", quote: QUOTE }],
				reachability: AXES.reachability,
				preconditions: AXES.preconditions,
				downstream_controls: AXES.downstreamControls,
				scope_check: AXES.scopeCheck,
				alternative_explanations: AXES.alternativeExplanations,
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("已登记两处")]),
	]);
	const rec2 = await runTurn(open, wKey, "登记漏洞", "g-t2");
	assert.equal(rec2.status, "done", JSON.stringify(rec2));

	const rows = await t.host.root(async (ctx) => {
		const store = (await ctx.get(CyberGraphStore, {})) as unknown as StoreWire;
		return (await store.listFindings!({ input: { runId } }, ctx)) as FindingRow[];
	}, context);
	assert.equal(rows.length, 2);
	const weak = rows.find((r) => r.name === "登录接口 SQL 注入");
	const strong = rows.find((r) => r.name === "登录接口 SQL 注入（含证明）");
	assert.ok(weak && strong, rows.map((r) => r.name).join(","));
	assert.equal(weak.status, "confirmed", "store still writes confirmed; the verdict rides in the report block");
	const weakProof = parseGraphProofBlock(weak.report);
	assert.equal(weakProof?.verified, false);
	assert.ok(weakProof?.issues.some((i) => i.includes("未提供 5 轴证伪")), "note names what is missing: " + weakProof?.issues.join(" | "));
	const strongProof = parseGraphProofBlock(strong.report);
	assert.equal(strongProof?.verified, true, (strongProof?.issues ?? []).join(" | "));
	assert.deepEqual(strong.evidencePaths, ["evidence/sqli.txt"], "quote path merged into evidencePaths");

	const merged = mergeGraphIntoLedger({ ...DEFAULT_LEDGER_VIEW, assets: [], findings: [] }, { findings: rows, assets: [] });
	assert.equal(merged.findings.filter((f) => f.status === "verified").length, 1, "only the proven finding is verified");
	assert.equal(merged.findings.filter((f) => f.status === "candidate").length, 1);
});
