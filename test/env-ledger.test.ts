import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { recordAssetsEnv, recordCoverageEnv, recordFindingEnv, renderReportEnv } from "../roam/lib/ledger-env.ts";
import { isMutatingMcpToolName } from "../roam/lib/mcp-rules.ts";
import { readScopeEnv, writeScopeEnv } from "../roam/lib/scope-io.ts";
import { ensureEngagementWorkspace } from "../roam/lib/workspace-env.ts";

let root: string;
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

it("creates layout, deploys mode skills, registers targets and enforces evidence/5-axis proof in ledgers and report", async () => {
	root = mkdtempSync(join(tmpdir(), "pi-cyber-env-"));
	const env = new NodeExecutionEnv({ cwd: root });
	const samplePath = join(root, "sample.bin");
	writeFileSync(samplePath, "FAKE-BINARY-CONTENT-12345");

	const ws = await ensureEngagementWorkspace(
		env,
		{ name: "Demo Target", mode: "pentest", workspaceRoot: root, targetPath: samplePath },
		context,
	);
	assert.equal(ws.created, true);
	assert.ok(ws.workspaceDir.startsWith(root));
	assert.ok(existsSync(join(ws.workspaceDir, "scope.json")));
	assert.ok(existsSync(join(ws.workspaceDir, ".cyber", "manifest.json")));
	assert.ok(existsSync(join(ws.workspaceDir, ".pi", "skills", "pentest", "SKILL.md")));
	assert.equal(ws.manifest.targets.length, 1);

	// Switching to reverse deploys reverse skill and removes pentest project skill.
	await ensureEngagementWorkspace(env, { workspaceDir: ws.workspaceDir, mode: "reverse" }, context);
	assert.ok(existsSync(join(ws.workspaceDir, ".pi", "skills", "reverse", "SKILL.md")));
	assert.equal(existsSync(join(ws.workspaceDir, ".pi", "skills", "pentest", "SKILL.md")), false);

	// Set authorized scope.
	const scope = await readScopeEnv(env, ws.workspaceDir, context);
	scope.in_scope = ["example.com", "*.example.com"];
	scope.noise_profile = "balanced";
	await writeScopeEnv(env, ws.workspaceDir, scope, context);

	// Record assets: in-scope vs out-of-scope tagging.
	const assets = await recordAssetsEnv(
		env,
		ws.workspaceDir,
		[
			{ kind: "domain", value: "api.example.com", source: "subfinder" },
			{ kind: "service", value: "api.example.com:443/tcp", source: "nmap" },
			{ kind: "domain", value: "unrelated.org", source: "manual" },
		],
		context,
	);
	assert.equal(assets.total, 3);
	assert.equal(assets.added.filter((a) => a.inScope).length, 2);
	assert.equal(assets.outOfScope.length, 1);

	// Coverage with missing evidence flags a gap.
	const cov = await recordCoverageEnv(
		env,
		ws.workspaceDir,
		{ surface: "https://api.example.com/login", risk_area: "sqli", outcome: "no_issue_found" },
		context,
	);
	assert.equal(cov.gap, "missing_evidence_for_no_issue_found");

	// Save evidence file inside workspace with known verbatim request/response snippet.
	mkdirSync(join(ws.workspaceDir, "evidence"), { recursive: true });
	writeFileSync(
		join(ws.workspaceDir, "evidence", "sqli.txt"),
		"POST /login HTTP/1.1\nHost: api.example.com\n\nusername=admin' OR '1'='1\nHTTP/1.1 200 OK\nWelcome admin session_token=xyz789\n",
	);

	const badFinding = await recordFindingEnv(
		env,
		ws.workspaceDir,
		{
			title: "SQL Injection Login Bypass",
			severity: "high",
			vuln_class: "sqli",
			target: "https://api.example.com/login",
			description: "Auth bypass via quote in username",
			remediation: "Use parameterized queries",
			evidence_path: "evidence/sqli.txt",
			evidence_quotes: ["username=admin' OR '1'='1\nHTTP/1.1 200 OK", "Welcome admin session_token=xyz789"],
			falsification: {
				reachability: "登录接口 /login 直接接受 POST，无需认证即可到达",
				preconditions: "只需要一个普通用户名的请求体，没有其它前置条件",
				downstreamControls: "应用没有参数化查询或 WAF 拦截该载荷，数据库直接执行",
				scopeCheck: "目标 app.example.com 在 in_scope 的 *.example.com 内，授权明确",
				alternativeExplanations: "返回的是带新 session_token 的欢迎页而非错误页，排除了普通回显或报错"
			},
		},
		context,
	);
	// 1 quote matches, 1 quote... both match -> verified? Check falsification text all non-empty -> should verify!
	assert.equal(badFinding.finding.status, "verified");

	const fakeQuote = await recordFindingEnv(
		env,
		ws.workspaceDir,
		{
			title: "Unproven RCE",
			severity: "critical",
			vuln_class: "rce",
			target: "https://api.example.com/exec",
			description: "Suspected RCE",
			remediation: "Fix input handling",
			evidence_path: "evidence/sqli.txt",
			evidence_quotes: ["THIS_QUOTE_IS_NOT_IN_FILE"],
			falsification: {
				reachability: "guess",
				preconditions: "unknown",
				downstreamControls: "unknown",
				scopeCheck: "in scope",
				alternativeExplanations: "could be error",
			},
		},
		context,
	);
	assert.equal(fakeQuote.finding.status, "candidate");
	assert.ok(fakeQuote.proofIssues.length > 0);

	const report = await renderReportEnv(env, ws.workspaceDir, { author: "Tester" }, context);
	assert.ok(report.path.includes("pentest-report-"));
	assert.ok(existsSync(report.path));
	const md = readFileSync(report.path, "utf8");
	assert.ok(md.includes("SQL Injection Login Bypass"));
	assert.ok(md.includes("渗透测试评估报告"));
	assert.ok(report.stats.verified >= 1);

	// Reverse worker MCP mutating filter
	assert.equal(isMutatingMcpToolName("mcp__ghidra__get_function_by_name").allowed, true);
	assert.equal(isMutatingMcpToolName("mcp__ghidra__rename_function").allowed, false);
	assert.equal(isMutatingMcpToolName("mcp__ida_pro__execute_python").allowed, false);
	assert.equal(isMutatingMcpToolName("mcp__cyber_board__board_post").allowed, true);
});
