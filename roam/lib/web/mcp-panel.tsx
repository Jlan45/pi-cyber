import { Button } from "@earendil-works/elanor-react";
import { useMemo, useState } from "react";
import type { CustomMcpEntry, McpServerView } from "../../contract.ts";
import { makeOp } from "../op-types.ts";
import { COMMON_TOOL_PATH_KEYS } from "../role-presets-web.ts";
import styles from "./cyber-gui.module.css";
import {
	BUILTIN_MCP_NAMES,
	Chip,
	type CyberHubHeld,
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

export function McpPanel({ held }: { readonly held: CyberHubHeld }) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const { runEdit, enqueue, canEdit, action } = useHubActions(held);
	const [chosenTarget, setChosenTarget] = useState("");
	const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
	const [expandedReport, setExpandedReport] = useState<Record<string, boolean>>({});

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
		<div className={styles.col}>
			<div className={styles.card}>
				<div className={styles.rowBetween}>
					<div className={styles.row}>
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
					</div>
					{gui.pendingOps.length > 0 ? <Chip>后台队列 {gui.pendingOps.length} 个任务执行中…</Chip> : null}
				</div>
				<div className={styles.row}>
					<label className={styles.label} style={{ flex: 1, minWidth: 200 }}>
						<span>启动 / 重载使用的目标样本</span>
						<select
							className={styles.select}
							value={effectiveTarget}
							onChange={(e) => setChosenTarget(e.target.value)}
							data-cyber-mcp-target
						>
							{state.targets.length === 0 ? (
								<option value="">未指定目标（部分工具如 rizin 可稍后打开）</option>
							) : null}
							{state.targets.map((t) => (
								<option key={t.path} value={t.name}>
									{t.name} ({t.path})
								</option>
							))}
						</select>
					</label>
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
				</div>
				<p className={styles.mutedSmall}>
					点击按钮后操作进入后台队列（约 1 秒内由 worker 执行），卡片状态和工具列表会自动实时更新。命名空间如{" "}
					<code className={styles.monoChip}>mcp__ghidra</code>。
				</p>
			</div>

			<div className={styles.grid}>
				{servers.map((srv) => {
					const busyOp = gui.pendingOps.some((o) => opTouchesServer(o.payload, srv.name));
					const busyStatus = srv.status === "starting" || srv.status === "checking";
					const toolsOpen = expandedTools[srv.name] ?? false;
					const reportOpen = expandedReport[srv.name] ?? false;
					return (
						<div key={srv.name} className={styles.card} data-cyber-mcp-card={srv.name}>
							<div className={styles.cardHeader}>
								<div className={styles.col} style={{ gap: 4 }}>
									<p className={styles.cardTitle}>{srv.name}</p>
									<code className={styles.monoChip}>{mcpNamespace(srv.name)}</code>
								</div>
								<StatusBadge status={srv.status} data-cyber-mcp-status={srv.status} />
							</div>
							<p className={styles.mutedSmall}>{srv.description}</p>
							<div className={styles.row}>
								<Chip>工具数 {srv.toolCount}</Chip>
								{srv.targetName ? <Chip>目标 {srv.targetName}</Chip> : null}
							</div>
							{srv.lastError ? (
								<div className={`${styles.notice} ${styles.noticeError}`} style={{ fontSize: 11.5 }}>
									{srv.lastError}
								</div>
							) : null}
							<div className={styles.row}>
								<Button
									density="compact"
									hierarchy="primary"
									disabled={!canEdit || busyOp || busyStatus || srv.status === "running"}
									onClick={() =>
										void enqueue(makeOp.mcpStart(srv.name, effectiveTarget ? effectiveTarget : undefined))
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
										void enqueue(makeOp.mcpReload(srv.name, effectiveTarget ? effectiveTarget : undefined))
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
							</div>
							<div className={styles.row}>
								{srv.tools.length > 0 ? (
									<Button
										density="compact"
										hierarchy="tertiary"
										onClick={() => setExpandedTools((m) => ({ ...m, [srv.name]: !toolsOpen }))}
									>
										{toolsOpen ? "收起工具列表" : `查看 ${srv.tools.length} 个工具`}
									</Button>
								) : null}
								{srv.checkReport ? (
									<Button
										density="compact"
										hierarchy="tertiary"
										onClick={() => setExpandedReport((m) => ({ ...m, [srv.name]: !reportOpen }))}
									>
										{reportOpen ? "收起诊断报告" : "查看诊断报告"}
									</Button>
								) : null}
							</div>
							{toolsOpen ? (
								<div className={styles.row}>
									{srv.tools.map((t) => (
										<code key={t} className={styles.monoChip}>
											{t}
										</code>
									))}
								</div>
							) : null}
							{reportOpen && srv.checkReport ? <pre className={styles.pre}>{srv.checkReport}</pre> : null}
						</div>
					);
				})}
			</div>

			<div className={styles.card}>
				<p className={styles.sectionTitle}>自定义 MCP 管理（.cyber/tools.json）</p>
				<p className={styles.subtle}>
					添加 stdio MCP 启动命令（路径含空格请用双引号包裹），保存后可在上方卡片中启动，并同步到工作区
					.cyber/tools.json。
				</p>
				{gui.customMcps.length > 0 ? (
					<div className={styles.listBox}>
						{gui.customMcps.map((c) => (
							<div key={c.name} className={styles.listItem}>
								<label className={styles.row} style={{ flex: 1, cursor: "pointer" }}>
									<input
										type="checkbox"
										checked={c.enabled}
										disabled={!canEdit}
										onChange={(e) =>
											setCustomEntries(
												gui.customMcps.map((x) =>
													x.name === c.name ? { ...x, enabled: e.target.checked } : x,
												),
											)
										}
									/>
									<span className={styles.cardTitle}>{c.name}</span>
									<code className={styles.code}>{c.startCommand}</code>
									<span className={styles.mutedSmall}>{c.timeoutSec}s</span>
								</label>
								<Button
									density="compact"
									hierarchy="tertiary"
									disabled={!canEdit}
									onClick={() => setCustomEntries(gui.customMcps.filter((x) => x.name !== c.name))}
								>
									删除
								</Button>
							</div>
						))}
					</div>
				) : null}
				<div className={styles.gridNarrow}>
					<label className={styles.label}>
						<span>名称（字母/数字/连字符）</span>
						<input
							className={styles.input}
							placeholder="例如 my-re-mcp"
							data-cyber-custom-name
							value={customName}
							disabled={!canEdit}
							onChange={(e) => setCustomName(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>启动命令</span>
						<input
							className={styles.input}
							placeholder="例如 npx -y some-mcp 或命令路径参数"
							data-cyber-custom-command
							value={customCommand}
							disabled={!canEdit}
							onChange={(e) => setCustomCommand(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>超时秒数 (5-3600)</span>
						<input
							className={styles.input}
							type="number"
							min={5}
							max={3600}
							value={customTimeout}
							disabled={!canEdit}
							onChange={(e) => setCustomTimeout(e.target.value)}
						/>
					</label>
				</div>
				<div>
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
				</div>
			</div>

			<details className={styles.details}>
				<summary className={styles.summary}>工具路径配置（同步 .cyber/tool-paths.json）</summary>
				<div className={styles.col} style={{ marginTop: 10 }}>
					<p className={styles.mutedSmall}>
						配置 Ghidra、IDA、Rizin 等外部依赖的安装位置；保存后写入工作区配置文件。
					</p>
					<div className={styles.grid}>
						{pathKeys.map((key) => (
							<label key={key} className={styles.label}>
								<span>{labelForKey(key)}</span>
								<input
									className={styles.input}
									placeholder="自动检测 / 未设置"
									value={pathDraft[key] ?? ""}
									disabled={!canEdit}
									onChange={(e) => setPathDraft((d) => ({ ...d, [key]: e.target.value }))}
								/>
							</label>
						))}
					</div>
					<div>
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
					</div>
				</div>
			</details>
		</div>
	);
}
