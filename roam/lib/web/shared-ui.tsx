import { Dropdown, Stack } from "@earendil-works/elanor-react";
import type { Context, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { type ThingViewProps, useAction, useComponent, usePopup, useThings } from "@earendil-works/pi-roam/v1/web";
import { LocationPicker, useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { Component, type CSSProperties, type ReactNode, useMemo } from "react";
import type { CyberSessionKind, CyberStateData } from "../../contract.ts";
import { makeOp, type QueuedOpInput } from "../op-types.ts";
import styles from "./cyber-gui.module.css";

export type CyberSelectOption = {
	readonly value: string;
	readonly label: string;
	readonly disabled?: boolean;
};

/** Accessible dropdown built on the host's Elanor Dropdown (Base UI Select): popup is portaled so long option
 *  labels are never clipped by the trigger width or by a modal's overflow. */
export function CyberSelect({
	value,
	options,
	onChange,
	disabled = false,
	ariaLabel,
	dataAttrs,
	style,
}: {
	readonly value: string;
	readonly options: readonly CyberSelectOption[];
	readonly onChange: (value: string) => void;
	readonly disabled?: boolean;
	readonly ariaLabel?: string;
	readonly dataAttrs?: Readonly<Record<string, string>>;
	readonly style?: CSSProperties;
}) {
	const popup = usePopup();
	const items = useMemo(() => {
		const list: CyberSelectOption[] = [...options];
		if (!list.some((o) => o.value === value)) {
			list.unshift({ value, label: value === "" ? "未选择" : value });
		}
		return list;
	}, [options, value]);
	return (
		<Dropdown.Root<string>
			items={items}
			value={value}
			open={popup.open}
			onOpenChange={popup.onOpenChange}
			onValueChange={(next) => {
				if (next !== null && String(next) !== value) onChange(String(next));
			}}
			disabled={disabled}
		>
			<Dropdown.Trigger aria-label={ariaLabel} disabled={disabled} style={style} {...(dataAttrs ?? {})}>
				<Dropdown.Value />
				<Dropdown.Icon />
			</Dropdown.Trigger>
			<Dropdown.Portal>
				<Dropdown.Positioner className={styles.selectPositioner} sideOffset={4}>
					<Dropdown.Popup>
						<Dropdown.List>
							{items.map((item) => (
								<Dropdown.Item
									key={item.value}
									value={item.value}
									disabled={item.disabled === true}
									data-cyber-option={item.value}
								>
									<Dropdown.ItemText>{item.label}</Dropdown.ItemText>
									<Dropdown.ItemIndicator />
								</Dropdown.Item>
							))}
						</Dropdown.List>
					</Dropdown.Popup>
				</Dropdown.Positioner>
			</Dropdown.Portal>
		</Dropdown.Root>
	);
}

export type CyberHubHeld = ThingViewProps<typeof CyberSessionKind, readonly ["cyber", "gui"]>["held"];
export type CyberEditMethods = NonNullable<CyberHubHeld["can"]["edit"]>;
export type HubTabId = "overview" | "scope" | "targets" | "ledger" | "mcp" | "swarm";

export const BUILTIN_MCP_NAMES = ["ghidra", "ida-pro", "rizin", "jadx", "apk", "ipa"] as const;

export const TAB_ITEMS: readonly { id: HubTabId; label: string }[] = [
	{ id: "overview", label: "概览" },
	{ id: "scope", label: "范围护栏" },
	{ id: "targets", label: "目标与执行" },
	{ id: "ledger", label: "证据" },
	{ id: "mcp", label: "逆向工具" },
	{ id: "swarm", label: "蜂群协同" },
];

export function modeLabel(mode: CyberStateData["mode"]): string {
	if (mode === "pentest") return "渗透";
	if (mode === "reverse") return "逆向";
	if (mode === "attribution") return "溯源";
	if (mode === "remediation") return "处置";
	return "未开启";
}

export function mcpNamespace(name: string): string {
	return `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

export function targetBasename(path: string): string {
	return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function useHubActions(held: CyberHubHeld) {
	const action = useAction(held);
	const edit = held.can.edit;
	const runEdit = <T,>(fn: (methods: CyberEditMethods, ctx: Context) => T | Promise<T>) => {
		if (!edit) return Promise.resolve(undefined);
		return action.run((ctx) => fn(edit, ctx));
	};
	const enqueue = (op: QueuedOpInput) =>
		runEdit((methods, ctx) => methods.enqueueOp({ kind: op.kind, payload: op.payload }, ctx));
	return {
		action,
		edit,
		canEdit: edit !== undefined,
		runEdit,
		enqueue,
		refreshMcp: () => enqueue(makeOp.mcpRefresh()),
	};
}

export interface MachineOption {
	id: string;
	name: string;
	kind: string;
}

export function useMachineList(workspace: WorkspaceId): { machines: readonly MachineOption[]; defaultId: string } {
	const listed = useThings(workspace, { kind: Machine });
	return useMemo(() => {
		if (listed.kind !== "ready") return { machines: [], defaultId: "" };
		const machines = listed.rows.map((r) => ({ id: String(r.thing), name: r.name, kind: String(r.kind) }));
		const preferred =
			machines.find((m) => m.kind === "pi.environments.this-device") ??
			machines.find((m) => m.name === "This device") ??
			machines[0];
		return { machines, defaultId: preferred?.id ?? "" };
	}, [listed]);
}

const SEVERITY_COLORS: Record<string, { bg: string; fg: string; label: string }> = {
	critical: { bg: "rgba(220,38,38,0.14)", fg: "#dc2626", label: "严重" },
	high: { bg: "rgba(234,88,12,0.14)", fg: "#ea580c", label: "高危" },
	medium: { bg: "rgba(202,138,4,0.16)", fg: "#ca8a04", label: "中危" },
	low: { bg: "rgba(37,99,235,0.14)", fg: "#2563eb", label: "低危" },
	info: { bg: "rgba(100,116,139,0.16)", fg: "#64748b", label: "信息" },
};

export function SeverityBadge({ severity }: { readonly severity: string }) {
	const key = severity.toLowerCase();
	const c = SEVERITY_COLORS[key] ?? SEVERITY_COLORS.info!;
	return (
		<span className={styles.badge} style={{ background: c.bg, color: c.fg }}>
			{c.label} · {severity}
		</span>
	);
}

const STATUS_COLORS: Record<string, { bg: string; fg: string; label?: string }> = {
	verified: { bg: "rgba(22,163,74,0.14)", fg: "#16a34a", label: "已实证" },
	candidate: { bg: "rgba(217,119,6,0.15)", fg: "#d97706", label: "候选" },
	false_positive: { bg: "rgba(100,116,139,0.15)", fg: "#64748b", label: "误报" },
	fixed: { bg: "rgba(22,163,74,0.14)", fg: "#16a34a", label: "已修复" },
	running: { bg: "rgba(37,99,235,0.14)", fg: "#2563eb", label: "运行中" },
	starting: { bg: "rgba(37,99,235,0.14)", fg: "#2563eb", label: "启动中" },
	checking: { bg: "rgba(37,99,235,0.14)", fg: "#2563eb", label: "检查中" },
	completed: { bg: "rgba(22,163,74,0.14)", fg: "#16a34a", label: "已完成" },
	cancelled: { bg: "rgba(100,116,139,0.15)", fg: "#64748b", label: "已取消" },
	stopped: { bg: "rgba(100,116,139,0.15)", fg: "#64748b", label: "已停止" },
	idle: { bg: "rgba(100,116,139,0.15)", fg: "#64748b", label: "空闲" },
	error: { bg: "rgba(220,38,38,0.14)", fg: "#dc2626", label: "错误" },
	failed: { bg: "rgba(220,38,38,0.14)", fg: "#dc2626", label: "失败" },
	applied: { bg: "rgba(22,163,74,0.14)", fg: "#16a34a", label: "已采纳" },
	rejected: { bg: "rgba(220,38,38,0.14)", fg: "#dc2626", label: "已拒绝" },
	open: { bg: "rgba(217,119,6,0.15)", fg: "#d97706", label: "待处理" },
	proposed: { bg: "rgba(217,119,6,0.15)", fg: "#d97706", label: "待审核" },
};

export function StatusBadge({
	status,
	label,
	...rest
}: {
	readonly status: string;
	readonly label?: string;
	readonly [key: `data-${string}`]: string | undefined;
}) {
	const c = STATUS_COLORS[status] ?? { bg: "rgba(100,116,139,0.15)", fg: "#64748b", label: status };
	return (
		<span className={styles.badge} style={{ background: c.bg, color: c.fg }} {...rest}>
			{label ?? c.label ?? status}
		</span>
	);
}

export function Chip({ children }: { readonly children: ReactNode }) {
	return <span className={styles.chip}>{children}</span>;
}

export function Banner({
	kind = "info",
	children,
	onClose,
	...rest
}: {
	readonly kind?: "info" | "ok" | "error";
	readonly children: ReactNode;
	readonly onClose?: () => void;
	readonly [key: `data-${string}`]: string | undefined;
}) {
	const cls = kind === "error" ? styles.noticeError : kind === "ok" ? styles.noticeOk : styles.noticeInfo;
	return (
		<div className={`${styles.notice} ${cls}`} {...rest}>
			<div style={{ flex: 1, minWidth: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{children}</div>
			{onClose ? (
				<button type="button" className={styles.closeTextButton} aria-label="关闭提示" onClick={onClose}>
					✕
				</button>
			) : null}
		</div>
	);
}

export function EmptyBox({ text }: { readonly text: string }) {
	return (
		<div className={styles.card} style={{ alignItems: "center", textAlign: "center", padding: 20 }}>
			<p className={styles.subtle}>{text}</p>
		</div>
	);
}

export function PermissionHint({ canEdit }: { readonly canEdit: boolean }) {
	if (canEdit) return null;
	return <p className={styles.permissionNote}>当前账号在该工作区没有修改权限（需要 Edit 权限）。</p>;
}

interface BoundaryState {
	error: string | null;
}

export class SafeBoundary extends Component<
	{ readonly children: ReactNode; readonly fallback?: ReactNode },
	BoundaryState
> {
	override state: BoundaryState = { error: null };
	static getDerivedStateFromError(err: unknown): BoundaryState {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	override render() {
		if (this.state.error !== null) {
			return this.props.fallback ?? <Banner kind="error">界面渲染遇到问题：{this.state.error}</Banner>;
		}
		return this.props.children;
	}
}

export function CardActionError({ error }: { readonly error?: string | undefined }) {
	if (!error) return null;
	return <Banner kind="error">{error}</Banner>;
}

/** Session runtime folder display + native folder picker that moves the session location when allowed. */
export function SessionLocationBox({
	session,
	workspace,
	look = "row",
}: {
	readonly session: SessionId;
	readonly workspace: WorkspaceId;
	readonly look?: "row" | "pill" | "icon" | "line";
}) {
	const location = useConversationLocation(session, undefined);
	const agentHold = useSessionAgent(session, [] as const);
	const moveAction = useAction(agentHold.kind === "ready" ? agentHold.held : undefined);
	const Picker = useComponent(LocationPicker);

	const chosen: Location | null = location.kind === "ready" ? location.chosen : null;
	const move = agentHold.kind === "ready" ? agentHold.held.can.configure?.moveLocation : undefined;
	const onPick = (loc: Location) => {
		if (!move) return;
		void moveAction.run((ctx) => move({ location: { machine: loc.machine, folder: loc.folder } }, ctx));
	};

	return (
		<Stack gap="small" align="stretch">
			<div className={styles.rowBetween} style={{ position: "relative" }}>
				<div className={styles.col} style={{ gap: 2, flex: 1 }}>
					<span className={styles.fieldHint}>会话运行目录{chosen ? ` · 机器 ${chosen.machine}` : ""}</span>
					<code className={styles.code} data-cyber-session-folder>
						{chosen ? chosen.folder : location.kind === "loading" ? "读取中…" : "未设置目录"}
					</code>
				</div>
				<SafeBoundary fallback={<span className={styles.mutedSmall}>可在会话标题栏切换目录</span>}>
					{Picker ? (
						<Picker
							workspace={workspace}
							takes="folder"
							value={chosen}
							onChange={move ? onPick : undefined}
							look={look}
						/>
					) : (
						<span className={styles.mutedSmall}>目录选择器暂不可用</span>
					)}
				</SafeBoundary>
			</div>
			{!move && agentHold.kind === "ready" ? (
				<span className={styles.fieldHint}>当前账号没有会话 Configure 权限，位置仅只读显示。</span>
			) : null}
			{moveAction.error ? <Banner kind="error">{moveAction.error}</Banner> : null}
		</Stack>
	);
}

export const makeOpHelpers = makeOp;
