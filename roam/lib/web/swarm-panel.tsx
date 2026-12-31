import { Button } from "@earendil-works/elanor-react";
import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	ActivityRow,
	AssetRow,
	CoverageSummary,
	NodeDetailView,
	RunRow,
	RunSnapshotView,
	StopMode,
	TodoStatus,
	TraceHit,
} from "../graph/types.ts";
import { SWARM_PRESETS } from "../role-presets-web.ts";
import styles from "./cyber-gui.module.css";
import {
	assetIdsToInput,
	buildLineageRows,
	filterIntentNodes,
	intentStateLabel,
	outcomeLabel,
	runStatusLabel,
} from "./graph-web.ts";
import {
	Banner,
	Chip,
	type CyberEditMethods,
	type CyberHubHeld,
	CyberSelect,
	EmptyBox,
	PermissionHint,
	useHubActions,
} from "./shared-ui.tsx";
import { SwarmGraphView } from "./swarm-graph.tsx";
import { SwarmStepsView } from "./swarm-steps.tsx";
import { SwarmTreeView } from "./swarm-tree.tsx";

type SubTab = "graph" | "tree" | "steps" | "intents" | "coverage" | "chain" | "traces" | "export";

type RunControlAction = "pause" | "resume" | "drain" | "stop";
type IntentControlAction = "pause" | "resume" | "stop" | "retry" | "steer";
type GoalControlAction = "met" | "reopen" | "abandon";

interface CoverageAssetsState {
	coverage: CoverageSummary;
	untested: AssetRow[];
	assets: Array<{ asset: AssetRow; tested: boolean; factCount: number; intentCount: number }>;
}

interface DetailState {
	detail: NodeDetailView;
	traceSteps: ActivityRow[];
	traceTotal: number;
}

const INTENT_STATE_COLORS: Record<string, { bg: string; fg: string }> = {
	open: { bg: "rgba(217,119,6,0.14)", fg: "#b45309" },
	running: { bg: "rgba(37,99,235,0.15)", fg: "#1d4ed8" },
	paused: { bg: "rgba(100,116,139,0.18)", fg: "#475569" },
	done: { bg: "rgba(22,163,74,0.15)", fg: "#15803d" },
	blocked: { bg: "rgba(220,38,38,0.14)", fg: "#b91c1c" },
	exhausted: { bg: "rgba(234,88,12,0.15)", fg: "#c2410c" },
	stopped: { bg: "rgba(100,116,139,0.16)", fg: "#475569" },
	deleted: { bg: "rgba(100,116,139,0.14)", fg: "#64748b" },
};

const INTENT_FILTER_OPTIONS = ["all", "open", "running", "paused", "done", "blocked", "exhausted", "stopped"] as const;
const STAT_KEYS = ["open", "running", "paused", "done", "exhausted", "blocked", "stopped"] as const;
const SUB_TABS: ReadonlyArray<{ id: SubTab; label: string }> = [
	{ id: "graph", label: "图谱画板" },
	{ id: "tree", label: "图谱树" },
	{ id: "steps", label: "工作步骤" },
	{ id: "intents", label: "路径与意图" },
	{ id: "coverage", label: "覆盖与资产" },
	{ id: "chain", label: "血缘链与计划" },
	{ id: "traces", label: "过程检索与账本" },
	{ id: "export", label: "导出记录" },
];
const GOAL_STATE_LABELS: Record<string, string> = { open: "待完成", met: "已达成", abandoned: "已放弃" };

