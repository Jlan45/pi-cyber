// Pure merge of workspace file evidence (legacy pentest/* ledger) and dual-graph swarm evidence
// into ONE unified "证据" view and report section. Pure TypeScript (safe for tests and server).

import type { LedgerFindingRow, LedgerView } from "../../contract.ts";
import { checkFindingProofTexts, type FalsificationCheck } from "../ledger-env.ts";
import type { AssetRow, FindingRow } from "./types.ts";

const STATUS_LABEL: Record<string, string> = {
	verified: "已实证",
	candidate: "候选",
	false_positive: "误报",
	fixed: "已修复",
};

/**
 * Proof gate for cyber_graph_add_finding (mirrors pentest_record_finding's 5-axis + verbatim-quote gate).
 * `anchor.traceTexts` is the evidence library available to the gate: tool_result activity recorded for the same run
 * (via searchTraces snippets) plus the content of evidence/ files the caller confirmed exist. At least one quote must
 * appear verbatim in one of those texts; the gate itself is pure so the caller owns the ExecutionEnv / store access.
 */
export interface GraphFindingProofInput {
	evidenceQuotes: Array<{ path: string; quote: string }>;
	falsification: Partial<Record<keyof FalsificationCheck, string>>;
}

const PROOF_BLOCK_OPEN = "<!-- cyber-graph-proof";
const PROOF_BLOCK_CLOSE = "-->";

/** JSON proof verdict embedded in a finding's `report` so it survives the store round-trip as plain text. */
export function encodeGraphProofBlock(block: GraphProofBlock): string {
	return `${PROOF_BLOCK_OPEN} ${JSON.stringify(block)} ${PROOF_BLOCK_CLOSE}`;
}

/** Reads the proof block back out of a stored report; null when the finding predates the gate (always a candidate). */
export function parseGraphProofBlock(report: string): GraphProofBlock | null {
	const start = report.indexOf(PROOF_BLOCK_OPEN);
	if (start < 0) return null;
	const jsonStart = start + PROOF_BLOCK_OPEN.length;
	const end = report.indexOf(PROOF_BLOCK_CLOSE, jsonStart);
	if (end < 0) return null;
	try {
		const raw = JSON.parse(report.slice(jsonStart, end)) as unknown;
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
		const b = raw as Record<string, unknown>;
		if (typeof b.verified !== "boolean" || !Array.isArray(b.issues)) return null;
		return {
			verified: b.verified,
			issues: b.issues.filter((i): i is string => typeof i === "string"),
			matchedQuotes: typeof b.matchedQuotes === "number" ? b.matchedQuotes : 0,
			totalQuotes: typeof b.totalQuotes === "number" ? b.totalQuotes : 0,
		};
	} catch {
		return null;
	}
}

export interface GraphProofBlock {
	verified: boolean;
	issues: string[];
	matchedQuotes: number;
	totalQuotes: number;
}

/**
 * Pure evaluation of a graph finding's proof: 5 axes, quote lengths, and whether at least one quote is anchored in a
 * recorded tool_result of the same run or in an existing evidence file. Returns the verdict and the issues naming what is
 * missing (surfaced to the worker and stored alongside the finding).
 */
export function evaluateGraphFindingProof(
	input: GraphFindingProofInput,
	anchor: { traceTexts: readonly string[] },
): GraphProofBlock {
	const issues = checkFindingProofTexts(
		input.falsification,
		input.evidenceQuotes.map((q) => q.quote ?? ""),
	);
	const quotes = input.evidenceQuotes.map((q) => (q.quote ?? "").replace(/\r\n/g, "\n").trim()).filter(Boolean);
	let matchedQuotes = 0;
	let anchored = false;
	for (const q of input.evidenceQuotes) {
		const quote = (q.quote ?? "").replace(/\r\n/g, "\n").trim();
		if (!quote) continue;
		// traceTexts holds both recorded tool_result snippets and the content of evidence files the caller confirmed exist.
		if (anchor.traceTexts.some((t) => t.includes(quote))) {
			matchedQuotes += 1;
			anchored = true;
		}
	}
	if (quotes.length > 0 && !anchored) {
		issues.push(
			"原文引证未锚定证据: 至少一条 evidence_quotes.quote 必须逐字出现在本 run 已记录的 tool_result trace 或 evidence/ 下的证据文件内容中",
		);
	}
	return { verified: issues.length === 0, issues, matchedQuotes, totalQuotes: quotes.length };
}

function graphStatusToRow(status: string, proof: GraphProofBlock | null): string {
	if (status === "false_positive" || status === "fixed" || status === "candidate") return status;
	// The store writes every new finding as "confirmed"; only a finding whose embedded proof block passed the gate may be
	// shown as verified. Anything else (legacy one-line claims, incomplete proof) is a candidate, never verified.
	if (status === "confirmed" && proof?.verified) return "verified";
	return "candidate";
}

