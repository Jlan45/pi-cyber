import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { CyberSessionKind } from "../roam/contract.ts";
import { recordFindingEnv } from "../roam/lib/ledger-env.ts";
import { CyberGraphStore } from "../roam/lib/graph/contracts.ts";
import { cyberPlugin } from "../roam/plugin.ts";
import cyberServer from "../roam/server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof CyberSessionKind>;
let root = "";

beforeEach(async () => {
	k = await kindServer({ name: cyberPlugin.name, root: ROOT, server: cyberServer }, CyberSessionKind, context);
});

afterEach(async () => {
	await k.close();
	if (root) {
		rmSync(root, { recursive: true, force: true });
		root = "";
	}
});

async function setupEditor(label: string) {
	root = mkdtempSync(join(tmpdir(), `pi-cyber-gui-${label}-`));
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, label);
	await k.role(k.pi, thing, { kind: "person", person: ann.person }, "editor");
	return { ann, thing };
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

it("a) engageGui creates workspace dirs, scope.json and pentest SKILL.md on disk and sets state", async () => {
	const { ann, thing } = await setupEditor("engage");
	const wsDir = join(root, "engagement");
	const samplePath = join(root, "sample.apk");
	writeFileSync(samplePath, "APK-SAMPLE-BYTES");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		const state = await ref.engageGui?.(
			{
				mode: "pentest",
				machine: "local",
				workspaceDir: wsDir,
				targetPath: samplePath,
			},
			ctx,
		);
		assert.equal(state?.mode, "pentest");
		assert.equal(state?.workspaceDir, wsDir);
		assert.ok(state && state.engagementName.length > 0);
		assert.equal(state?.targets.length, 1);
		assert.equal(state?.machineId, "local");

		assert.ok(existsSync(wsDir));
		assert.ok(existsSync(join(wsDir, "targets")));
		assert.ok(existsSync(join(wsDir, "evidence")));
		assert.ok(existsSync(join(wsDir, "scope.json")));
		assert.ok(existsSync(join(wsDir, ".cyber", "manifest.json")));
		assert.ok(existsSync(join(wsDir, ".pi", "skills", "pentest", "SKILL.md")));
		assert.ok(existsSync(join(wsDir, "targets", "sample.apk")));
		assert.equal(ref.gui?.value.activeTargetPath, state?.targets[0]?.path);
		assert.equal(ref.gui?.value.notice.kind, "ok");

		// setModeGui switches mode on state and manifest + skills.
		await ref.setModeGui?.({ mode: "reverse" }, ctx);
		assert.equal(ref.cyber?.value.mode, "reverse");
		assert.ok(existsSync(join(wsDir, ".pi", "skills", "reverse", "SKILL.md")));
		assert.equal(existsSync(join(wsDir, ".pi", "skills", "pentest", "SKILL.md")), false);
	});
});

it("b) saveScopeGui writes scope.json and updates state scope fields", async () => {
	const { ann, thing } = await setupEditor("scope");
	const wsDir = join(root, "engagement");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "pentest", machine: "local", workspaceDir: wsDir }, ctx);
		const state = await ref.saveScopeGui?.(
			{
				inScope: ["example.com", "*.example.com"],
				outOfScope: ["admin.example.com"],
				authorization: "explicit",
				noiseProfile: "quiet",
				enforcement: "block",
				notes: "authorized by test",
			},
			ctx,
		);
		assert.deepEqual(state?.inScope, ["example.com", "*.example.com"]);
		assert.deepEqual(state?.outOfScope, ["admin.example.com"]);
		assert.equal(state?.noiseProfile, "quiet");
		assert.equal(state?.enforcement, "block");
		assert.equal(ref.cyber?.value.scopeNotes, "authorized by test");

		const onDisk = readJson<{
			in_scope: string[];
			out_of_scope: string[];
			notes: string;
		}>(join(wsDir, "scope.json"));
		assert.deepEqual(onDisk.in_scope, ["example.com", "*.example.com"]);
		assert.deepEqual(onDisk.out_of_scope, ["admin.example.com"]);
		assert.equal(onDisk.notes, "authorized by test");
		assert.equal(ref.gui?.value.notice.kind, "ok");
	});
});

