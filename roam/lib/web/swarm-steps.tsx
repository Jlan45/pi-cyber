// Swarm "工作步骤" view: the run's activity trace as an official-steps-like timeline.
// Each step is a dot on a rail + a summary line (accordion); opening a step shows its full detail (tool args/output...).

import { useEffect, useMemo, useRef } from "react";
import type { ActivityRow, NodeRow } from "../graph/types.ts";
import styles from "./cyber-gui.module.css";
import { type ActivityStepDisplay, describeActivityStep, type StepIconKind } from "./graph-web.ts";
import { Chip, EmptyBox } from "./shared-ui.tsx";

const STEP_GLYPH: Record<StepIconKind, string> = {
	planner: "◈",
	thought: "✎",
	tool: "⌘",
	state: "●",
	finding: "▲",
	user: "❯",
};

function stepClock(ts: number): string {
	if (!Number.isFinite(ts) || ts <= 0) return "";
	try {
		return new Date(ts).toLocaleTimeString();
	} catch {
		return String(ts);
	}
}

export function SwarmStepsView({
	steps,
	total,
	nodes,
}: {
	readonly steps: readonly ActivityRow[];
	readonly total: number;
	readonly nodes: readonly NodeRow[];
}) {
	const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
	const shown = useMemo(
		() => steps.map((step) => ({ step, display: describeActivityStep(step, nodesById) })),
		[steps, nodesById],
	);
	const listRef = useRef<HTMLOListElement | null>(null);
	// Follow the newest step while the reader is at the bottom; a reader who scrolled up to read stays put.
	const stickRef = useRef(true);
	useEffect(() => {
		const el = listRef.current;
		if (!el || steps.length === 0) return;
		if (stickRef.current) el.scrollTop = el.scrollHeight;
	}, [steps]);

	return (
		<div className={styles.card} data-cyber="graph-steps-view">
			<div className={styles.rowBetween}>
				<div>
					<p className={styles.sectionTitle}>蜂群工作步骤</p>
					<p className={styles.subtle}>
						按时间顺序展示 Planner 唤醒与规划、Worker
						认领与工具调用、落库的事实和漏洞（最新在最下方）；点任一步展开完整内容。
					</p>
				</div>
				<Chip>
					显示最近 {steps.length} / 共 {total} 步
				</Chip>
			</div>
			{shown.length === 0 ? (
				<EmptyBox text="暂无步骤：启动蜂群后，Planner 与 Worker 的每一步都会实时出现在这里。" />
			) : (
				<ol
					ref={listRef}
					className={styles.stepsList}
					data-cyber="graph-steps-list"
					onScroll={(e) => {
						const el = e.currentTarget;
						stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
					}}
				>
					{shown.map(({ step, display }) => (
						<StepItem key={step.id || step.seq} display={display} />
					))}
				</ol>
			)}
			{steps.length < total ? (
				<p className={styles.mutedSmall}>
					仅显示最近 {steps.length} 步（共 {total} 步），完整过程可在“过程检索与账本”里搜索。
				</p>
			) : null}
		</div>
	);
}

function StepItem({ display }: { readonly display: ActivityStepDisplay }) {
	const clock = stepClock(display.time);
	const body = (
		<>
			<span className={styles.stepWords}>
				<span className={styles.stepTitle} title={display.title}>
					{display.title}
				</span>
				{display.description ? (
					<span className={styles.stepDesc} title={display.description}>
						{display.description}
					</span>
				) : null}
			</span>
			<span className={styles.stepMeta}>
				<span className={styles.monoChip}>{display.actor}</span>
				{display.state === "failed" ? <span className={styles.stepFailBadge}>失败</span> : null}
				{display.state === "running" ? <span className={styles.stepRunBadge}>进行中</span> : null}
				{clock ? <span className={styles.mutedSmall}>{clock}</span> : null}
			</span>
		</>
	);
	const hasDetail = Boolean(display.detail || display.detailRef || display.tool);
	const dot = (
		<span className={styles.stepRail} aria-hidden="true">
			<span className={styles.stepDot}>{STEP_GLYPH[display.kind]}</span>
		</span>
	);
	if (!hasDetail) {
		return (
			<li
				className={styles.stepItem}
				data-cyber="graph-step"
				data-step-seq={display.seq}
				data-step-kind={display.kind}
				data-step-state={display.state}
			>
				{dot}
				<div className={styles.stepHead}>{body}</div>
			</li>
		);
	}
	return (
		<li
			className={styles.stepItem}
			data-cyber="graph-step"
			data-step-seq={display.seq}
			data-step-kind={display.kind}
			data-step-state={display.state}
		>
			{dot}
			<details className={styles.stepDetails}>
				<summary className={styles.stepHead}>
					<span className={styles.stepChevron} aria-hidden="true">
						▸
					</span>
					{body}
				</summary>
				<div className={styles.stepPanel}>
					{display.tool ? <p className={styles.mutedSmall}>工具：{display.tool}</p> : null}
					{display.detail ? <pre className={styles.pre}>{display.detail.slice(0, 4000)}</pre> : null}
					{display.detailRef ? <p className={styles.mutedSmall}>完整输出（文件）：{display.detailRef}</p> : null}
				</div>
			</details>
		</li>
	);
}

/** Reusable steps timeline list (used by the graph detail card as well as the full steps view). */
export function StepsTimeline({
	steps,
	nodes,
	className,
}: {
	readonly steps: readonly ActivityRow[];
	readonly nodes: readonly NodeRow[];
	readonly className?: string;
}) {
	const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
	return (
		<ol
			className={className ?? styles.stepsList}
			data-cyber="graph-steps-list"
			style={{ maxHeight: className ? 260 : undefined }}
		>
			{steps.map((step) => (
				<StepItem key={step.id || step.seq} display={describeActivityStep(step, nodesById)} />
			))}
		</ol>
	);
}
