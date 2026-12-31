// Pi Roam Home tile, Cyber app page ("Cyber 任务中心") and Coding rail "New Cyber task" header entry.
// Click/form driven: creates a fresh session workspace, makes its CyberSessionKind thing, engages the workspace
// (and optional initial scope and dual-graph swarm run), then opens the Cyber console or session.

import {
	Button,
	Card,
	Checkbox,
	type ChipSemantic,
	EmptyState,
	Field,
	Heading,
	Input,
	SelectionControlAndLabel,
	Stack,
	Text,
	TextArea,
} from "@earendil-works/elanor-react";
import {
	type Context,
	type FolderPath,
	PI_WORKSPACE,
	sessionOf,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Location, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AppProps,
	CodeIcon,
	HostedView,
	homePath,
	navigate,
	PolicyIcon,
	TerminalIcon,
	useAction,
	useComponent,
	useHeld,
	useMakeIn,
	useMessages,
	useThings,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { SessionFrame } from "@earendil-works/pi-roam/v1/web/coding";
import type { HomeTileProps, PixelGlyph } from "@earendil-works/pi-roam/v1/web/home";
import { firstOffered, ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	CyberApp,
	type CyberMode,
	CyberSessionKind,
	CyberTaskHub,
	CyberView,
	type GuiEngageInput,
} from "../../contract.ts";
import { messages } from "../../messages.ts";
import type { HomeTaskItem } from "../graph/home-api.ts";
import { CyberHomeTasks } from "../graph/home-api.ts";
import styles from "./home.module.css";
import {
	Banner,
	Chip,
	type CyberHubHeld,
	CyberSelect,
	type MachineOption,
	SafeBoundary,
	useHubActions,
	useMachineList,
} from "./shared-ui.tsx";

const NO_READ = [] as const;
const CHILDREN_READ = ["children"] as const;
/** The place under Global that holds every Cyber task's session (keeps them out of the Coding rail's session list). */
const CYBER_HUB_NAME = "Cyber 任务";

/** 5x5 pixel shield glyph in the brand palette (cyan/blue body, yellow keyline, coral cross). */
export const CYBER_HOME_GLYPH: PixelGlyph = {
	columns: 5,
	cells: [
		[0, 0, "cyan"],
		[0, 1, "cyan"],
		[0, 2, "cyan"],
		[0, 3, "cyan"],
		[0, 4, "cyan"],
		[1, 0, "blue"],
		[1, 1, "yellow"],
		[1, 2, "yellow"],
		[1, 3, "yellow"],
		[1, 4, "blue"],
		[2, 0, "blue"],
		[2, 1, "cyan"],
		[2, 2, "coral"],
		[2, 3, "cyan"],
		[2, 4, "blue"],
		[3, 0, "blue"],
		[3, 1, "blue"],
		[3, 2, "coral"],
		[3, 3, "blue"],
		[3, 4, "blue"],
		[4, 1, "cyan"],
		[4, 2, "blue"],
		[4, 3, "cyan"],
	],
};

/** Home launcher tile: draws nothing itself and reports `{ title, glyph, path }` to Home. */
export function CyberHomeTile({ onTile }: HomeTileProps) {
	const { t } = useMessages(messages);
	const title = t("homeTileTitle");
	useLayoutEffect(() => {
		onTile({ title, glyph: CYBER_HOME_GLYPH, path: homePath([], CyberApp) });
	}, [onTile, title]);
	return null;
}

/** Coding rail header button directly below New: the rail's own row shape (as Coding's New), tertiary and compact. */
export function CyberNewTaskRailButton() {
	return (
		<Stack direction="row" align="center" className={styles.railNew} data-cyber="rail-new-cyber-wrap">
			<Button
				className={styles.railNewAction}
				density="compact"
				hierarchy="tertiary"
				iconStart={<PolicyIcon />}
				onClick={() => navigate(homePath([], CyberApp))}
				data-cyber="rail-new-cyber-btn"
			>
				新建 Cyber 任务
			</Button>
		</Stack>
	);
}

function taskRoutePath(init: { workspace: WorkspaceId; thing?: ThingId }, which: "cyber" | "session"): string {
	const base = `/at/w/${encodeURIComponent(String(init.workspace))}`;
	if (which === "cyber" && init.thing) {
		return `${base}/t/${encodeURIComponent(String(init.thing))}?view=${encodeURIComponent(String(CyberView))}`;
	}
	return base;
}

let openRouteFallbackTimer: ReturnType<typeof setTimeout> | undefined;

/** Navigates via the page router's navigate(); falls back to a full load only if address is unchanged after 1s. */
export function openCyberRoutePath(path: string): void {
	if (openRouteFallbackTimer) clearTimeout(openRouteFallbackTimer);
	let beforeHref = "";
	try {
		beforeHref = window.location.href;
	} catch {
		beforeHref = "";
	}
	navigate(path);
	openRouteFallbackTimer = setTimeout(() => {
		openRouteFallbackTimer = undefined;
		try {
			const unchanged = !beforeHref || window.location.href === beforeHref;
			const stillHere = Boolean(document.querySelector('[data-cyber="home-cyber-app"]'));
			if (unchanged && stillHere) window.location.assign(path);
		} catch {
			// Document may be gone after navigation in tests; nothing to do.
		}
	}, 1000);
}

function targetsEmpty(targets: readonly unknown[]): boolean {
	return targets.length === 0;
}

function parseCommaList(raw: string): string[] {
	return [
		...new Set(
			raw
				.split(/[,，、\s]+/)
				.map((s) => s.trim())
				.filter(Boolean),
		),
	];
}

interface PendingTaskInit {
	workspace: WorkspaceId;
	thing: ThingId;
	mode: CyberMode;
	engageArgs: GuiEngageInput;
	inScope: string[];
	swarmGoal: string;
	swarmWorkers: number;
	afterOpen: "cyber" | "session";
}

function FinalizeBody({
	held,
	init,
	onDone,
	onFailed,
}: {
	readonly held: CyberHubHeld;
	readonly init: PendingTaskInit;
	readonly onDone: () => void;
	readonly onFailed: (msg: string) => void;
}) {
	const { runEdit } = useHubActions(held);
	const startedRef = useRef(false);
	const cbsRef = useRef({ onDone, onFailed });
	cbsRef.current = { onDone, onFailed };
	const runEditRef = useRef(runEdit);
	runEditRef.current = runEdit;
	const [step, setStep] = useState("正在创建安全测试工作区目录与 scope.json…");

	useEffect(() => {
		if (startedRef.current) return;
		startedRef.current = true;
		const runEditFn = runEditRef.current;
		void (async () => {
			const res = await runEditFn(async (m, ctx) => {
				await m.engageGui(init.engageArgs, ctx);
				if (init.inScope.length > 0) {
					await m.saveScopeGui({ inScope: init.inScope }, ctx);
				}
				if (init.swarmGoal.trim()) {
					// The form's worker count is kept as the session's swarm default for later starts.
					await m.setSwarmDefaultsGui(
						{ maxConcurrency: init.swarmWorkers, defaultModel: "", thinkingLevel: "" },
						ctx,
					);
					await m.graphStartRun(
						{
							session: String(init.workspace),
							goal: init.swarmGoal.trim(),
							mode: init.mode === "reverse" ? "reverse" : "pentest",
							stopMode: "exhaust_frontier",
							maxWorkers: init.swarmWorkers,
						},
						ctx,
					);
				}
				return true;
			});
			if (!res || res.kind !== "done") {
				const msg =
					res && res.kind === "failed"
						? res.error
						: res && res.kind === "busy"
							? "另一个初始化操作正在进行，请稍候重试。"
							: "初始化未完成（当前账号可能没有 Edit 权限）。";
				cbsRef.current.onFailed(msg);
				return;
			}
			setStep("已创建完成，正在打开页面…（若未自动跳转请点击下方按钮）");
			cbsRef.current.onDone();
		})();
	}, [init]);

	return <Banner data-cyber="home-task-finalizing">{step}</Banner>;
}

function FinalizeCreatedTask({
	init,
	onDone,
	onFailed,
}: {
	readonly init: PendingTaskInit;
	readonly onDone: () => void;
	readonly onFailed: (msg: string) => void;
}) {
	const hold = useHeld(CyberSessionKind.contract, { workspace: init.workspace, thing: init.thing }, NO_READ);
	if (hold.kind === "loading") return <Banner>正在绑定新会话的 Cyber 会话状态…</Banner>;
	if (hold.kind !== "ready") {
		return (
			<Banner kind="error">
				无法读取新建的 Cyber 会话（{hold.kind === "failed" ? hold.error : "权限或加载状态异常"}）。
			</Banner>
		);
	}
	return <FinalizeBody held={hold.held as unknown as CyberHubHeld} init={init} onDone={onDone} onFailed={onFailed} />;
}

/**
 * Full-page Cyber app. An app draws whatever its address names (section 21 "Views, apps and routes"):
 * a session below the hub is drawn by the coding session frame (chat + Cyber side panel), any other focused target
 * by its own view through `HostedView`; no focus (the app's start, or the hub place itself) shows the task center.
 */
export function CyberHomeAppView(props: AppProps) {
	const focus = props.focus;
	const leafKind = props.path.at(-1)?.kind;
	if (focus !== null && focus.kind === "workspace" && leafKind === SessionWorkspace.name) {
		return <SessionFrame session={sessionOf(focus.workspace)} />;
	}
	if (focus !== null && focus.kind !== "workspace") {
		return (
			<HostedView
				target={focus}
				piece={props.route.inner}
				onPiece={(piece, how) =>
					how === "push" ? props.route.go(props.route.value, piece) : props.route.replace(props.route.value, piece)
				}
			/>
		);
	}
	return <CyberHomeContent />;
}

/** The Cyber task center (the app's own page): quick-create form, migration card and recent Swarm tasks. */
function CyberHomeContent() {
	const [mode, setMode] = useState<"pentest" | "reverse">("pentest");
	const [name, setName] = useState("pentest-engagement");
	const nameEdited = useRef(false);
	const [machineId, setMachineId] = useState("");
	const [folder, setFolder] = useState("");
	const [bindExisting, setBindExisting] = useState(false);
	const [inScopeText, setInScopeText] = useState("");
	const [targetPath, setTargetPath] = useState("");
	const [swarmGoal, setSwarmGoal] = useState("");
	const [swarmWorkers, setSwarmWorkers] = useState("3");
	const [modelChoice, setModelChoice] = useState<ModelChoice | null | undefined>(undefined);
	const [afterOpen, setAfterOpen] = useState<"cyber" | "session">("cyber");
	const [localError, setLocalError] = useState<string | null>(null);
	const [pending, setPending] = useState<PendingTaskInit | null>(null);
	const [retryNonce, setRetryNonce] = useState(0);
	const [recentTasks, setRecentTasks] = useState<HomeTaskItem[]>([]);
	const [probedCyber, setProbedCyber] = useState<Record<string, string>>({});
	const [migrating, setMigrating] = useState(false);
	const [migrateNote, setMigrateNote] = useState<string | null>(null);
	const tasksInFlightRef = useRef(false);

	const Picker = useComponent(LocationPicker);
	const ModelPickerView = useComponent(ModelPicker);
	const nearestDefaults = useNearestDefaults(PI_WORKSPACE);
	const defaultModel = nearestDefaults.kind === "ready" ? nearestDefaults.defaults?.model : undefined;
	const offeredModels = useSessionModels(PI_WORKSPACE, "new");
	const modelRows = offeredModels.kind === "ready" ? offeredModels.rows : undefined;
	// Untouched, use the same model a new Coding session would (nearest Session defaults, else the first offered).
	const chosenModel = modelChoice === undefined ? (defaultModel ?? firstOffered(modelRows)) : modelChoice;
	const makeIn = useMakeIn();
	const createAction = useAction();
	const { run: runTasksAction } = useAction();
	const { machines, defaultId } = useMachineList(PI_WORKSPACE);
	const piHold = useWorkspace(PI_WORKSPACE, CHILDREN_READ);
	const rootChildren = piHold.kind === "ready" ? piHold.held.data.children.rows : [];
	const hubId = rootChildren.find((c) => c.kind === CyberTaskHub.name)?.workspace ?? "";
	const rootSessions = rootChildren.filter((c) => c.kind === SessionWorkspace.name && c.presence.kind === "present");
	const onCyberProbe = useCallback((workspace: WorkspaceId, name: string) => {
		setProbedCyber((prev) => (prev[workspace] === name ? prev : { ...prev, [workspace]: name }));
	}, []);
	// The hub's own Workspace (its make tick) lets a new Cyber task session be made right inside it.
	const hubHold = useWorkspace(hubId ? (hubId as WorkspaceId) : undefined, NO_READ);
	const hubMake =
		hubHold.kind === "ready"
			? ((hubHold.held as unknown as { can?: { make?: { makeWorkspace?: unknown } } }).can?.make as
					| { makeWorkspace: (args: unknown, ctx: unknown) => Promise<{ workspace: WorkspaceId }> }
					| undefined)
			: undefined;
	const tasksHold = useHeld(CyberHomeTasks, {}, NO_READ);
	const tasksHoldRef = useRef(tasksHold);
	tasksHoldRef.current = tasksHold;
	const runTasksActionRef = useRef(runTasksAction);
	runTasksActionRef.current = runTasksAction;

	useEffect(() => {
		if (!machineId && defaultId) setMachineId(defaultId);
	}, [machineId, defaultId]);

	const refreshTasks = useCallback(async () => {
		const hold = tasksHoldRef.current;
		if (hold.kind !== "ready" || tasksInFlightRef.current) return;
		tasksInFlightRef.current = true;
		try {
			const ref = hold.held as unknown as {
				list: (args: { limit: number }, ctx: Context) => Promise<unknown>;
			};
			const res = await runTasksActionRef.current(async (ctx) => {
				return (await ref.list({ limit: 30 }, ctx as never)) as HomeTaskItem[];
			});
			if (res.kind === "done" && Array.isArray(res.value)) setRecentTasks(res.value);
		} finally {
			tasksInFlightRef.current = false;
		}
	}, []);

	useEffect(() => {
		void refreshTasks();
		const timer = setInterval(() => void refreshTasks(), 6000);
		return () => clearInterval(timer);
	}, [refreshTasks]);

	const machineOptions: readonly MachineOption[] = machines;
	const pickerValue: Location | null =
		machineId && folder.trim() ? { machine: machineId as MachineId, folder: folder.trim() as FolderPath } : null;

	const pickMode = (next: "pentest" | "reverse") => {
		setMode(next);
		if (!nameEdited.current) setName(next === "pentest" ? "pentest-engagement" : "reverse-engagement");
	};

	const parentMake =
		piHold.kind === "ready"
			? ((piHold.held as unknown as { can?: { make?: { makeWorkspace?: unknown } } }).can?.make as
					| { makeWorkspace: (args: unknown, ctx: unknown) => Promise<{ workspace: WorkspaceId }> }
					| undefined)
			: undefined;
	const parentMove =
		piHold.kind === "ready"
			? ((piHold.held as unknown as { can?: { move?: { moveWorkspace?: unknown } } }).can?.move as
					| {
							moveWorkspace: (
								args: { workspace: WorkspaceId; to: WorkspaceId },
								ctx: unknown,
							) => Promise<unknown>;
					  }
					| undefined)
			: undefined;
	const pendingMigration = rootSessions
		.filter((c) => probedCyber[c.workspace] !== undefined)
		.map((c) => ({ workspace: c.workspace, name: c.name }));

	const migrateSessions = async () => {
		if (targetsEmpty(pendingMigration)) return;
		if (!parentMake?.makeWorkspace || !parentMove?.moveWorkspace) {
			setLocalError("当前账号没有移动工作区的权限（需要在 Global 与目标位置都有 Move 权限）。");
			return;
		}
		const targets = pendingMigration;
		setMigrating(true);
		setMigrateNote(null);
		setLocalError(null);
		try {
			const res = await createAction.run(async (ctx) => {
				let hubWs: WorkspaceId | "" = hubId;
				if (!hubWs) {
					const madeHub = await parentMake.makeWorkspace(
						{ kind: CyberTaskHub.name, name: CYBER_HUB_NAME, input: {} },
						ctx,
					);
					hubWs = madeHub.workspace;
				}
				const moved: string[] = [];
				const failed: string[] = [];
				for (const s of targets) {
					try {
						await parentMove.moveWorkspace({ workspace: s.workspace, to: hubWs }, ctx);
						moved.push(s.name);
					} catch {
						failed.push(s.name);
					}
				}
				return { moved, failed };
			});
			if (res.kind !== "done") {
				setLocalError(res.kind === "failed" ? res.error : "迁移请求未发出（另一个操作正在执行）。");
				return;
			}
			setMigrateNote(
				`已把 ${res.value.moved.length} 个 Cyber 任务移到「${CYBER_HUB_NAME}」空间${
					res.value.failed.length > 0
						? `；${res.value.failed.length} 个未能移动（可能缺少共享或移动权限）：${res.value.failed.join("、")}`
						: ""
				}。`,
			);
		} finally {
			setMigrating(false);
		}
	};

	const submitCreate = async () => {
		setLocalError(null);
		if (!machineId) {
			setLocalError("请等待机器列表加载完成或选择一个执行机器。");
			return;
		}
		if (!parentMake?.makeWorkspace) {
			setLocalError("当前账号没有在此创建会话工作区的权限（需要 Editor）。");
			return;
		}
		const chosenName = name.trim() || (mode === "pentest" ? "pentest-engagement" : "reverse-engagement");
		const cleanFolder = folder.trim();
		if (bindExisting && !cleanFolder) {
			setLocalError("绑定已有目录模式需要填写要绑定的现有目录路径。");
			return;
		}
		if (swarmGoal.trim() && !chosenModel) {
			setLocalError(
				"请先在上方选择任务模型（当前没有可用模型）：没有模型的会话无法运行模型对话，蜂群 Planner/Worker 会启动失败。",
			);
			return;
		}
		const engageArgs: GuiEngageInput = {
			mode,
			machine: machineId,
			name: chosenName,
			...(bindExisting && cleanFolder
				? { workspaceDir: cleanFolder }
				: cleanFolder
					? { workspaceRoot: cleanFolder }
					: {}),
			...(targetPath.trim() ? { targetPath: targetPath.trim() } : {}),
		};
		const sessionInput = {
			model: chosenModel ?? null,
			...(cleanFolder && !bindExisting
				? { location: { kind: "folder", location: { machine: machineId, folder: cleanFolder } } }
				: {}),
		};
		const res = await createAction.run(async (ctx) => {
			// Every Cyber task lives inside the "Cyber 任务" place, so the Coding rail keeps only coding sessions.
			let sessionWs: WorkspaceId | null = null;
			let hubMoved = false;
			let hubNote = "";
			const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
			if (hubMake?.makeWorkspace) {
				// Preferred: make the session directly inside the hub (the parent's Workspace.makeWorkspace).
				try {
					const madeWs = await hubMake.makeWorkspace(
						{ kind: SessionWorkspace.name, name: chosenName, input: sessionInput },
						ctx,
					);
					sessionWs = madeWs.workspace;
					hubMoved = true;
				} catch (err) {
					hubNote = `直接建在「${CYBER_HUB_NAME}」失败：${errText(err)}`;
				}
			}
			if (!sessionWs) {
				// First task (no hub held yet) or the direct make was refused: make it at Global, then move it in.
				const madeWs = await parentMake.makeWorkspace(
					{ kind: SessionWorkspace.name, name: chosenName, input: sessionInput },
					ctx,
				);
				sessionWs = madeWs.workspace;
				let hubWs: WorkspaceId | "" = hubId;
				if (!hubWs) {
					const madeHub = await parentMake.makeWorkspace(
						{ kind: CyberTaskHub.name, name: CYBER_HUB_NAME, input: {} },
						ctx,
					);
					hubWs = madeHub.workspace;
				}
				if (hubWs && parentMove?.moveWorkspace) {
					try {
						await parentMove.moveWorkspace({ workspace: sessionWs, to: hubWs }, ctx);
						hubMoved = true;
					} catch (err) {
						hubNote = `${hubNote ? `${hubNote}；` : ""}移入「${CYBER_HUB_NAME}」失败：${errText(err)}`;
					}
				}
			}
			const made = await makeIn(sessionWs, CyberSessionKind, { name: chosenName, input: { mode } }, ctx);
			return { sessionWs, thing: made.thing, hubMoved, hubNote };
		});
		if (res.kind !== "done") {
			setLocalError(res.kind === "failed" ? res.error : "创建请求未发出（另一个操作正在执行）。");
			return;
		}
		if (!res.value.hubMoved) {
			setMigrateNote(
				`新任务未能移入「${CYBER_HUB_NAME}」空间（仍在 Global 的 Coding 列表里）${res.value.hubNote ? `：${res.value.hubNote}` : "（可能缺少共享或移动权限）"}。`,
			);
		}
		setPending({
			workspace: res.value.sessionWs,
			thing: res.value.thing,
			mode,
			engageArgs,
			inScope: parseCommaList(inScopeText),
			swarmGoal,
			swarmWorkers: Math.max(1, Math.floor(Number(swarmWorkers) || 3)),
			afterOpen,
		});
	};

	const handleInitDone = useCallback(() => {
		if (!pending) return;
		const target = pending;
		setPending(null);
		openCyberRoutePath(taskRoutePath(target, target.afterOpen));
	}, [pending]);
	const handleInitFailed = useCallback((msg: string) => {
		setLocalError(
			`工作区已创建，但初始化未完成：${msg}。可点下方“重试初始化”重试，或用“打开会话聊天 / 打开 Cyber 控制台”手动进入。`,
		);
	}, []);

	const openItem = (item: HomeTaskItem) => {
		const ws = item.session as WorkspaceId;
		openCyberRoutePath(
			taskRoutePath(
				{ workspace: ws, ...(item.thing ? { thing: item.thing as ThingId } : {}) },
				item.thing ? "cyber" : "session",
			),
		);
	};

	const statusLabel = (st: string): string => {
		switch (st) {
			case "running":
				return "运行中";
			case "paused":
				return "已暂停";
			case "done":
				return "已完成";
			case "stopped":
				return "已终止";
			case "failed":
			case "timeout":
				return "失败/超时";
			default:
				return st;
		}
	};
	const statusSemantic = (st: string): ChipSemantic => {
		switch (st) {
			case "running":
				return "neutral";
			case "paused":
				return "warning";
			case "done":
				return "positive";
			case "failed":
			case "timeout":
				return "negative";
			default:
				return "neutral";
		}
	};

	return (
		<div className={styles.root} data-cyber="home-cyber-app">
			<Card>
				<Stack direction="row" align="center" gap="medium" className={styles.headerRow}>
					<PolicyIcon />
					<Stack gap="xSmall" className={styles.grow}>
						<Heading level={2}>Cyber 任务中心</Heading>
						<Text className={styles.note}>
							一键创建独立的会话与安全工作区：授权范围、证据、逆向 MCP 与多 Agent 双图蜂群都绑定到新会话。
						</Text>
					</Stack>
					<Chip>无需斜杠命令 · 全点击完成</Chip>
				</Stack>
			</Card>

			<Card data-cyber="home-quick-create">
				<Stack gap="medium" align="stretch">
					<Stack direction="row" align="stretch" gap="small" wrap="wrap">
						<Card className={styles.mode}>
							<Stack gap="xSmall" align="stretch">
								<Button
									className={styles.modeButton}
									hierarchy={mode === "pentest" ? "secondary" : "tertiary"}
									aria-pressed={mode === "pentest"}
									iconStart={<TerminalIcon />}
									onClick={() => pickMode("pentest")}
									data-cyber="home-mode-pentest"
								>
									渗透测试 Pentest
								</Button>
								<Text className={styles.note}>Scope 护栏、证据、漏洞核验与双图蜂群遍历。</Text>
								{mode === "pentest" ? <Chip semantic="positive">当前模式</Chip> : null}
							</Stack>
						</Card>
						<Card className={styles.mode}>
							<Stack gap="xSmall" align="stretch">
								<Button
									className={styles.modeButton}
									hierarchy={mode === "reverse" ? "secondary" : "tertiary"}
									aria-pressed={mode === "reverse"}
									iconStart={<CodeIcon />}
									onClick={() => pickMode("reverse")}
									data-cyber="home-mode-reverse"
								>
									逆向工程 Reverse
								</Button>
								<Text className={styles.note}>Ghidra / IDA / jadx MCP 复用与多视角逆向蜂群。</Text>
								{mode === "reverse" ? <Chip semantic="positive">当前模式</Chip> : null}
							</Stack>
						</Card>
					</Stack>

					<Field.Root>
						<Field.Label>任务名称</Field.Label>
						<Input
							value={name}
							placeholder="例如 target-login-audit"
							onValueChange={(value) => {
								nameEdited.current = true;
								setName(value);
							}}
							data-cyber="home-task-name"
						/>
					</Field.Root>

					<Field.Root>
						<Field.Label>任务模型（主会话与蜂群 Planner / Worker 共用）</Field.Label>
						{ModelPickerView ? (
							<SafeBoundary
								fallback={
									<Field.Description>
										模型选择器暂不可用；当前默认模型：
										{chosenModel
											? `${chosenModel.model}（${chosenModel.thinking}）`
											: "未选择（无模型的会话无法运行模型对话）"}
									</Field.Description>
								}
							>
								<ModelPickerView
									models={modelRows}
									value={chosenModel ?? null}
									onChange={(choice: ModelChoice) => setModelChoice(choice)}
									variant="field"
									addProvidersAt={PI_WORKSPACE}
								/>
							</SafeBoundary>
						) : (
							<Field.Description>
								当前默认模型：
								{chosenModel
									? `${chosenModel.model}（${chosenModel.thinking}）`
									: "未选择（无模型的会话无法运行模型对话）"}
							</Field.Description>
						)}
					</Field.Root>

					<Field.Root>
						<Field.Label>执行机器与工作区目录</Field.Label>
						<SafeBoundary fallback={<Field.Description>可直接输入下方机器与目录</Field.Description>}>
							{Picker ? (
								<div className={styles.pickerRow}>
									<Picker
										workspace={PI_WORKSPACE}
										takes="folder"
										value={pickerValue}
										onChange={(loc: Location) => {
											setMachineId(String(loc.machine));
											setFolder(loc.folder);
										}}
										look="row"
									/>
								</div>
							) : null}
						</SafeBoundary>
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<CyberSelect
								style={{ inlineSize: 200, maxInlineSize: "100%" }}
								ariaLabel="执行机器"
								value={machineId}
								onChange={setMachineId}
								dataAttrs={{ "data-cyber": "home-task-machine" }}
								options={[
									...(machineId && !machineOptions.some((m) => m.id === machineId)
										? [{ value: machineId, label: `当前机器 (${machineId.slice(0, 8)})` }]
										: []),
									...machineOptions.map((m) => ({ value: m.id, label: m.name })),
								]}
							/>
							<Input
								className={styles.grow}
								placeholder={
									bindExisting ? "现有工作区目录绝对路径（必填）" : "工作区父目录（留空由服务端默认目录创建）"
								}
								aria-label="工作区目录"
								value={folder}
								onValueChange={setFolder}
								data-cyber="home-task-folder"
							/>
						</Stack>
						<SelectionControlAndLabel
							control={
								<Checkbox.Root
									checked={bindExisting}
									onCheckedChange={setBindExisting}
									data-cyber="home-task-bind-existing"
								>
									<Checkbox.Indicator />
								</Checkbox.Root>
							}
						>
							绑定已有工作区目录（不新建子目录，直接复用其中的 scope/证据）
						</SelectionControlAndLabel>
					</Field.Root>

					<Field.Root>
						<Field.Label>初始授权范围 in_scope（可选，逗号或空格分隔域名/IP/CIDR）</Field.Label>
						<Input
							value={inScopeText}
							placeholder="例如 *.example.com, 10.0.0.0/24"
							onValueChange={setInScopeText}
							data-cyber="home-task-scope"
						/>
					</Field.Root>

					{mode === "reverse" ? (
						<Field.Root>
							<Field.Label>初始样本路径（可选，绝对路径或相对路径）</Field.Label>
							<Input
								value={targetPath}
								placeholder="例如 /path/to/app.apk"
								onValueChange={setTargetPath}
								data-cyber="home-task-target"
							/>
						</Field.Root>
					) : null}

					<Field.Root>
						<Field.Label>创建后立即启动多 Agent 蜂群目标（可选——填写后建完即自动跑双图蜂群）</Field.Label>
						<TextArea
							rows={2}
							value={swarmGoal}
							placeholder="留空则只创建工作区与范围；填写后自动启动 Planner + Worker 蜂群遍历所有路径"
							onValueChange={setSwarmGoal}
							data-cyber="home-task-swarm-goal"
						/>
						<Stack direction="row" align="center" gap="small">
							<Text className={styles.note} render={<span />}>
								蜂群并发 worker 数
							</Text>
							<Input
								className={styles.workersInput}
								inputMode="numeric"
								pattern="[0-9]*"
								min={1}
								value={swarmWorkers}
								onValueChange={setSwarmWorkers}
								data-cyber="home-task-workers"
							/>
						</Stack>
					</Field.Root>

					<Field.Root>
						<Field.Label>创建完成后打开</Field.Label>
						<CyberSelect
							value={afterOpen}
							onChange={(v) => setAfterOpen(v as "cyber" | "session")}
							dataAttrs={{ "data-cyber": "home-task-after-open" }}
							options={[
								{ value: "cyber", label: "Cyber 控制台（全屏图控制台 / 证据 / 范围 / MCP）" },
								{ value: "session", label: "会话聊天页（Coding 会话 + Cyber 侧栏）" },
							]}
						/>
					</Field.Root>

					{localError ? (
						<Banner kind="error" data-cyber="home-task-error">
							{localError}
						</Banner>
					) : null}

					{pending ? (
						<Card className={styles.progressCard}>
							<FinalizeCreatedTask
								key={`${pending.thing}-${retryNonce}`}
								init={pending}
								onDone={handleInitDone}
								onFailed={handleInitFailed}
							/>
							<Stack direction="row" align="center" gap="small" wrap="wrap">
								<Button
									density="compact"
									hierarchy="secondary"
									onClick={() => setRetryNonce((n) => n + 1)}
									data-cyber="home-task-retry-init"
								>
									重试初始化
								</Button>
								<Button
									density="compact"
									hierarchy="secondary"
									onClick={() => {
										openCyberRoutePath(taskRoutePath(pending, "session"));
									}}
									data-cyber="home-task-manual-open-session"
								>
									打开会话聊天
								</Button>
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() => {
										openCyberRoutePath(taskRoutePath(pending, "cyber"));
									}}
									data-cyber="home-task-manual-open-cyber"
								>
									打开 Cyber 控制台
								</Button>
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() => {
										setPending(null);
										void refreshTasks();
									}}
								>
									关闭进度提示
								</Button>
							</Stack>
						</Card>
					) : null}

					<Stack direction="row">
						<Button
							hierarchy="primary"
							disabled={createAction.pending || Boolean(pending)}
							pending={createAction.pending || Boolean(pending)}
							onClick={() => void submitCreate()}
							data-cyber="home-task-submit"
						>
							{swarmGoal.trim() ? "创建 Cyber 任务并启动蜂群" : "创建 Cyber 任务"}
						</Button>
					</Stack>
				</Stack>
			</Card>

			{rootSessions.map((s) => (
				<CyberSessionProbe key={s.workspace} workspace={s.workspace} name={s.name} onCyber={onCyberProbe} />
			))}

			{pendingMigration.length > 0 || migrateNote ? (
				<Card data-cyber="home-migrate-card">
					<Stack gap="small" align="stretch">
						<Heading level={3}>把 Cyber 任务从 Coding 列表搬进「{CYBER_HUB_NAME}」空间</Heading>
						<Text className={styles.note}>
							下面这些会话是 Cyber 任务，但目前还挂在 Coding 侧栏的会话列表里；移到「{CYBER_HUB_NAME}
							」空间后，Coding 侧栏里只会剩编码会话，Cyber 任务统一收进这个空间。
						</Text>
						{pendingMigration.length > 0 ? (
							<Stack direction="row" gap="xSmall" wrap="wrap">
								{pendingMigration.map((s) => (
									<Chip key={s.workspace}>{s.name || s.workspace.slice(0, 8)}</Chip>
								))}
							</Stack>
						) : null}
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={migrating || createAction.pending || pendingMigration.length === 0}
								data-cyber="home-migrate-btn"
								onClick={() => void migrateSessions()}
							>
								移到「{CYBER_HUB_NAME}」空间（{pendingMigration.length}）
							</Button>
						</Stack>
						{migrateNote ? (
							<Banner kind="ok" data-cyber="home-migrate-note">
								{migrateNote}
							</Banner>
						) : null}
					</Stack>
				</Card>
			) : null}

			<Card>
				<Stack gap="small" align="stretch">
					<Stack direction="row" align="center" gap="small">
						<Heading level={3}>我可见的蜂群任务记录</Heading>
						<Button
							className={styles.end}
							density="compact"
							hierarchy="tertiary"
							onClick={() => void refreshTasks()}
							data-cyber="home-tasks-refresh"
						>
							刷新
						</Button>
					</Stack>
					{recentTasks.length === 0 ? (
						<EmptyState.Root>
							<EmptyState.Illustration>
								<TerminalIcon aria-hidden />
							</EmptyState.Illustration>
							<EmptyState.Body>
								<EmptyState.Copy>
									<EmptyState.Title level={4}>暂无蜂群任务记录</EmptyState.Title>
								</EmptyState.Copy>
								<Text className={styles.note}>
									可在上方“创建后立即启动多 Agent 蜂群目标”填入目标实现建完即跑，或创建后进入控制台启动。
								</Text>
							</EmptyState.Body>
						</EmptyState.Root>
					) : (
						<Stack gap="xSmall" align="stretch">
							{recentTasks.map((item) => (
								<Stack
									key={item.runId}
									direction="row"
									align="center"
									gap="small"
									className={styles.taskRow}
									data-cyber="home-task-row"
									data-run-id={item.runId}
								>
									<Stack gap="xSmall" className={styles.grow}>
										<Text>{item.goal}</Text>
										<Text className={styles.note}>
											{item.mode === "reverse" ? "逆向" : "渗透"} ·{" "}
											{new Date(item.updatedAt).toLocaleString()}
										</Text>
									</Stack>
									<Chip semantic={statusSemantic(item.status)} data-status={item.status}>
										{statusLabel(item.status)}
									</Chip>
									<Button
										density="compact"
										hierarchy="secondary"
										onClick={() => openItem(item)}
										data-cyber="home-task-open"
									>
										打开
									</Button>
								</Stack>
							))}
						</Stack>
					)}
				</Stack>
			</Card>
		</div>
	);
}

/** Reports a Global session child that is actually a Cyber task (has a CyberSessionKind thing), for the hub migration card. */
function CyberSessionProbe({
	workspace,
	name,
	onCyber,
}: {
	readonly workspace: WorkspaceId;
	readonly name: string;
	readonly onCyber: (workspace: WorkspaceId, name: string) => void;
}) {
	const listed = useThings(workspace, { kind: CyberSessionKind });
	const isCyber = listed.kind === "ready" && listed.rows.length > 0;
	useEffect(() => {
		if (isCyber) onCyber(workspace, name);
	}, [isCyber, workspace, name, onCyber]);
	return null;
}