it("c) addTargetGui, setActiveTargetGui and removeTargetGui manage targets while keeping disk files", async () => {
	const { ann, thing } = await setupEditor("targets");
	const wsDir = join(root, "engagement");
	const samplePath = join(root, "crackme.bin");
	writeFileSync(samplePath, "CRACKME-ELF-CONTENT");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "reverse", machine: "local", workspaceDir: wsDir }, ctx);
		assert.equal(ref.cyber?.value.targets.length, 0);

		const added = await ref.addTargetGui?.({ targetPath: samplePath }, ctx);
		assert.equal(added?.targets.length, 1);
		const entry = added?.targets[0];
		assert.ok(entry);
		assert.equal(entry.name, "crackme.bin");
		assert.ok(existsSync(entry.path));
		assert.equal(entry.path, join(wsDir, "targets", "crackme.bin"));
		assert.equal(ref.gui?.value.activeTargetPath, entry.path);

		const otherPath = join(wsDir, "targets", "notes.txt");
		writeFileSync(otherPath, "notes");
		await ref.setActiveTargetGui?.({ path: otherPath }, ctx);
		assert.equal(ref.gui?.value.activeTargetPath, otherPath);
		await ref.setActiveTargetGui?.({ path: entry.path }, ctx);

		const afterRemove = await ref.removeTargetGui?.({ path: entry.path }, ctx);
		assert.equal(afterRemove?.targets.length, 0);
		assert.equal(ref.cyber?.value.targets.length, 0);
		assert.equal(ref.gui?.value.activeTargetPath, "");
		assert.equal(ref.gui?.value.notice.text, "已从登记目标移除（磁盘文件保留）");
		// File stays on disk; manifest no longer lists it.
		assert.ok(existsSync(entry.path));
		const manifest = readJson<{ targets: Array<{ path: string }> }>(join(wsDir, ".cyber", "manifest.json"));
		assert.equal(manifest.targets.length, 0);
	});
});

it("d) checkTargetGui sets gui.scopeCheck.ok for in-scope and out-of-scope targets", async () => {
	const { ann, thing } = await setupEditor("check");
	const wsDir = join(root, "engagement");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "pentest", machine: "local", workspaceDir: wsDir }, ctx);
		await ref.saveScopeGui?.(
			{
				inScope: ["example.com", "*.example.com"],
				outOfScope: ["bad.example.com"],
			},
			ctx,
		);

		await ref.checkTargetGui?.({ target: "https://api.example.com/login" }, ctx);
		assert.equal(ref.gui?.value.scopeCheck.ok, true);
		assert.equal(ref.gui?.value.scopeCheck.target, "https://api.example.com/login");
		assert.ok(ref.gui?.value.scopeCheck.text.startsWith("允许:"));

		await ref.checkTargetGui?.({ target: "https://unrelated.org/" }, ctx);
		assert.equal(ref.gui?.value.scopeCheck.ok, false);
		assert.ok(ref.gui?.value.scopeCheck.text.startsWith("拒绝:"));

		await ref.checkTargetGui?.({ target: "https://bad.example.com/" }, ctx);
		assert.equal(ref.gui?.value.scopeCheck.ok, false);
	});
});

