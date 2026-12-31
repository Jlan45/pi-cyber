// Pure formatting and filtering helpers for the ARTEX dual-graph swarm panel.
// No React or runtime imports so this module is directly testable under node:test.

import type { EdgeRow, NodeRow } from "../graph/types.ts";

export const INTENT_STATE_LABELS: Record<string, string> = {
	open: "待领取",
	running: "执行中",
	paused: "已暂停",
	done: "已完成",
	blocked: "受阻",
	exhausted: "预算耗尽",
	stopped: "已停止",
	deleted: "已删除",
};

export const RUN_STATUS_LABELS: Record<string, string> = {
	created: "已创建",
	running: "运行中",
	paused: "已暂停",
	done: "已完成",
	failed: "失败",
	timeout: "已超时",
	stopped: "已终止",
};

export const OUTCOME_STATUS_LABELS: Record<string, string> = {
	verified: "已实证",
	explored: "已探索",
	ruled_out: "已排除",
	blocked: "受阻",
	exhausted: "预算耗尽",
	deferred_budget: "预算顺延",
	interrupted: "中断",
	failed: "失败",
	cancelled: "已取消",
};

export function intentStateLabel(s: string): string {
	return INTENT_STATE_LABELS[s] ?? s;
}

export function runStatusLabel(s: string): string {
	return RUN_STATUS_LABELS[s] ?? s;
}

export function outcomeLabel(s: string): string {
	return OUTCOME_STATUS_LABELS[s] ?? s;
}

export function formatOutcomeBrief(node: NodeRow): string {
	const outcome = node.outcome;
	if (!outcome) {
		return node.state === "running" ? "正在执行…" : "未结算";
	}
	const wrote = outcome.wrote;
	return `${outcomeLabel(outcome.status)}：${outcome.summary}（写回 事实${wrote.facts}/漏洞${wrote.findings}/资产${wrote.assets}）`;
}

function describeSource(node: NodeRow): string {
	return `#${node.num} ${node.kind}: ${node.summary.slice(0, 40)}`;
}

function describeOutput(node: NodeRow): string {
	const kindLabel = node.kind === "finding" ? "漏洞" : "事实";
	return `${kindLabel}：${node.summary.slice(0, 30)}`;
}

export function buildLineageRows(
	nodes: NodeRow[],
	edges: EdgeRow[],
	maxRows = 80,
): Array<{ id: string; intentId?: string; text: string }> {
	const nodeById = new Map<string, NodeRow>();
	for (const n of nodes) nodeById.set(n.id, n);

	const intentNodes = nodes
		.filter((n) => n.kind === "intent")
		.slice()
		.sort((a, b) => a.num - b.num)
		.slice(0, Math.max(0, maxRows));

	const rows: Array<{ id: string; intentId?: string; text: string }> = [];
	for (const node of intentNodes) {
		const upstreamIds = new Set<string>();
		const downstreamIds = new Set<string>();
		let childIntentCount = 0;

		for (const edge of edges) {
			if (edge.dst === node.id && edge.rel === "derived_from") {
				upstreamIds.add(edge.src);
			}
			if (edge.src === node.id && (edge.rel === "yields" || edge.rel === "proves")) {
				downstreamIds.add(edge.dst);
			}
			if (edge.src === node.id && edge.rel === "derived_from") {
				const dstNode = nodeById.get(edge.dst);
				if (dstNode?.kind === "intent") childIntentCount += 1;
			}
		}

		const upstreamNodes = Array.from(upstreamIds)
			.map((id) => nodeById.get(id))
			.filter((n): n is NodeRow => n !== undefined)
			.sort((a, b) => a.num - b.num);

		const downstreamNodes = Array.from(downstreamIds)
			.map((id) => nodeById.get(id))
			.filter((n): n is NodeRow => n !== undefined)
			.sort((a, b) => a.num - b.num);

		let sourceText: string;
		if (upstreamNodes.length === 0) {
			sourceText = node.parentIds.length > 0 ? `父来源 ${node.parentIds.slice(0, 2).join("、")}` : "根起点";
		} else {
			const shown = upstreamNodes.slice(0, 2).map(describeSource).join("、");
			sourceText = upstreamNodes.length > 2 ? `${shown} 等${upstreamNodes.length}个来源` : shown;
		}

		const outputText =
			downstreamNodes.length === 0
				? "产出：待产出"
				: `产出：${downstreamNodes.length} 项（${downstreamNodes.slice(0, 2).map(describeOutput).join("；")}）`;

		const childText = childIntentCount > 0 ? `；派生后续意图 ${childIntentCount} 条` : "";
		const text = `${sourceText} → 意图 #${node.num} [${intentStateLabel(node.state)}] ${node.summary.slice(0, 60)} → ${outputText}${childText}`;
		rows.push({ id: node.id, intentId: node.id, text });
	}
	return rows;
}

export function filterIntentNodes(nodes: NodeRow[], filter: { state?: string; query?: string }): NodeRow[] {
	const state = filter.state?.trim() ?? "";
	const query = filter.query?.trim().toLowerCase() ?? "";
	return nodes
		.filter((node) => {
			if (node.kind !== "intent") return false;
			if (state && state !== "all" && node.state !== state) return false;
			if (!query) return true;
			return (
				node.summary.toLowerCase().includes(query) ||
				node.id.toLowerCase().includes(query) ||
				node.owner.toLowerCase().includes(query) ||
				(node.outcome?.summary.toLowerCase().includes(query) ?? false)
			);
		})
		.sort((a, b) => a.num - b.num);
}

export function assetIdsToInput(raw: string): string[] {
	const parts = raw
		.split(/[,，、\s]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	return Array.from(new Set(parts));
}
