import { Button, Modal } from "@earendil-works/elanor-react";
import type { SessionId, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	inEffectOf,
	OpenInFullIcon,
	PolicyIcon,
	TerminalIcon,
	useAction,
	useHeld,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type CyberMode, CyberSessionKind, type GuiEngageInput } from "../../contract.ts";
import styles from "./cyber-gui.module.css";
import { CONTROL_TABS, type SwarmViewId, TAB_ITEMS } from "./cyber-pane-route.ts";
import { LedgerPanel } from "./ledger-panel.tsx";
import { McpPanel } from "./mcp-panel.tsx";
import { OverviewPanel } from "./overview-panel.tsx";
import { ScopePanel } from "./scope-panel.tsx";
import {
	Banner,
	type CyberHubHeld,
	type HubTabId,
	modeLabel,
	PermissionHint,
	useHubActions,
	useMachineList,
} from "./shared-ui.tsx";
import { SwarmPanel } from "./swarm-panel.tsx";
import { TargetsPanel } from "./targets-panel.tsx";
import { WelcomeScreen } from "./welcome.tsx";

const CYBER_READ_GUI = ["cyber", "gui"] as const;

/** Which pages a hub drawing holds: all (the modal), the settings and control pages, or the swarm display alone. */
export type HubGroup = "all" | "control" | "swarm";

export function HubModalFrame({
	open,
	onOpenChange,
	title = "Cyber 安全工作台",
	children,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly title?: string;
	readonly children: React.ReactNode;
}) {
	return (
		<Modal.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
			<Modal.Portal>
				<Modal.Backdrop className={styles.modalBackdrop} />
				<Modal.Viewport className={styles.modalViewport}>
					<Modal.Popup
						className={styles.modalPopup}
						style={{ maxWidth: "min(1120px, 95vw)", width: "95vw", maxHeight: "90vh" }}
					>
						<div className={styles.modalHeader}>
							<div className={styles.row}>
								<TerminalIcon />
								<Modal.Title className={styles.modalTitle}>{title}</Modal.Title>
							</div>
							<Modal.Close className={styles.subTabButton} aria-label="关闭 Cyber 窗口">
								✕ 关闭
							</Modal.Close>
						</div>
						<div className={styles.modalBody}>{children}</div>
					</Modal.Popup>
				</Modal.Viewport>
			</Modal.Portal>
		</Modal.Root>
	);
}

function PendingEngageRunner({
	held,
	args,
	onDone,
}: {
	readonly held: CyberHubHeld;
	readonly args: GuiEngageInput;
	readonly onDone: () => void;
}) {
	const action = useAction(held);
	const ran = useRef(false);
	const edit = held.can.edit;
	useEffect(() => {
		if (ran.current) return;
		ran.current = true;
		if (!edit) {
			onDone();
			return;
		}
		void action.run((ctx) => edit.engageGui(args, ctx)).finally(() => onDone());
	}, [edit, args, action, onDone]);
	return null;
}

export function CyberHubConnected({
	session,
	tab,
	onTabChange,
	onExpand,
	group = "all",
	onOpenSwarm,
	presetRequest,
	swarmView,
	onSwarmViewChange,
}: {
	readonly session: SessionId;
	readonly presetRequest?: { readonly id: string; readonly nonce: number } | null;
	readonly swarmView?: SwarmViewId;
	readonly onSwarmViewChange?: (view: SwarmViewId) => void;
	/** The page shown, controlled by the host (a side pane's route); none: the hub keeps its own. */
	readonly tab?: HubTabId;
	readonly onTabChange?: (tab: HubTabId) => void;
	/** What "放大窗口" does where the host can give the hub more room (a session area opens the full console). */
	readonly onExpand?: () => void;
	/**
	 * Which pages this drawing holds: `all` (the modal: every page in one strip), `control` (the settings and control
	 * pages; the swarm display is another entry) or `swarm` (the display alone).
	 */
	readonly group?: HubGroup;
	/** In a control drawing, where "蜂群协同" goes (the session area's swarm entry, with a goal preset); none: a page of its own. */
	readonly onOpenSwarm?: (presetId?: string) => void;
}) {
	const workspace = session as unknown as WorkspaceId;
	const listed = useThings(workspace, { kind: CyberSessionKind });
	const row = listed.kind === "ready" ? inEffectOf(listed.rows, CyberSessionKind.name) : undefined;
	const params = useMemo(
		() => (row ? { workspace, thing: row.thing as ThingId } : undefined),
		[row?.thing, workspace, row],
	);
	const hold = useHeld(CyberSessionKind.contract, params, CYBER_READ_GUI);
	const { machines, defaultId } = useMachineList(workspace);
	const [pendingEngage, setPendingEngage] = useState<{ key: number; args: GuiEngageInput } | null>(null);
	const clearPendingEngage = useCallback(() => setPendingEngage(null), []);
	const onEngageStarted = useCallback((args: GuiEngageInput) => {
		setPendingEngage({ key: Date.now(), args });
	}, []);

	if (listed.kind === "loading" || (row && hold.kind === "loading")) {
		return (
			<div className={styles.root}>
				<Banner>正在加载 Cyber 工作台与实时状态…</Banner>
			</div>
		);
	}

	if (!row) {
		return (
			<WelcomeScreen
				workspace={workspace}
				session={session}
				defaultMachineId={defaultId}
				machines={machines}
				onEngageStarted={onEngageStarted}
			/>
		);
	}

	if (hold.kind !== "ready") {
		return (
			<div className={styles.root}>
				<Banner kind="error">
					{hold.kind === "failed"
						? `加载 Cyber 工作区失败：${String(hold.error ?? "")}`
						: "当前账号无法读取此会话的 Cyber 工作区（需要 Viewer 权限）。"}
				</Banner>
			</div>
		);
	}

	return (
		<>
			{pendingEngage ? (
				<PendingEngageRunner
					key={pendingEngage.key}
					held={hold.held}
					args={pendingEngage.args}
					onDone={clearPendingEngage}
				/>
			) : null}
			<CyberHubView
				held={hold.held}
				session={session}
				workspace={workspace}
				engagePending={pendingEngage !== null}
				tab={tab}
				onTabChange={onTabChange}
				onExpand={onExpand}
				group={group}
				onOpenSwarm={onOpenSwarm}
				presetRequest={presetRequest}
				swarmView={swarmView}
				onSwarmViewChange={onSwarmViewChange}
			/>
		</>
	);
}