it("e) ledger GUI methods refresh findings, run finding actions and render reports", async () => {
	const { ann, thing } = await setupEditor("ledger");
	const wsDir = join(root, "engagement");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "pentest", machine: "local", workspaceDir: wsDir }, ctx);
		await ref.saveScopeGui?.({ inScope: ["example.com", "*.example.com"] }, ctx);

		const evidenceText =
			"POST /login HTTP/1.1\nHost: api.example.com\n\nusername=admin' OR '1'='1\nHTTP/1.1 200 OK\n";
		writeFileSync(join(wsDir, "evidence", "sqli.txt"), evidenceText);

		const recorded = await recordFindingEnv(
			new NodeExecutionEnv({ cwd: wsDir }),
			wsDir,
			{
				title: "SQL Injection Login Bypass",
				severity: "high",
				vuln_class: "sqli",
				target: "https://api.example.com/login",
				description: "Auth bypass via quote in username",
				remediation: "Use parameterized queries",
				evidence_path: "evidence/sqli.txt",
				evidence_quotes: ["username=admin' OR '1'='1\nHTTP/1.1 200 OK"],
				falsification: {
					reachability: "登录接口 /login 直接接受 POST，无需认证即可到达",
					preconditions: "只需要一个普通用户名的请求体，没有其它前置条件",
					downstreamControls: "应用没有参数化查询或 WAF 拦截该载荷，数据库直接执行",
					scopeCheck: "目标 api.example.com 在 in_scope 的 *.example.com 内，授权明确",
					alternativeExplanations: "返回 200 且无报错，排除了普通回显或报错路径的可能",
				},
			},
			context,
		);
		const findingId = recorded.finding.id;
		assert.equal(recorded.finding.status, "verified");

		await ref.refreshLedgerGui?.({ machine: "local" }, ctx);
		const initialRow = ref.gui?.value.ledger.findings.find((f) => f.id === findingId);
		assert.ok(initialRow);
		assert.equal(initialRow.status, "verified");
		assert.ok(ref.gui?.value.notice.text.includes("证据已刷新"));

		// false_positive updates findings.json and gui.ledger
		await ref.findingActionGui?.({ findingId, action: "false_positive", machine: "local" }, ctx);
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.id === findingId)?.status, "false_positive");
		assert.equal(ref.gui?.value.notice.kind, "ok");
		const afterFp = readJson<{
			findings: Array<{ id: string; status: string }>;
		}>(join(wsDir, "pentest", "findings.json"));
		assert.equal(afterFp.findings.find((f) => f.id === findingId)?.status, "false_positive");

		// reverify checks evidence + scope again -> back to verified
		await ref.findingActionGui?.({ findingId, action: "reverify", machine: "local" }, ctx);
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.id === findingId)?.status, "verified");

		// candidate
		await ref.findingActionGui?.({ findingId, action: "candidate", machine: "local" }, ctx);
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.id === findingId)?.status, "candidate");
		const afterCand = readJson<{
			findings: Array<{ id: string; status: string }>;
		}>(join(wsDir, "pentest", "findings.json"));
		assert.equal(afterCand.findings.find((f) => f.id === findingId)?.status, "candidate");

		// renderReportGui writes markdown inside workspace and mentions path in notice
		const outputAbs = join(wsDir, "reports", "gui-report.md");
		await ref.renderReportGui?.(
			{
				machine: "local",
				outputPath: "reports/gui-report.md",
				author: "Tester",
			},
			ctx,
		);
		assert.ok(existsSync(outputAbs));
		assert.ok(readFileSync(outputAbs, "utf8").includes("SQL Injection Login Bypass"));
		assert.ok(ref.gui?.value.notice.text.includes(outputAbs));
	});
});

it("f) setToolPathsGui and setCustomMcpsGui update gui state and write .cyber JSON files", async () => {
	const { ann, thing } = await setupEditor("tools");
	const wsDir = join(root, "engagement");

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "reverse", machine: "local", workspaceDir: wsDir }, ctx);

		await ref.setToolPathsGui?.(
			{
				entries: [
					{ key: "rizinBin", value: "/usr/local/bin/rizin" },
					{ key: "  ", value: "/ignored" },
				],
			},
			ctx,
		);
		assert.deepEqual(ref.gui?.value.toolPaths, [{ key: "rizinBin", value: "/usr/local/bin/rizin" }]);
		const toolPathsFile = readJson<Record<string, string>>(join(wsDir, ".cyber", "tool-paths.json"));
		assert.deepEqual(toolPathsFile, { rizinBin: "/usr/local/bin/rizin" });

		await ref.setCustomMcpsGui?.(
			{
				entries: [
					{
						name: " my-ghidra ",
						startCommand: " uvx ghidra-mcp ",
						timeoutSec: 120,
						enabled: true,
					},
					{
						name: "off-mcp",
						startCommand: "cmd",
						timeoutSec: 60,
						enabled: false,
					},
				],
			},
			ctx,
		);
		assert.equal(ref.gui?.value.customMcps.length, 2);
		assert.equal(ref.gui?.value.customMcps[0]?.name, "my-ghidra");
		const toolsFile = readJson<{
			tools: Array<{
				name: string;
				startCommand: string;
				mcp: { timeout: number; startupTimeoutSec: number };
			}>;
		}>(join(wsDir, ".cyber", "tools.json"));
		assert.equal(toolsFile.tools.length, 1);
		assert.equal(toolsFile.tools[0]?.name, "my-ghidra");
		assert.equal(toolsFile.tools[0]?.startCommand, "uvx ghidra-mcp");
		assert.deepEqual(toolsFile.tools[0]?.mcp, {
			timeout: 120,
			startupTimeoutSec: 60,
		});
	});
});

