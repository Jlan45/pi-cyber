// Swarm "图谱画板": the dual graph drawn like a whiteboard — dots (nodes) connected by links (edges).
// Click a dot to expand its detail card (summary, outcome, parents/children, its own step timeline) beside the board.

import { useMemo } from "react";
import type { ActivityRow, EdgeRow, NodeDetailView, NodeRow } from "../graph/types.ts";
import styles from "./cyber-gui.module.css";
import { layoutSwarmGraph, SWARM_SEVERITY_LABELS, swarmNodeMeta } from "./graph-web.ts";
import { Chip, EmptyBox } from "./shared-ui.tsx";
import { StepsTimeline } from "./swarm-steps.tsx";

export interface GraphDetailState {
	readonly detail: NodeDetailView;
	readonly traceSteps: readonly ActivityRow[];
	readonly traceTotal: number;
}

const TONE_FILL: Record<string, string> = {
	goal: "#7c3aed",
	open: "#d97706",
	running: "#2563eb",
	paused: "#64748b",
	stopped: "#64748b",
	done: "#16a34a",
	blocked: "#dc2626",
	exhausted: "#ea580c",
	fact: "#0d9488",
	finding: "#be123c",
};

const EDGE_STROKE: Record<string, string> = {
	derived_from: "#94a3b8",
	yields: "#14b8a6",
	proves: "#a78bfa",
};

function hashString(text: string): number {
	let h = 0;
	for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
	return Math.abs(h);
}

function edgePath(a: { x: number; y: number }, b: { x: number; y: number }, seed: string): string {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy) || 1;
	const bow = (hashString(seed) % 2 === 0 ? 1 : -1) * Math.min(26, len * 0.14);
	const mx = (a.x + b.x) / 2 + (-dy / len) * bow;
	const my = (a.y + b.y) / 2 + (dx / len) * bow;
	return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
}