export function CyberHubModal({
	session,
	open,
	onOpenChange,
}: {
	readonly session: SessionId;
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
}) {
	return (
		<HubModalFrame open={open} onOpenChange={onOpenChange} title="Cyber 安全工作台 · 全屏视图">
			{open ? <CyberHubConnected session={session} /> : null}
		</HubModalFrame>
	);
}

export function CyberHubView({
	held,
	workspace,
	session,
	inModal = false,
	engagePending = false,
	tab: controlledTab,
	onTabChange,
	onExpand,
	group = "all",
	onOpenSwarm,
	presetRequest: givenPreset,
	swarmView,
	onSwarmViewChange,
}: {
	readonly held: CyberHubHeld;
	/** A goal preset handed over by another drawing (a control page sending the person to the swarm display). */
	readonly presetRequest?: { readonly id: string; readonly nonce: number } | null;
	readonly workspace: WorkspaceId;
	readonly session?: SessionId;
	readonly inModal?: boolean;
	readonly engagePending?: boolean;
	/** The page shown and where a change goes, when the host owns them (a side pane's route); none: the hub's own state. */
	readonly tab?: HubTabId;
	readonly onTabChange?: (tab: HubTabId) => void;
	/** What "放大窗口" does where the host offers more room; none: the hub's own modal. */
	readonly onExpand?: () => void;
	/** Which pages this drawing holds (`HubGroup`); the modal shows all, a side entry one group. */
	readonly group?: HubGroup;
	/** In the control group, where "蜂群协同" goes; none: the swarm page shows in place. */
	readonly onOpenSwarm?: (presetId?: string) => void;
	/** The swarm view shown and where a change goes, when the host owns them (the swarm pane's route); none: the panel's own. */
	readonly swarmView?: SwarmViewId;
	readonly onSwarmViewChange?: (view: SwarmViewId) => void;
}) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const { runEdit, action, canEdit } = useHubActions(held);
	const [ownTab, setOwnTab] = useState<HubTabId>("overview");
	const tab = controlledTab ?? ownTab;
	const setTab = onTabChange ?? setOwnTab;
	const [expandOpen, setExpandOpen] = useState(false);
	const [ownPreset, setPresetRequest] = useState<{ id: string; nonce: number } | null>(null);
	const presetRequest = givenPreset ?? ownPreset;
	const { defaultId, machines } = useMachineList(workspace);

	const modeText = modeLabel(state.mode);
	const activeMachineName =
		machines.find((m) => m.id === (state.machineId || defaultId))?.name ??
		(state.machineId || defaultId || "默认机器");

	const setMode = (mode: CyberMode) => {
		void runEdit((edit, ctx) =>
			edit.setModeGui({ mode, ...(state.machineId ? { machine: state.machineId } : {}) }, ctx),
		);
	};

	const navigate = (next: HubTabId, presetId?: string) => {
		if (next === "swarm" && onOpenSwarm) {
			onOpenSwarm(presetId);
			return;
		}
		setTab(next);
		if (presetId) setPresetRequest({ id: presetId, nonce: Date.now() });
	};
	const swarmOnly = group === "swarm";
	const stripItems = group === "control" ? CONTROL_TABS : TAB_ITEMS;

	return (
		<div
			className={`${styles.root} ${!inModal && !session ? styles.rootCompact : ""}`}
			data-cyber-hub
			data-cyber-hub-mode={state.mode}
		>
			<div className={styles.topBar}>
				<div className={styles.topBarRow}>
					<div className={styles.titleGroup}>
						<PolicyIcon />
						<h3 className={styles.heading}>{swarmOnly ? "Cyber 蜂群协同" : "Cyber 安全工作台"}</h3>
						<span
							className={styles.badge}
							style={{
								background:
									state.mode === "pentest"
										? "rgba(234,88,12,0.14)"
										: state.mode === "reverse"
											? "rgba(37,99,235,0.14)"
											: "rgba(128,128,128,0.16)",
								color: state.mode === "pentest" ? "#ea580c" : state.mode === "reverse" ? "#2563eb" : "inherit",
							}}
							data-cyber-mode-badge={state.mode}
						>
							{modeText}
						</span>
						{gui.pendingOps.length > 0 ? (
							<span className={styles.chip}>执行中 {gui.pendingOps.length}…</span>
						) : null}
					</div>
					<div className={styles.row}>
						{!inModal ? (
							<Button
								density="compact"
								hierarchy="tertiary"
								iconStart={<OpenInFullIcon />}
								onClick={() => (onExpand ? onExpand() : setExpandOpen(true))}
								data-cyber-expand-hub
							>
								放大窗口
							</Button>
						) : null}
					</div>
				</div>

				{swarmOnly ? null : (
					<div className={styles.topBarRow}>
						<div className={styles.modeGroup}>
							<button
								type="button"
								className={`${styles.modeButton} ${state.mode === "pentest" ? styles.modeButtonActive : ""}`}
								disabled={!canEdit || action.pending}
								onClick={() => setMode("pentest")}
								data-cyber-mode-button="pentest"
							>
								渗透模式
							</button>
							<button
								type="button"
								className={`${styles.modeButton} ${state.mode === "reverse" ? styles.modeButtonActive : ""}`}
								disabled={!canEdit || action.pending}
								onClick={() => setMode("reverse")}
								data-cyber-mode-button="reverse"
							>
								逆向模式
							</button>
							<button
								type="button"
								className={`${styles.modeButton} ${state.mode === "off" ? styles.modeButtonActive : ""}`}
								disabled={!canEdit || action.pending}
								onClick={() => setMode("off")}
								data-cyber-mode-button="off"
							>
								退出模式
							</button>
						</div>
						<span className={styles.mutedSmall}>
							{state.engagementName || "未命名"} · {activeMachineName}
						</span>
					</div>
				)}
				{swarmOnly ? (
					<div className={styles.topBarRow}>
						<span className={styles.mutedSmall}>
							{state.engagementName || "未命名"} · {activeMachineName}
						</span>
					</div>
				) : null}
			</div>

			{engagePending ? <Banner kind="info">正在创建/绑定工作区目录并配置模式、技能与范围，请稍候…</Banner> : null}
			{gui.notice.text ? (
				<Banner
					kind={gui.notice.kind}
					onClose={canEdit ? () => void runEdit((edit, ctx) => edit.dismissNotice({}, ctx)) : undefined}
				>
					{gui.notice.text}
				</Banner>
			) : null}
			{action.error ? <Banner kind="error">{action.error}</Banner> : null}
			<PermissionHint canEdit={canEdit} />

			{swarmOnly ? null : (
				<div className={styles.tabBar} role="tablist" aria-label="Cyber 功能页签">
					{stripItems.map((t) => (
						<button
							key={t.id}
							type="button"
							role="tab"
							aria-selected={tab === t.id}
							className={`${styles.tabButton} ${tab === t.id ? styles.tabButtonActive : ""}`}
							onClick={() => setTab(t.id)}
							data-cyber-tab={t.id}
						>
							{t.label}
						</button>
					))}
					{group === "control" ? (
						<button
							type="button"
							role="tab"
							aria-selected="false"
							className={styles.tabButton}
							onClick={() => navigate("swarm")}
							data-cyber-tab="swarm"
						>
							蜂群协同 →
						</button>
					) : null}
				</div>
			)}

			<div role="tabpanel" className={styles.col} data-cyber-active-tab={swarmOnly ? "swarm" : tab}>
				{!swarmOnly && tab === "overview" ? (
					<OverviewPanel
						held={held}
						workspace={workspace}
						{...(session ? { session } : {})}
						onNavigate={navigate}
					/>
				) : null}
				{!swarmOnly && tab === "scope" ? <ScopePanel held={held} /> : null}
				{!swarmOnly && tab === "targets" ? (
					<TargetsPanel held={held} workspace={workspace} {...(session ? { session } : {})} />
				) : null}
				{!swarmOnly && tab === "ledger" ? <LedgerPanel held={held} /> : null}
				{!swarmOnly && tab === "mcp" ? <McpPanel held={held} /> : null}
				{tab === "swarm" || swarmOnly ? (
					<SwarmPanel
						held={held}
						presetRequest={presetRequest}
						{...(session ? { session: String(session) } : {})}
						{...(swarmView ? { subTab: swarmView, onSubTabChange: onSwarmViewChange } : {})}
					/>
				) : null}
			</div>

			{!inModal ? (
				<HubModalFrame open={expandOpen} onOpenChange={setExpandOpen} title="Cyber 安全工作台 · 放大视图">
					{expandOpen ? (
						<CyberHubView held={held} workspace={workspace} {...(session ? { session } : {})} inModal />
					) : null}
				</HubModalFrame>
			) : null}
		</div>
	);
}
