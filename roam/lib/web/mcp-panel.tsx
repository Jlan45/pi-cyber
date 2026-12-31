import {
	Button,
	Card,
	Checkbox,
	CodeSnippet,
	Collapsible,
	Field,
	Heading,
	InlineCode,
	Input,
	SelectionControlAndLabel,
	Stack,
	Text,
} from "@earendil-works/elanor-react";
import { ExpandLessIcon, ExpandMoreIcon } from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import type { CustomMcpEntry, McpServerView } from "../../contract.ts";
import { makeOp } from "../op-types.ts";
import { COMMON_TOOL_PATH_KEYS } from "../role-presets-web.ts";
import styles from "./mcp-panel.module.css";
import {
	Banner,
	BUILTIN_MCP_NAMES,
	Chip,
	type CyberHubHeld,
	CyberSelect,
	mcpNamespace,
	StatusBadge,
	targetBasename,
	useHubActions,
} from "./shared-ui.tsx";

interface MergedServer {
	name: string;
	description: string;
	status: McpServerView["status"];
	toolCount: number;
	tools: readonly string[];
	lastError: string;
	checkReport: string;
	targetName: string;
	view?: McpServerView;
}

function opTouchesServer(payload: string, name: string): boolean {
	try {
		const parsed = JSON.parse(payload) as { name?: unknown };
		return parsed.name === name;
	} catch {
		return false;
	}
}

/** A server card's fold (its tool list or its check report): the toggle is a quiet button with a chevron. */
function ServerFold({
	open,
	onOpenChange,
	label,
	children,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly label: string;
	readonly children: React.ReactNode;
}) {
	return (
		<Collapsible.Root className={styles.fold} open={open} onOpenChange={onOpenChange}>
			<Stack align="start">
				<Collapsible.Trigger
					render={
						<Button
							hierarchy="tertiary"
							density="compact"
							iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
						/>
					}
				>
					{label}
				</Collapsible.Trigger>
			</Stack>
			<Collapsible.Panel className={styles.foldPanel}>{children}</Collapsible.Panel>
		</Collapsible.Root>
	);
}

