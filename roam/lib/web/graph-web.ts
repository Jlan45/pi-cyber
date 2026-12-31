// Pure formatting and filtering helpers for the ARTEX dual-graph swarm panel.
// No React or runtime imports so this module is directly testable under node:test.

import type { ActivityRow, EdgeRow, NodeRow } from "../graph/types.ts";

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

/** How a trace/activity row reads as one step on the swarm's steps timeline. */
export type StepIconKind = "planner" | "thought" | "tool" | "state" | "finding" | "user";

export interface ActivityStepDisplay {
	readonly seq: number;
	readonly kind: StepIconKind;
	readonly title: string;
	readonly description: string;
	readonly actor: string;
	readonly state: "done" | "running" | "failed";
	readonly time: number;
	readonly tool: string;
	readonly detail: string;
	readonly detailRef: string;
}

function stepActor(step: ActivityRow, node: NodeRow | undefined): string {
	const worker = String(step.worker ?? "");
	const slotMatch = /^work#(\d+)$/.exec(worker);
	const slot = slotMatch ? `Worker ${slotMatch[1]}` : "";
	const intent = node && node.kind === "intent" ? node : undefined;
	if (worker === "planner") return intent ? `Planner · 意图 #${intent.num}` : "Planner";
	if (worker === "user") return "人工";
	if (intent) return slot ? `${slot} · 意图 #${intent.num}` : `意图 #${intent.num}`;
	if (node) return `#${node.num} ${node.kind}`;
	if (slot) return slot;
	return worker ? worker.slice(0, 24) : "系统";
}

export function describeActivityStep(step: ActivityRow, nodesById?: ReadonlyMap<string, NodeRow>): ActivityStepDisplay {
	const node = step.node && nodesById ? nodesById.get(step.node) : undefined;
	const actor = stepActor(step, node);
	const kind = String(step.kind ?? "");
	const summary = String(step.summary ?? "");
	const failed = step.isError === true;
	const base = {
		seq: step.seq,
		actor,
		time: step.createdAt,
		tool: String(step.tool ?? ""),
		detail: String(step.detail ?? ""),
		detailRef: String(step.detailRef ?? ""),
	};
	if (kind === "round") {
		return {
			...base,
			kind: "planner",
			title: summary || "Planner 唤醒",
			description: "服务端引擎唤醒 Planner 规划下一批方向",
			state: "done",
		};
	}
	if (kind === "text") {
		const plannerWorker = String(step.worker ?? "") === "planner";
		if (summary.startsWith("planner:")) {
			return {
				...base,
				kind: "thought",
				title: "Planner 规划",
				description: summary.slice("planner:".length).trim(),
				state: failed ? "failed" : "done",
			};
		}
		if (summary.startsWith("planner turn:")) {
			return {
				...base,
				kind: "thought",
				title: "Planner 未得到有效回复",
				description: summary.slice("planner turn:".length).trim(),
				state: "failed",
			};
		}
		if (summary.startsWith("turn 结束")) {
			return {
				...base,
				kind: "thought",
				title: "Worker 回合结束",
				description: summary.replace(/^turn 结束[:：]?\s*/, ""),
				state: failed ? "failed" : "done",
			};
		}
		return {
			...base,
			kind: "thought",
			title: plannerWorker ? "Planner 上下文" : "Worker 输出",
			description: summary,
			state: failed ? "failed" : "done",
		};
	}
	if (kind === "tool_result") {
		const tool = String(step.tool ?? "").trim() || "工具";
		const rest = summary.startsWith(tool) ? summary.slice(tool.length).trim() : summary;
		return {
			...base,
			kind: "tool",
			title: `${tool} 调用`,
			description: rest,
			state: failed ? "failed" : "done",
		};
	}
	if (kind === "finding") {
		return { ...base, kind: "finding", title: "记录漏洞", description: summary, state: failed ? "failed" : "done" };
	}
	if (kind === "user" || kind === "hint") {
		return { ...base, kind: "user", title: "人工介入", description: summary, state: "done" };
	}
	// state rows (claims, settlements, facts, goal changes, hints consumed...) and unknown kinds.
	let state: "done" | "running" | "failed" = "done";
	if (/认领|请求停止|重试|恢复|开始执行/.test(summary)) state = "running";
	if (/失败|受阻|blocked|failed|error/i.test(summary)) state = "failed";
	if (/结算/.test(summary)) {
		const settledBlocked = /->\s*(blocked|failed|stopped)\b/i.test(summary);
		state = settledBlocked ? "failed" : "done";
	}
	return { ...base, kind: "state", title: summary || "状态更新", description: "", state };
}

/** One node of the swarm graph tree view: a graph node and its children (derived intents + yielded facts/findings). */
export interface SwarmTreeNode {
	readonly node: NodeRow;
	readonly children: readonly SwarmTreeNode[];
	/** Cycle cut: this child is already on the path to the root (shown as a reference, not expanded). */
	readonly loop?: boolean;
	/** This node is reachable from more than one parent; the value is how many extra parents were folded away. */
	readonly extraParents?: number;
}