it("g) enqueueOp, applyWorkerReport, setSwarmDefaultsGui and dismissNotice update gui slices", async () => {
	const { ann, thing } = await setupEditor("ops");
	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.setSwarmDefaultsGui?.({ maxConcurrency: 4, defaultModel: "gpt-x", thinkingLevel: "high" }, ctx);
		assert.deepEqual(ref.gui?.value.swarmSettings, {
			maxConcurrency: 4,
			defaultModel: "gpt-x",
			thinkingLevel: "high",
		});

		await ref.enqueueOp?.({ kind: "mcp.check", payload: JSON.stringify({ name: "ghidra" }) }, ctx);
		await ref.enqueueOp?.({ kind: "swarm.start", payload: "{}" }, ctx);
		const ops = ref.gui?.value.pendingOps ?? [];
		assert.equal(ops.length, 2);
		assert.equal(ops[0]?.kind, "mcp.check");
		assert.equal(ops[0]?.payload, JSON.stringify({ name: "ghidra" }));
		assert.ok(ops[0]?.id.startsWith("op-"));
		assert.notEqual(ops[0]?.id, ops[1]?.id);

		const doneId = ops[0]?.id ?? "";
		const now = new Date().toISOString();
		await ref.applyWorkerReport?.(
			{
				doneOpIds: [doneId],
				mcpServers: [
					{
						name: "ghidra",
						description: "Ghidra MCP",
						namespace: "ghidra",
						status: "running",
						toolCount: 1,
						tools: ["decompile"],
						lastError: "",
						checkReport: "ok",
						targetName: "crackme",
						updatedAt: now,
					},
				],
				notice: { kind: "info", text: "后台任务已完成", at: now },
			},
			ctx,
		);
		assert.equal(ref.gui?.value.pendingOps.length, 1);
		assert.equal(ref.gui?.value.pendingOps[0]?.id, ops[1]?.id);
		assert.equal(ref.gui?.value.mcpServers[0]?.name, "ghidra");
		assert.equal(ref.gui?.value.mcpServers[0]?.status, "running");
		assert.equal(ref.gui?.value.notice.text, "后台任务已完成");

		await ref.dismissNotice?.({}, ctx);
		assert.deepEqual(ref.gui?.value.notice, { text: "", kind: "info", at: "" });
	});
});

it("h) viewer role can read gui state but has no GUI edit methods", async () => {
	const rootDir = mkdtempSync(join(tmpdir(), "pi-cyber-gui-viewer-"));
	root = rootDir;
	const ann = await k.person("Vic");
	const thing = await k.thingIn(k.pi, "view");
	await k.role(k.pi, thing, { kind: "person", person: ann.person }, "viewer");

	await k.holding(ann, k.pi, thing, async (ref) => {
		assert.ok(ref.cyber);
		assert.ok(ref.gui);
		assert.equal(ref.gui?.value.notice.kind, "info");
		assert.equal(ref.engageGui, undefined);
		assert.equal(ref.saveScopeGui, undefined);
		assert.equal(ref.enqueueOp, undefined);
		assert.equal(ref.applyWorkerReport, undefined);
	});
});

