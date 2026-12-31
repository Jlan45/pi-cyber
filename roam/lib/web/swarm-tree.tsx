// Swarm "图谱树" view: the run's dual graph (goal → intents → facts/findings → derived intents …) as a tree diagram.
// Each node is a row (Elanor Collapsible: its trigger folds the subtree; the row itself opens the node's detail and trace
// panel). Status tones follow the intent palette as Elanor chip semantics and token-coloured dots.

import { Button, Card, type ChipSemantic, Collapsible, Heading, Stack, Text } from "@earendil-works/elanor-react";
import { ChevronRightIcon, ExpandMoreIcon } from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import type { EdgeRow, NodeRow } from "../graph/types.ts";
import { buildSwarmTree, SWARM_SEVERITY_LABELS, type SwarmTreeNode, swarmNodeMeta } from "./graph-web.ts";
import { Chip, EmptyBox } from "./shared-ui.tsx";
import styles from "./swarm-tree.module.css";

/** A node's tone (its kind or an intent's state) as a chip semantic: positive = done, warning = open-ish, negative = blocked. */
const TONE_SEMANTICS: Record<string, ChipSemantic> = {
	done: "positive",
	blocked: "negative",
	exhausted: "warning",
	open: "warning",
	paused: "warning",
};

/** A finding's severity as a chip semantic (as `shared-ui`'s SeverityBadge reads it). */
const SEVERITY_SEMANTICS: Record<string, ChipSemantic> = {
	critical: "negative",
	high: "negative",
	medium: "warning",
};

function toneSemantic(tone: string): ChipSemantic {
	return TONE_SEMANTICS[tone] ?? "neutral";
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
		<Card className={styles.view} data-cyber="graph-tree-view">
			<Stack direction="row" align="start" gap="small" wrap="wrap">
				<Stack gap="xSmall" className={styles.headWords}>
					<Heading level={3}>蜂群图谱树</Heading>
					<Text className={styles.note}>
						目标 → 意图 → 事实 / 漏洞 →
						派生意图：每次探索的来龙去脉画成一棵树，节点按状态着色、随运行实时更新；点节点看详情与步骤，用节点前的箭头折叠或展开子树。
					</Text>
				</Stack>
				<Stack direction="row" align="center" gap="xSmall" wrap="wrap" className={styles.end}>
					<Chip>目标 {tree.counts.goals}</Chip>
					<Chip>意图 {tree.counts.intents}</Chip>
					<Chip>事实 {tree.counts.facts}</Chip>
					<Chip>漏洞 {tree.counts.findings}</Chip>
				</Stack>
			</Stack>
			{tree.roots.length === 0 ? (
				<EmptyBox text="暂无图谱节点：启动蜂群后，Planner 产出的意图、Worker 写回的事实与漏洞会在这里长成一棵树。" />
			) : (
				<div className={styles.wrap}>
					<ul className={styles.list} data-cyber="graph-tree">
						{tree.roots.map((root) => (
							<TreeItem key={root.node.id} item={root} depth={0} {...rowProps} />
						))}
					</ul>
				</div>
			)}
		</Card>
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
	const meta = swarmNodeMeta(node);
	const hasChildren = children.length > 0 && !loop;
	const isCollapsed = collapsed.has(node.id);
	const selected = selectedNodeId === node.id;
	return (
		<li
			className={styles.item}
			data-cyber="graph-tree-node"
			data-node-id={node.id}
			data-node-kind={node.kind}
			data-node-state={node.state}
			data-tone={meta.tone}
			data-depth={depth}
		>
			<Collapsible.Root
				open={!isCollapsed}
				onOpenChange={(open) => {
					if (open === isCollapsed) toggle(node.id);
				}}
			>
				<div className={styles.row}>
					{hasChildren ? (
						<Collapsible.Trigger
							className={styles.toggle}
							aria-label={isCollapsed ? "展开子树" : "折叠子树"}
							data-cyber="graph-tree-toggle"
						>
							{isCollapsed ? <ChevronRightIcon /> : <ExpandMoreIcon />}
						</Collapsible.Trigger>
					) : (
						<span className={styles.spacer} aria-hidden="true" />
					)}
					<Button
						className={styles.node}
						hierarchy="tertiary"
						density="compact"
						title={node.summary}
						aria-current={selected ? "true" : undefined}
						data-cyber="graph-tree-row"
						onClick={() => onSelectNode?.(node.id)}
					>
						<span className={styles.dot} data-tone={meta.tone} aria-hidden="true" />
						<span className={styles.kind}>
							{meta.kindLabel} #{node.num}
						</span>
						<span className={styles.summary}>{node.summary}</span>
						{meta.severity ? (
							<Chip semantic={SEVERITY_SEMANTICS[meta.severity] ?? "neutral"} data-chip-tone={meta.severity}>
								{SWARM_SEVERITY_LABELS[meta.severity] ?? meta.severity}
							</Chip>
						) : null}
						<Chip
							semantic={toneSemantic(meta.tone)}
							data-chip-tone={meta.tone}
							{...(meta.tone === "running" ? { "data-state": "running" } : {})}
						>
							{meta.stateLabel}
						</Chip>
						{meta.outcome ? <Chip>{meta.outcome}</Chip> : null}
						{extraParents ? <span className={styles.hint}>+{extraParents} 来源</span> : null}
						{loop ? <span className={styles.hint}>↺ 回指</span> : null}
						{hasChildren && isCollapsed ? <span className={styles.hint}>子 {children.length}</span> : null}
					</Button>
				</div>
				{hasChildren ? (
					<Collapsible.Panel>
						<ul className={styles.children}>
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
					</Collapsible.Panel>
				) : null}
			</Collapsible.Root>
		</li>
	);
}
