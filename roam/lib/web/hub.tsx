import {
	Button,
	Chip as ElanorChip,
	Heading,
	IconButton,
	Modal,
	Stack,
	Tabs,
	Text,
} from "@earendil-works/elanor-react";
import type { SessionId, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	CloseIcon,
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
import { CONTROL_TABS, type SwarmViewId, TAB_ITEMS } from "./cyber-pane-route.ts";
import styles from "./hub.module.css";
import { LedgerPanel } from "./ledger-panel.tsx";
import { McpPanel } from "./mcp-panel.tsx";
import { OverviewPanel } from "./overview-panel.tsx";
import { ScopePanel } from "./scope-panel.tsx";
import sharedStyles from "./shared.module.css";
import {
	Banner,
	Chip,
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
					<Modal.Popup className={styles.modalPopup}>
						<Stack direction="row" align="center" gap="small" className={styles.modalHeader}>
							<TerminalIcon />
							<Modal.Title className={styles.modalTitle}>{title}</Modal.Title>
							<Modal.Close
								render={<IconButton aria-label="关闭 Cyber 窗口" density="compact" hierarchy="tertiary" />}
							>
								<CloseIcon />
							</Modal.Close>
						</Stack>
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
		<div className={styles.root} data-cyber-hub data-cyber-hub-mode={state.mode}>
			<header className={styles.header}>
				<Stack direction="row" align="center" gap="small" wrap="wrap">
					<PolicyIcon />
					<Heading level={3}>{swarmOnly ? "Cyber 蜂群协同" : "Cyber 安全工作台"}</Heading>
					<ElanorChip.Root
						density="compact"
						semantic={state.mode === "pentest" ? "warning" : "neutral"}
						variant={state.mode === "reverse" ? "outline" : "soft"}
						data-cyber-mode-badge={state.mode}
					>
						<ElanorChip.Label>{modeText}</ElanorChip.Label>
					</ElanorChip.Root>
					{gui.pendingOps.length > 0 ? <Chip>执行中 {gui.pendingOps.length}…</Chip> : null}
					{!inModal ? (
						<Button
							className={styles.headerEnd}
							density="compact"
							hierarchy="tertiary"
							iconStart={<OpenInFullIcon />}
							onClick={() => (onExpand ? onExpand() : setExpandOpen(true))}
							data-cyber-expand-hub
						>
							放大窗口
						</Button>
					) : null}
				</Stack>
				{swarmOnly ? (
					<Text className={sharedStyles.note}>
						{state.engagementName || "未命名"} · {activeMachineName}
					</Text>
				) : (
					<Stack direction="row" align="center" gap="small" wrap="wrap">
						{/* The mode is one of three: Elanor's tabs as the segmented choice. */}
						<Tabs.Root
							className={styles.modeTabs}
							value={state.mode}
							onValueChange={(next) => {
								if (next === "pentest" || next === "reverse" || next === "off") setMode(next);
							}}
						>
							<Tabs.List aria-label="模式">
								<Tabs.Tab
									value="pentest"
									disabled={!canEdit || action.pending}
									data-cyber-mode-button="pentest"
								>
									渗透模式
								</Tabs.Tab>
								<Tabs.Tab
									value="reverse"
									disabled={!canEdit || action.pending}
									data-cyber-mode-button="reverse"
								>
									逆向模式
								</Tabs.Tab>
								<Tabs.Tab value="off" disabled={!canEdit || action.pending} data-cyber-mode-button="off">
									退出模式
								</Tabs.Tab>
							</Tabs.List>
						</Tabs.Root>
						<Text className={sharedStyles.note}>
							{state.engagementName || "未命名"} · {activeMachineName}
						</Text>
					</Stack>
				)}
			</header>

			<div className={styles.body}>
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
					<Tabs.Root
						value={tab}
						onValueChange={(next) => {
							if (
								typeof next === "string" &&
								(TAB_ITEMS as readonly { id: string }[]).some((t) => t.id === next)
							)
								setTab(next as HubTabId);
						}}
					>
						<Tabs.List aria-label="Cyber 功能页签">
							{stripItems.map((t) => (
								<Tabs.Tab key={t.id} value={t.id} data-cyber-tab={t.id}>
									{t.label}
								</Tabs.Tab>
							))}
							{group === "control" ? (
								<Tabs.Tab value="swarm" data-cyber-tab="swarm" onClick={() => navigate("swarm")}>
									蜂群协同 →
								</Tabs.Tab>
							) : null}
						</Tabs.List>
					</Tabs.Root>
				)}

				<div className={styles.body} data-cyber-active-tab={swarmOnly ? "swarm" : tab}>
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