it("i) 证据 view and report merge dual-graph swarm findings together with file findings (no two separate ledgers)", async () => {
	const { ann, thing } = await setupEditor("merged-evidence");
	const wsDir = join(root, "merged-engagement");
	const storeRef = await k.host.get(CyberGraphStore, {}, context);
	const callStore = async (name: string, input: unknown) => {
		const fn = (storeRef as unknown as Record<string, (a: { input: unknown }, c: typeof context) => Promise<unknown>>)[name]!;
		return fn({ input }, context);
	};

	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		await ref.engageGui?.({ mode: "pentest", machine: "local", workspaceDir: wsDir }, ctx);
		const env = new NodeExecutionEnv({ cwd: wsDir });
		writeFileSync(join(wsDir, "evidence", "manual.txt"), "manual evidence line");
		await recordFindingEnv(
			env,
			wsDir,
			{
				title: "Manual Ledger Finding",
				severity: "medium",
				vuln_class: "xss",
				target: "https://example.com",
				description: "manual xss",
				remediation: "escape",
				evidence_path: "evidence/manual.txt",
				evidence_quotes: ["manual evidence line"],
				falsification: { reachability: "ok", preconditions: "none", downstreamControls: "none", scopeCheck: "ok", alternativeExplanations: "none" },
			},
			context,
		);

		// Graph run + graph finding belonging to this workspace session (String(k.pi)).
		const runRes = (await callStore("createRun", {
			id: crypto.randomUUID(),
			session: String(k.pi),
			thing: String(thing),
			goal: "测试蜂群发现合并",
			mode: "pentest",
			scope: { engagement: "m", authorization: "explicit", in_scope: ["example.com"], out_of_scope: [], notes: "", noise_profile: "balanced" },
			workspaceDir: wsDir,
			maxWorkers: 1,
			maxTurns: 5,
			intentTimeoutSeconds: 60,
			maxRetries: 0,
			heartbeatSeconds: 600,
			stopMode: "exhaust_frontier",
			seedIntents: [{ summary: "订单接口测试" }],
		})) as { runId: string };
		const gf = (await callStore("addFinding", {
			runId: runRes.runId,
			name: "蜂群发现的越权漏洞",
			severity: "high",
			vulnclass: "idor",
			summary: "越权读取他人订单手机号",
			evidence: "GET /order/2 HTTP/1.1 -> 200 含 13800000000",
			evidencePaths: ["evidence/idor.txt"],
		})) as { id: string };

		await ref.refreshLedgerGui?.({ machine: "local" }, ctx);
		const rows = ref.gui?.value.ledger.findings ?? [];
		const manualRow = rows.find((f) => f.title === "Manual Ledger Finding");
		assert.ok(manualRow, "file finding shown in 证据");
		const manualStatusBefore = manualRow.status;
		// Without the 5-axis proof block a graph finding is a candidate (the evidence gate), still listed in 证据.
		assert.ok(rows.some((f) => f.title === "蜂群发现的越权漏洞" && f.status === "candidate"), "graph finding also shown in 证据 (as a candidate without proof)");
		assert.ok(ref.gui?.value.notice.text.includes("证据已刷新"));

		// Triage graph finding to false_positive via same GUI method updates graph and reflects in merged 证据 view
		await ref.findingActionGui?.({ findingId: gf.id, action: "false_positive", machine: "local" }, ctx);
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.id === gf.id)?.status, "false_positive");
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.title === "Manual Ledger Finding")?.status, manualStatusBefore, "file finding status unaffected by graph triage");
		// Restore graph finding to reverify for report check
		await ref.findingActionGui?.({ findingId: gf.id, action: "reverify", machine: "local" }, ctx);
		// Reverify puts the finding back in play; without a proof block it is a candidate, never verified outright.
		assert.equal(ref.gui?.value.ledger.findings.find((f) => f.id === gf.id)?.status, "candidate");

		// Report includes both sources in one file
		await ref.renderReportGui?.({ machine: "local" }, ctx);
		const noticeText = ref.gui?.value.notice.text ?? "";
		const m = /报告已生成：([^（]+)（/.exec(noticeText);
		assert.ok(m, `notice has report path: ${noticeText}`);
		const reportText = (await import("node:fs")).readFileSync(m[1]!.trim(), "utf8");
		assert.ok(reportText.includes("Manual Ledger Finding"), "report has manual finding");
		assert.ok(reportText.includes("蜂群发现的越权漏洞") && reportText.includes("GET /order/2"), "report also includes graph finding and evidence");
	});
});
