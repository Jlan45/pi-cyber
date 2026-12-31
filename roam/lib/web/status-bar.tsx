// The Cyber status line (`CyberStatusBar`), the GUI's counterpart of the classic CLI's Cyber HUD bar (cyber-widget.ts,
// its compact one-line form): one line under the session's composer (the composer's "below" slot) saying what Cyber is
// doing right now — the mode and workspace, the swarm run's state and counts, the evidence ledger and the scope — read
// live from the session's Cyber thing and the graph store, polled faster while a run is under way. Each part is a chip
// that opens the matching Cyber side entry; the swarm part carries the agents' working mark while workers run.
// Layout only in its module; every part is an Elanor component.

import { Button, Chip as ElanorChip, KeyValue, Stack } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	inEffectOf,
	Popover,
	type Read,
	type ThingViewProps,
	useAction,
	useHeld,
	usePopup,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, useSessionSide, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo, useRef, useState } from "react";
import { CyberSessionKind, type CyberStateData } from "../../contract.ts";
import { CyberControlPane, CyberSwarmPane } from "../../contract.web.ts";
import { CYBER_CONTROL_START, CYBER_SWARM_START } from "./cyber-pane-route.ts";
import { modeLabel } from "./shared-ui.tsx";
import styles from "./status-bar.module.css";

const CYBER_KIND = CyberSessionKind.name;
const CYBER_READ_GUI = ["cyber", "gui"] as const;

/** The session's Cyber thing held for `read` (none while the session has no Cyber thing yet). */
export function useSessionCyberHold<const R extends Read<typeof CyberSessionKind.contract>>(
	session: SessionId,
	read: R,
) {
	const workspace = session as unknown as WorkspaceId;
	const listed = useThings(workspace, { kind: CyberSessionKind });
	const row = listed.kind === "ready" ? inEffectOf(listed.rows, CYBER_KIND) : undefined;
	const params = useMemo(() => (row ? { workspace, thing: row.thing } : undefined), [row, workspace]);
	return useHeld(CyberSessionKind.contract, params, read);
}

type CyberHeld = ThingViewProps<typeof CyberSessionKind, readonly ["cyber", "gui"]>["held"];
type GraphRead = NonNullable<CyberHeld["can"]["read"]>;

interface RunRowLike {
	id: string;
	status: string;
	paused: boolean;
	roundNo: number;
	createdAt: number;
	completedAt: number;
	mode: string;
	note?: string;
}
interface CountsLike {
	open: number;
	running: number;
	done: number;
	blocked: number;
	facts: number;
	findings: number;
}
interface ActivityLike {
	seq: number;
	summary: string;
	at: number;
	isError?: boolean;
}
interface SnapshotLike {
	run: RunRowLike | null;
	counts: CountsLike;
	recentActivity: ActivityLike[];
}

const RUNNING_STATUSES = new Set(["running", "paused"]);

/** A held method's answer: its value once done, undefined while busy or failed. */
function unwrap(res: unknown): unknown {
	const rec = res as { kind?: unknown; value?: unknown } | null | undefined;
	if (!rec || typeof rec !== "object") return undefined;
	if (rec.kind === "done") return rec.value;
	return undefined;
}

function elapsedText(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s} 秒`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} 分 ${s % 60} 秒`;
	return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function runStatusText(run: RunRowLike | null): string {
	if (!run) return "空闲";
	if (run.status === "running") return run.paused ? "已暂停" : "运行中";
	if (run.status === "done") return "已完成";
	if (run.status === "failed") return "失败";
	if (run.status === "stopped") return "已停止";
	if (run.status === "timeout") return "超时";
	return run.status;
}

/**
 * The live swarm state of the session's newest run: listed, then snapshotted; polled every `fastMs` while a run is
 * under way and every `slowMs` otherwise. Nothing while the thing has no graph read.
 */
function useLiveRun(held: CyberHeld | undefined, session: SessionId | undefined) {
	const action = useAction(held);
	const read = held?.can.read as GraphRead | undefined;
	const [snapshot, setSnapshot] = useState<SnapshotLike | null>(null);
	const [tick, setTick] = useState(0);
	const run = snapshot?.run ?? null;
	const live = run !== null && RUNNING_STATUSES.has(run.status);

	useEffect(() => {
		if (!read) return;
		void tick; // a change of `tick` re-runs the effect: the manual refresh.
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			try {
				// A held method answers { kind: "done", value } once settled, or { kind: "busy" } while an earlier
				// call of the same method is still running (then the last known state stays).
				const listed = unwrap(
					await action.overlap((ctx) => read.graphListRuns(session ? { session, limit: 1 } : { limit: 1 }, ctx)),
				);
				const list = Array.isArray(listed)
					? (listed as RunRowLike[])
					: ((listed as { runs?: RunRowLike[] } | undefined)?.runs ?? []);
				const latest = list[0] ?? null;
				if (latest) {
					const snap = unwrap(
						await action.overlap((ctx) =>
							read.graphRunSnapshot({ runId: latest.id, nodeLimit: 300, activityLimit: 1 }, ctx),
						),
					) as SnapshotLike | undefined;
					if (!cancelled && snap) setSnapshot(snap);
				} else if (!cancelled) setSnapshot(null);
			} catch {
				// A failed poll keeps the last known state; the next one tries again.
			}
			if (!cancelled) timer = setTimeout(() => void poll(), live ? 2000 : 10_000);
		};
		void poll();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [action, read, session, live, tick]);
	return { snapshot, refresh: () => setTick((n) => n + 1) };
}

