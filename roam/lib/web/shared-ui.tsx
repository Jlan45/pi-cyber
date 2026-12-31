import {
	type ChipSemantic,
	Dropdown,
	Chip as ElanorChip,
	EmptyState,
	InlineCode,
	Notice,
	Stack,
	Text,
} from "@earendil-works/elanor-react";
import type { Context, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import {
	PolicyIcon,
	type ThingViewProps,
	useAction,
	useComponent,
	usePopup,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { LocationPicker, useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { Component, type CSSProperties, type ReactNode, useMemo } from "react";
import type { CyberSessionKind, CyberStateData } from "../../contract.ts";
import { makeOp, type QueuedOpInput } from "../op-types.ts";
import styles from "./shared.module.css";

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
export { type ControlTabId, type HubTabId, TAB_ITEMS } from "./cyber-pane-route.ts";

export const BUILTIN_MCP_NAMES = ["ghidra", "ida-pro", "rizin", "jadx", "apk", "ipa"] as const;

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

/** Elanor chip semantics for a status: positive = done, warning = pending, negative = failed, neutral = the rest. */
const STATUS_SEMANTICS: Record<string, { readonly semantic: ChipSemantic; readonly label: string }> = {
	verified: { semantic: "positive", label: "已实证" },
	candidate: { semantic: "warning", label: "候选" },
	false_positive: { semantic: "neutral", label: "误报" },
	fixed: { semantic: "positive", label: "已修复" },
	running: { semantic: "neutral", label: "运行中" },
	starting: { semantic: "neutral", label: "启动中" },
	checking: { semantic: "neutral", label: "检查中" },
	completed: { semantic: "positive", label: "已完成" },
	cancelled: { semantic: "neutral", label: "已取消" },
	stopped: { semantic: "neutral", label: "已停止" },
	idle: { semantic: "neutral", label: "空闲" },
	error: { semantic: "negative", label: "错误" },
	failed: { semantic: "negative", label: "失败" },
	applied: { semantic: "positive", label: "已采纳" },
	rejected: { semantic: "negative", label: "已拒绝" },
	open: { semantic: "warning", label: "待处理" },
	proposed: { semantic: "warning", label: "待审核" },
	done: { semantic: "positive", label: "完成" },
	exhausted: { semantic: "warning", label: "穷尽" },
	blocked: { semantic: "negative", label: "受阻" },
	paused: { semantic: "warning", label: "暂停" },
	met: { semantic: "positive", label: "已达成" },
	abandoned: { semantic: "neutral", label: "已放弃" },
};

const SEVERITY_SEMANTICS: Record<string, { readonly semantic: ChipSemantic; readonly label: string }> = {
	critical: { semantic: "negative", label: "严重" },
	high: { semantic: "negative", label: "高危" },
	medium: { semantic: "warning", label: "中危" },
	low: { semantic: "neutral", label: "低危" },
	info: { semantic: "neutral", label: "信息" },
};

function statusChip(
	status: string,
	label: string | undefined,
	rest: Readonly<Record<string, string | undefined>>,
	extra?: Readonly<Record<string, string>>,
) {
	const known = STATUS_SEMANTICS[status];
	return (
		<ElanorChip.Root
			variant="soft"
			density="compact"
			semantic={known?.semantic ?? "neutral"}
			data-status={status}
			{...rest}
			{...(extra ?? {})}
		>
			<ElanorChip.Label>{label ?? known?.label ?? status}</ElanorChip.Label>
		</ElanorChip.Root>
	);
}

/** A finding's severity as a chip (negative / warning / neutral). */
export function SeverityBadge({ severity }: { readonly severity: string }) {
	const known = SEVERITY_SEMANTICS[severity.toLowerCase()];
	return (
		<ElanorChip.Root variant="soft" density="compact" semantic={known?.semantic ?? "neutral"}>
			<ElanorChip.Label>
				{known ? `${known.label} · ` : ""}
				{severity}
			</ElanorChip.Label>
		</ElanorChip.Root>
	);
}

/** A row's status as a chip; `label` overrides the words, the `data-*` rest passes through (`data-cyber-mcp-status`). */
export function StatusBadge({
	status,
	label,
	...rest
}: {
	readonly status: string;
	readonly label?: string;
	readonly [key: `data-${string}`]: string | undefined;
}) {
	return statusChip(status, label, rest);
}

/** A quiet label (a count, a kind): Elanor's soft chip. */
export function Chip({
	children,
	semantic = "neutral",
	...rest
}: {
	readonly children: ReactNode;
	readonly semantic?: ChipSemantic;
	readonly [key: `data-${string}`]: string | undefined;
}) {
	return (
		<ElanorChip.Root variant="soft" density="compact" semantic={semantic} {...rest}>
			<ElanorChip.Label>{children}</ElanorChip.Label>
		</ElanorChip.Root>
	);
}

/** A page's notice: Elanor's `Notice` (negative for an error, information otherwise), dismissible where `onClose` is given. */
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
	return (
		<Notice.Root
			defaultOpen
			semantic={kind === "error" ? "negative" : "information"}
			onOpenChange={(open) => {
				if (!open) onClose?.();
			}}
			{...rest}
		>
			<Notice.Icon />
			<Notice.Detail>
				<Text>{children}</Text>
			</Notice.Detail>
			{onClose ? <Notice.Close aria-label="关闭提示" /> : null}
		</Notice.Root>
	);
}

/** A page with nothing in it yet: Elanor's empty state around one sentence. */
export function EmptyBox({ text, action }: { readonly text: string; readonly action?: ReactNode }) {
	return (
		<EmptyState.Root>
			<EmptyState.Illustration>
				<PolicyIcon aria-hidden />
			</EmptyState.Illustration>
			<EmptyState.Body>
				<EmptyState.Copy>
					<EmptyState.Title level={3}>{text}</EmptyState.Title>
				</EmptyState.Copy>
				{action ? <EmptyState.Actions>{action}</EmptyState.Actions> : null}
			</EmptyState.Body>
		</EmptyState.Root>
	);
}

interface BoundaryState {
	error: string | null;
}

/** Keeps one page's failure to that page: the error as a notice, the rest of the hub standing. */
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

/** An action's error under its form, as a notice. */
export function CardActionError({ error }: { readonly error?: string | undefined }) {
	if (!error) return null;
	return <Banner kind="error">{error}</Banner>;
}

/** What a reader without Edit is told. */
export function PermissionHint({ canEdit }: { readonly canEdit: boolean }) {
	if (canEdit) return null;
	return (
		<Notice.Root defaultOpen semantic="warning">
			<Notice.Icon />
			<Notice.Detail>
				<Text>当前账号在该工作区没有修改权限（需要 Edit 权限）。</Text>
			</Notice.Detail>
		</Notice.Root>
	);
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
			<Stack direction="row" align="center" gap="small" wrap="wrap" className={styles.locationRow}>
				<Stack gap="xxSmall" align="stretch" className={styles.locationText}>
					<Text className={styles.note}>会话运行目录{chosen ? ` · 机器 ${chosen.machine}` : ""}</Text>
					<InlineCode data-cyber-session-folder>
						{chosen ? chosen.folder : location.kind === "loading" ? "读取中…" : "未设置目录"}
					</InlineCode>
				</Stack>
				<SafeBoundary fallback={<Text className={styles.note}>可在会话标题栏切换目录</Text>}>
					{Picker ? (
						<Picker
							workspace={workspace}
							takes="folder"
							value={chosen}
							onChange={move ? onPick : undefined}
							look={look}
						/>
					) : (
						<Text className={styles.note}>目录选择器暂不可用</Text>
					)}
				</SafeBoundary>
			</Stack>
			{!move && agentHold.kind === "ready" ? (
				<Text className={styles.note}>当前账号没有会话 Configure 权限，位置仅只读显示。</Text>
			) : null}
			{moveAction.error ? <Banner kind="error">{moveAction.error}</Banner> : null}
		</Stack>
	);
}

export const makeOpHelpers = makeOp;
