// Pure merge of workspace file evidence (legacy pentest/* ledger) and dual-graph swarm evidence
// into ONE unified "证据" view and report section. Pure TypeScript (safe for tests and server).

import type { LedgerFindingRow, LedgerView } from "../../contract.ts";
import type { AssetRow, FindingRow } from "./types.ts";

const STATUS_LABEL: Record<string, string> = {
	verified: "已实证",
	candidate: "候选",
	false_positive: "误报",
	fixed: "已修复",
};

function graphStatusToRow(status: string): string {
	if (status === "false_positive" || status === "fixed" || status === "candidate") return status;
	return "verified";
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
		const evidenceBody = [gf.evidence.trim(), paths.length ? `证据文件:\n${paths.join("\n")}` : ""]
			.filter(Boolean)
			.join("\n\n");

		outFindings.push({
			id: gf.id.slice(0, 64),
			title: title.slice(0, 500),
			severity: (gf.severity || "medium").slice(0, 32),
			status: graphStatusToRow(gf.status),
			vulnClass: (gf.vulnclass || "swarm").slice(0, 128),
			target: (targetText || "蜂群双图记录").slice(0, 2048),
			parameter: "",
			description: (gf.report ? `${gf.summary}\n\n${gf.report}` : gf.summary).slice(0, 8000),
			remediation: "",
			evidencePath: (paths[0] ?? "").slice(0, 2048),
			evidenceQuotesText: evidenceBody.slice(0, 12_000),
			falsificationText: "",
			proofIssuesText: `来源 run=${gf.run}，finding 节点=${gf.node}`,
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
