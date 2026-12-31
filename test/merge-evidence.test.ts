import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_LEDGER_VIEW, type LedgerView } from "../roam/contract.ts";
import {countEvidenceStats, formatGraphEvidenceSection, mergeGraphIntoLedger, encodeGraphProofBlock } from "../roam/lib/graph/merge-evidence.ts";
import type { AssetRow, FindingRow } from "../roam/lib/graph/types.ts";

function mkAsset(id: string, label: string, type = "endpoint"): AssetRow {
	return {
		id,
		num: 1,
		type: type as AssetRow["type"],
		label,
		domain: "127.0.0.1",
		ip: "",
		url: label,
		port: 0,
		method: "GET",
		parentId: "",
		firstRun: "r1",
		lastRun: "r1",
		createdAt: 1700000000000,
		updatedAt: 1700000001000,
	};
}

function mkFinding(id: string, name: string, summary: string, status = "confirmed", assetIds: string[] = []): FindingRow {
	return {
		id,
		run: "r1",
		node: `node-${id}`,
		name,
		severity: "high",
		vulnclass: "xss",
		summary,
		evidence: "GET /x HTTP/1.1 200 OK reflected payload",
		report: "",
		worker: "work#1",
		status,
		assetIds,
		evidencePaths: ["/ws/evidence/poc.txt"],
		traceNodeIds: ["i1"],
		createdAt: 1700000000000,
		updatedAt: 1700000001000,
	};
}

it("mergeGraphIntoLedger unifies file ledger and graph findings/assets with dedup and caps", () => {
	const base: LedgerView = {
		...DEFAULT_LEDGER_VIEW,
		assets: [
			{
				id: "legacy-1",
				kind: "domain",
				value: "example.com",
				inScope: true,
				scopeReason: "",
				sourcesText: "manual",
				tagsText: "",
				notes: "",
				lastSeenAt: "",
			},
		],
		findings: [
			{
				id: "F-1",
				title: "手工记录的注入",
				severity: "high",
				status: "verified",
				vulnClass: "sqli",
				target: "example.com",
				parameter: "",
				description: "手工 SQL 注入摘要",
				remediation: "",
				evidencePath: "/ws/evidence/1.txt",
				evidenceQuotesText: "sql error",
				falsificationText: "",
				proofIssuesText: "",
				retestStatus: "",
				updatedAt: "",
			},
		],
	};

	const ga = mkAsset("endpoint:GET:http://127.0.0.1/a", "GET http://127.0.0.1/a");
	const gf1 = mkFinding("gf-1", "反射型 XSS", "参数 q 反射脚本", "confirmed", [ga.id]);
	// A graph finding is verified only with a passing proof block (the evidence gate); the duplicate below has none.
	gf1.report = encodeGraphProofBlock({ verified: true, issues: [], matchedQuotes: 1, totalQuotes: 1 });
	const dupManual = mkFinding("gf-dup", "手工记录的注入", "手工 SQL 注入摘要", "confirmed");
	const gf2 = mkFinding("gf-2", "误报的测试", "被标记误报的项", "false_positive");

	const merged = mergeGraphIntoLedger(base, { findings: [gf1, dupManual, gf2], assets: [ga, mkAsset("endpoint:GET:http://127.0.0.1/a", "GET http://127.0.0.1/a")] });

	assert.equal(merged.findings.length, 3, "duplicate manual finding and exact duplicate asset skipped");
	assert.ok(merged.findings.some((f) => f.title === "反射型 XSS" && f.status === "verified" && f.evidenceQuotesText.includes("GET /x")));
	assert.ok(merged.findings.some((f) => f.title === "误报的测试" && f.status === "false_positive"));
	assert.equal(merged.assets.length, 2);
	assert.ok(merged.assets.some((a) => a.sourcesText === "蜂群双图"));

	const stats = countEvidenceStats(merged);
	assert.equal(stats.verified, 2);
	const section = formatGraphEvidenceSection(merged);
	assert.ok(section.includes("双图蜂群全部证据") && section.includes("反射型 XSS") && section.includes("GET /x HTTP/1.1 200 OK"));
});

it("mergeGraphIntoLedger respects schema array max limits", () => {
	const many: FindingRow[] = Array.from({ length: 260 }, (_, i) => mkFinding(`gf-${i}`, `漏洞 ${i}`, `摘要 ${i}`));
	const manyAssets: AssetRow[] = Array.from({ length: 350 }, (_, i) => mkAsset(`asset-${i}`, `https://a/${i}`));
	const merged = mergeGraphIntoLedger({ ...DEFAULT_LEDGER_VIEW }, { findings: many, assets: manyAssets });
	assert.ok(merged.findings.length <= 200);
	assert.ok(merged.assets.length <= 300);
});
