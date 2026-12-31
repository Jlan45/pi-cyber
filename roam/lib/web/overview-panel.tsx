import {
	Button,
	Card,
	type ChipSemantic,
	Collapsible,
	Field,
	Heading,
	InlineCode,
	Input,
	KeyValue,
	Stack,
	Text,
} from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ChevronRightIcon, ExpandMoreIcon, useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { makeOp } from "../op-types.ts";
import { runStatusLabel } from "./graph-web.ts";
import styles from "./overview-panel.module.css";
import type { CyberEditMethods } from "./shared-ui.tsx";
import {
	Banner,
	Chip,
	type CyberHubHeld,
	CyberSelect,
	type HubTabId,
	modeLabel,
	StatusBadge,
	useHubActions,
	useMachineList,
} from "./shared-ui.tsx";

/** The overview page: the workspace's figures as cards, the mode switch, and the quick actions. */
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
	const [bindOpen, setBindOpen] = useState(false);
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
	const bound = Boolean(state.workspaceDir);
	const modeSemantic: ChipSemantic =
		state.mode === "off" ? "neutral" : state.mode === "pentest" ? "warning" : ("information" as ChipSemantic);
	const modeTitle = state.mode === "pentest" ? "渗透测试" : state.mode === "reverse" ? "逆向工程" : "未开启";

	return (
		<Stack gap="medium" align="stretch" className={styles.root}>
			{!bound ? (
				<Card data-cyber-overview-engage>
					<Stack gap="small" align="stretch">
						<Heading level={4}>绑定或创建 Cyber 工作区目录</Heading>
						<Text className={styles.note}>
							当前会话尚未绑定 Cyber
							文件工作区。可直接在下方新建工作区目录，或绑定已有的工作区文件夹，之后即可在图形界面中使用全部功能。
						</Text>
						<div className={styles.fields}>
							<Field.Root>
								<Field.Label>模式</Field.Label>
								<div className={styles.readOnlyValue}>
									<Chip semantic={modeSemantic}>{modeLabel(state.mode)}</Chip>
								</div>
							</Field.Root>
							<Field.Root>
								<Field.Label>工作区名称</Field.Label>
								<Input value={engageName} onChange={(e) => setEngageName(e.target.value)} />
							</Field.Root>
							<Field.Root>
								<Field.Label>执行机器</Field.Label>
								<CyberSelect
									value={effectiveMachine}
									onChange={setMachineId}
									dataAttrs={{ "data-cyber-inline-machine": "" }}
									options={[
										{ value: "local", label: "本机默认环境 (local)" },
										...machines.filter((m) => m.id !== "local").map((m) => ({ value: m.id, label: m.name })),
									]}
								/>
							</Field.Root>
						</div>
						<Field.Root>
							<Field.Label>新建目录的父目录（workspaceRoot）</Field.Label>
							<Input
								placeholder="例如 ~/cyber-workspaces（服务端将在其下创建工作区）"
								value={rootDir}
								onChange={(e) => setRootDir(e.target.value)}
								data-cyber-inline-root
							/>
						</Field.Root>
						<Stack direction="row" gap="small" wrap="wrap">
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
						</Stack>
						<Collapsible.Root open={bindOpen} onOpenChange={setBindOpen}>
							<Collapsible.Trigger className={styles.trigger}>
								{bindOpen ? <ExpandMoreIcon /> : <ChevronRightIcon />}
								<span>绑定已有目录</span>
							</Collapsible.Trigger>
							<Collapsible.Panel className={styles.triggerPanel}>
								<Stack direction="row" align="center" gap="small" wrap="wrap">
									<Input
										className={styles.grow}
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
								</Stack>
							</Collapsible.Panel>
						</Collapsible.Root>
					</Stack>
				</Card>
			) : null}

			<div className={styles.grid}>
				<Card>
					<Stack gap="xSmall" align="stretch">
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<Text className={styles.label}>当前模式</Text>
							<Chip semantic={modeSemantic} data-cyber-mode-badge-overview>
								{modeLabel(state.mode)}
							</Chip>
						</Stack>
						<Heading level={4}>{modeTitle}</Heading>
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<Button
								density="compact"
								hierarchy={state.mode === "pentest" ? "secondary" : "tertiary"}
								disabled={!canEdit}
								onClick={() => void runEdit((edit, ctx) => edit.setModeGui({ mode: "pentest" }, ctx))}
							>
								进入渗透
							</Button>
							<Button
								density="compact"
								hierarchy={state.mode === "reverse" ? "secondary" : "tertiary"}
								disabled={!canEdit}
								onClick={() => void runEdit((edit, ctx) => edit.setModeGui({ mode: "reverse" }, ctx))}
							>
								进入逆向
							</Button>
						</Stack>
					</Stack>
				</Card>

				<Card
					label="Cyber 工作区"
					value={state.engagementName || "未命名工作区"}
					description={
						<Stack gap="xxSmall" align="stretch">
							<InlineCode className={styles.breakAll}>{state.workspaceDir || "未绑定目录"}</InlineCode>
							<Text className={styles.note}>
								运行时：{state.runtimeName || "local"}{" "}
								{state.machineId ? ` · 机器 ${state.machineId.slice(0, 12)}` : ""}
							</Text>
						</Stack>
					}
				/>

				<Card>
					<Stack gap="xSmall" align="stretch">
						<Text className={styles.label}>授权范围与护栏</Text>
						<Heading level={4}>
							{state.inScope.length} 项范围内 · {state.outOfScope.length} 项排除
						</Heading>
						<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
							<Chip>噪音 {state.noiseProfile}</Chip>
							<Chip>策略 {state.enforcement}</Chip>
						</Stack>
						<Text className={styles.note}>授权状态：{state.authorization}</Text>
						<Stack direction="row" wrap="wrap">
							<Button
								density="compact"
								hierarchy="tertiary"
								iconEnd={<ChevronRightIcon />}
								onClick={() => onNavigate("scope")}
								data-cyber-overview-open="scope"
							>
								查看授权范围
							</Button>
						</Stack>
					</Stack>
				</Card>

				<Card>
					<Stack gap="xSmall" align="stretch">
						<Text className={styles.label}>证据摘要</Text>
						<Heading level={4}>
							{verified} 已实证 · {candidate} 候选
						</Heading>
						<KeyValue.Grid>
							<KeyValue.Key>资产</KeyValue.Key>
							<KeyValue.Value>{ledger.assets.length}</KeyValue.Value>
							<KeyValue.Key>覆盖记录</KeyValue.Key>
							<KeyValue.Value>{ledger.coverageTotal}</KeyValue.Value>
							<KeyValue.Key>缺口</KeyValue.Key>
							<KeyValue.Value>{ledger.coverageGapCount}</KeyValue.Value>
						</KeyValue.Grid>
						<Stack direction="row" wrap="wrap">
							<Button
								density="compact"
								hierarchy="tertiary"
								iconEnd={<ChevronRightIcon />}
								onClick={() => onNavigate("ledger")}
								data-cyber-overview-open="ledger"
							>
								查看证据台账
							</Button>
						</Stack>
					</Stack>
				</Card>

				<Card>
					<Stack gap="xSmall" align="stretch">
						<Text className={styles.label}>逆向 MCP 工具</Text>
						<Heading level={4}>
							{runningMcp} 运行中 / {Math.max(gui.mcpServers.length, 6)} 可用
						</Heading>
						<Text className={styles.note}>
							已登记样本 {state.targets.length} 个 · 自定义 MCP {gui.customMcps.length} 个
						</Text>
						<Stack direction="row" wrap="wrap">
							<Button
								density="compact"
								hierarchy="tertiary"
								iconEnd={<ChevronRightIcon />}
								onClick={() => onNavigate("mcp")}
								data-cyber-overview-open="mcp"
							>
								查看 MCP 工具
							</Button>
						</Stack>
					</Stack>
				</Card>

				<Card>
					<Stack gap="xSmall" align="stretch">
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<Text className={styles.label}>蜂群协同</Text>
							<StatusBadge status={liveBadge} />
						</Stack>
						<Heading level={4}>{activeWorkers} 活跃 worker</Heading>
						<Text className={styles.note}>
							{liveSwarm
								? `${runStatusLabel(liveSwarm.status)} · 排队 ${liveSwarm.open} · ${liveSwarm.facts} 事实 · ${liveSwarm.findings} 漏洞`
								: `黑板：${gui.swarmBoard.facts.length} 事实 · ${gui.swarmBoard.leads.length} 线索 · ${gui.swarmBoard.proposals.length} 提案`}
						</Text>
						<Stack direction="row" wrap="wrap">
							<Button
								density="compact"
								hierarchy="tertiary"
								iconEnd={<ChevronRightIcon />}
								onClick={() => onNavigate("swarm")}
								data-cyber-overview-open="swarm"
							>
								查看蜂群协同
							</Button>
						</Stack>
					</Stack>
				</Card>
			</div>

			<Card>
				<Stack gap="small" align="stretch">
					<Heading level={4}>快捷操作</Heading>
					<Stack direction="row" align="center" gap="small" wrap="wrap">
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!canEdit}
							pending={action.pending}
							onClick={() => void runEdit((edit, ctx) => edit.refreshLedgerGui({}, ctx))}
						>
							刷新证据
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
							hierarchy={bound ? "primary" : "secondary"}
							onClick={() => onNavigate("swarm", state.mode === "reverse" ? "reverse-triage" : "pentest-recon")}
						>
							预设蜂群并去派发 →
						</Button>
					</Stack>
					<Text className={styles.note}>
						所有操作直接写入工作区配置或通过后台队列执行，无需输入命令。
						{session ? "会话位置可在“目标与执行”页修改。" : ""}
					</Text>
					{!canEdit ? <Banner>当前为只读权限，可查看所有面板数据。</Banner> : null}
				</Stack>
			</Card>
		</Stack>
	);
}
