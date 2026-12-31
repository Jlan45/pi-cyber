// Swarm "工作步骤" view: the run's activity trace on the steps timeline, as the transcript's steps view draws a run.
// Each step is an icon on a rail + a title and a description (an accordion item); opening a step shows its tool, its full
// detail (tool args/output, capped) and where the complete output lives.

import { Card, CodeSnippet, Heading, Stack, Text } from "@earendil-works/elanor-react";
import {
	AutoAwesomeIcon,
	BuildIcon,
	NeurologyIcon,
	PersonIcon,
	PublishedWithChangesIcon,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ActivityRow, NodeRow } from "../graph/types.ts";
import { type ActivityStepDisplay, describeActivityStep, type StepIconKind } from "./graph-web.ts";
import { Chip, EmptyBox } from "./shared-ui.tsx";
import styles from "./swarm-steps.module.css";
import * as Timeline from "./timeline.tsx";

/** The most detail one step shows inline; the rest is in the file `detailRef` names. */
const DETAIL_CAP = 4000;

/** Each step kind's icon (the icon column of its line). */
const STEP_ICON: Record<StepIconKind, () => ReactNode> = {
	planner: () => <NeurologyIcon />,
	thought: () => <AutoAwesomeIcon />,
	tool: () => <BuildIcon />,
	state: () => <PublishedWithChangesIcon />,
	finding: () => <WarningIcon />,
	user: () => <PersonIcon />,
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
	const listRef = useRef<HTMLDivElement | null>(null);
	// Follow the newest step while the reader is at the end; a reader who scrolled up to read stays put.
	useStepScroll(listRef, shown.length);
	return (
		<Card className={styles.view} data-cyber="graph-steps-view">
			<Stack gap="small">
				<Stack direction="row" align="center" gap="small" wrap="wrap">
					<Heading level={3}>蜂群工作步骤</Heading>
					<span className={styles.end}>
						<Chip>
							显示最近 {steps.length} / 共 {total} 步
						</Chip>
					</span>
				</Stack>
				<Text className={styles.note}>
					按时间顺序展示 Planner 唤醒与规划、Worker
					认领与工具调用、落库的事实和漏洞（最新在最下方）；点任一步展开完整内容。
				</Text>
			</Stack>
			{shown.length === 0 ? (
				<EmptyBox text="暂无步骤：启动蜂群后，Planner 与 Worker 的每一步都会实时出现在这里。" />
			) : (
				<Timeline.Root ref={listRef} className={styles.list} data-cyber="graph-steps-list">
					{shown.map(({ step, display }) => (
						<StepItem key={step.id || step.seq} display={display} />
					))}
				</Timeline.Root>
			)}
			{steps.length < total ? (
				<Text className={styles.note}>
					仅显示最近 {steps.length} 步（共 {total} 步），完整过程可在“过程检索与账本”里搜索。
				</Text>
			) : null}
		</Card>
	);
}

/**
 * Scrolls the list to its end as steps come (`count`) while the reader is at its end: the view is at its end while its
 * last step is in sight (an `IntersectionObserver` on it), so a reader who scrolled up to read is left alone.
 */
function useStepScroll(root: RefObject<HTMLDivElement | null>, count: number): void {
	const atEnd = useRef(true);
	useLayoutEffect(() => {
		const element = root.current;
		if (element === null || count === 0) return;
		if (atEnd.current) element.scrollTop = element.scrollHeight;
	}, [root, count]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new step is a new last one to watch.
	useEffect(() => {
		const element = root.current;
		const last = element?.lastElementChild;
		if (element === null || last === undefined || last === null) return;
		const watcher = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) atEnd.current = entry.isIntersecting;
			},
			{ root: element },
		);
		watcher.observe(last);
		return () => watcher.disconnect();
	}, [root, count]);
}

function StepItem({ display }: { readonly display: ActivityStepDisplay }) {
	const Icon = STEP_ICON[display.kind] ?? STEP_ICON.tool;
	const icon = <Icon />;
	const end = <StepEnd display={display} />;
	const lines = (
		<>
			<Timeline.Title title={display.title}>{display.title}</Timeline.Title>
			{display.description ? (
				<Timeline.Description title={display.description}>{display.description}</Timeline.Description>
			) : null}
		</>
	);
	const itemProps = {
		"data-cyber": "graph-step",
		"data-step": String(display.seq),
		"data-step-seq": display.seq,
		"data-step-kind": display.kind,
		"data-step-state": display.state,
	};
	if (!hasDetail(display)) {
		return (
			<Timeline.Static {...itemProps} status={display.state} icon={icon} end={end}>
				{lines}
			</Timeline.Static>
		);
	}
	return (
		<Timeline.Item {...itemProps} value={String(display.seq)} status={display.state}>
			<Timeline.Trigger icon={icon} end={end}>
				{lines}
			</Timeline.Trigger>
			<Timeline.Panel>
				{display.tool ? <Text className={styles.note}>工具：{display.tool}</Text> : null}
				{display.detail ? <CodeSnippet fade>{display.detail.slice(0, DETAIL_CAP)}</CodeSnippet> : null}
				{display.detailRef ? <Text className={styles.note}>完整输出（文件）：{display.detailRef}</Text> : null}
			</Timeline.Panel>
		</Timeline.Item>
	);
}

function hasDetail(display: ActivityStepDisplay): boolean {
	return Boolean(display.detail || display.detailRef || display.tool);
}

/**
 * What stays at the end of a step's title line: who did it (the actor), how it stands in words when it failed or is
 * still going (a failure in the negative colour), and its time; each part quieter than the title.
 */
function StepEnd({ display }: { readonly display: ActivityStepDisplay }) {
	const parts: ReactNode[] = [];
	if (display.actor) parts.push(<span key="actor">{display.actor}</span>);
	if (display.state === "failed") {
		parts.push(
			<span key="failure" className={styles.failure} data-step-failure="">
				失败
			</span>,
		);
	}
	if (display.state === "running") parts.push(<span key="running">进行中</span>);
	const clock = stepClock(display.time);
	if (clock) parts.push(<span data-step-time="">{clock}</span>);
	return (
		<>
			{parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the parts never move.
				<span key={index}>
					{index === 0 ? null : (
						<span className={styles.separator} aria-hidden="true">
							·
						</span>
					)}
					{part}
				</span>
			))}
		</>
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
		<Timeline.Root
			className={className ?? styles.list}
			data-cyber="graph-steps-list"
			style={className ? { maxBlockSize: 260 } : undefined}
		>
			{steps.map((step) => (
				<StepItem key={step.id || step.seq} display={describeActivityStep(step, nodesById)} />
			))}
		</Timeline.Root>
	);
}
