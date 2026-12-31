import {
	Button,
	Card,
	type ChipSemantic,
	CodeSnippet,
	Collapsible,
	CopyButton,
	Chip as ElanorChip,
	Field,
	Heading,
	IconButton,
	InlineCode,
	Input,
	KeyValue,
	Meter,
	Stack,
	Tabs,
	Text,
	TextArea,
} from "@earendil-works/elanor-react";
import { CloseIcon, ExpandMoreIcon, useAction } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { SWARM_VIEWS, type SwarmViewId } from "./cyber-pane-route.ts";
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
	StatusBadge,
	useHubActions,
} from "./shared-ui.tsx";
import { SwarmGraphView } from "./swarm-graph.tsx";
import styles from "./swarm-panel.module.css";
import { SwarmStepsView } from "./swarm-steps.tsx";
import { SwarmTreeView } from "./swarm-tree.tsx";

type SubTab = SwarmViewId;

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

/** Elanor chip semantics for an intent's state (positive = done, negative = blocked, warning = open/paused/exhausted, neutral = the rest). */
const INTENT_STATE_SEMANTICS: Record<string, ChipSemantic> = {
	open: "warning",
	running: "neutral",
	paused: "warning",
	done: "positive",
	blocked: "negative",
	exhausted: "warning",
	stopped: "neutral",
	deleted: "neutral",
};

/** Elanor chip semantics for a goal's state. */
const GOAL_STATE_SEMANTICS: Record<string, ChipSemantic> = {
	open: "warning",
	met: "positive",
	abandoned: "neutral",
};

const INTENT_FILTER_OPTIONS = ["all", "open", "running", "paused", "done", "blocked", "exhausted", "stopped"] as const;
const STAT_KEYS = ["open", "running", "paused", "done", "exhausted", "blocked", "stopped"] as const;
const SUB_TABS = SWARM_VIEWS;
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
	const semantic = INTENT_STATE_SEMANTICS[state] ?? "neutral";
	return (
		<ElanorChip.Root
			variant="soft"
			density="compact"
			semantic={semantic}
			data-state={state === "running" ? "running" : undefined}
			data-intent-state={state}
		>
			<ElanorChip.Label>{intentStateLabel(state)}</ElanorChip.Label>
		</ElanorChip.Root>
	);
}

/** A card with a heading row (its end slot at the far end), an optional note and its content on a stack. */
function SectionCard({
	title,
	end,
	note,
	titleLevel = 4,
	children,
	...rest
}: {
	readonly title: ReactNode;
	readonly end?: ReactNode;
	readonly note?: ReactNode;
	readonly titleLevel?: 3 | 4;
	readonly children?: ReactNode;
	readonly [key: `data-${string}`]: string | undefined;
}) {
	return (
		<Card {...rest}>
			<Stack gap="small" align="stretch">
				<Stack direction="row" align="center" wrap="wrap" className={styles.headingRow}>
					<Heading level={titleLevel}>{title}</Heading>
					{end}
				</Stack>
				{note ? <Text className={styles.note}>{note}</Text> : null}
				{children}
			</Stack>
		</Card>
	);
}

/** A numeric setting: Elanor's input in numeric key mode (the value is clamped when the run starts). */
function NumberField({
	label,
	dataCyber,
	value,
	onChange,
}: {
	readonly label: string;
	readonly dataCyber: string;
	readonly value: string;
	readonly onChange: (value: string) => void;
}) {
	return (
		<Field.Root>
			<Field.Label>{label}</Field.Label>
			<Input inputMode="numeric" data-cyber={dataCyber} value={value} onValueChange={onChange} />
		</Field.Root>
	);
}

/** Raw text as stored, selectable, with a Copy button: Elanor's code snippet. */
function RawBlock({ value, label }: { readonly value: string; readonly label: string }) {
	return (
		<CodeSnippet
			fade
			actions={<CopyButton value={value} aria-label={label} copiedLabel="已复制" density="compact" />}
		>
			{value}
		</CodeSnippet>
	);
}