export interface SwarmTreeResult {
	readonly roots: readonly SwarmTreeNode[];
	/** Nodes drawn in the tree (goals, intents, facts, findings; origin goal-fact and hints folded/hidden). */
	readonly total: number;
	readonly counts: {
		readonly goals: number;
		readonly intents: number;
		readonly facts: number;
		readonly findings: number;
	};
}

/**
 * Folds a run's dual graph (edges: derived_from parent→child, yields intent→fact/finding) into a tree diagram.
 * Goals are roots; the origin fact (state "origin") is folded and its children hang under the first goal; a node
 * reachable from several parents is drawn once with extraParents counted; cycles become `loop` leaf references.
 */
export function buildSwarmTree(nodes: readonly NodeRow[], edges: readonly EdgeRow[]): SwarmTreeResult {
	const active = nodes.filter((n) => n.kind !== "hint" && n.state !== "deleted");
	const byId = new Map<string, NodeRow>();
	for (const n of active) byId.set(n.id, n);
	const goals = active.filter((n) => n.kind === "goal").sort((a, b) => a.num - b.num);
	const origins = active.filter((n) => n.kind === "fact" && n.state === "origin");
	const originIds = new Set(origins.map((n) => n.id));

	const childMap = new Map<string, NodeRow[]>();
	const parentIds = new Map<string, Set<string>>();
	const addChild = (parentId: string, child: NodeRow) => {
		if (parentId === child.id) return;
		const list = childMap.get(parentId) ?? [];
		if (!list.some((c) => c.id === child.id)) list.push(child);
		childMap.set(parentId, list);
		const set = parentIds.get(child.id) ?? new Set<string>();
		set.add(parentId);
		parentIds.set(child.id, set);
	};
	for (const e of edges) {
		const src = byId.get(e.src);
		const dst = byId.get(e.dst);
		if (!src || !dst) continue;
		if (e.rel === "derived_from" || e.rel === "yields" || e.rel === "proves") addChild(src.id, dst);
	}

	const placed = new Map<string, { extraParents?: number }>();
	const inPath = new Set<string>();
	const build = (node: NodeRow): SwarmTreeNode => {
		const self: { node: NodeRow; children: SwarmTreeNode[]; loop?: boolean; extraParents?: number } = {
			node,
			children: [],
		};
		placed.set(node.id, self);
		inPath.add(node.id);
		const kids = (childMap.get(node.id) ?? []).slice().sort((a, b) => a.num - b.num);
		for (const child of kids) {
			if (inPath.has(child.id)) {
				self.children.push({ node: child, children: [], loop: true });
				continue;
			}
			const existing = placed.get(child.id);
			if (existing) {
				existing.extraParents = (existing.extraParents ?? 0) + 1;
				continue;
			}
			self.children.push(build(child));
		}
		inPath.delete(node.id);
		return self;
	};

	// Top-level nodes: no parents, or only parented by a folded origin fact.
	const isTopLevel = (n: NodeRow): boolean => {
		const parents = parentIds.get(n.id);
		if (!parents || parents.size === 0) return true;
		for (const p of parents) if (!originIds.has(p)) return false;
		return true;
	};
	const topNodes = active
		.filter((n) => n.kind !== "goal" && !originIds.has(n.id) && isTopLevel(n))
		.sort((a, b) => a.num - b.num);

	const roots: SwarmTreeNode[] = [];
	if (goals.length > 0) {
		for (const g of goals) roots.push(build(g));
		const mainGoal = roots[0]! as { node: NodeRow; children: SwarmTreeNode[] };
		for (const n of topNodes) {
			if (inPath.has(n.id)) continue;
			if (placed.has(n.id)) normalizeMerge(placed, parentIds, originIds, n);
			mainGoal.children.push(build(n));
		}
		mainGoal.children.sort((a, b) => a.node.num - b.node.num);
	} else {
		for (const n of topNodes) roots.push(build(n));
	}

	// Anything still unplaced (e.g. its only parent was deleted) is shown as an extra root so nothing is lost.
	for (const n of active) {
		if (n.kind === "goal" || originIds.has(n.id) || placed.has(n.id)) continue;
		roots.push(build(n));
	}

	const counts = { goals: 0, intents: 0, facts: 0, findings: 0 };
	for (const n of placed.keys()) {
		const node = byId.get(n);
		if (!node) continue;
		if (node.kind === "goal") counts.goals += 1;
		else if (node.kind === "intent") counts.intents += 1;
		else if (node.kind === "fact") counts.facts += 1;
		else if (node.kind === "finding") counts.findings += 1;
	}
	return { roots, total: placed.size, counts };
}

/** A top-level node whose extra origin-fact parent was folded counts that origin as an extra parent. */
function normalizeMerge(
	placed: Map<string, { extraParents?: number }>,
	parentIds: Map<string, Set<string>>,
	originIds: Set<string>,
	node: NodeRow,
): void {
	const parents = parentIds.get(node.id);
	if (!parents) return;
	const extraOrigins = [...parents].filter((p) => originIds.has(p)).length;
	if (extraOrigins > 0) {
		const entry = placed.get(node.id);
		if (entry) entry.extraParents = Math.max(entry.extraParents ?? 0, extraOrigins);
	}
}