function clampInt(raw: string, min: number, max: number, fallback: number): number {
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

type CallOutcome = { ok: true; value: unknown } | { ok: false; error: string; busy?: boolean };

function readCallResult(res: unknown): CallOutcome {
	if (!res || typeof res !== "object") {
		return { ok: false, error: "调用未执行：缺少 Edit 权限或请求未发出" };
	}
	const rec = res as { kind?: unknown; value?: unknown; error?: unknown };
	if (rec.kind === "done") return { ok: true, value: rec.value };
	if (rec.kind === "failed") {
		return { ok: false, error: typeof rec.error === "string" ? rec.error : "操作失败" };
	}
	if (rec.kind === "busy") return { ok: false, error: "上一请求仍在执行中，请稍候再试", busy: true };
	return { ok: false, error: "收到未知响应" };
}

function formatClock(ts: number): string {
	if (!Number.isFinite(ts) || ts <= 0) return "-";
	try {
		return new Date(ts).toLocaleTimeString();
	} catch {
		return String(ts);
	}
}

function IntentStateBadge({ state }: { readonly state: string }) {
	const c = INTENT_STATE_COLORS[state] ?? { bg: "rgba(100,116,139,0.15)", fg: "#475569" };
	return (
		<span className={styles.badge} style={{ background: c.bg, color: c.fg }}>
			{intentStateLabel(state)}
		</span>
	);
}

export function SwarmPanel(props: {
	readonly held: CyberHubHeld;
	readonly presetRequest?: { readonly id: string; readonly nonce: number } | null | undefined;
	readonly session?: string;
}) {
	const { held, presetRequest } = props;
	const session = props.session ?? "";
	const state = held.data.cyber;
	const editMethods = held.can.edit;
	const readMethods = editMethods ?? (held.can as unknown as { read?: CyberEditMethods }).read;
	const { runEdit, canEdit, action } = useHubActions(held);
	const queryAction = useAction(held);
	const pollAction = useAction(held);
	const runRead = queryAction.overlap;
	const runPoll = pollAction.overlap;

	const [runs, setRuns] = useState<RunRow[]>([]);
	const [selectedRunId, setSelectedRunId] = useState("");
	const selectedRunRef = useRef(selectedRunId);
	selectedRunRef.current = selectedRunId;
	const [snapshot, setSnapshot] = useState<RunSnapshotView | null>(null);
	const [coverageData, setCoverageData] = useState<CoverageAssetsState | null>(null);

	const [goal, setGoal] = useState("");
	const [mode, setMode] = useState<"pentest" | "reverse">(state.mode === "reverse" ? "reverse" : "pentest");
	const [stopMode, setStopMode] = useState<StopMode>("exhaust_frontier");
	const [maxWorkers, setMaxWorkers] = useState("3");
	const [maxTurns, setMaxTurns] = useState("40");
	const [intentTimeoutSeconds, setIntentTimeoutSeconds] = useState("180");
	const [maxRetries, setMaxRetries] = useState("2");
	const [heartbeatSeconds, setHeartbeatSeconds] = useState("120");
	const [seedText, setSeedText] = useState("");

	const [subTab, setSubTab] = useState<SubTab>("graph");
	const [steps, setSteps] = useState<ActivityRow[]>([]);
	const [stepsTotal, setStepsTotal] = useState(0);
	const [intentFilter, setIntentFilter] = useState<string>("all");
	const [intentQuery, setIntentQuery] = useState("");
	const [manualSummary, setManualSummary] = useState("");
	const [manualPriority, setManualPriority] = useState("5");
	const [manualAssets, setManualAssets] = useState("");
	const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});
	const [detailState, setDetailState] = useState<DetailState | null>(null);
	const [hintText, setHintText] = useState("");
	const [traceQuery, setTraceQuery] = useState("");
	const [traceHits, setTraceHits] = useState<TraceHit[] | null>(null);
	const [exportMd, setExportMd] = useState("");
	const [queryBusy, setQueryBusy] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [localError, setLocalError] = useState<string | null>(null);

	const aliveRef = useRef(true);
	const pollInFlightRef = useRef(false);
	const loadedSessionRef = useRef<string | null>(null);
	// Auto-pick a run until the user explicitly chooses "新建/未选择任务" in the run picker.
	const autoSelectRef = useRef(true);

	const presetId = presetRequest?.id;
	const presetNonce = presetRequest?.nonce;

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (presetNonce === undefined || !presetId) return;
		const preset = SWARM_PRESETS.find((p) => p.id === presetId);
		if (!preset) return;
		setGoal(preset.goal);
		setMode(preset.mode);
	}, [presetId, presetNonce]);

	const refreshRuns = useCallback(async (): Promise<void> => {
		if (!readMethods) return;
		const res = await runRead((ctx) =>
			readMethods.graphListRuns(session ? { session, limit: 30 } : { limit: 30 }, ctx),
		);
		if (!aliveRef.current) return;
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			if (!parsed.busy) setLocalError(parsed.error);
			return;
		}
		const list = Array.isArray(parsed.value) ? (parsed.value as RunRow[]) : [];
		setRuns(list);
		// Prefer a running run; otherwise show the most recently updated one so its steps stay visible after it ends.
		const newestRunning = [...list]
			.filter((r) => r.status === "running")
			.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
		const newestAny = [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
		const auto = newestRunning ?? newestAny;
		if (auto) {
			setSelectedRunId((prev) => (prev ? prev : autoSelectRef.current ? auto.id : ""));
		}
	}, [readMethods, runRead, session]);

	const refreshSnapshot = useCallback(
		async (runId: string): Promise<void> => {
			if (!readMethods || !runId) return;
			const res = await runRead((ctx) =>
				readMethods.graphRunSnapshot({ runId, nodeLimit: 1000, activityLimit: 30 }, ctx),
			);
			if (!aliveRef.current || selectedRunRef.current !== runId) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				if (!parsed.busy) setLocalError(parsed.error);
				return;
			}
			if (parsed.value && typeof parsed.value === "object") {
				setSnapshot(parsed.value as RunSnapshotView);
			}
		},
		[readMethods, runRead],
	);

	const refreshSteps = useCallback(
		async (runId: string): Promise<void> => {
			if (!readMethods || !runId) return;
			const res = await runRead((ctx) => readMethods.graphGetTrace({ runId, limit: 400, tail: true }, ctx));
			if (!aliveRef.current || selectedRunRef.current !== runId) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				if (!parsed.busy) setLocalError(parsed.error);
				return;
			}
			const val = parsed.value as { steps?: ActivityRow[]; total?: number } | null;
			const list = Array.isArray(val?.steps) ? val.steps : [];
			setSteps(list);
			setStepsTotal(typeof val?.total === "number" ? val.total : list.length);
		},
		[readMethods, runRead],
	);

	const loadCoverage = useCallback(
		async (runId: string): Promise<void> => {
			if (!readMethods || !runId) return;
			const res = await runRead((ctx) => readMethods.graphCoverageAssets({ runId, limit: 500 }, ctx));
			if (!aliveRef.current || selectedRunRef.current !== runId) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				if (!parsed.busy) setLocalError(parsed.error);
				return;
			}
			if (parsed.value && typeof parsed.value === "object") {
				setCoverageData(parsed.value as CoverageAssetsState);
			}
		},
		[readMethods, runRead],
	);

	useEffect(() => {
		if (loadedSessionRef.current === session) return;
		loadedSessionRef.current = session;
		void refreshRuns();
	}, [refreshRuns, session]);

	useEffect(() => {
		if (!selectedRunId || !readMethods || typeof document === "undefined") return;
		let cancelled = false;
		const tick = async () => {
			if (pollInFlightRef.current || cancelled || !aliveRef.current) return;
			pollInFlightRef.current = true;
			try {
				const res = await runPoll((ctx) =>
					readMethods.graphRunSnapshot({ runId: selectedRunId, nodeLimit: 1000, activityLimit: 30 }, ctx),
				);
				if (cancelled || !aliveRef.current) return;
				const parsed = readCallResult(res);
				if (parsed.ok && parsed.value && typeof parsed.value === "object") {
					setSnapshot(parsed.value as RunSnapshotView);
				}
				const stepsRes = await runPoll((ctx) =>
					readMethods.graphGetTrace({ runId: selectedRunId, limit: 400, tail: true }, ctx),
				);
				if (cancelled || !aliveRef.current) return;
				const stepsParsed = readCallResult(stepsRes);
				if (stepsParsed.ok && stepsParsed.value && typeof stepsParsed.value === "object") {
					const val = stepsParsed.value as { steps?: ActivityRow[]; total?: number };
					const list = Array.isArray(val.steps) ? val.steps : [];
					setSteps(list);
					setStepsTotal(typeof val.total === "number" ? val.total : list.length);
				}
			} finally {
				pollInFlightRef.current = false;
			}
		};
		void tick();
		const timer = setInterval(() => {
			void tick();
		}, 2000);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [selectedRunId, readMethods, runPoll]);

	useEffect(() => {
		if (subTab === "coverage" && selectedRunId) {
			void loadCoverage(selectedRunId);
		}
	}, [subTab, selectedRunId, loadCoverage]);

	const refreshAll = async (runId: string, includeCoverage: boolean) => {
		await refreshRuns();
		if (runId) await refreshSnapshot(runId);
		if (runId) await refreshSteps(runId);
		if (runId && includeCoverage) await loadCoverage(runId);
	};

	const afterMutation = async (runId: string, message: string) => {
		if (!aliveRef.current) return;
		setLocalError(null);
		setNotice(message);
		await refreshAll(runId, subTab === "coverage");
	};

	const startRun = async () => {
		if (!goal.trim()) {
			setLocalError("请先填写任务目标（goal）。");
			return;
		}
		const seeds = seedText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.slice(0, 30)
			.map((summary) => ({ summary }));
		const args = {
			...(session ? { session } : {}),
			goal: goal.trim(),
			mode,
			stopMode,
			maxWorkers: clampInt(maxWorkers, 1, 16, 3),
			maxTurns: clampInt(maxTurns, 0, 500, 40),
			intentTimeoutSeconds: clampInt(intentTimeoutSeconds, 15, 3600, 180),
			maxRetries: clampInt(maxRetries, 0, 10, 2),
			heartbeatSeconds: clampInt(heartbeatSeconds, 10, 3600, 120),
			...(seeds.length > 0 ? { seedIntents: seeds } : {}),
		};
		const res = await runEdit((m, ctx) => m.graphStartRun(args, ctx));
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		const val = parsed.value as { runId?: unknown } | null;
		const newRunId = val && typeof val.runId === "string" ? val.runId : "";
		if (newRunId) {
			autoSelectRef.current = true;
			setSelectedRunId(newRunId);
			setSnapshot(null);
			setSteps([]);
			setStepsTotal(0);
			setDetailState(null);
			setExportMd("");
		}
		await afterMutation(newRunId || selectedRunId, newRunId ? `已启动蜂群任务（${newRunId}）` : "已提交启动请求");
	};

	const controlRun = async (act: RunControlAction) => {
		if (!selectedRunId) return;
		const res = await runEdit((m, ctx) => m.graphRunControl({ runId: selectedRunId, action: act }, ctx));
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		const labels: Record<RunControlAction, string> = {
			pause: "已发送暂停指令",
			resume: "已发送继续指令",
			drain: "已发送排空停止指令（运行中意图完成后停止）",
			stop: "已发送立即终止指令",
		};
		await afterMutation(selectedRunId, labels[act]);
	};

	const controlIntent = async (
		intentId: string,
		act: IntentControlAction,
		extra?: { message?: string; freshConversation?: boolean },
	): Promise<boolean> => {
		if (!selectedRunId) return false;
		const res = await runEdit((m, ctx) =>
			m.graphIntentControl(
				{
					runId: selectedRunId,
					intentId,
					action: act,
					...(extra?.message ? { message: extra.message } : {}),
					...(extra?.freshConversation !== undefined ? { freshConversation: extra.freshConversation } : {}),
				},
				ctx,
			),
		);
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return false;
		}
		await afterMutation(selectedRunId, `意图操作已执行（${act}）`);
		return true;
	};

	const submitManualIntent = async () => {
		if (!selectedRunId || !manualSummary.trim()) {
			setLocalError("请先选择任务并填写直投意图内容。");
			return;
		}
		const assetIds = assetIdsToInput(manualAssets);
		const summary = manualSummary.trim();
		const priority = clampInt(manualPriority, 0, 10, 5);
		const res = await runEdit((m, ctx) =>
			m.graphAddIntent(
				{ runId: selectedRunId, summary, priority, ...(assetIds.length > 0 ? { assetIds } : {}) },
				ctx,
			),
		);
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		setManualSummary("");
		setManualAssets("");
		await afterMutation(selectedRunId, "已直投新方向到 frontier");
	};

	const submitHint = async () => {
		if (!selectedRunId || !hintText.trim()) return;
		const text = hintText.trim();
		const res = await runEdit((m, ctx) => m.graphAddHint({ runId: selectedRunId, text }, ctx));
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		setHintText("");
		await afterMutation(selectedRunId, "已发送人工提示给 Planner");
	};

	const controlGoal = async (goalId: string, act: GoalControlAction) => {
		if (!selectedRunId) return;
		const res = await runEdit((m, ctx) => m.graphGoalControl({ runId: selectedRunId, goalId, action: act }, ctx));
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		await afterMutation(selectedRunId, "目标状态已更新");
	};

	const changeTodoStatus = async (id: string, status: TodoStatus) => {
		if (!selectedRunId) return;
		const res = await runEdit((m, ctx) => m.graphTodoControl({ runId: selectedRunId, id, status }, ctx));
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			setLocalError(parsed.error);
			return;
		}
		await afterMutation(selectedRunId, "Todo 状态已更新");
	};

	const openIntentDetail = async (nodeId: string) => {
		if (!readMethods || !selectedRunId || !nodeId) return;
		const requestedRun = selectedRunId;
		setQueryBusy(true);
		setLocalError(null);
		try {
			const res = await runRead(async (ctx) => {
				const detailRaw = await readMethods.graphNodeDetail({ runId: requestedRun, nodeId }, ctx);
				const traceRaw = await readMethods.graphGetTrace({ runId: requestedRun, node: nodeId, limit: 200 }, ctx);
				return { detailRaw, traceRaw };
			});
			if (!aliveRef.current || selectedRunRef.current !== requestedRun) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				setLocalError(parsed.error);
				return;
			}
			const pair = parsed.value as { detailRaw: unknown; traceRaw: unknown };
			const detail = pair.detailRaw as NodeDetailView;
			const trace = pair.traceRaw as { steps?: ActivityRow[]; total?: number } | null;
			const traceSteps = trace && Array.isArray(trace.steps) ? trace.steps : (detail?.activity ?? []);
			const traceTotal = typeof trace?.total === "number" ? trace.total : traceSteps.length;
			setDetailState({ detail, traceSteps, traceTotal });
		} finally {
			if (aliveRef.current) setQueryBusy(false);
		}
	};

	const searchTraces = async () => {
		if (!readMethods || !selectedRunId) return;
		const requestedRun = selectedRunId;
		setQueryBusy(true);
		setLocalError(null);
		try {
			const res = await runRead((ctx) =>
				readMethods.graphTraceSearch({ runId: selectedRunId, query: traceQuery.trim(), limit: 50 }, ctx),
			);
			if (!aliveRef.current || selectedRunRef.current !== requestedRun) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				setLocalError(parsed.error);
				return;
			}
			setTraceHits(Array.isArray(parsed.value) ? (parsed.value as TraceHit[]) : []);
		} finally {
			if (aliveRef.current) setQueryBusy(false);
		}
	};

	const generateExport = async () => {
		if (!readMethods || !selectedRunId) return;
		const requestedRun = selectedRunId;
		setQueryBusy(true);
		setLocalError(null);
		try {
			const res = await runRead((ctx) => readMethods.graphExportMarkdown({ runId: selectedRunId }, ctx));
			if (!aliveRef.current || selectedRunRef.current !== requestedRun) return;
			const parsed = readCallResult(res);
			if (!parsed.ok) {
				setLocalError(parsed.error);
				return;
			}
			const val = parsed.value as unknown;
			let md = "";
			if (typeof val === "string") {
				md = val;
			} else if (val && typeof val === "object" && typeof (val as { markdown?: unknown }).markdown === "string") {
				md = (val as { markdown: string }).markdown;
			} else {
				md = JSON.stringify(val ?? {}, null, 2);
			}
			setExportMd(md);
		} finally {
			if (aliveRef.current) setQueryBusy(false);
		}
	};

	const downloadExport = () => {
		if (!exportMd) return;
		try {
			if (typeof document === "undefined" || typeof URL === "undefined") return;
			if (typeof URL.createObjectURL !== "function") return;
			const blob = new Blob([exportMd], { type: "text/markdown;charset=utf-8" });
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = `${selectedRunId || "swarm-run"}-report.md`;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			URL.revokeObjectURL(url);
		} catch {
			// Non-browser page test environments may not implement object URLs.
		}
	};

	const copyExport = async () => {
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard) return;
			await navigator.clipboard.writeText(exportMd);
			setNotice("报告 Markdown 已复制到剪贴板");
		} catch {
			setNotice("当前环境不支持自动复制，请手动全选复制文本框内容");
		}
	};

	const currentRun =
		snapshot?.run && snapshot.run.id === selectedRunId
			? snapshot.run
			: (runs.find((r) => r.id === selectedRunId) ?? null);

	const intentNodes = useMemo(() => snapshot?.nodes.filter((n) => n.kind === "intent") ?? [], [snapshot?.nodes]);
	const filteredIntents = useMemo(
		() => filterIntentNodes(snapshot?.nodes ?? [], { state: intentFilter, query: intentQuery }),
		[snapshot?.nodes, intentFilter, intentQuery],
	);
	const lineageRows = useMemo(
		() => buildLineageRows(snapshot?.nodes ?? [], snapshot?.edges ?? []),
		[snapshot?.nodes, snapshot?.edges],
	);

	const activeCoverage = coverageData?.coverage ?? snapshot?.coverage ?? null;
	const detailNode = detailState?.detail.node ?? null;

	return (
		<div className={styles.col}>
			<Banner kind="info">
				多 Agent 协同由服务端引擎统一驱动：Planner 只产新方向，Worker 一次领一条意图执行并落全量结果与
				trace；图谱存数据库，重启不丢。
			</Banner>
			<PermissionHint canEdit={canEdit} />
			{!session ? <Banner kind="info">启动时将自动使用当前 Cyber 工作区所属会话作为执行会话。</Banner> : null}
			{localError || action.error || queryAction.error || pollAction.error ? (
				<Banner kind="error" onClose={() => setLocalError(null)}>
					{localError ?? action.error ?? queryAction.error ?? pollAction.error}
				</Banner>
			) : null}
			{notice ? (
				<Banner kind="ok" onClose={() => setNotice(null)}>
					{notice}
				</Banner>
			) : null}

			{!canEdit ? (
				<Banner kind="info" data-cyber="graph-viewer-hint">
					当前为只读（Viewer）权限：可查看路径、覆盖度、血缘、过程 trace 与导出报告；启动、暂停、重跑等控制操作需要
					Edit 权限。
				</Banner>
			) : null}
			<div className={styles.card} data-cyber="graph-swarm-controls">
				<div className={styles.cardHeader}>
					<h3 className={styles.sectionTitle}>ARTEX 双图蜂群运行控制</h3>
					<span className={styles.mutedSmall}>{canEdit ? "已连接服务端图谱引擎" : "只读权限"}</span>
				</div>

				<div className={styles.row}>
					<CyberSelect
						style={{ flex: 1, minWidth: 260 }}
						ariaLabel="选择蜂群运行"
						dataAttrs={{ "data-cyber": "graph-run-select" }}
						value={selectedRunId}
						onChange={(nextValue) => {
							autoSelectRef.current = nextValue !== "";
							setSelectedRunId(nextValue);
							setSnapshot(null);
							setSteps([]);
							setStepsTotal(0);
							setDetailState(null);
							setCoverageData(null);
							setTraceHits(null);
							setExportMd("");
						}}
						options={[
							{ value: "", label: "新建/未选择任务" },
							...runs.map((r) => ({
								value: r.id,
								label: `[${r.status}] ${r.goal.slice(0, 40)} (#${r.roundNo}/${r.id.slice(-6)})`,
							})),
						]}
					/>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit || queryBusy}
						data-cyber="graph-runs-refresh"
						onClick={() => void refreshRuns()}
					>
						刷新列表
					</Button>
				</div>

				<label className={styles.label}>
					<span>任务目标（goal）</span>
					<textarea
						className={styles.textarea}
						rows={3}
						placeholder="描述授权目标与期望达成的结果，例如：对 example.com 做完整攻击面枚举并验证高危漏洞"
						data-cyber="graph-goal-input"
						value={goal}
						onChange={(e) => setGoal(e.target.value)}
					/>
				</label>

				<div className={styles.gridNarrow}>
					<div className={styles.label}>
						<span>模式</span>
						<CyberSelect
							dataAttrs={{ "data-cyber": "graph-mode-select" }}
							value={mode}
							onChange={(v) => setMode(v === "reverse" ? "reverse" : "pentest")}
							options={[
								{ value: "pentest", label: "pentest（渗透）" },
								{ value: "reverse", label: "reverse（逆向）" },
							]}
						/>
					</div>
					<div className={styles.label}>
						<span>停止模式</span>
						<CyberSelect
							dataAttrs={{ "data-cyber": "graph-stopmode-select" }}
							value={stopMode}
							onChange={(v) => setStopMode(v === "goal_met" ? "goal_met" : "exhaust_frontier")}
							options={[
								{ value: "exhaust_frontier", label: "穷尽路径（exhaust_frontier）" },
								{ value: "goal_met", label: "目标达成（goal_met）" },
							]}
						/>
					</div>
					<label className={styles.label}>
						<span>并发 Worker 数（1-16）</span>
						<input
							type="number"
							min={1}
							max={16}
							className={styles.input}
							data-cyber="graph-workers-input"
							value={maxWorkers}
							onChange={(e) => setMaxWorkers(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>单意图最大轮数（0=不限）</span>
						<input
							type="number"
							min={0}
							max={500}
							className={styles.input}
							data-cyber="graph-maxturns-input"
							value={maxTurns}
							onChange={(e) => setMaxTurns(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>意图超时秒数</span>
						<input
							type="number"
							min={15}
							max={3600}
							className={styles.input}
							data-cyber="graph-timeout-input"
							value={intentTimeoutSeconds}
							onChange={(e) => setIntentTimeoutSeconds(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>最大重试次数</span>
						<input
							type="number"
							min={0}
							max={10}
							className={styles.input}
							data-cyber="graph-retry-input"
							value={maxRetries}
							onChange={(e) => setMaxRetries(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>心跳秒数</span>
						<input
							type="number"
							min={10}
							max={3600}
							className={styles.input}
							data-cyber="graph-heartbeat-input"
							value={heartbeatSeconds}
							onChange={(e) => setHeartbeatSeconds(e.target.value)}
						/>
					</label>
				</div>

				<details className={styles.details}>
					<summary className={styles.summary}>种子意图（可选，每行一条）</summary>
					<textarea
						className={styles.textarea}
						rows={4}
						style={{ marginTop: 8 }}
						placeholder={"例如：\n先枚举子域名与存活 Web 服务\n重点检查登录与文件上传接口"}
						data-cyber="graph-seed-input"
						value={seedText}
						onChange={(e) => setSeedText(e.target.value)}
					/>
				</details>

				<div className={styles.row}>
					<Button
						density="compact"
						hierarchy="primary"
						disabled={!canEdit || !goal.trim() || action.pending}
						pending={action.pending}
						data-cyber="graph-start-btn"
						onClick={() => void startRun()}
					>
						启动蜂群
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit || !selectedRunId || action.pending}
						data-cyber="graph-pause-btn"
						onClick={() => void controlRun("pause")}
					>
						暂停
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit || !selectedRunId || action.pending}
						data-cyber="graph-resume-btn"
						onClick={() => void controlRun("resume")}
					>
						继续
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit || !selectedRunId || action.pending}
						data-cyber="graph-drain-btn"
						onClick={() => void controlRun("drain")}
					>
						排空停止
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						semantic="negative"
						disabled={!canEdit || !selectedRunId || action.pending}
						data-cyber="graph-stop-btn"
						onClick={() => void controlRun("stop")}
					>
						立即终止
					</Button>
					<Button
						density="compact"
						hierarchy="tertiary"
						data-cyber="graph-refresh-btn"
						onClick={() => {
							void refreshAll(selectedRunId, subTab === "coverage");
						}}
					>
						刷新
					</Button>
				</div>
			</div>

			{snapshot?.run && currentRun ? (
				<div className={styles.card}>
					<div className={styles.row}>
						<span className={styles.sectionTitle}>运行概览</span>
						<Chip>状态：{runStatusLabel(snapshot.run.status)}</Chip>
						<Chip>第 {snapshot.run.roundNo} 轮</Chip>
						{snapshot.run.draining ? <Chip>排空中（draining）</Chip> : null}
						{snapshot.run.paused ? <Chip>已暂停调度</Chip> : null}
						<Chip>{`覆盖度 ${snapshot.coverage.percent}%（${snapshot.coverage.testedAssets}/${snapshot.coverage.totalScopedAssets}）`}</Chip>
						<Chip>事实 {snapshot.counts.facts}</Chip>
						<Chip>漏洞 {snapshot.counts.findings}</Chip>
						<Chip>活跃提示 {snapshot.counts.hintsActive}</Chip>
					</div>
					<div className={styles.row}>
						{STAT_KEYS.map((key) => (
							<button
								key={key}
								type="button"
								className={styles.chip}
								style={{ cursor: "pointer", border: "1px solid rgba(128,128,128,0.25)" }}
								data-cyber={`graph-stat-${key}`}
								onClick={() => {
									setSubTab("intents");
									setIntentFilter(key);
								}}
							>
								{intentStateLabel(key)} {snapshot.counts[key] ?? 0}
							</button>
						))}
					</div>
				</div>
			) : null}

			<div className={styles.tabBar}>
				{SUB_TABS.map((tab) => (
					<button
						key={tab.id}
						type="button"
						className={`${styles.tabButton} ${subTab === tab.id ? styles.tabButtonActive : ""}`}
						data-cyber={`graph-subtab-${tab.id}`}
						onClick={() => setSubTab(tab.id)}
					>
						{tab.label}
					</button>
				))}
			</div>

			{/* The graph canvas tab expands node details in its own side card; other tabs keep the shared detail panel. */}
			{detailState && subTab !== "graph" ? (
				<div className={styles.card} data-cyber="graph-intent-detail-panel">
					<div className={styles.cardHeader}>
						<div>
							<h4 className={styles.cardTitle}>
								{detailNode
									? `节点详情 #${detailNode.num}（${detailNode.kind} · ${intentStateLabel(detailNode.state)}）`
									: "节点详情（节点不存在或已删除）"}
							</h4>
							{detailNode ? <p className={styles.subtle}>{detailNode.summary}</p> : null}
						</div>
						<button
							type="button"
							className={styles.modeButton}
							data-cyber="graph-detail-close"
							onClick={() => setDetailState(null)}
						>
							关闭 ✕
						</button>
					</div>

					{detailNode ? (
						<div className={styles.row}>
							<Chip>owner：{detailNode.owner || "未分配"}</Chip>
							<Chip>尝试 {detailNode.attempts} 次</Chip>
							<Chip>优先级 P{detailNode.priority}</Chip>
							{detailNode.conversation ? <Chip>会话 {detailNode.conversation}</Chip> : null}
							{detailNode.assetIds.length > 0 ? <Chip>锚定资产：{detailNode.assetIds.join("、")}</Chip> : null}
						</div>
					) : null}

					{detailNode?.outcome ? (
						<div className={styles.listItem} style={{ display: "block" }}>
							<div>
								结果 [{outcomeLabel(detailNode.outcome.status)}]：{detailNode.outcome.summary}
							</div>
							<div className={styles.mutedSmall}>
								写回：事实 {detailNode.outcome.wrote.facts} / 漏洞 {detailNode.outcome.wrote.findings} / 资产{" "}
								{detailNode.outcome.wrote.assets}
								{detailNode.outcome.reason ? ` · 原因：${detailNode.outcome.reason}` : ""}
							</div>
						</div>
					) : null}

					<div className={styles.grid}>
						<div className={styles.card}>
							<p className={styles.sectionTitle}>父来源（{detailState.detail.parents.length}）</p>
							<div className={styles.listBox}>
								{detailState.detail.parents.map((p) => (
									<div key={p.id} className={styles.listItem}>
										<span className={styles.listItemValue}>
											#{p.num} [{p.kind}] {p.summary}
										</span>
									</div>
								))}
								{detailState.detail.parents.length === 0 ? <p className={styles.mutedSmall}>无父节点</p> : null}
							</div>
						</div>
						<div className={styles.card}>
							<p className={styles.sectionTitle}>下游产出（{detailState.detail.children.length}）</p>
							<div className={styles.listBox}>
								{detailState.detail.children.map((c) => (
									<div key={c.id} className={styles.listItem}>
										<span className={styles.listItemValue}>
											#{c.num} [{c.kind}] {c.summary}
										</span>
									</div>
								))}
								{detailState.detail.children.length === 0 ? (
									<p className={styles.mutedSmall}>暂无产出</p>
								) : null}
							</div>
						</div>
					</div>

					{detailState.detail.assets.length > 0 ? (
						<div className={styles.row}>
							<span className={styles.mutedSmall}>关联资产：</span>
							{detailState.detail.assets.map((asset) => (
								<span key={asset.id} className={styles.monoChip}>
									#{asset.num} {asset.label}
								</span>
							))}
						</div>
					) : null}

					<p className={styles.sectionTitle}>
						Trace 过程步骤（显示 {detailState.traceSteps.length} / 共 {detailState.traceTotal} 步）
					</p>
					<div className={styles.scrollList}>
						{detailState.traceSteps.map((step) => (
							<div key={step.id} className={styles.card} style={{ padding: 8 }}>
								<div className={styles.row}>
									<span className={styles.monoChip}>seq {step.seq}</span>
									<span className={styles.mutedSmall}>worker：{step.worker || "-"}</span>
									<span className={styles.mutedSmall}>tool：{step.tool || "-"}</span>
									<span className={styles.mutedSmall}>{step.kind}</span>
									{step.isError ? (
										<span
											className={styles.badge}
											style={{ background: "rgba(220,38,38,0.15)", color: "#b91c1c" }}
										>
											isError 错误
										</span>
									) : null}
								</div>
								<p className={styles.subtle}>{step.summary}</p>
								<pre className={styles.pre}>{(step.detail ?? "").slice(0, 2000)}</pre>
								{step.detailRef ? <p className={styles.mutedSmall}>detailRef：{step.detailRef}</p> : null}
							</div>
						))}
						{detailState.traceSteps.length === 0 ? (
							<p className={styles.mutedSmall}>该意图暂无 trace 步骤</p>
						) : null}
					</div>
				</div>
			) : null}

			{subTab === "graph" ? (
				<SwarmGraphView
					nodes={snapshot?.nodes ?? []}
					edges={snapshot?.edges ?? []}
					detail={detailState}
					onSelectNode={(nodeId) => {
						void openIntentDetail(nodeId);
					}}
					onCloseDetail={() => setDetailState(null)}
				/>
			) : null}

			{subTab === "tree" ? (
				<SwarmTreeView
					nodes={snapshot?.nodes ?? []}
					edges={snapshot?.edges ?? []}
					{...(detailNode ? { selectedNodeId: detailNode.id } : {})}
					onSelectNode={(nodeId) => {
						void openIntentDetail(nodeId);
					}}
				/>
			) : null}

			{subTab === "steps" ? (
				<SwarmStepsView key={selectedRunId} steps={steps} total={stepsTotal} nodes={snapshot?.nodes ?? []} />
			) : null}

			{subTab === "intents" ? (
				<>
					<div className={styles.card}>
						<div className={styles.rowBetween}>
							<div className={styles.row}>
								{INTENT_FILTER_OPTIONS.map((s) => (
									<button
										key={s}
										type="button"
										className={`${styles.modeButton} ${intentFilter === s ? styles.modeButtonActive : ""}`}
										data-cyber={`graph-filter-${s}`}
										onClick={() => setIntentFilter(s)}
									>
										{s === "all" ? "全部" : intentStateLabel(s)}
									</button>
								))}
							</div>
							<span className={styles.mutedSmall}>
								显示 {filteredIntents.length} / 共 {intentNodes.length} 条
							</span>
						</div>
						<input
							className={styles.input}
							placeholder="按摘要、ID、owner 或结果摘要搜索意图…"
							aria-label="筛选意图关键词"
							data-cyber="graph-intent-filter-input"
							value={intentQuery}
							onChange={(e) => setIntentQuery(e.target.value)}
						/>
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>手动直投意图</p>
						<div className={styles.row}>
							<input
								className={styles.input}
								style={{ flex: 2, minWidth: 220 }}
								placeholder="新方向摘要（例如：验证 /api/upload 是否存在未授权上传）"
								aria-label="直投意图摘要"
								data-cyber="graph-manual-intent-input"
								value={manualSummary}
								onChange={(e) => setManualSummary(e.target.value)}
							/>
							<label className={styles.label} style={{ width: 110 }}>
								<span>优先级（0-10）</span>
								<input
									type="number"
									min={0}
									max={10}
									className={styles.input}
									data-cyber="graph-manual-priority-input"
									value={manualPriority}
									onChange={(e) => setManualPriority(e.target.value)}
								/>
							</label>
							<input
								className={styles.input}
								style={{ flex: 1, minWidth: 160 }}
								placeholder="锚定资产 id（可选，逗号分隔）"
								aria-label="锚定资产 ID"
								data-cyber="graph-manual-assets-input"
								value={manualAssets}
								onChange={(e) => setManualAssets(e.target.value)}
							/>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !selectedRunId || !manualSummary.trim() || action.pending}
								data-cyber="graph-manual-intent-btn"
								onClick={() => void submitManualIntent()}
							>
								直投方向
							</Button>
						</div>
						<p className={styles.mutedSmall}>
							直投新方向立即进入 frontier 给空闲 Worker 领取；任务处于完成态时直投会自动拉回运行
						</p>
					</div>

					{!selectedRunId ? (
						<EmptyBox text="请选择一个运行中的任务，或在上方启动新蜂群任务后查看意图列表。" />
					) : (
						<div className={styles.col}>
							{filteredIntents.map((node) => {
								const draft = steerDrafts[node.id] ?? "";
								const outcome = node.outcome;
								const canPause = node.state === "open" || node.state === "running";
								const canStop = node.state === "open" || node.state === "running" || node.state === "paused";
								return (
									<div
										key={node.id}
										className={styles.card}
										data-cyber="graph-intent-row"
										data-intent-num={node.num}
										data-node-id={node.id}
									>
										<div className={styles.row}>
											<span className={styles.monoChip}>#{node.num}</span>
											<IntentStateBadge state={node.state} />
											<Chip>P{node.priority}</Chip>
											<Chip>owner：{node.owner || "未分配"}</Chip>
											<Chip>尝试 {node.attempts} 次</Chip>
											{node.steers > 0 ? <Chip>已纠偏 {node.steers} 次</Chip> : null}
										</div>
										<p className={styles.cardTitle}>{node.summary}</p>

										{node.assetIds.length > 0 ? (
											<div className={styles.row}>
												<span className={styles.mutedSmall}>锚定资产：</span>
												{node.assetIds.map((assetId) => (
													<span key={assetId} className={styles.monoChip}>
														{assetId}
													</span>
												))}
											</div>
										) : null}

										{outcome ? (
											<div
												style={{
													background: "rgba(128,128,128,0.08)",
													borderRadius: 8,
													padding: "7px 10px",
													display: "flex",
													flexDirection: "column",
													gap: 4,
												}}
											>
												<span>
													结果 [{outcomeLabel(outcome.status)}]：{outcome.summary}
												</span>
												<span className={styles.mutedSmall}>
													写回：事实 {outcome.wrote.facts} / 漏洞 {outcome.wrote.findings} / 资产{" "}
													{outcome.wrote.assets}
													{outcome.traceStartSeq !== undefined || outcome.traceEndSeq !== undefined
														? ` · trace 范围 ${outcome.traceStartSeq ?? "-"}~${outcome.traceEndSeq ?? "-"}`
														: ""}
												</span>
												{outcome.reason ? (
													<span className={styles.mutedSmall}>原因：{outcome.reason}</span>
												) : null}
												{outcome.evidencePaths.length > 0 ? (
													<span className={styles.mutedSmall}>
														证据路径：{outcome.evidencePaths.join("、")}
													</span>
												) : null}
											</div>
										) : null}
										{!outcome && node.outcomeNote ? (
											<p className={styles.mutedSmall}>
												阶段备注 [{outcomeLabel(node.outcomeNote.status)}]：{node.outcomeNote.reason}
											</p>
										) : null}

										<div className={styles.row}>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!canEdit || !canPause || action.pending}
												data-cyber="graph-intent-pause"
												data-intent-num={node.num}
												onClick={() => void controlIntent(node.id, "pause")}
											>
												暂停
											</Button>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!canEdit || node.state !== "paused" || action.pending}
												data-cyber="graph-intent-resume"
												data-intent-num={node.num}
												onClick={() => void controlIntent(node.id, "resume")}
											>
												继续
											</Button>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!canEdit || node.state === "running" || action.pending}
												data-cyber="graph-intent-retry"
												data-intent-num={node.num}
												onClick={() => void controlIntent(node.id, "retry", { freshConversation: false })}
											>
												续跑重跑
											</Button>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!canEdit || node.state === "running" || action.pending}
												data-cyber="graph-intent-retry-fresh"
												data-intent-num={node.num}
												onClick={() => void controlIntent(node.id, "retry", { freshConversation: true })}
											>
												全新会话重跑
											</Button>
											<Button
												density="compact"
												hierarchy="secondary"
												semantic="negative"
												disabled={!canEdit || !canStop || action.pending}
												data-cyber="graph-intent-stop"
												data-intent-num={node.num}
												onClick={() => void controlIntent(node.id, "stop")}
											>
												终止
											</Button>
											<Button
												density="compact"
												hierarchy="tertiary"
												data-cyber="graph-intent-detail"
												data-intent-num={node.num}
												onClick={() => void openIntentDetail(node.id)}
											>
												详情与 Trace
											</Button>
										</div>

										<div className={styles.row}>
											<input
												className={styles.input}
												style={{ flex: 1, minWidth: 200 }}
												placeholder="输入纠偏指令（ steer 给正在执行该意图的 Worker ）"
												aria-label={`纠偏指令 #${node.num}`}
												data-cyber="graph-intent-steer-input"
												data-intent-num={node.num}
												value={draft}
												onChange={(e) => setSteerDrafts((prev) => ({ ...prev, [node.id]: e.target.value }))}
											/>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!canEdit || !draft.trim() || action.pending}
												data-cyber="graph-intent-steer-btn"
												data-intent-num={node.num}
												onClick={() => {
													void controlIntent(node.id, "steer", { message: draft.trim() }).then((ok) => {
														if (ok) {
															setSteerDrafts((prev) => ({ ...prev, [node.id]: "" }));
															setNotice(`已向意图 #${node.num} 发送纠偏`);
														}
													});
												}}
											>
												发送纠偏
											</Button>
										</div>
									</div>
								);
							})}
							{filteredIntents.length === 0 ? <EmptyBox text="当前过滤条件下没有匹配的意图。" /> : null}
						</div>
					)}
				</>
			) : null}

			{subTab === "coverage" ? (
				<div className={styles.col}>
					<div className={styles.card}>
						<div className={styles.cardHeader}>
							<h4 className={styles.sectionTitle}>资产覆盖进度</h4>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!selectedRunId || queryBusy}
								data-cyber="graph-coverage-refresh"
								onClick={() => {
									if (selectedRunId) void loadCoverage(selectedRunId);
								}}
							>
								刷新覆盖
							</Button>
						</div>
						{activeCoverage ? (
							<>
								<div
									style={{
										background: "rgba(128,128,128,0.18)",
										borderRadius: 999,
										height: 12,
										overflow: "hidden",
										width: "100%",
									}}
								>
									<div
										style={{
											background: "#16a34a",
											height: "100%",
											width: `${Math.max(0, Math.min(100, activeCoverage.percent))}%`,
										}}
									/>
								</div>
								<p className={styles.subtle}>
									{activeCoverage.testedAssets}/{activeCoverage.totalScopedAssets}（{activeCoverage.percent}
									%）· {activeCoverage.enabled ? "覆盖统计已启用" : "覆盖统计未启用"}
								</p>
							</>
						) : (
							<p className={styles.subtle}>尚未加载覆盖数据，请选择任务或点击“刷新覆盖”。</p>
						)}
						<p className={styles.mutedSmall}>
							ARTEX 口径：覆盖度 = 授权范围内被确认 fact 锚定的资产占比；光排队不算测过。
						</p>
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>
							未测资产（共 {coverageData?.untested.length ?? 0} 条，最多展示前{" "}
							{Math.min(100, coverageData?.untested.length ?? 0)} 条）
						</p>
						<div className={styles.listBox}>
							{(coverageData?.untested ?? []).slice(0, 100).map((asset) => (
								<div key={asset.id} className={styles.listItem}>
									<span className={styles.listItemValue}>
										#{asset.num} [{asset.type}] {asset.label}
									</span>
									<span className={styles.monoChip}>{asset.id}</span>
								</div>
							))}
							{!coverageData || coverageData.untested.length === 0 ? (
								<p className={styles.mutedSmall}>当前没有未测资产或未加载覆盖清单</p>
							) : null}
						</div>
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>全量覆盖资产（{coverageData?.assets.length ?? 0}）</p>
						<div style={{ overflowX: "auto" }}>
							<table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
								<thead>
									<tr style={{ textAlign: "left", borderBottom: "1px solid rgba(128,128,128,0.25)" }}>
										<th style={{ padding: 6 }}>#num</th>
										<th style={{ padding: 6 }}>类型</th>
										<th style={{ padding: 6 }}>label</th>
										<th style={{ padding: 6 }}>覆盖状态</th>
										<th style={{ padding: 6 }}>factCount</th>
										<th style={{ padding: 6 }}>intentCount</th>
									</tr>
								</thead>
								<tbody>
									{(coverageData?.assets ?? []).map((row) => (
										<tr
											key={row.asset.id}
											data-cyber="graph-asset-row"
											style={{ borderBottom: "1px solid rgba(128,128,128,0.12)" }}
										>
											<td style={{ padding: 6 }}>#{row.asset.num}</td>
											<td style={{ padding: 6 }}>{row.asset.type}</td>
											<td style={{ padding: 6 }}>{row.asset.label}</td>
											<td style={{ padding: 6, color: row.tested ? "#15803d" : "#b45309" }}>
												{row.tested ? "已被事实锚定" : "未测"}
											</td>
											<td style={{ padding: 6 }}>{row.factCount}</td>
											<td style={{ padding: 6 }}>{row.intentCount}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
						{!coverageData || coverageData.assets.length === 0 ? (
							<p className={styles.mutedSmall}>暂无资产行</p>
						) : null}
					</div>
				</div>
			) : null}

			{subTab === "chain" ? (
				<div className={styles.col}>
					<div className={styles.card}>
						<p className={styles.sectionTitle}>目标（Goals，{snapshot?.goals.length ?? 0}）</p>
						{(snapshot?.goals ?? []).map((goalNode) => (
							<div key={goalNode.id} className={styles.card}>
								<div className={styles.rowBetween}>
									<span className={styles.cardTitle}>{goalNode.summary}</span>
									<Chip>
										{GOAL_STATE_LABELS[goalNode.state] ?? goalNode.state}（{goalNode.state}）
									</Chip>
								</div>
								<div className={styles.row}>
									<Button
										density="compact"
										hierarchy="secondary"
										disabled={!canEdit || goalNode.state === "met"}
										data-cyber="graph-goal-met"
										data-goal-id={goalNode.id}
										onClick={() => void controlGoal(goalNode.id, "met")}
									>
										标为达成
									</Button>
									<Button
										density="compact"
										hierarchy="secondary"
										disabled={!canEdit || goalNode.state === "open"}
										data-cyber="graph-goal-reopen"
										data-goal-id={goalNode.id}
										onClick={() => void controlGoal(goalNode.id, "reopen")}
									>
										重开
									</Button>
									<Button
										density="compact"
										hierarchy="secondary"
										semantic="negative"
										disabled={!canEdit || goalNode.state === "abandoned"}
										data-cyber="graph-goal-abandon"
										data-goal-id={goalNode.id}
										onClick={() => void controlGoal(goalNode.id, "abandon")}
									>
										放弃
									</Button>
								</div>
							</div>
						))}
						{!snapshot || snapshot.goals.length === 0 ? <p className={styles.mutedSmall}>暂无目标节点</p> : null}
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>人工提示给 Planner</p>
						<textarea
							className={styles.textarea}
							rows={2}
							placeholder="给 Planner 的方向提示（发送后唤醒 Planner 规划下一轮）"
							aria-label="人工提示"
							data-cyber="graph-hint-input"
							value={hintText}
							onChange={(e) => setHintText(e.target.value)}
						/>
						<div className={styles.row}>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !selectedRunId || !hintText.trim() || action.pending}
								data-cyber="graph-hint-btn"
								onClick={() => void submitHint()}
							>
								发送 Hint 唤醒 Planner
							</Button>
						</div>
						<div className={styles.listBox}>
							{(snapshot?.hints ?? []).map((hint) => (
								<div key={hint.id} className={styles.listItem}>
									<span className={styles.listItemValue}>{hint.summary}</span>
									<Chip>{hint.state === "active" ? "待消费" : "已吸收"}</Chip>
								</div>
							))}
							{!snapshot || snapshot.hints.length === 0 ? (
								<p className={styles.mutedSmall}>暂无人工提示</p>
							) : null}
						</div>
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>共享 Todo 计划（{snapshot?.todos.length ?? 0}）</p>
						<div className={styles.col}>
							{(snapshot?.todos ?? []).map((todo) => {
								const icon = todo.status === "completed" ? "✔" : todo.status === "in_progress" ? "▶" : "☐";
								return (
									<div key={todo.id} className={styles.listItem}>
										<div className={styles.listItemValue}>
											<span>
												{icon} {todo.title}
											</span>
											<div className={styles.mutedSmall}>
												{todo.dependsOn.length > 0
													? `dependsOn：${todo.dependsOn.join("、")}`
													: "无前置依赖"}
											</div>
										</div>
										<CyberSelect
											style={{ width: 150 }}
											ariaLabel={`Todo 状态 ${todo.title}`}
											dataAttrs={{ "data-cyber": "graph-todo-status", "data-todo-id": todo.id }}
											disabled={!canEdit}
											value={todo.status}
											onChange={(v) => void changeTodoStatus(todo.id, v as TodoStatus)}
											options={[
												{ value: "pending", label: "pending 待办" },
												{ value: "in_progress", label: "in_progress 进行中" },
												{ value: "completed", label: "completed 已完成" },
											]}
										/>
									</div>
								);
							})}
							{!snapshot || snapshot.todos.length === 0 ? (
								<p className={styles.mutedSmall}>暂无共享 Todo</p>
							) : null}
						</div>
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>派生血缘链（{lineageRows.length}）</p>
						<div className={styles.col}>
							{lineageRows.map((row) => (
								<div key={row.id} className={styles.listItem} data-cyber="graph-lineage-row">
									<span className={styles.listItemValue}>{row.text}</span>
								</div>
							))}
							{lineageRows.length === 0 ? <p className={styles.mutedSmall}>暂无意图血缘链</p> : null}
						</div>
					</div>
				</div>
			) : null}

			{subTab === "traces" ? (
				<div className={styles.col}>
					<div className={styles.card}>
						<p className={styles.sectionTitle}>过程检索（搜索 Worker 的 tool / 输出 / 文本 trace）</p>
						<div className={styles.row}>
							<input
								className={styles.input}
								style={{ flex: 1, minWidth: 220 }}
								placeholder="输入关键词检索 trace 过程…"
								aria-label="检索 trace"
								data-cyber="graph-trace-query"
								value={traceQuery}
								onChange={(e) => setTraceQuery(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") void searchTraces();
								}}
							/>
							<Button
								density="compact"
								hierarchy="primary"
								disabled={!editMethods || !selectedRunId || queryBusy}
								data-cyber="graph-trace-search-btn"
								onClick={() => void searchTraces()}
							>
								搜索过程
							</Button>
						</div>

						{traceHits !== null ? (
							<div className={styles.col}>
								{traceHits.map((hit) => (
									<div
										key={hit.id}
										className={styles.card}
										data-cyber="graph-trace-hit"
										style={{ padding: 9 }}
									>
										<div className={styles.row}>
											<span className={styles.monoChip}>seq {hit.seq}</span>
											<span className={styles.mutedSmall}>worker：{hit.worker || "-"}</span>
											<span className={styles.mutedSmall}>tool：{hit.tool || "-"}</span>
											<span className={styles.mutedSmall}>{hit.kind}</span>
											{hit.isError ? (
												<span
													className={styles.badge}
													style={{ background: "rgba(220,38,38,0.15)", color: "#b91c1c" }}
												>
													错误
												</span>
											) : null}
										</div>
										<p className={styles.subtle}>所属意图：{hit.nodeSummary || hit.node}</p>
										<p style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
											{hit.snippet}
										</p>
										<div className={styles.row}>
											<Button
												density="compact"
												hierarchy="secondary"
												disabled={!editMethods || !selectedRunId}
												data-cyber="graph-trace-open-intent"
												onClick={() => void openIntentDetail(hit.node)}
											>
												查看对应意图过程
											</Button>
										</div>
									</div>
								))}
								{traceHits.length === 0 ? <EmptyBox text="没有找到匹配的 trace 记录" /> : null}
							</div>
						) : null}
					</div>

					<div className={styles.card}>
						<p className={styles.sectionTitle}>近期状态时间线（{snapshot?.recentActivity.length ?? 0}）</p>
						<div className={styles.scrollList}>
							{(snapshot?.recentActivity ?? []).map((act) => (
								<div key={act.id} className={styles.listItem}>
									<span className={styles.listItemValue}>
										<span className={styles.monoChip}>seq {act.seq}</span> [{act.kind}] {act.worker} ·{" "}
										{act.tool ? `${act.tool} · ` : ""}
										{act.summary}
									</span>
									<span className={styles.mutedSmall}>{formatClock(act.createdAt)}</span>
								</div>
							))}
							{!snapshot || snapshot.recentActivity.length === 0 ? (
								<p className={styles.mutedSmall}>暂无近期状态活动</p>
							) : null}
						</div>
					</div>
				</div>
			) : null}

			{subTab === "export" ? (
				<div className={styles.card}>
					<p className={styles.sectionTitle}>导出记录（Markdown 全量报告）</p>
					<p className={styles.subtle}>
						报告包含全部意图、负结果（已排除/受阻/预算耗尽/已停止）、证据路径与完整血缘边，便于审计与归档复盘。
					</p>
					<div className={styles.row}>
						<Button
							density="compact"
							hierarchy="primary"
							disabled={!editMethods || !selectedRunId || queryBusy}
							pending={queryBusy}
							data-cyber="graph-export-btn"
							onClick={() => void generateExport()}
						>
							生成 Markdown 全量报告
						</Button>
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!exportMd}
							data-cyber="graph-export-download"
							onClick={downloadExport}
						>
							下载 .md
						</Button>
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!exportMd}
							data-cyber="graph-export-copy"
							onClick={() => void copyExport()}
						>
							复制 Markdown
						</Button>
					</div>
					<textarea
						readOnly
						rows={20}
						className={styles.textarea}
						style={{ width: "100%" }}
						placeholder="点击上方按钮生成报告后在此预览"
						data-cyber="graph-export-preview"
						value={exportMd}
					/>
				</div>
			) : null}
		</div>
	);
}