export function SwarmPanel(props: {
	readonly held: CyberHubHeld;
	readonly presetRequest?: { readonly id: string; readonly nonce: number } | null | undefined;
	readonly session?: string;
	/** The view shown and where a change goes, when the host owns them (the swarm pane's route); none: the panel's own. */
	readonly subTab?: SubTab;
	readonly onSubTabChange?: (view: SubTab) => void;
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

	const [ownSubTab, setOwnSubTab] = useState<SubTab>("graph");
	const subTab = props.subTab ?? ownSubTab;
	const setSubTab = props.onSubTabChange ?? setOwnSubTab;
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
			maxWorkers: clampInt(maxWorkers, 1, Number.MAX_SAFE_INTEGER, 3),
			maxTurns: clampInt(maxTurns, 0, 500, 40),
			intentTimeoutSeconds: clampInt(intentTimeoutSeconds, 15, 3600, 180),
			maxRetries: clampInt(maxRetries, 0, 10, 2),
			heartbeatSeconds: clampInt(heartbeatSeconds, 10, 3600, 120),
			...(seeds.length > 0 ? { seedIntents: seeds } : {}),
		};
		// Remember the person's choices as the session's swarm defaults (a later swarm_start without a count uses them).
		void runEdit((edit, ctx) =>
			edit.setSwarmDefaultsGui({ maxConcurrency: args.maxWorkers, defaultModel: "", thinkingLevel: "" }, ctx),
		).catch(() => {});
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

	const workersRun = runs.find((r) => r.id === selectedRunId);
	const [liveWorkers, setLiveWorkersText] = useState(String(workersRun?.maxWorkers ?? ""));
	// The field follows the run's count until the person types another.
	const runWorkers = workersRun?.maxWorkers;
	const [editingWorkers, setEditingWorkers] = useState(false);
	useEffect(() => {
		if (!editingWorkers) setLiveWorkersText(String(runWorkers ?? ""));
	}, [editingWorkers, runWorkers]);
	const setLiveWorkers = async () => {
		if (!selectedRunId) return;
		const n = clampInt(liveWorkers, 1, Number.MAX_SAFE_INTEGER, currentRun?.maxWorkers ?? 3);
		const res = await runEdit((m, ctx) =>
			m.graphRunControl({ runId: selectedRunId, action: "setWorkers", maxWorkers: n }, ctx),
		);
		const parsed = readCallResult(res);
		if (!parsed.ok) {
			if (!parsed.busy) setLocalError(parsed.error);
			return;
		}
		setLocalError("");
		setEditingWorkers(false);
		void refreshRuns();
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
		<div className={styles.root}>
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

			<SectionCard
				title="ARTEX 双图蜂群运行控制"
				end={<Text className={styles.note}>{canEdit ? "已连接服务端图谱引擎" : "只读权限"}</Text>}
				data-cyber="graph-swarm-controls"
			>
				<Stack direction="row" align="center" wrap="wrap">
					<CyberSelect
						style={{ flex: "1 1 16rem", minWidth: "16rem" }}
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
				</Stack>

				<Field.Root>
					<Field.Label>任务目标（goal）</Field.Label>
					<TextArea
						rows={3}
						placeholder="描述授权目标与期望达成的结果，例如：对 example.com 做完整攻击面枚举并验证高危漏洞"
						data-cyber="graph-goal-input"
						value={goal}
						onValueChange={setGoal}
					/>
				</Field.Root>

				<div className={styles.formGrid}>
					<Field.Root>
						<Field.Label>模式</Field.Label>
						<CyberSelect
							dataAttrs={{ "data-cyber": "graph-mode-select" }}
							value={mode}
							onChange={(v) => setMode(v === "reverse" ? "reverse" : "pentest")}
							options={[
								{ value: "pentest", label: "pentest（渗透）" },
								{ value: "reverse", label: "reverse（逆向）" },
							]}
						/>
					</Field.Root>
					<Field.Root>
						<Field.Label>停止模式</Field.Label>
						<CyberSelect
							dataAttrs={{ "data-cyber": "graph-stopmode-select" }}
							value={stopMode}
							onChange={(v) => setStopMode(v === "goal_met" ? "goal_met" : "exhaust_frontier")}
							options={[
								{ value: "exhaust_frontier", label: "穷尽路径（exhaust_frontier）" },
								{ value: "goal_met", label: "目标达成（goal_met）" },
							]}
						/>
					</Field.Root>
					<NumberField
						label="并发 Worker 数"
						dataCyber="graph-workers-input"
						value={maxWorkers}
						onChange={setMaxWorkers}
					/>
					<NumberField
						label="单意图最大轮数（0=不限）"
						dataCyber="graph-maxturns-input"
						value={maxTurns}
						onChange={setMaxTurns}
					/>
					<NumberField
						label="意图超时秒数"
						dataCyber="graph-timeout-input"
						value={intentTimeoutSeconds}
						onChange={setIntentTimeoutSeconds}
					/>
					<NumberField
						label="最大重试次数"
						dataCyber="graph-retry-input"
						value={maxRetries}
						onChange={setMaxRetries}
					/>
					<NumberField
						label="心跳秒数"
						dataCyber="graph-heartbeat-input"
						value={heartbeatSeconds}
						onChange={setHeartbeatSeconds}
					/>
				</div>

				<Collapsible.Root className={styles.fold}>
					<Collapsible.Trigger className={styles.foldTrigger}>
						<ExpandMoreIcon />
						<span className={styles.foldTitle}>种子意图（可选，每行一条）</span>
					</Collapsible.Trigger>
					<Collapsible.Panel className={styles.foldPanel}>
						<Field.Root>
							<Field.Label>种子意图</Field.Label>
							<TextArea
								rows={4}
								placeholder={"例如：\n先枚举子域名与存活 Web 服务\n重点检查登录与文件上传接口"}
								data-cyber="graph-seed-input"
								value={seedText}
								onValueChange={setSeedText}
							/>
						</Field.Root>
					</Collapsible.Panel>
				</Collapsible.Root>

				<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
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
					<NumberField
						label="并发"
						dataCyber="graph-live-workers-input"
						value={liveWorkers}
						onChange={(value) => {
							setEditingWorkers(true);
							setLiveWorkersText(value);
						}}
					/>
					<Button
						density="compact"
						hierarchy="tertiary"
						disabled={!canEdit || !selectedRunId || action.pending}
						data-cyber="graph-set-workers-btn"
						onClick={() => void setLiveWorkers()}
					>
						应用并发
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
				</Stack>
			</SectionCard>

			{snapshot?.run && currentRun ? (
				<Card>
					<Stack gap="small" align="stretch">
						<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
							<Heading level={4}>运行概览</Heading>
							<StatusBadge status={snapshot.run.status} label={`状态：${runStatusLabel(snapshot.run.status)}`} />
							<Chip>第 {snapshot.run.roundNo} 轮</Chip>
							{snapshot.run.draining ? <Chip semantic="warning">排空中（draining）</Chip> : null}
							{snapshot.run.paused ? <Chip semantic="warning">已暂停调度</Chip> : null}
							<Chip>{`覆盖度 ${snapshot.coverage.percent}%（${snapshot.coverage.testedAssets}/${snapshot.coverage.totalScopedAssets}）`}</Chip>
							<Chip>事实 {snapshot.counts.facts}</Chip>
							<Chip>漏洞 {snapshot.counts.findings}</Chip>
							<Chip>活跃提示 {snapshot.counts.hintsActive}</Chip>
						</Stack>
						{/* Each count is a chip that opens the intents view filtered to that state. */}
						<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
							{STAT_KEYS.map((key) => (
								<ElanorChip.Root
									key={key}
									variant="soft"
									density="compact"
									semantic={INTENT_STATE_SEMANTICS[key] ?? "neutral"}
									data-state={key === "running" ? "running" : undefined}
									render={<button type="button" />}
									data-cyber={`graph-stat-${key}`}
									onClick={() => {
										setSubTab("intents");
										setIntentFilter(key);
									}}
								>
									<ElanorChip.Label>
										{intentStateLabel(key)} {snapshot.counts[key] ?? 0}
									</ElanorChip.Label>
								</ElanorChip.Root>
							))}
						</Stack>
					</Stack>
				</Card>
			) : null}

			<Tabs.Root
				value={subTab}
				onValueChange={(next) => {
					if (typeof next === "string" && SUB_TABS.some((tab) => tab.id === next)) setSubTab(next as SubTab);
				}}
			>
				<Tabs.List aria-label="蜂群视图" className={styles.subTabs}>
					{SUB_TABS.map((tab) => (
						<Tabs.Tab key={tab.id} value={tab.id} data-cyber={`graph-subtab-${tab.id}`}>
							{tab.label}
						</Tabs.Tab>
					))}
				</Tabs.List>
			</Tabs.Root>

			{/* The graph canvas tab expands node details in its own side card; other tabs keep the shared detail panel. */}
			{detailState && subTab !== "graph" ? (
				<SectionCard
					title={
						detailNode
							? `节点详情 #${detailNode.num}（${detailNode.kind} · ${intentStateLabel(detailNode.state)}）`
							: "节点详情（节点不存在或已删除）"
					}
					note={detailNode?.summary}
					end={
						<IconButton
							hierarchy="tertiary"
							density="compact"
							aria-label="关闭节点详情"
							data-cyber="graph-detail-close"
							onClick={() => setDetailState(null)}
						>
							<CloseIcon />
						</IconButton>
					}
					data-cyber="graph-intent-detail-panel"
				>
					{detailNode ? (
						<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
							<Chip>owner：{detailNode.owner || "未分配"}</Chip>
							<Chip>尝试 {detailNode.attempts} 次</Chip>
							<Chip>优先级 P{detailNode.priority}</Chip>
							{detailNode.conversation ? <Chip>会话 {detailNode.conversation}</Chip> : null}
							{detailNode.assetIds.length > 0 ? <Chip>锚定资产：{detailNode.assetIds.join("、")}</Chip> : null}
						</Stack>
					) : null}

					{detailNode?.outcome ? (
						<div className={styles.outcome}>
							<Text>
								结果 [{outcomeLabel(detailNode.outcome.status)}]：{detailNode.outcome.summary}
							</Text>
							<KeyValue.Grid>
								<KeyValue.Key>写回事实</KeyValue.Key>
								<KeyValue.Value>{detailNode.outcome.wrote.facts}</KeyValue.Value>
								<KeyValue.Key>写回漏洞</KeyValue.Key>
								<KeyValue.Value>{detailNode.outcome.wrote.findings}</KeyValue.Value>
								<KeyValue.Key>写回资产</KeyValue.Key>
								<KeyValue.Value>{detailNode.outcome.wrote.assets}</KeyValue.Value>
								{detailNode.outcome.reason ? (
									<>
										<KeyValue.Key>原因</KeyValue.Key>
										<KeyValue.Value>{detailNode.outcome.reason}</KeyValue.Value>
									</>
								) : null}
							</KeyValue.Grid>
						</div>
					) : null}

					<div className={styles.twoColumns}>
						<Card>
							<Stack gap="xSmall" align="stretch">
								<Heading level={5}>父来源（{detailState.detail.parents.length}）</Heading>
								<div className={styles.list}>
									{detailState.detail.parents.map((p) => (
										<div key={p.id} className={styles.listItem}>
											<span className={styles.listItemValue}>
												#{p.num} [{p.kind}] {p.summary}
											</span>
										</div>
									))}
									{detailState.detail.parents.length === 0 ? (
										<Text className={styles.note}>无父节点</Text>
									) : null}
								</div>
							</Stack>
						</Card>
						<Card>
							<Stack gap="xSmall" align="stretch">
								<Heading level={5}>下游产出（{detailState.detail.children.length}）</Heading>
								<div className={styles.list}>
									{detailState.detail.children.map((c) => (
										<div key={c.id} className={styles.listItem}>
											<span className={styles.listItemValue}>
												#{c.num} [{c.kind}] {c.summary}
											</span>
										</div>
									))}
									{detailState.detail.children.length === 0 ? (
										<Text className={styles.note}>暂无产出</Text>
									) : null}
								</div>
							</Stack>
						</Card>
					</div>

					{detailState.detail.assets.length > 0 ? (
						<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
							<Text className={styles.note}>关联资产：</Text>
							{detailState.detail.assets.map((asset) => (
								<InlineCode key={asset.id}>
									#{asset.num} {asset.label}
								</InlineCode>
							))}
						</Stack>
					) : null}

					<Heading level={5}>
						Trace 过程步骤（显示 {detailState.traceSteps.length} / 共 {detailState.traceTotal} 步）
					</Heading>
					<div className={styles.scrollList}>
						{detailState.traceSteps.map((step) => (
							<Card key={step.id}>
								<Stack gap="xSmall" align="stretch">
									<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
										<InlineCode>seq {step.seq}</InlineCode>
										<Text className={styles.note}>worker：{step.worker || "-"}</Text>
										<Text className={styles.note}>tool：{step.tool || "-"}</Text>
										<Text className={styles.note}>{step.kind}</Text>
										{step.isError ? <StatusBadge status="error" label="isError 错误" /> : null}
									</Stack>
									<Text>{step.summary}</Text>
									{step.detail ? (
										<RawBlock value={(step.detail ?? "").slice(0, 2000)} label="复制步骤详情" />
									) : null}
									{step.detailRef ? <Text className={styles.note}>detailRef：{step.detailRef}</Text> : null}
								</Stack>
							</Card>
						))}
						{detailState.traceSteps.length === 0 ? (
							<Text className={styles.note}>该意图暂无 trace 步骤</Text>
						) : null}
					</div>
				</SectionCard>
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
				<Stack gap="medium" align="stretch">
					<Card>
						<Stack gap="small" align="stretch">
							<div className={styles.headingRow}>
								{/* The state filter is one of a few: Elanor's tabs as the segmented choice. */}
								<Tabs.Root
									value={intentFilter}
									onValueChange={(next) => {
										if (typeof next === "string") setIntentFilter(next);
									}}
								>
									<Tabs.List aria-label="按状态筛选意图" className={styles.subTabs}>
										{INTENT_FILTER_OPTIONS.map((s) => (
											<Tabs.Tab key={s} value={s} data-cyber={`graph-filter-${s}`}>
												{s === "all" ? "全部" : intentStateLabel(s)}
											</Tabs.Tab>
										))}
									</Tabs.List>
								</Tabs.Root>
								<Text className={styles.note}>
									显示 {filteredIntents.length} / 共 {intentNodes.length} 条
								</Text>
							</div>
							<Field.Root>
								<Field.Label>筛选意图</Field.Label>
								<Input
									placeholder="按摘要、ID、owner 或结果摘要搜索意图…"
									data-cyber="graph-intent-filter-input"
									value={intentQuery}
									onValueChange={setIntentQuery}
								/>
							</Field.Root>
						</Stack>
					</Card>

					<SectionCard
						title="手动直投意图"
						note="直投新方向立即进入 frontier 给空闲 Worker 领取；任务处于完成态时直投会自动拉回运行"
					>
						<Stack direction="row" align="end" wrap="wrap" gap="small">
							<Field.Root className={styles.selectGrow}>
								<Field.Label>新方向摘要</Field.Label>
								<Input
									placeholder="例如：验证 /api/upload 是否存在未授权上传"
									data-cyber="graph-manual-intent-input"
									value={manualSummary}
									onValueChange={setManualSummary}
								/>
							</Field.Root>
							<Field.Root className={styles.fieldNarrow}>
								<Field.Label>优先级（0-10）</Field.Label>
								<Input
									inputMode="numeric"
									data-cyber="graph-manual-priority-input"
									value={manualPriority}
									onValueChange={setManualPriority}
								/>
							</Field.Root>
							<Field.Root className={styles.selectGrow}>
								<Field.Label>锚定资产 ID</Field.Label>
								<Input
									placeholder="锚定资产 id（可选，逗号分隔）"
									data-cyber="graph-manual-assets-input"
									value={manualAssets}
									onValueChange={setManualAssets}
								/>
							</Field.Root>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !selectedRunId || !manualSummary.trim() || action.pending}
								data-cyber="graph-manual-intent-btn"
								onClick={() => void submitManualIntent()}
							>
								直投方向
							</Button>
						</Stack>
					</SectionCard>

					{!selectedRunId ? (
						<EmptyBox text="请选择一个运行中的任务，或在上方启动新蜂群任务后查看意图列表。" />
					) : (
						<Stack gap="small" align="stretch">
							{filteredIntents.map((node) => {
								const draft = steerDrafts[node.id] ?? "";
								const outcome = node.outcome;
								const canPause = node.state === "open" || node.state === "running";
								const canStop = node.state === "open" || node.state === "running" || node.state === "paused";
								return (
									<Collapsible.Root
										key={node.id}
										className={styles.fold}
										defaultOpen
										data-cyber="graph-intent-row"
										data-intent-num={node.num}
										data-node-id={node.id}
									>
										<Collapsible.Trigger className={`${styles.foldTrigger} ${styles.intentTrigger}`}>
											<InlineCode>#{node.num}</InlineCode>
											<IntentStateBadge state={node.state} />
											<Chip>P{node.priority}</Chip>
											<Chip>owner：{node.owner || "未分配"}</Chip>
											<Chip>尝试 {node.attempts} 次</Chip>
											{node.steers > 0 ? <Chip>已纠偏 {node.steers} 次</Chip> : null}
											<Text className={styles.foldTitle}>{node.summary}</Text>
										</Collapsible.Trigger>
										<Collapsible.Panel className={styles.intentPanel}>
											<Stack gap="small" align="stretch">
												{node.assetIds.length > 0 ? (
													<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
														<Text className={styles.note}>锚定资产：</Text>
														{node.assetIds.map((assetId) => (
															<InlineCode key={assetId}>{assetId}</InlineCode>
														))}
													</Stack>
												) : null}

												{outcome ? (
													<div className={styles.outcome}>
														<Text>
															结果 [{outcomeLabel(outcome.status)}]：{outcome.summary}
														</Text>
														<Text className={styles.note}>
															写回：事实 {outcome.wrote.facts} / 漏洞 {outcome.wrote.findings} / 资产{" "}
															{outcome.wrote.assets}
															{outcome.traceStartSeq !== undefined || outcome.traceEndSeq !== undefined
																? ` · trace 范围 ${outcome.traceStartSeq ?? "-"}~${outcome.traceEndSeq ?? "-"}`
																: ""}
														</Text>
														{outcome.reason ? (
															<Text className={styles.note}>原因：{outcome.reason}</Text>
														) : null}
														{outcome.evidencePaths.length > 0 ? (
															<Text className={styles.note}>
																证据路径：{outcome.evidencePaths.join("、")}
															</Text>
														) : null}
													</div>
												) : null}
												{!outcome && node.outcomeNote ? (
													<Text className={styles.note}>
														阶段备注 [{outcomeLabel(node.outcomeNote.status)}]：{node.outcomeNote.reason}
													</Text>
												) : null}

												<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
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
														onClick={() =>
															void controlIntent(node.id, "retry", { freshConversation: false })
														}
													>
														续跑重跑
													</Button>
													<Button
														density="compact"
														hierarchy="secondary"
														disabled={!canEdit || node.state === "running" || action.pending}
														data-cyber="graph-intent-retry-fresh"
														data-intent-num={node.num}
														onClick={() =>
															void controlIntent(node.id, "retry", { freshConversation: true })
														}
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
												</Stack>

												<Stack direction="row" align="end" wrap="wrap" gap="small">
													<Field.Root className={styles.selectGrow}>
														<Field.Label>纠偏指令</Field.Label>
														<Input
															placeholder="输入纠偏指令（ steer 给正在执行该意图的 Worker ）"
															data-cyber="graph-intent-steer-input"
															data-intent-num={node.num}
															value={draft}
															onValueChange={(next) =>
																setSteerDrafts((prev) => ({ ...prev, [node.id]: next }))
															}
														/>
													</Field.Root>
													<Button
														density="compact"
														hierarchy="secondary"
														disabled={!canEdit || !draft.trim() || action.pending}
														data-cyber="graph-intent-steer-btn"
														data-intent-num={node.num}
														onClick={() => {
															void controlIntent(node.id, "steer", { message: draft.trim() }).then(
																(ok) => {
																	if (ok) {
																		setSteerDrafts((prev) => ({ ...prev, [node.id]: "" }));
																		setNotice(`已向意图 #${node.num} 发送纠偏`);
																	}
																},
															);
														}}
													>
														发送纠偏
													</Button>
												</Stack>
											</Stack>
										</Collapsible.Panel>
									</Collapsible.Root>
								);
							})}
							{filteredIntents.length === 0 ? <EmptyBox text="当前过滤条件下没有匹配的意图。" /> : null}
						</Stack>
					)}
				</Stack>
			) : null}

			{subTab === "coverage" ? (
				<Stack gap="medium" align="stretch">
					<SectionCard
						title="资产覆盖进度"
						end={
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
						}
						note="ARTEX 口径：覆盖度 = 授权范围内被确认 fact 锚定的资产占比；光排队不算测过。"
					>
						{activeCoverage ? (
							<>
								<Meter.Root value={Math.max(0, Math.min(100, activeCoverage.percent))} aria-label="资产覆盖度">
									<Meter.Track>
										<Meter.Indicator />
									</Meter.Track>
								</Meter.Root>
								<Text>
									{activeCoverage.testedAssets}/{activeCoverage.totalScopedAssets}（{activeCoverage.percent}
									%）· {activeCoverage.enabled ? "覆盖统计已启用" : "覆盖统计未启用"}
								</Text>
							</>
						) : (
							<Text className={styles.note}>尚未加载覆盖数据，请选择任务或点击“刷新覆盖”。</Text>
						)}
					</SectionCard>

					<Card>
						<Stack gap="xSmall" align="stretch">
							<Heading level={4}>
								未测资产（共 {coverageData?.untested.length ?? 0} 条，最多展示前{" "}
								{Math.min(100, coverageData?.untested.length ?? 0)} 条）
							</Heading>
							<div className={styles.list}>
								{(coverageData?.untested ?? []).slice(0, 100).map((asset) => (
									<div key={asset.id} className={styles.listItem}>
										<span className={styles.listItemValue}>
											#{asset.num} [{asset.type}] {asset.label}
										</span>
										<InlineCode>{asset.id}</InlineCode>
									</div>
								))}
								{!coverageData || coverageData.untested.length === 0 ? (
									<Text className={styles.note}>当前没有未测资产或未加载覆盖清单</Text>
								) : null}
							</div>
						</Stack>
					</Card>

					<Card>
						<Stack gap="small" align="stretch">
							<Heading level={4}>全量覆盖资产（{coverageData?.assets.length ?? 0}）</Heading>
							{coverageData && coverageData.assets.length > 0 ? (
								<div className={styles.tableWrap}>
									<table className={styles.table}>
										<thead>
											<tr>
												<th>#num</th>
												<th>类型</th>
												<th>label</th>
												<th>覆盖状态</th>
												<th className={styles.numeric}>factCount</th>
												<th className={styles.numeric}>intentCount</th>
											</tr>
										</thead>
										<tbody>
											{coverageData.assets.map((row) => (
												<tr key={row.asset.id} data-cyber="graph-asset-row">
													<td className={styles.numeric}>#{row.asset.num}</td>
													<td>{row.asset.type}</td>
													<td>{row.asset.label}</td>
													<td>
														<Chip semantic={row.tested ? "positive" : "warning"}>
															{row.tested ? "已被事实锚定" : "未测"}
														</Chip>
													</td>
													<td className={styles.numeric}>{row.factCount}</td>
													<td className={styles.numeric}>{row.intentCount}</td>
												</tr>
											))}
										</tbody>
									</table>
								</div>
							) : (
								<Text className={styles.note}>暂无资产行</Text>
							)}
						</Stack>
					</Card>
				</Stack>
			) : null}

			{subTab === "chain" ? (
				<Stack gap="medium" align="stretch">
					<Card>
						<Stack gap="small" align="stretch">
							<Heading level={4}>目标（Goals，{snapshot?.goals.length ?? 0}）</Heading>
							{snapshot && snapshot.goals.length > 0 ? (
								<div className={styles.list}>
									{(snapshot?.goals ?? []).map((goalNode) => (
										<div key={goalNode.id} className={styles.listItem} data-cyber="graph-goal-row">
											<span className={styles.listItemValue}>{goalNode.summary}</span>
											<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
												<ElanorChip.Root
													variant="soft"
													density="compact"
													semantic={GOAL_STATE_SEMANTICS[goalNode.state] ?? "neutral"}
												>
													<ElanorChip.Label>
														{GOAL_STATE_LABELS[goalNode.state] ?? goalNode.state}（{goalNode.state}）
													</ElanorChip.Label>
												</ElanorChip.Root>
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
											</Stack>
										</div>
									))}
								</div>
							) : (
								<Text className={styles.note}>暂无目标节点</Text>
							)}
						</Stack>
					</Card>

					<SectionCard title="人工提示给 Planner">
						<Field.Root>
							<Field.Label>人工提示</Field.Label>
							<TextArea
								rows={2}
								placeholder="给 Planner 的方向提示（发送后唤醒 Planner 规划下一轮）"
								data-cyber="graph-hint-input"
								value={hintText}
								onValueChange={setHintText}
							/>
						</Field.Root>
						<Stack direction="row" align="center" gap="xSmall">
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !selectedRunId || !hintText.trim() || action.pending}
								data-cyber="graph-hint-btn"
								onClick={() => void submitHint()}
							>
								发送 Hint 唤醒 Planner
							</Button>
						</Stack>
						<div className={styles.list}>
							{(snapshot?.hints ?? []).map((hint) => (
								<div key={hint.id} className={styles.listItem}>
									<span className={styles.listItemValue}>{hint.summary}</span>
									<Chip semantic={hint.state === "active" ? "warning" : "neutral"}>
										{hint.state === "active" ? "待消费" : "已吸收"}
									</Chip>
								</div>
							))}
							{!snapshot || snapshot.hints.length === 0 ? (
								<Text className={styles.note}>暂无人工提示</Text>
							) : null}
						</div>
					</SectionCard>

					<SectionCard title={`共享 Todo 计划（${snapshot?.todos.length ?? 0}）`}>
						<div className={styles.list}>
							{(snapshot?.todos ?? []).map((todo) => {
								const icon = todo.status === "completed" ? "✔" : todo.status === "in_progress" ? "▶" : "☐";
								return (
									<div key={todo.id} className={styles.listItem}>
										<div className={styles.listItemValue}>
											<Text>
												{icon} {todo.title}
											</Text>
											<Text className={styles.note}>
												{todo.dependsOn.length > 0
													? `dependsOn：${todo.dependsOn.join("、")}`
													: "无前置依赖"}
											</Text>
										</div>
										<CyberSelect
											style={{ width: 160, flex: "none" }}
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
								<Text className={styles.note}>暂无共享 Todo</Text>
							) : null}
						</div>
					</SectionCard>

					<SectionCard title="派生血缘链（{lineageRows.length}）">
						<div className={styles.list}>
							{lineageRows.map((row) => (
								<div key={row.id} className={styles.listItem} data-cyber="graph-lineage-row">
									<span className={styles.listItemValue}>{row.text}</span>
								</div>
							))}
							{lineageRows.length === 0 ? <Text className={styles.note}>暂无意图血缘链</Text> : null}
						</div>
					</SectionCard>
				</Stack>
			) : null}

			{subTab === "traces" ? (
				<Stack gap="medium" align="stretch">
					<SectionCard title="过程检索（搜索 Worker 的 tool / 输出 / 文本 trace）">
						<Stack direction="row" align="end" wrap="wrap" gap="small">
							<Field.Root className={styles.selectGrow}>
								<Field.Label>检索 trace</Field.Label>
								<Input
									placeholder="输入关键词检索 trace 过程…"
									data-cyber="graph-trace-query"
									value={traceQuery}
									onValueChange={setTraceQuery}
									onKeyDown={(e) => {
										if (e.key === "Enter") void searchTraces();
									}}
								/>
							</Field.Root>
							<Button
								density="compact"
								hierarchy="primary"
								disabled={!editMethods || !selectedRunId || queryBusy}
								data-cyber="graph-trace-search-btn"
								onClick={() => void searchTraces()}
							>
								搜索过程
							</Button>
						</Stack>

						{traceHits !== null ? (
							<Stack gap="small" align="stretch">
								{traceHits.map((hit) => (
									<Card key={hit.id} data-cyber="graph-trace-hit">
										<Stack gap="xSmall" align="stretch">
											<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
												<InlineCode>seq {hit.seq}</InlineCode>
												<Text className={styles.note}>worker：{hit.worker || "-"}</Text>
												<Text className={styles.note}>tool：{hit.tool || "-"}</Text>
												<Text className={styles.note}>{hit.kind}</Text>
												{hit.isError ? <StatusBadge status="error" label="错误" /> : null}
											</Stack>
											<Text className={styles.note}>所属意图：{hit.nodeSummary || hit.node}</Text>
											<Text>{hit.snippet}</Text>
											<Stack direction="row" align="center" gap="xSmall">
												<Button
													density="compact"
													hierarchy="secondary"
													disabled={!editMethods || !selectedRunId}
													data-cyber="graph-trace-open-intent"
													onClick={() => void openIntentDetail(hit.node)}
												>
													查看对应意图过程
												</Button>
											</Stack>
										</Stack>
									</Card>
								))}
								{traceHits.length === 0 ? <EmptyBox text="没有找到匹配的 trace 记录" /> : null}
							</Stack>
						) : null}
					</SectionCard>

					<SectionCard title={`近期状态时间线（${snapshot?.recentActivity.length ?? 0}）`}>
						<div className={styles.scrollList}>
							{(snapshot?.recentActivity ?? []).map((act) => (
								<div key={act.id} className={styles.listItem}>
									<span className={styles.listItemValue}>
										<InlineCode>seq {act.seq}</InlineCode> [{act.kind}] {act.worker} ·{" "}
										{act.tool ? `${act.tool} · ` : ""}
										{act.summary}
									</span>
									<Text className={styles.note}>{formatClock(act.createdAt)}</Text>
								</div>
							))}
							{!snapshot || snapshot.recentActivity.length === 0 ? (
								<Text className={styles.note}>暂无近期状态活动</Text>
							) : null}
						</div>
					</SectionCard>
				</Stack>
			) : null}

			{subTab === "export" ? (
				<SectionCard
					title="导出记录（Markdown 全量报告）"
					note="报告包含全部意图、负结果（已排除/受阻/预算耗尽/已停止）、证据路径与完整血缘边，便于审计与归档复盘。"
				>
					<Stack direction="row" align="center" wrap="wrap" gap="xSmall">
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
						<CopyButton
							density="default"
							hierarchy="secondary"
							disabled={!exportMd}
							value={exportMd}
							data-cyber="graph-export-copy"
							aria-label="复制 Markdown"
							copiedLabel="报告 Markdown 已复制到剪贴板"
							errorLabel="当前环境不支持自动复制，请手动全选复制文本框内容"
							onCopySuccess={() => setNotice("报告 Markdown 已复制到剪贴板")}
							onCopyError={() => setNotice("当前环境不支持自动复制，请手动全选复制文本框内容")}
						>
							复制 Markdown
						</CopyButton>
					</Stack>
					<Field.Root>
						<Field.Label>报告预览</Field.Label>
						<TextArea
							readOnly
							monospace
							rows={20}
							placeholder="点击上方按钮生成报告后在此预览"
							data-cyber="graph-export-preview"
							value={exportMd}
						/>
					</Field.Root>
				</SectionCard>
			) : null}
		</div>
	);
}