/** The status chip under the composer; renders nothing for a session without a Cyber thing. */
export function CyberStatusBar({ where }: ComposerButtonProps) {
	const session = where.session;
	const hold = useSessionCyberHold(session as SessionId, CYBER_READ_GUI);
	const side = useSessionSide();
	const popup = usePopup();
	const ready = hold.kind === "ready" ? hold.held : undefined;
	const { snapshot } = useLiveRun(ready, session ?? undefined);
	// The composer's column: the popover's anchor, so it is as wide as the composer.
	const line = useRef<HTMLDivElement>(null);
	if (!session || !ready) return null;

	const state: CyberStateData = ready.data.cyber;
	const gui = ready.data.gui;
	const run = snapshot?.run ?? null;
	const counts = snapshot?.counts;
	const ledger = gui.ledger;
	const verified = ledger.findings.filter((f) => f.status === "verified").length;
	const candidate = ledger.findings.filter((f) => f.status === "candidate").length;
	const latest = snapshot?.recentActivity?.[0];
	const working = run !== null && run.status === "running" && !run.paused && (counts?.running ?? 0) > 0;
	const openControl = () => {
		popup.onOpenChange(false);
		side?.open(CyberControlPane, CYBER_CONTROL_START);
	};
	const openSwarm = () => {
		popup.onOpenChange(false);
		side?.open(CyberSwarmPane, CYBER_SWARM_START);
	};
	const swarmWords = run
		? run.status === "running" && counts
			? `${counts.running} 运行 · ${counts.done} 完成`
			: runStatusText(run)
		: "空闲";

	return (
		<div
			className={styles.bar}
			data-cyber-status-bar
			data-cyber-status-mode={state.mode}
			data-cyber-status-run={run?.status ?? "none"}
			ref={line}
		>
			<Popover.Root popup={popup}>
				<Popover.Trigger
					render={
						<ElanorChip.Root
							className={styles.summary}
							data-cyber-status-chip
							data-cyber-status-state={working ? "running" : "resting"}
							render={
								<button
									type="button"
									aria-label={`Cyber ${modeLabel(state.mode)}，蜂群${swarmWords}，查看状态`}
								/>
							}
							variant="soft"
						/>
					}
				>
					<ElanorChip.Icon>
						<WorkingMark working={working} />
					</ElanorChip.Icon>
					<ElanorChip.Label>
						<span className={styles.title}>Cyber · {modeLabel(state.mode)}</span>
						<span className={styles.count}>蜂群 {swarmWords}</span>
					</ElanorChip.Label>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner
						align="start"
						anchor={line}
						className={styles.trayPlace}
						collisionAvoidance={{ side: "none" }}
						side="top"
					>
						<Popover.Popup className={styles.tray} data-cyber-status-tray>
							<Popover.Title className={styles.trayTitle}>Cyber 状态</Popover.Title>
							<KeyValue.Grid className={styles.facts}>
								<KeyValue.Key>工作区</KeyValue.Key>
								<KeyValue.Value>
									{state.engagementName || "未命名"}
									{state.workspaceDir ? <span className={styles.muted}> · {state.workspaceDir}</span> : null}
								</KeyValue.Value>
								<KeyValue.Key>蜂群</KeyValue.Key>
								<KeyValue.Value>
									{run
										? `${runStatusText(run)} · 第 ${run.roundNo} 轮${
												counts
													? ` · 开 ${counts.open} / 跑 ${counts.running} / 成 ${counts.done} / 阻 ${counts.blocked}`
													: ""
											} · ${
												run.status === "running"
													? `已运行 ${elapsedText(Date.now() - run.createdAt)}`
													: run.completedAt
														? `历时 ${elapsedText(run.completedAt - run.createdAt)}`
														: ""
											}`
										: "空闲：没有运行记录"}
								</KeyValue.Value>
								<KeyValue.Key>证据</KeyValue.Key>
								<KeyValue.Value>
									实证 {verified} · 候选 {candidate}
								</KeyValue.Value>
								<KeyValue.Key>范围</KeyValue.Key>
								<KeyValue.Value>
									{state.inScope.length} in / {state.outOfScope.length} out
								</KeyValue.Value>
								{latest ? (
									<>
										<KeyValue.Key>最近</KeyValue.Key>
										<KeyValue.Value className={latest.isError ? styles.error : undefined}>
											{latest.summary}
										</KeyValue.Value>
									</>
								) : null}
							</KeyValue.Grid>
							<Stack direction="row" gap="xSmall">
								<Button
									density="compact"
									hierarchy="secondary"
									onClick={openControl}
									data-cyber-status-open-settings
								>
									打开 Cyber 设置
								</Button>
								<Button
									density="compact"
									hierarchy="secondary"
									onClick={openSwarm}
									data-cyber-status-open-swarm
								>
									打开 Cyber 蜂群
								</Button>
							</Stack>
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
		</div>
	);
}