export function SwarmGraphView({
	nodes,
	edges,
	detail,
	onSelectNode,
	onCloseDetail,
}: {
	readonly nodes: readonly NodeRow[];
	readonly edges: readonly EdgeRow[];
	readonly detail: GraphDetailState | null;
	readonly onSelectNode?: (nodeId: string) => void;
	readonly onCloseDetail?: () => void;
}) {
	const layout = useMemo(() => layoutSwarmGraph(nodes, edges), [nodes, edges]);
	const selectedId = detail?.detail.node?.id;
	const connectedEdges = useMemo(() => {
		const set = new Set<string>();
		if (!selectedId) return set;
		for (const e of layout.edges) if (e.src === selectedId || e.dst === selectedId) set.add(e.id);
		return set;
	}, [layout.edges, selectedId]);

	return (
		<div className={styles.card} data-cyber="graph-canvas-view">
			<div className={styles.rowBetween}>
				<div>
					<p className={styles.sectionTitle}>蜂群图谱画板</p>
					<p className={styles.subtle}>
						每个点是一个节点、连线是派生/产出关系：点一下圆点展开它的详情与步骤，连线会亮起它的上下游；悬停看节点摘要。
					</p>
				</div>
				<div className={styles.row}>
					<Chip>节点 {layout.nodes.length}</Chip>
					<Chip>连线 {layout.edges.length}</Chip>
				</div>
			</div>

			{layout.nodes.length === 0 ? (
				<EmptyBox text="暂无图谱节点：启动蜂群后，Planner 产出的意图、Worker 写回的事实与漏洞会在这里画成一张点线图。" />
			) : (
				<div className={styles.graphLayout}>
					<div className={styles.graphBoard} data-cyber="graph-canvas">
						<svg
							className={styles.graphSvg}
							viewBox={`0 0 ${layout.width} ${layout.height}`}
							preserveAspectRatio="xMidYMid meet"
							role="img"
							aria-label="蜂群图谱画板"
						>
							<g>
								{layout.edges.map((e) => {
									const a = layout.positions.get(e.src);
									const b = layout.positions.get(e.dst);
									if (!a || !b) return null;
									const on = connectedEdges.has(e.id);
									const dimmed = selectedId !== undefined && !on;
									return (
										<path
											key={e.id}
											d={edgePath(a, b, e.id)}
											fill="none"
											stroke={EDGE_STROKE[e.rel] ?? "#94a3b8"}
											strokeWidth={on ? 2.2 : 1.2}
											strokeOpacity={dimmed ? 0.16 : on ? 0.95 : 0.5}
											data-cyber="graph-edge"
											data-edge-src={e.src}
											data-edge-dst={e.dst}
											data-edge-on={on ? "1" : undefined}
										/>
									);
								})}
							</g>
							<g>
								{layout.nodes.map((node) => {
									const p = layout.positions.get(node.id);
									if (!p) return null;
									const meta = swarmNodeMeta(node);
									const fill = TONE_FILL[meta.tone] ?? "#64748b";
									const selected = node.id === selectedId;
									const stroke = selected ? "#0f172a" : "#ffffff";
									const strokeWidth = selected ? 2.6 : 1.2;
									const title = `${meta.kindLabel} #${node.num} · ${meta.stateLabel}\n${node.summary}`;
									const text = node.kind === "goal" ? "目标" : `#${node.num}`;
									return (
										// biome-ignore lint/a11y/useSemanticElements: SVG canvas node groups are the clickable dots
										<g
											key={node.id}
											className={styles.graphNode}
											transform={`translate(${p.x} ${p.y})`}
											data-cyber="graph-node"
											data-node-id={node.id}
											data-node-kind={node.kind}
											data-node-state={node.state}
											data-tone={meta.tone}
											data-selected={selected ? "1" : undefined}
											role="button"
											tabIndex={0}
											onClick={() => onSelectNode?.(node.id)}
											onKeyDown={(ev) => {
												if (ev.key === "Enter" || ev.key === " ") {
													ev.preventDefault();
													onSelectNode?.(node.id);
												}
											}}
										>
											<title>{title}</title>
											{node.kind === "goal" ? (
												<rect
													x={-24}
													y={-12}
													width={48}
													height={24}
													rx={12}
													fill={fill}
													stroke={stroke}
													strokeWidth={strokeWidth}
												/>
											) : node.kind === "intent" ? (
												<circle r={13} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />
											) : node.kind === "finding" ? (
												<rect
													x={-10}
													y={-10}
													width={20}
													height={20}
													rx={3}
													transform="rotate(45)"
													fill={fill}
													stroke={stroke}
													strokeWidth={strokeWidth}
												/>
											) : (
												<rect
													x={-11}
													y={-11}
													width={22}
													height={22}
													rx={5}
													fill={fill}
													stroke={stroke}
													strokeWidth={strokeWidth}
												/>
											)}
											{node.kind === "finding" ? <circle r={13.5} fill="none" /> : null}
											<text
												className={styles.graphNodeText}
												y={0.5}
												textAnchor="middle"
												dominantBaseline="middle"
												fill="#ffffff"
											>
												{text}
											</text>
										</g>
									);
								})}
							</g>
						</svg>
						<div className={styles.graphLegend}>
							<span>
								<i style={{ background: TONE_FILL.goal }} /> 目标
							</span>
							<span>
								<i style={{ background: TONE_FILL.running }} /> 执行中
							</span>
							<span>
								<i style={{ background: TONE_FILL.done }} /> 已完成
							</span>
							<span>
								<i style={{ background: TONE_FILL.open }} /> 待领取
							</span>
							<span>
								<i style={{ background: TONE_FILL.exhausted }} /> 预算耗尽
							</span>
							<span>
								<i style={{ background: TONE_FILL.stopped }} /> 停止
							</span>
							<span>
								<i style={{ background: TONE_FILL.fact }} /> 事实
							</span>
							<span>
								<i style={{ background: TONE_FILL.finding }} /> 漏洞
							</span>
						</div>
					</div>

					{detail?.detail.node ? (
						<GraphDetailCard detail={detail} nodes={nodes} onSelectNode={onSelectNode} onClose={onCloseDetail} />
					) : (
						<div className={styles.graphDetailHint} data-cyber="graph-detail-hint">
							<p className={styles.sectionTitle}>节点详情</p>
							<p className={styles.subtle}>
								单击画板上的任意一个点，这里会展开它的摘要、结果、上下游和它自己的步骤。
							</p>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

function GraphDetailCard({
	detail,
	nodes,
	onSelectNode,
	onClose,
}: {
	readonly detail: GraphDetailState;
	readonly nodes: readonly NodeRow[];
	readonly onSelectNode?: (nodeId: string) => void;
	readonly onClose?: () => void;
}) {
	const node = detail.detail.node;
	if (!node) return null;
	const meta = swarmNodeMeta(node);
	return (
		<div className={styles.graphDetail} data-cyber="graph-detail-card">
			<div className={styles.rowBetween}>
				<div className={styles.row}>
					<span
						className={styles.graphDetailDot}
						style={{ background: TONE_FILL[meta.tone] ?? "#64748b" }}
						aria-hidden="true"
					/>
					<strong>
						{meta.kindLabel} #{node.num}
					</strong>
					<Chip>{meta.stateLabel}</Chip>
					{meta.severity ? <Chip>{SWARM_SEVERITY_LABELS[meta.severity] ?? meta.severity}</Chip> : null}
					{meta.outcome ? <Chip>{meta.outcome}</Chip> : null}
				</div>
				<button type="button" className={styles.modeButton} onClick={onClose} aria-label="关闭节点详情">
					✕
				</button>
			</div>
			<p className={styles.graphDetailSummary}>{node.summary}</p>
			<div className={styles.row}>
				{node.owner ? <Chip>owner {node.owner}</Chip> : null}
				{node.kind === "intent" ? (
					<>
						<Chip>尝试 {node.attempts} 次</Chip>
						<Chip>优先级 P{node.priority}</Chip>
					</>
				) : null}
				{node.assetIds.length > 0 ? <Chip>资产 {node.assetIds.length}</Chip> : null}
			</div>
			{node.outcome ? (
				<div className={styles.listItem} style={{ display: "block" }}>
					<div>结果：{node.outcome.summary}</div>
					<div className={styles.mutedSmall}>
						写回：事实 {node.outcome.wrote.facts} / 漏洞 {node.outcome.wrote.findings} / 资产{" "}
						{node.outcome.wrote.assets}
						{node.outcome.reason ? ` · 原因：${node.outcome.reason}` : ""}
					</div>
				</div>
			) : null}
			<RelationRow label="父来源" items={detail.detail.parents} onSelectNode={onSelectNode} />
			<RelationRow label="下游" items={detail.detail.children} onSelectNode={onSelectNode} />
			{detail.detail.assets.length > 0 ? (
				<div className={styles.row}>
					<span className={styles.mutedSmall}>关联资产：</span>
					{detail.detail.assets.slice(0, 8).map((asset) => (
						<span key={asset.id} className={styles.monoChip}>
							#{asset.num} {asset.label}
						</span>
					))}
				</div>
			) : null}
			<p className={styles.sectionTitle}>
				节点步骤（{detail.traceSteps.length} / 共 {detail.traceTotal}）
			</p>
			{detail.traceSteps.length > 0 ? (
				<StepsTimeline steps={detail.traceSteps} nodes={nodes} className={styles.stepsListCompact} />
			) : (
				<p className={styles.mutedSmall}>该节点暂无步骤记录。</p>
			)}
		</div>
	);
}

function RelationRow({
	label,
	items,
	onSelectNode,
}: {
	readonly label: string;
	readonly items: readonly NodeRow[];
	readonly onSelectNode?: (nodeId: string) => void;
}) {
	if (items.length === 0) return null;
	return (
		<div className={styles.row} style={{ flexWrap: "wrap" }}>
			<span className={styles.mutedSmall}>{label}：</span>
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					className={styles.modeButton}
					data-cyber="graph-detail-relation"
					title={item.summary}
					onClick={() => onSelectNode?.(item.id)}
				>
					#{item.num} {item.summary.slice(0, 22)}
				</button>
			))}
		</div>
	);
}