function norm(s: string): string {
	return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Merges graph findings and assets into a LedgerView without duplicating identical entries. */
export function mergeGraphIntoLedger(
	base: LedgerView,
	graph: { findings: FindingRow[]; assets: AssetRow[] },
): LedgerView {
	const seenFindings = new Set<string>();
	for (const f of base.findings) {
		seenFindings.add(`id:${f.id}`);
		seenFindings.add(`sig:${norm(f.title)}|${norm(f.description.slice(0, 200))}`);
	}

	const assetById = new Map(graph.assets.map((a) => [a.id, a]));
	const outFindings: LedgerFindingRow[] = [];

	for (const gf of graph.findings) {
		const title = (gf.name || gf.vulnclass || gf.summary).slice(0, 200);
		const desc = gf.summary.slice(0, 200);
		const idKey = `id:${gf.id}`;
		const sigKey = `sig:${norm(title)}|${norm(desc)}`;
		if (seenFindings.has(idKey) || seenFindings.has(sigKey)) continue;
		seenFindings.add(idKey);
		seenFindings.add(sigKey);

		const targetText = gf.assetIds
			.map((id) => {
				const a = assetById.get(id);
				return a ? a.label || a.id : id;
			})
			.filter(Boolean)
			.slice(0, 3)
			.join(", ");

		const paths = gf.evidencePaths.filter(Boolean);
		const proof = parseGraphProofBlock(gf.report);
		const rowStatus = graphStatusToRow(gf.status, proof);
		// Strip the machine-readable block from the human-readable description.
		const reportText = proof
			? gf.report.replace(`${PROOF_BLOCK_OPEN} ${JSON.stringify(proof)} ${PROOF_BLOCK_CLOSE}`, "").trim()
			: gf.report;
		const evidenceBody = [gf.evidence.trim(), paths.length ? `证据文件:\n${paths.join("\n")}` : ""]
			.filter(Boolean)
			.join("\n\n");
		const proofIssues =
			rowStatus === "candidate" && !proof?.verified
				? proof?.issues.length
					? proof.issues
					: ["缺少 5 轴证伪与逐字引证（未经证据门控，按候选记录）"]
				: [];

		outFindings.push({
			id: gf.id.slice(0, 64),
			title: title.slice(0, 500),
			severity: (gf.severity || "medium").slice(0, 32),
			status: rowStatus,
			vulnClass: (gf.vulnclass || "swarm").slice(0, 128),
			target: (targetText || "蜂群双图记录").slice(0, 2048),
			parameter: "",
			description: (reportText ? `${gf.summary}\n\n${reportText}` : gf.summary).slice(0, 8000),
			remediation: "",
			evidencePath: (paths[0] ?? "").slice(0, 2048),
			evidenceQuotesText: evidenceBody.slice(0, 12_000),
			falsificationText: proof?.verified ? "5 轴证伪核验通过（双图 worker 提交）" : "",
			proofIssuesText: [`来源 run=${gf.run}，finding 节点=${gf.node}`, ...proofIssues].join("；"),
			retestStatus: "",
			updatedAt: new Date(gf.updatedAt || gf.createdAt).toISOString(),
		});
	}

	const seenAssets = new Set<string>();
	for (const a of base.assets) seenAssets.add(`${a.kind}|${norm(a.value)}`);
	const outAssets = [];
	for (const ga of graph.assets) {
		const value = (ga.label || ga.url || ga.domain || ga.ip || ga.id).slice(0, 2048);
		const key = `${ga.type}|${norm(value)}`;
		if (seenAssets.has(key) || seenAssets.has(`id:${ga.id}`)) continue;
		seenAssets.add(key);
		seenAssets.add(`id:${ga.id}`);
		outAssets.push({
			id: ga.id.slice(0, 1024),
			kind: ga.type.slice(0, 64),
			value,
			inScope: true,
			scopeReason: "双图资产库记录",
			sourcesText: "蜂群双图",
			tagsText: ga.method ? `${ga.type}, ${ga.method}` : ga.type,
			notes: "",
			lastSeenAt: new Date(ga.updatedAt || ga.createdAt).toISOString(),
		});
	}

	return {
		...base,
		updatedAt: new Date().toISOString(),
		assets: [...base.assets, ...outAssets].slice(0, 300),
		findings: [...base.findings, ...outFindings].slice(0, 200),
	};
}

export function countEvidenceStats(view: LedgerView): { verified: number; candidates: number } {
	return {
		verified: view.findings.filter((f) => f.status === "verified").length,
		candidates: view.findings.filter((f) => f.status === "candidate").length,
	};
}

/** Markdown section appended to the generated report so both manual and swarm evidence appear in one file. */
export function formatGraphEvidenceSection(view: LedgerView): string {
	const lines: string[] = [];
	lines.push("\n\n---\n\n## 附：双图蜂群全部证据与资产汇总（含手工证据未覆盖的蜂群记录）\n");
	const graphFindings = view.findings.filter((f) => f.proofIssuesText.startsWith("来源 run="));
	if (graphFindings.length === 0) {
		lines.push("\n本次双图蜂群无额外新增漏洞记录（上方报告已包含手工证据中的发现）。\n");
	} else {
		for (const f of graphFindings) {
			const st = STATUS_LABEL[f.status] ?? f.status;
			lines.push(`\n### ${f.title}（${st} · ${f.severity}${f.vulnClass ? ` · ${f.vulnClass}` : ""}）\n`);
			lines.push(`- 目标/资产：${f.target}`);
			lines.push(`- ${f.description}\n`);
			if (f.evidenceQuotesText) lines.push(`证据原文与文件：\n\n\`\`\`text\n${f.evidenceQuotesText}\n\`\`\`\n`);
		}
	}
	const graphAssets = view.assets.filter((a) => a.sourcesText === "蜂群双图");
	if (graphAssets.length > 0) {
		lines.push(`\n### 双图新增资产（${graphAssets.length} 项）\n`);
		for (const a of graphAssets.slice(0, 200)) lines.push(`- [${a.kind}] ${a.value}`);
		lines.push("");
	}
	return lines.join("\n");
}