export function McpPanel({ held }: { readonly held: CyberHubHeld }) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const { runEdit, enqueue, canEdit, action } = useHubActions(held);
	const [chosenTarget, setChosenTarget] = useState("");
	const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
	const [expandedReport, setExpandedReport] = useState<Record<string, boolean>>({});
	const [pathsOpen, setPathsOpen] = useState(false);

	const [customName, setCustomName] = useState("");
	const [customCommand, setCustomCommand] = useState("");
	const [customTimeout, setCustomTimeout] = useState("60");

	const pathsSig = JSON.stringify(gui.toolPaths);
	const [prevPathsSig, setPrevPathsSig] = useState(pathsSig);
	const [pathDraft, setPathDraft] = useState<Record<string, string>>(() =>
		Object.fromEntries(gui.toolPaths.map((e) => [e.key, e.value])),
	);
	if (pathsSig !== prevPathsSig) {
		setPrevPathsSig(pathsSig);
		setPathDraft(Object.fromEntries(gui.toolPaths.map((e) => [e.key, e.value])));
	}

	const activeTarget = state.targets.find((t) => t.path === gui.activeTargetPath) ?? state.targets[0];
	const effectiveTarget = chosenTarget || activeTarget?.name || targetBasename(gui.activeTargetPath);

	const servers: MergedServer[] = useMemo(() => {
		const names: string[] = [...BUILTIN_MCP_NAMES];
		for (const c of gui.customMcps) if (!names.includes(c.name)) names.push(c.name);
		for (const s of gui.mcpServers) if (!names.includes(s.name)) names.push(s.name);
		return names.map((name) => {
			const view = gui.mcpServers.find((s) => s.name === name);
			const custom = gui.customMcps.find((c) => c.name === name);
			return {
				name,
				description:
					view?.description ||
					(custom ? `自定义 MCP（${custom.enabled ? "已启用" : "已停用"}）` : `内置逆向工具 ${name}`),
				status: view?.status ?? "stopped",
				toolCount: view?.toolCount ?? 0,
				tools: view?.tools ?? [],
				lastError: view?.lastError ?? "",
				checkReport: view?.checkReport ?? "",
				targetName: view?.targetName ?? "",
				...(view ? { view } : {}),
			};
		});
	}, [gui.customMcps, gui.mcpServers]);

	const setCustomEntries = (entries: CustomMcpEntry[]) => {
		void runEdit((edit, ctx) => edit.setCustomMcpsGui({ entries }, ctx));
	};

	const addCustom = () => {
		const name = customName.trim();
		const startCommand = customCommand.trim();
		const timeoutSec = Math.min(3600, Math.max(5, Math.round(Number(customTimeout) || 60)));
		if (!name || !startCommand) return;
		if (!/^[A-Za-z0-9_-]+$/.test(name)) {
			// Keep namespace-safe names so MCP tool names stay valid.
			return;
		}
		const next = [
			...gui.customMcps.filter((c) => c.name !== name),
			{ name, startCommand, timeoutSec, enabled: true },
		];
		setCustomEntries(next);
		setCustomName("");
		setCustomCommand("");
	};

	const pathKeys = useMemo(() => {
		const keys = COMMON_TOOL_PATH_KEYS.map((k) => k.key);
		for (const entry of gui.toolPaths) if (!keys.includes(entry.key)) keys.push(entry.key);
		return keys;
	}, [gui.toolPaths]);
	const labelForKey = (key: string) => COMMON_TOOL_PATH_KEYS.find((k) => k.key === key)?.label ?? key;

	const checkAllBusy = gui.pendingOps.some((o) => o.kind === "mcp.check");

	return (
		<Stack className={styles.page} gap="medium" align="stretch">
			<Card>
				<Stack gap="small" align="stretch">
					<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!canEdit}
							onClick={() => void enqueue(makeOp.mcpRefresh())}
							data-cyber-mcp-refresh
						>
							刷新工具状态
						</Button>
						<Button
							density="compact"
							hierarchy="primary"
							disabled={!canEdit || checkAllBusy}
							pending={checkAllBusy}
							onClick={() => void enqueue(makeOp.mcpCheck())}
							data-cyber-mcp-check-all
						>
							一键检查全部
						</Button>
						{gui.pendingOps.length > 0 ? (
							<span className={styles.end}>
								<Chip>后台队列 {gui.pendingOps.length} 个任务执行中…</Chip>
							</span>
						) : null}
					</Stack>
					<Field.Root disabled={!canEdit}>
						<Field.Label>启动 / 重载使用的目标样本</Field.Label>
						<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
							<div className={styles.customRowBody}>
								<CyberSelect
									value={effectiveTarget}
									onChange={setChosenTarget}
									dataAttrs={{ "data-cyber-mcp-target": "" }}
									options={[
										...(state.targets.length === 0
											? [{ value: "", label: "未指定目标（部分工具如 rizin 可稍后打开）" }]
											: []),
										...state.targets.map((t) => ({ value: t.name, label: `${t.name} (${t.path})` })),
									]}
								/>
							</div>
							{activeTarget ? (
								<Button
									density="compact"
									hierarchy="tertiary"
									disabled={!canEdit || gui.activeTargetPath === activeTarget.path}
									onClick={() =>
										void runEdit((edit, ctx) => edit.setActiveTargetGui({ path: activeTarget.path }, ctx))
									}
								>
									设为工作区默认样本
								</Button>
							) : null}
						</Stack>
					</Field.Root>
					<Text className={styles.note}>
						点击按钮后操作进入后台队列（约 1 秒内由 worker 执行），卡片状态和工具列表会自动实时更新。命名空间如{" "}
						<InlineCode>mcp__ghidra</InlineCode>。
					</Text>
				</Stack>
			</Card>

			<ul className={styles.grid}>
				{servers.map((srv) => {
					const busyOp = gui.pendingOps.some((o) => opTouchesServer(o.payload, srv.name));
					const busyStatus = srv.status === "starting" || srv.status === "checking";
					const toolsOpen = expandedTools[srv.name] ?? false;
					const reportOpen = expandedReport[srv.name] ?? false;
					return (
						<li key={srv.name} className={styles.server}>
							<Card data-cyber-mcp-card={srv.name}>
								<Stack gap="small" align="stretch">
									<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
										<Heading level={5}>{srv.name}</Heading>
										<InlineCode>{mcpNamespace(srv.name)}</InlineCode>
										<span className={styles.end}>
											<StatusBadge status={srv.status} data-cyber-mcp-status={srv.status} />
										</span>
									</Stack>
									<Text className={styles.note}>{srv.description}</Text>
									<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
										<Chip>工具数 {srv.toolCount}</Chip>
										{srv.targetName ? <Chip>目标 {srv.targetName}</Chip> : null}
									</Stack>
									{srv.lastError ? <Banner kind="error">{srv.lastError}</Banner> : null}
									<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
										<Button
											density="compact"
											hierarchy="primary"
											disabled={!canEdit || busyOp || busyStatus || srv.status === "running"}
											onClick={() =>
												void enqueue(
													makeOp.mcpStart(srv.name, effectiveTarget ? effectiveTarget : undefined),
												)
											}
											data-cyber-mcp-start
										>
											启动
										</Button>
										<Button
											density="compact"
											hierarchy="tertiary"
											disabled={!canEdit || busyOp || (srv.status !== "running" && srv.status !== "error")}
											onClick={() => void enqueue(makeOp.mcpStop(srv.name))}
											data-cyber-mcp-stop
										>
											停止
										</Button>
										<Button
											density="compact"
											hierarchy="tertiary"
											disabled={!canEdit || busyOp || busyStatus}
											onClick={() =>
												void enqueue(
													makeOp.mcpReload(srv.name, effectiveTarget ? effectiveTarget : undefined),
												)
											}
											data-cyber-mcp-reload
										>
											重载
										</Button>
										<Button
											density="compact"
											hierarchy="secondary"
											disabled={!canEdit || busyStatus}
											onClick={() => {
												void enqueue(makeOp.mcpCheck(srv.name));
												setExpandedReport((m) => ({ ...m, [srv.name]: true }));
											}}
											data-cyber-mcp-check
										>
											诊断
										</Button>
									</Stack>
									{srv.tools.length > 0 ? (
										<ServerFold
											open={toolsOpen}
											onOpenChange={(next) => setExpandedTools((m) => ({ ...m, [srv.name]: next }))}
											label={toolsOpen ? "收起工具列表" : `查看 ${srv.tools.length} 个工具`}
										>
											<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
												{srv.tools.map((t) => (
													<InlineCode key={t}>{t}</InlineCode>
												))}
											</Stack>
										</ServerFold>
									) : null}
									{srv.checkReport ? (
										<ServerFold
											open={reportOpen}
											onOpenChange={(next) => setExpandedReport((m) => ({ ...m, [srv.name]: next }))}
											label={reportOpen ? "收起诊断报告" : "查看诊断报告"}
										>
											<CodeSnippet>{srv.checkReport}</CodeSnippet>
										</ServerFold>
									) : null}
								</Stack>
							</Card>
						</li>
					);
				})}
			</ul>

			<Card>
				<Stack gap="small" align="stretch">
					<Heading level={4}>自定义 MCP 管理（.cyber/tools.json）</Heading>
					<Text className={styles.note}>
						添加 stdio MCP 启动命令（路径含空格请用双引号包裹），保存后可在上方卡片中启动，并同步到工作区
						.cyber/tools.json。
					</Text>
					{gui.customMcps.length > 0 ? (
						<ul className={styles.customRows}>
							{gui.customMcps.map((c) => (
								<li key={c.name} className={styles.customRow}>
									<SelectionControlAndLabel
										className={styles.customRowBody}
										control={
											<Checkbox.Root
												checked={c.enabled}
												disabled={!canEdit}
												onCheckedChange={(enabled: boolean) =>
													setCustomEntries(
														gui.customMcps.map((x) => (x.name === c.name ? { ...x, enabled } : x)),
													)
												}
											>
												<Checkbox.Indicator />
											</Checkbox.Root>
										}
									>
										{c.name}
									</SelectionControlAndLabel>
									<InlineCode className={styles.path}>{c.startCommand}</InlineCode>
									<Text className={styles.note} render={<span />}>
										{c.timeoutSec}s
									</Text>
									<Button
										className={styles.end}
										density="compact"
										hierarchy="tertiary"
										disabled={!canEdit}
										onClick={() => setCustomEntries(gui.customMcps.filter((x) => x.name !== c.name))}
									>
										删除
									</Button>
								</li>
							))}
						</ul>
					) : null}
					<div className={styles.gridNarrow}>
						<Field.Root disabled={!canEdit}>
							<Field.Label>名称（字母/数字/连字符）</Field.Label>
							<Input
								placeholder="例如 my-re-mcp"
								data-cyber-custom-name
								value={customName}
								onValueChange={(next: string) => setCustomName(next)}
							/>
						</Field.Root>
						<Field.Root disabled={!canEdit}>
							<Field.Label>启动命令</Field.Label>
							<Input
								placeholder="例如 npx -y some-mcp 或命令路径参数"
								data-cyber-custom-command
								value={customCommand}
								onValueChange={(next: string) => setCustomCommand(next)}
							/>
						</Field.Root>
						<Field.Root disabled={!canEdit}>
							<Field.Label>超时秒数 (5-3600)</Field.Label>
							<Input
								inputMode="numeric"
								pattern="[0-9]*"
								aria-label="超时秒数 (5-3600)"
								value={customTimeout}
								onValueChange={(next: string) => setCustomTimeout(next)}
							/>
						</Field.Root>
					</div>
					<Stack align="start">
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!canEdit || !customName.trim() || !customCommand.trim()}
							pending={action.pending}
							onClick={addCustom}
							data-cyber-custom-mcp-add
						>
							添加自定义 MCP
						</Button>
					</Stack>
				</Stack>
			</Card>

			<Card padded={false}>
				<Collapsible.Root className={styles.fold} open={pathsOpen} onOpenChange={setPathsOpen}>
					<Collapsible.Trigger
						className={styles.foldTrigger}
						render={<Button hierarchy="tertiary" iconEnd={pathsOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />} />}
					>
						工具路径配置（同步 .cyber/tool-paths.json）
					</Collapsible.Trigger>
					<Collapsible.Panel className={styles.foldPanel}>
						<Stack gap="small" align="stretch">
							<Text className={styles.note}>
								配置 Ghidra、IDA、Rizin 等外部依赖的安装位置；保存后写入工作区配置文件。
							</Text>
							<div className={styles.grid}>
								{pathKeys.map((key) => (
									<Field.Root key={key} disabled={!canEdit}>
										<Field.Label>{labelForKey(key)}</Field.Label>
										<Input
											placeholder="自动检测 / 未设置"
											value={pathDraft[key] ?? ""}
											onValueChange={(next: string) => setPathDraft((d) => ({ ...d, [key]: next }))}
										/>
									</Field.Root>
								))}
							</div>
							<Stack align="start">
								<Button
									density="compact"
									hierarchy="primary"
									disabled={!canEdit}
									pending={action.pending}
									onClick={() =>
										void runEdit((edit, ctx) =>
											edit.setToolPathsGui(
												{
													entries: Object.entries(pathDraft)
														.filter(([, v]) => v.trim())
														.map(([key, value]) => ({ key, value: value.trim() })),
												},
												ctx,
											),
										)
									}
									data-cyber-tool-paths-save
								>
									保存路径配置
								</Button>
							</Stack>
						</Stack>
					</Collapsible.Panel>
				</Collapsible.Root>
			</Card>
		</Stack>
	);
}
