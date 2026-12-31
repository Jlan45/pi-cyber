import { Button } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { makeOp } from "../op-types.ts";
import styles from "./cyber-gui.module.css";
import { runStatusLabel } from "./graph-web.ts";
import type { CyberEditMethods } from "./shared-ui.tsx";
import {
	Banner,
	Chip,
	type CyberHubHeld,
	type HubTabId,
	modeLabel,
	StatusBadge,
	useHubActions,
	useMachineList,
} from "./shared-ui.tsx";

export function OverviewPanel({
	held,
	workspace,
	session,
	onNavigate,
}: {
	readonly held: CyberHubHeld;
	readonly workspace: WorkspaceId;
	readonly session?: SessionId;
	readonly onNavigate: (tab: HubTabId, presetId?: string) => void;
}) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const { runEdit, enqueue, canEdit, action } = useHubActions(held);
	const { machines } = useMachineList(workspace);
	const [bindDir, setBindDir] = useState("");
	const [rootDir, setRootDir] = useState("");
	const [engageName, setEngageName] = useState(state.engagementName || "cyber-workspace");
	const [machineId, setMachineId] = useState(state.machineId || "local");

	const ledger = gui.ledger;
	const verified = ledger.findings.filter((f) => f.status === "verified").length;
	const candidate = ledger.findings.filter((f) => f.status === "candidate").length;
	const runningMcp = gui.mcpServers.filter((s) => s.status === "running").length;
	const readMethods = held.can.edit ?? (held.can as unknown as { read?: CyberEditMethods }).read;
	const overviewAction = useAction();
	const [liveSwarm, setLiveSwarm] = useState<{
		status: string;
		running: number;
		open: number;
		facts: number;
		findings: number;
	} | null>(null);
	const liveBusyRef = useRef(false);
	useEffect(() => {
		const runId = state.swarmRunId;
		if (!runId || !readMethods || typeof document === "undefined") {
			setLiveSwarm(null);
			return;
		}
		let cancelled = false;
		const load = async () => {
			if (liveBusyRef.current) return;
			liveBusyRef.current = true;
			try {
				const res = await overviewAction.overlap((ctx) =>
					readMethods.graphRunSnapshot({ runId, nodeLimit: 1, activityLimit: 1 }, ctx),
				);
				if (cancelled) return;
				if (res.kind === "done" && res.value && typeof res.value === "object") {
					const snap = res.value as unknown as {
						run?: { status?: string } | null;
						counts?: { running: number; open: number; facts: number; findings: number };
					};
					if (snap.run && snap.counts) {
						setLiveSwarm({
							status: snap.run.status ?? "running",
							running: snap.counts.running,
							open: snap.counts.open,
							facts: snap.counts.facts,
							findings: snap.counts.findings,
						});
					}
				}
			} finally {
				liveBusyRef.current = false;
			}
		};
		void load();
		const timer = setInterval(() => void load(), 3000);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [state.swarmRunId, readMethods, overviewAction]);
	const liveBadge = !liveSwarm
		? gui.swarmBoard.status || state.swarmStatus
		: liveSwarm.status === "done"
			? "completed"
			: liveSwarm.status === "stopped"
				? "cancelled"
				: liveSwarm.status === "failed" || liveSwarm.status === "timeout"
					? "failed"
					: "running";
	const activeWorkers = liveSwarm
		? liveSwarm.running
		: gui.swarmBoard.workers.filter((w) => w.status === "running").length;
	const effectiveMachine = machineId || state.machineId || "local";

	return (
		<div className={styles.col}>
			{!state.workspaceDir ? (
				<div className={styles.card}>
					<p className={styles.sectionTitle}>绑定或创建 Cyber 工作区目录</p>
					<p className={styles.subtle}>
						当前会话尚未绑定 Cyber
						文件工作区。可直接在下方新建工作区目录，或绑定已有的工作区文件夹，之后即可在图形界面中使用全部功能。
					</p>
					<div className={styles.gridNarrow}>
						<div className={styles.label}>
							<span>模式</span>
							<p className={styles.input}>{state.mode === "reverse" ? "逆向" : "渗透"}</p>
						</div>
						<label className={styles.label}>
							<span>工作区名称</span>
							<input
								className={styles.input}
								value={engageName}
								onChange={(e) => setEngageName(e.target.value)}
							/>
						</label>
						<label className={styles.label}>
							<span>执行机器</span>
							<select
								className={styles.select}
								value={effectiveMachine}
								onChange={(e) => setMachineId(e.target.value)}
								data-cyber-inline-machine
							>
								<option value="local">本机默认环境 (local)</option>
								{machines
									.filter((m) => m.id !== "local")
									.map((m) => (
										<option key={m.id} value={m.id}>
											{m.name}
										</option>
									))}
							</select>
						</label>
					</div>
					<label className={styles.label}>
						<span>新建目录的父目录（workspaceRoot）</span>
						<input
							className={styles.input}
							placeholder="例如 ~/cyber-workspaces（服务端将在其下创建工作区）"
							value={rootDir}
							onChange={(e) => setRootDir(e.target.value)}
							data-cyber-inline-root
						/>
					</label>
					<div className={styles.row}>
						<Button
							density="compact"
							hierarchy="primary"
							disabled={!canEdit}
							pending={action.pending}
							onClick={() =>
								void runEdit((edit, ctx) =>
									edit.engageGui(
										{
											mode: state.mode === "reverse" ? "reverse" : "pentest",
											machine: effectiveMachine,
											name: engageName.trim() || "cyber-workspace",
											...(rootDir.trim() ? { workspaceRoot: rootDir.trim() } : {}),
										},
										ctx,
									),
								)
							}
							data-cyber-inline-engage
						>
							创建工作区并进入
						</Button>
					</div>
					<details className={styles.details}>
						<summary className={styles.summary}>绑定已有目录</summary>
						<div className={styles.row} style={{ marginTop: 8 }}>
							<input
								className={styles.input}
								style={{ flex: 1, minWidth: 180 }}
								placeholder="已有 Cyber 工作区目录路径"
								value={bindDir}
								onChange={(e) => setBindDir(e.target.value)}
							/>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !bindDir.trim()}
								pending={action.pending}
								onClick={() =>
									void runEdit((edit, ctx) =>
										edit.engageGui(
											{
												mode: state.mode === "reverse" ? "reverse" : "pentest",
												machine: effectiveMachine,
												name: engageName.trim() || "cyber-workspace",
												workspaceDir: bindDir.trim(),
											},
											ctx,
										),
									)
								}
							>
								绑定
							</Button>
						</div>
					</details>
				</div>
			) : null}

			<div className={styles.grid}>
				<div className={styles.card}>
					<div className={styles.cardHeader}>
						<span className={styles.fieldHint}>当前模式</span>
						<span
							className={styles.badge}
							style={{ background: "rgba(217,119,6,0.14)", color: "#d97706" }}
							data-cyber-mode-badge-overview
						>
							{modeLabel(state.mode)}
						</span>
					</div>
					<p className={styles.statValue} style={{ fontSize: 18 }}>
						{state.mode === "pentest" ? "渗透测试" : state.mode === "reverse" ? "逆向工程" : "未开启"}
					</p>
					<div className={styles.row}>
						<Button
							density="compact"
							hierarchy={state.mode === "pentest" ? "primary" : "tertiary"}
							disabled={!canEdit}
							onClick={() => void runEdit((edit, ctx) => edit.setModeGui({ mode: "pentest" }, ctx))}
						>
							进入渗透
						</Button>
						<Button
							density="compact"
							hierarchy={state.mode === "reverse" ? "primary" : "tertiary"}
							disabled={!canEdit}
							onClick={() => void runEdit((edit, ctx) => edit.setModeGui({ mode: "reverse" }, ctx))}
						>
							进入逆向
						</Button>
					</div>
				</div>

				<div className={styles.card}>
					<span className={styles.fieldHint}>Cyber 工作区</span>
					<p className={styles.cardTitle}>{state.engagementName || "未命名工作区"}</p>
					<code className={styles.code}>{state.workspaceDir || "未绑定目录"}</code>
					<span className={styles.mutedSmall}>
						运行时：{state.runtimeName || "local"}{" "}
						{state.machineId ? ` · 机器 ${state.machineId.slice(0, 12)}` : ""}
					</span>
				</div>

				<button
					type="button"
					className={`${styles.card} ${styles.clickableCard}`}
					onClick={() => onNavigate("scope")}
				>
					<span className={styles.fieldHint}>授权范围与护栏</span>
					<p className={styles.statValue} style={{ fontSize: 18 }}>
						{state.inScope.length} 项范围内 · {state.outOfScope.length} 项排除
					</p>
					<div className={styles.row}>
						<Chip>噪音 {state.noiseProfile}</Chip>
						<Chip>策略 {state.enforcement}</Chip>
					</div>
					<span className={styles.mutedSmall}>授权状态：{state.authorization}</span>
				</button>

				<button
					type="button"
					className={`${styles.card} ${styles.clickableCard}`}
					onClick={() => onNavigate("ledger")}
				>
					<span className={styles.fieldHint}>渗透台账摘要</span>
					<p className={styles.statValue} style={{ fontSize: 18 }}>
						{verified} 已实证 · {candidate} 候选
					</p>
					<span className={styles.mutedSmall}>
						资产 {ledger.assets.length} · 覆盖记录 {ledger.coverageTotal} · 缺口 {ledger.coverageGapCount}
					</span>
				</button>

				<button
					type="button"
					className={`${styles.card} ${styles.clickableCard}`}
					onClick={() => onNavigate("mcp")}
				>
					<span className={styles.fieldHint}>逆向 MCP 工具</span>
					<p className={styles.statValue} style={{ fontSize: 18 }}>
						{runningMcp} 运行中 / {Math.max(gui.mcpServers.length, 6)} 可用
					</p>
					<span className={styles.mutedSmall}>
						已登记样本 {state.targets.length} 个 · 自定义 MCP {gui.customMcps.length} 个
					</span>
				</button>

				<button
					type="button"
					className={`${styles.card} ${styles.clickableCard}`}
					onClick={() => onNavigate("swarm")}
				>
					<div className={styles.cardHeader}>
						<span className={styles.fieldHint}>蜂群协同</span>
						<StatusBadge status={liveBadge} />
					</div>
					<p className={styles.statValue} style={{ fontSize: 18 }}>
						{activeWorkers} 活跃 worker
					</p>
					<span className={styles.mutedSmall}>
						{liveSwarm
							? `${runStatusLabel(liveSwarm.status)} · 排队 ${liveSwarm.open} · ${liveSwarm.facts} 事实 · ${liveSwarm.findings} 漏洞`
							: `黑板：${gui.swarmBoard.facts.length} 事实 · ${gui.swarmBoard.leads.length} 线索 · ${gui.swarmBoard.proposals.length} 提案`}
					</span>
				</button>
			</div>

			<div className={styles.card}>
				<p className={styles.sectionTitle}>快捷操作</p>
				<div className={styles.row}>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit}
						pending={action.pending}
						onClick={() => void runEdit((edit, ctx) => edit.refreshLedgerGui({}, ctx))}
					>
						刷新台账
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit}
						pending={action.pending}
						onClick={() => void runEdit((edit, ctx) => edit.renderReportGui({}, ctx))}
					>
						生成渗透报告
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit}
						onClick={() => void enqueue(makeOp.mcpRefresh())}
					>
						刷新 MCP 状态
					</Button>
					<Button
						density="compact"
						hierarchy="primary"
						onClick={() => onNavigate("swarm", state.mode === "reverse" ? "reverse-triage" : "pentest-recon")}
					>
						预设蜂群并去派发 →
					</Button>
				</div>
				<p className={styles.mutedSmall}>
					所有操作直接写入工作区配置或通过后台队列执行，无需输入命令。
					{session ? "会话位置可在“目标与执行”页修改。" : ""}
				</p>
				{!canEdit ? <Banner>当前为只读权限，可查看所有面板数据。</Banner> : null}
			</div>
		</div>
	);
}
