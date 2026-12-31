// Swarm "图谱树" view: the run's dual graph (goal → intents → facts/findings → derived intents …) as a tree diagram.
// Nodes are clickable (opens the node detail + trace panel) and collapsible; state tones follow the intent palette.

import { useMemo, useState } from "react";
import type { EdgeRow, NodeRow } from "../graph/types.ts";
import styles from "./cyber-gui.module.css";
import { buildSwarmTree, intentStateLabel, outcomeLabel, type SwarmTreeNode } from "./graph-web.ts";
import { Chip, EmptyBox } from "./shared-ui.tsx";

const KIND_LABELS: Record<string, string> = {
	goal: "目标",
	intent: "意图",
	fact: "事实",
	finding: "漏洞",
};
const GOAL_STATE_LABELS: Record<string, string> = { open: "待完成", met: "已达成", abandoned: "已放弃" };
const FACT_STATE_LABELS: Record<string, string> = { confirmed: "已确认", origin: "起点", dismissed: "已排除" };
const FINDING_STATE_LABELS: Record<string, string> = { confirmed: "已确认", dismissed: "已排除" };
const SEVERITY_LABELS: Record<string, string> = {
	critical: "严重",
	high: "高危",
	medium: "中危",
	low: "低危",
	info: "提示",
};

interface NodeMeta {
	readonly kindLabel: string;
	readonly stateLabel: string;
	readonly tone: string;
	readonly severity?: string;
	readonly outcome?: string;
}

function describeTreeNode(node: NodeRow): NodeMeta {
	const kindLabel = KIND_LABELS[node.kind] ?? node.kind;
	let stateLabel = node.state;
	let tone: string = node.kind;
	if (node.kind === "goal") {
		stateLabel = GOAL_STATE_LABELS[node.state] ?? node.state;
		tone = "goal";
	} else if (node.kind === "intent") {
		stateLabel = intentStateLabel(node.state);
		tone = node.state;
	} else if (node.kind === "fact") {
		stateLabel = FACT_STATE_LABELS[node.state] ?? node.state;
		tone = "fact";
	} else if (node.kind === "finding") {
		stateLabel = FINDING_STATE_LABELS[node.state] ?? node.state;
		tone = "finding";
	}
	const payload =
		node.payload && typeof node.payload === "object" ? (node.payload as Record<string, unknown>) : undefined;
	const severity = typeof payload?.severity === "string" && payload.severity ? payload.severity : undefined;
	const outcome =
		node.kind === "intent" && node.outcome ? outcomeLabel(node.outcome.status) : (undefined as string | undefined);
	return {
		kindLabel,
		stateLabel,
		tone,
		...(severity ? { severity } : {}),
		...(outcome ? { outcome } : {}),
	};
}

export function SwarmTreeView({
	nodes,
	edges,
	selectedNodeId,
	onSelectNode,
}: {
	readonly nodes: readonly NodeRow[];
	readonly edges: readonly EdgeRow[];
	readonly selectedNodeId?: string;
	readonly onSelectNode?: (nodeId: string) => void;
}) {
	const tree = useMemo(() => buildSwarmTree(nodes, edges), [nodes, edges]);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set<string>());
	const toggle = (id: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};
	const rowProps = { collapsed, toggle, selectedNodeId, onSelectNode };

	return (
		<div className={styles.card} data-cyber="graph-tree-view">
			<div className={styles.rowBetween}>
				<div>
					<p className={styles.sectionTitle}>蜂群图谱树</p>
					<p className={styles.subtle}>
						目标 → 意图 → 事实 / 漏洞 →
						派生意图：每次探索的来龙去脉画成一棵树，节点按状态着色、随运行实时更新；点节点看详情与步骤，▾/▸
						折叠或展开子树。
					</p>
				</div>
				<div className={styles.row}>
					<Chip>目标 {tree.counts.goals}</Chip>
					<Chip>意图 {tree.counts.intents}</Chip>
					<Chip>事实 {tree.counts.facts}</Chip>
					<Chip>漏洞 {tree.counts.findings}</Chip>
				</div>
			</div>
			{tree.roots.length === 0 ? (
				<EmptyBox text="暂无图谱节点：启动蜂群后，Planner 产出的意图、Worker 写回的事实与漏洞会在这里长成一棵树。" />
			) : (
				<div className={styles.treeWrap}>
					<ul className={styles.treeRoot} data-cyber="graph-tree">
						{tree.roots.map((root) => (
							<TreeItem key={root.node.id} item={root} depth={0} {...rowProps} />
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

function TreeItem({
	item,
	depth,
	collapsed,
	toggle,
	selectedNodeId,
	onSelectNode,
}: {
	readonly item: SwarmTreeNode;
	readonly depth: number;
	readonly collapsed: ReadonlySet<string>;
	readonly toggle: (id: string) => void;
	readonly selectedNodeId?: string;
	readonly onSelectNode?: (nodeId: string) => void;
}) {
	const { node, children, loop, extraParents } = item;
	const meta = describeTreeNode(node);
	const hasChildren = children.length > 0 && !loop;
	const isCollapsed = collapsed.has(node.id);
	const selected = selectedNodeId === node.id;
	return (
		<li
			className={styles.treeItem}
			data-cyber="graph-tree-node"
			data-node-id={node.id}
			data-node-kind={node.kind}
			data-node-state={node.state}
			data-tone={meta.tone}
			data-depth={depth}
		>
			<div className={`${styles.treeRow} ${selected ? styles.treeRowSelected : ""}`}>
				{hasChildren ? (
					<button
						type="button"
						className={styles.treeToggle}
						aria-expanded={!isCollapsed}
						aria-label={isCollapsed ? "展开子树" : "折叠子树"}
						data-cyber="graph-tree-toggle"
						onClick={() => toggle(node.id)}
					>
						{isCollapsed ? "▸" : "▾"}
					</button>
				) : (
					<span className={styles.treeToggleSpacer} aria-hidden="true" />
				)}
				<button
					type="button"
					className={styles.treeNode}
					title={node.summary}
					data-cyber="graph-tree-row"
					onClick={() => onSelectNode?.(node.id)}
				>
					<span className={styles.treeDot} aria-hidden="true" />
					<span className={styles.treeKind}>
						{meta.kindLabel} #{node.num}
					</span>
					<span className={styles.treeSummary}>{node.summary}</span>
					{meta.severity ? (
						<span className={styles.treeChip} data-chip-tone={meta.severity}>
							{SEVERITY_LABELS[meta.severity] ?? meta.severity}
						</span>
					) : null}
					<span className={styles.treeChip} data-chip-tone={meta.tone}>
						{meta.stateLabel}
					</span>
					{meta.outcome ? <span className={styles.treeChip}>{meta.outcome}</span> : null}
					{extraParents ? <span className={styles.treeHint}>+{extraParents} 来源</span> : null}
					{loop ? <span className={styles.treeHint}>↺ 回指</span> : null}
					{hasChildren && isCollapsed ? <span className={styles.treeHint}>子 {children.length}</span> : null}
				</button>
			</div>
			{hasChildren && !isCollapsed ? (
				<ul className={styles.treeChildren}>
					{children.map((child) => (
						<TreeItem
							key={child.loop ? `${child.node.id}:loop` : child.node.id}
							item={child}
							depth={depth + 1}
							collapsed={collapsed}
							toggle={toggle}
							selectedNodeId={selectedNodeId}
							onSelectNode={onSelectNode}
						/>
					))}
				</ul>
			) : null}
		</li>
	);
}
