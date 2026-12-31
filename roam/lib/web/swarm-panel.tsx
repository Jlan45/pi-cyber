import { Button } from "@earendil-works/elanor-react";
import { useEffect, useState } from "react";
import { makeOp, type SwarmTaskDraftPayload } from "../op-types.ts";
import {
	defaultTaskDrafts,
	rolesForMode,
	SWARM_PRESETS,
	type SwarmPreset,
	type TaskDraft,
} from "../role-presets-web.ts";
import styles from "./cyber-gui.module.css";
import { Banner, Chip, type CyberHubHeld, EmptyBox, StatusBadge, useHubActions } from "./shared-ui.tsx";

type BoardTab = "facts" | "leads" | "proposals";

export function SwarmPanel({
	held,
	presetRequest,
}: {
	readonly held: CyberHubHeld;
	readonly presetRequest?: { readonly id: string; readonly nonce: number } | null | undefined;
}) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const board = gui.swarmBoard;
	const { runEdit, enqueue, canEdit, action } = useHubActions(held);

	const [draftMode, setDraftMode] = useState<"pentest" | "reverse">(state.mode === "reverse" ? "reverse" : "pentest");
	const [goal, setGoal] = useState(board.goal || "");
	const [tasks, setTasks] = useState<TaskDraft[]>(() =>
		defaultTaskDrafts(state.mode === "reverse" ? "reverse" : "pentest"),
	);
	const [maxConcurrency, setMaxConcurrency] = useState(String(gui.swarmSettings.maxConcurrency || 3));
	const [defaultModel, setDefaultModel] = useState(gui.swarmSettings.defaultModel);
	const [thinkingLevel, setThinkingLevel] = useState(gui.swarmSettings.thinkingLevel || "medium");
	const [directive, setDirective] = useState("");
	const [targetWorker, setTargetWorker] = useState("");
	const [priority, setPriority] = useState<"normal" | "high">("normal");
	const [boardTab, setBoardTab] = useState<BoardTab>("facts");

	const settingsSig = JSON.stringify(gui.swarmSettings);
	const [prevSettingsSig, setPrevSettingsSig] = useState(settingsSig);
	if (settingsSig !== prevSettingsSig) {
		setPrevSettingsSig(settingsSig);
		setMaxConcurrency(String(gui.swarmSettings.maxConcurrency || 3));
		setDefaultModel(gui.swarmSettings.defaultModel);
		setThinkingLevel(gui.swarmSettings.thinkingLevel || "medium");
	}

	const applyPreset = (p: SwarmPreset) => {
		setDraftMode(p.mode);
		setGoal(p.goal);
		setTasks(p.tasks.map((t) => ({ ...t })));
	};

	useEffect(() => {
		if (!presetRequest) return;
		const preset = SWARM_PRESETS.find((p) => p.id === presetRequest.id) ?? SWARM_PRESETS[0];
		if (!preset) return;
		setDraftMode(preset.mode);
		setGoal(preset.goal);
		setTasks(preset.tasks.map((t) => ({ ...t })));
	}, [presetRequest]);

	const roleOptions = rolesForMode(draftMode);
	const runId = board.runId || state.swarmRunId;
	const activeWorkers = board.workers.filter(
		(w) => w.status === "running" || w.status === "pending" || w.status === "starting",
	).length;

	const updateTask = (idx: number, patch: Partial<TaskDraft>) => {
		setTasks((list) => list.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
	};

	const dispatch = () => {
		const payloadTasks: SwarmTaskDraftPayload[] = tasks.map((t) => ({
			role: t.role,
			title: t.title.trim() || t.role,
			prompt: t.prompt.trim(),
			...(draftMode === "pentest" && t.subScopeText.trim() ? { subScopeText: t.subScopeText.trim() } : {}),
			...(draftMode === "reverse" && t.targetName.trim() ? { targetName: t.targetName.trim() } : {}),
			...(draftMode === "reverse" && t.focusArea.trim() ? { focusArea: t.focusArea.trim() } : {}),
		}));
		void enqueue(
			makeOp.swarmDispatch({
				goal: goal.trim(),
				tasks: payloadTasks,
				maxConcurrency: Math.min(5, Math.max(1, Number(maxConcurrency) || 3)),
				...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
				...(thinkingLevel.trim() ? { thinkingLevel: thinkingLevel.trim() } : {}),
			}),
		);
	};

	const switchMode = (next: "pentest" | "reverse") =>
		void runEdit((edit, ctx) => edit.setModeGui({ mode: next }, ctx));

	return (
		<div className={styles.col}>
			<div className={styles.card}>
				<p className={styles.sectionTitle}>蜂群默认参数</p>
				<div className={styles.gridNarrow}>
					<label className={styles.label}>
						<span>最大并发数 (1-5)</span>
						<select
							className={styles.select}
							value={maxConcurrency}
							disabled={!canEdit}
							onChange={(e) => setMaxConcurrency(e.target.value)}
						>
							{[1, 2, 3, 4, 5].map((n) => (
								<option key={n} value={String(n)}>
									{n}
								</option>
							))}
						</select>
					</label>
					<label className={styles.label}>
						<span>默认模型（留空继承主会话）</span>
						<input
							className={styles.input}
							placeholder="例如 anthropic/claude-sonnet-4-5"
							value={defaultModel}
							disabled={!canEdit}
							onChange={(e) => setDefaultModel(e.target.value)}
						/>
					</label>
					<label className={styles.label}>
						<span>思考深度 thinking_level</span>
						<select
							className={styles.select}
							value={thinkingLevel}
							disabled={!canEdit}
							onChange={(e) => setThinkingLevel(e.target.value)}
						>
							{["off", "minimal", "low", "medium", "high", "xhigh"].map((v) => (
								<option key={v} value={v}>
									{v}
								</option>
							))}
						</select>
					</label>
				</div>
				<div>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit}
						pending={action.pending}
						onClick={() =>
							void runEdit((edit, ctx) =>
								edit.setSwarmDefaultsGui(
									{
										maxConcurrency: Math.min(5, Math.max(1, Number(maxConcurrency) || 3)),
										defaultModel: defaultModel.trim(),
										thinkingLevel,
									},
									ctx,
								),
							)
						}
						data-cyber-swarm-save-defaults
					>
						保存默认配置
					</Button>
				</div>
			</div>

			<div className={styles.card}>
				<div className={styles.cardHeader}>
					<p className={styles.sectionTitle}>快速预设模板</p>
					<span className={styles.mutedSmall}>点击载入分工草稿，可再修改</span>
				</div>
				<div className={styles.row}>
					{SWARM_PRESETS.map((p) => (
						<Button
							key={p.id}
							density="compact"
							hierarchy="secondary"
							onClick={() => applyPreset(p)}
							data-cyber-swarm-preset={p.id}
						>
							{p.label}
						</Button>
					))}
				</div>
			</div>

			<div className={styles.card}>
				<div className={styles.cardHeader}>
					<p className={styles.sectionTitle}>任务编排</p>
					<div className={styles.pillSelect}>
						<button
							type="button"
							className={`${styles.subTabButton} ${draftMode === "pentest" ? styles.subTabActive : ""}`}
							onClick={() => setDraftMode("pentest")}
						>
							渗透分工
						</button>
						<button
							type="button"
							className={`${styles.subTabButton} ${draftMode === "reverse" ? styles.subTabActive : ""}`}
							onClick={() => setDraftMode("reverse")}
						>
							逆向分工
						</button>
					</div>
				</div>

				<label className={styles.label}>
					<span>蜂群目标 goal</span>
					<textarea
						className={styles.textarea}
						rows={2}
						placeholder="例如：对授权范围内的 Web 资产进行侦察与漏洞验证并交叉审计证据"
						value={goal}
						onChange={(e) => setGoal(e.target.value)}
						data-cyber-swarm-goal
					/>
				</label>

				{tasks.length === 0 ? <EmptyBox text="尚未添加任何子任务，点击下方“添加任务”或选择上方预设。" /> : null}
				{tasks.map((t, idx) => (
					<div key={`${idx}-${t.role}`} className={styles.card} style={{ background: "rgba(128,128,128,0.05)" }}>
						<div className={styles.rowBetween}>
							<div className={styles.row} style={{ flex: 1 }}>
								<span className={styles.chip}>#{idx + 1}</span>
								<select
									className={styles.select}
									style={{ width: 210 }}
									aria-label={`任务 ${idx + 1} 角色`}
									value={t.role}
									onChange={(e) => {
										const opt = roleOptions.find((o) => o.role === e.target.value);
										updateTask(idx, {
											role: e.target.value,
											...(opt && !t.title.trim() ? { title: `${opt.label}任务` } : {}),
											...(opt && !t.prompt.trim() ? { prompt: opt.defaultPrompt } : {}),
										});
									}}
								>
									{!roleOptions.some((o) => o.role === t.role) ? (
										<option value={t.role}>{t.role}</option>
									) : null}
									{roleOptions.map((o) => (
										<option key={o.role} value={o.role}>
											{o.label} ({o.role})
										</option>
									))}
								</select>
								<input
									className={styles.input}
									style={{ flex: 1, minWidth: 160 }}
									placeholder="任务标题"
									aria-label={`任务 ${idx + 1} 标题`}
									value={t.title}
									onChange={(e) => updateTask(idx, { title: e.target.value })}
								/>
							</div>
							<Button
								density="compact"
								hierarchy="tertiary"
								disabled={tasks.length <= 1}
								onClick={() => setTasks((list) => list.filter((_, i) => i !== idx))}
							>
								移除任务
							</Button>
						</div>
						<label className={styles.label}>
							<span>任务指令 prompt</span>
							<textarea
								className={styles.textarea}
								rows={3}
								value={t.prompt}
								onChange={(e) => updateTask(idx, { prompt: e.target.value })}
							/>
						</label>
						{draftMode === "pentest" ? (
							<label className={styles.label}>
								<span>子范围 sub_scope（可选，逗号分隔）</span>
								<input
									className={styles.input}
									placeholder="留空使用会话全局授权范围"
									value={t.subScopeText}
									onChange={(e) => updateTask(idx, { subScopeText: e.target.value })}
								/>
							</label>
						) : (
							<div className={styles.gridNarrow}>
								<label className={styles.label}>
									<span>目标样本名称 target_name</span>
									<input
										className={styles.input}
										placeholder="默认使用当前样本"
										value={t.targetName}
										onChange={(e) => updateTask(idx, { targetName: e.target.value })}
									/>
								</label>
								<label className={styles.label}>
									<span>聚焦模块 focus_area</span>
									<input
										className={styles.input}
										placeholder="例如 登录签名校验 / 网络协议层"
										value={t.focusArea}
										onChange={(e) => updateTask(idx, { focusArea: e.target.value })}
									/>
								</label>
							</div>
						)}
					</div>
				))}

				<div className={styles.row}>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={() => {
							const opt = roleOptions[0];
							if (!opt) return;
							setTasks((list) => [
								...list,
								{
									role: opt.role,
									title: `${opt.label}任务`,
									prompt: opt.defaultPrompt,
									subScopeText: "",
									targetName: "",
									focusArea: "",
								},
							]);
						}}
					>
						添加任务
					</Button>
					<Button
						hierarchy="primary"
						density="compact"
						disabled={!canEdit || !goal.trim() || tasks.length === 0 || action.pending || state.mode === "off"}
						pending={action.pending}
						onClick={dispatch}
						data-cyber-swarm-dispatch
					>
						派发蜂群
					</Button>
					{tasks.some((t) => !t.prompt.trim()) ? (
						<span className={styles.fieldHint}>每个任务都需要填写指令</span>
					) : null}
				</div>

				{state.mode === "off" ? (
					<Banner>
						当前模式为关闭，无法派发蜂群。
						<div className={styles.row} style={{ marginTop: 6 }}>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit}
								onClick={() => switchMode("pentest")}
							>
								进入渗透模式
							</Button>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit}
								onClick={() => switchMode("reverse")}
							>
								进入逆向模式
							</Button>
						</div>
					</Banner>
				) : state.mode !== draftMode ? (
					<Banner kind="info">
						当前会话模式为 {state.mode === "pentest" ? "渗透" : "逆向"}，本草稿为{" "}
						{draftMode === "pentest" ? "渗透" : "逆向"} 分工。
						<Button
							density="compact"
							hierarchy="tertiary"
							disabled={!canEdit}
							onClick={() => switchMode(draftMode)}
							style={{ marginLeft: 8 }}
						>
							切换到对应模式
						</Button>
					</Banner>
				) : null}
			</div>

			<div className={styles.card}>
				<div className={styles.rowBetween}>
					<div className={styles.row}>
						<p className={styles.sectionTitle}>运行监控</p>
						<StatusBadge status={board.status || state.swarmStatus} />
						{runId ? <code className={styles.monoChip}>{runId}</code> : null}
						{activeWorkers > 0 ? <Chip>{activeWorkers} 个 worker 活跃</Chip> : null}
					</div>
					<div className={styles.row}>
						<Button
							density="compact"
							hierarchy="secondary"
							disabled={!canEdit}
							onClick={() => void enqueue(makeOp.swarmRefresh(runId ? runId : undefined))}
							data-cyber-swarm-refresh
						>
							刷新状态与黑板
						</Button>
						<Button
							density="compact"
							hierarchy="secondary"
							semantic="negative"
							disabled={!canEdit || !runId}
							onClick={() => void enqueue(makeOp.swarmCancel(runId ? runId : undefined))}
							data-cyber-swarm-cancel-all
						>
							全部取消
						</Button>
					</div>
				</div>
				{board.goal ? <p className={styles.subtle}>目标：{board.goal}</p> : null}
				{board.summaryText ? <pre className={styles.pre}>{board.summaryText}</pre> : null}

				{board.workers.length === 0 ? (
					<p className={styles.subtle}>
						暂无运行中的 worker。派发蜂群后可在此查看进度、取消 worker 或下发指导指令。
					</p>
				) : (
					<div className={styles.grid}>
						{board.workers.map((w) => (
							<div key={w.workerId} className={styles.card}>
								<div className={styles.cardHeader}>
									<div className={styles.col} style={{ gap: 3 }}>
										<span className={styles.cardTitle}>{w.title || w.role}</span>
										<span className={styles.mutedSmall}>
											{w.role} · {w.workerId.slice(0, 16)}
										</span>
									</div>
									<StatusBadge status={w.status} />
								</div>
								{w.report ? (
									<pre className={styles.pre} style={{ maxHeight: 160 }}>
										{w.report}
									</pre>
								) : null}
								<div>
									<Button
										density="compact"
										hierarchy="tertiary"
										disabled={!canEdit}
										onClick={() => void enqueue(makeOp.swarmCancel(runId || undefined, w.workerId))}
									>
										取消此 worker
									</Button>
								</div>
							</div>
						))}
					</div>
				)}

				<div className={styles.col} style={{ borderTop: "1px solid rgba(128,128,128,0.16)", paddingTop: 10 }}>
					<p className={styles.sectionTitle}>下发指导指令</p>
					<div className={styles.row}>
						<input
							className={styles.input}
							style={{ flex: 2, minWidth: 180 }}
							placeholder="例如：优先分析已发现的鉴权接口，避免重复扫描端口"
							value={directive}
							onChange={(e) => setDirective(e.target.value)}
						/>
						<select
							className={styles.select}
							style={{ width: 170 }}
							aria-label="指导目标 worker"
							value={targetWorker}
							onChange={(e) => setTargetWorker(e.target.value)}
						>
							<option value="">全部广播</option>
							{board.workers.map((w) => (
								<option key={w.workerId} value={w.workerId}>
									{w.role} ({w.workerId.slice(0, 8)})
								</option>
							))}
						</select>
						<select
							className={styles.select}
							style={{ width: 105 }}
							aria-label="指令优先级"
							value={priority}
							onChange={(e) => setPriority(e.target.value === "high" ? "high" : "normal")}
						>
							<option value="normal">普通</option>
							<option value="high">高优先级</option>
						</select>
						<Button
							density="compact"
							hierarchy="primary"
							disabled={!canEdit || !directive.trim()}
							onClick={() => {
								void enqueue(
									makeOp.swarmDirective({
										message: directive.trim(),
										...(targetWorker ? { targetWorker } : {}),
										...(runId ? { runId } : {}),
										priority,
									}),
								);
								setDirective("");
							}}
						>
							下发指导指令
						</Button>
					</div>
				</div>
			</div>

			<div className={styles.card}>
				<div className={styles.rowBetween}>
					<p className={styles.sectionTitle}>共享黑板</p>
					<div className={styles.pillSelect}>
						{[
							{ id: "facts", label: `事实 (${board.facts.length})` },
							{ id: "leads", label: `线索 (${board.leads.length})` },
							{ id: "proposals", label: `提案 (${board.proposals.length})` },
						].map((t) => (
							<button
								key={t.id}
								type="button"
								className={`${styles.subTabButton} ${boardTab === t.id ? styles.subTabActive : ""}`}
								onClick={() => setBoardTab(t.id as BoardTab)}
							>
								{t.label}
							</button>
						))}
					</div>
				</div>

				{boardTab === "facts" ? (
					board.facts.length === 0 ? (
						<p className={styles.subtle}>黑板暂无事实记录。</p>
					) : (
						<div className={styles.scrollList}>
							{board.facts.map((f) => (
								<div key={f.seq} className={styles.listItem} style={{ alignItems: "flex-start" }}>
									<div className={styles.col} style={{ flex: 1 }}>
										<div className={styles.row}>
											<code className={styles.monoChip}>{f.key}</code>
											{f.conflict ? (
												<span
													className={styles.badge}
													style={{ background: "rgba(220,38,38,0.14)", color: "#dc2626" }}
												>
													冲突
												</span>
											) : null}
										</div>
										<span className={styles.subtle}>{f.summary}</span>
									</div>
									<span className={styles.mutedSmall}>
										{f.author} · 确认 {f.confirmations}
									</span>
								</div>
							))}
						</div>
					)
				) : null}

				{boardTab === "leads" ? (
					board.leads.length === 0 ? (
						<p className={styles.subtle}>黑板暂无线索。</p>
					) : (
						<div className={styles.scrollList}>
							{board.leads.map((l) => (
								<div key={l.seq} className={styles.card} style={{ padding: 9 }}>
									<div className={styles.row}>
										<Chip>优先级 {l.priority}</Chip>
										{l.targetRole ? <Chip>目标角色 {l.targetRole}</Chip> : null}
									</div>
									<p className={styles.subtle}>{l.summary}</p>
									{l.nextAction ? <p className={styles.fieldHint}>下一步：{l.nextAction}</p> : null}
								</div>
							))}
						</div>
					)
				) : null}

				{boardTab === "proposals" ? (
					board.proposals.length === 0 ? (
						<p className={styles.subtle}>暂无修改提案。</p>
					) : (
						<div className={styles.scrollList}>
							{board.proposals.map((p) => {
								const decided = p.status === "applied" || p.status === "rejected";
								return (
									<div key={p.seq} className={styles.card} style={{ padding: 9 }}>
										<div className={styles.rowBetween}>
											<div className={styles.row}>
												<span className={styles.chip}>#{p.seq}</span>
												<code className={styles.monoChip}>{p.action}</code>
												<StatusBadge status={p.status} />
											</div>
											<div className={styles.row}>
												<Button
													density="compact"
													hierarchy="secondary"
													disabled={!canEdit || decided}
													onClick={() =>
														void enqueue(
															makeOp.swarmProposal({
																seq: p.seq,
																decision: "applied",
																...(runId ? { runId } : {}),
															}),
														)
													}
												>
													标记已采纳
												</Button>
												<Button
													density="compact"
													hierarchy="tertiary"
													disabled={!canEdit || decided}
													onClick={() =>
														void enqueue(
															makeOp.swarmProposal({
																seq: p.seq,
																decision: "rejected",
																...(runId ? { runId } : {}),
															}),
														)
													}
												>
													拒绝提案
												</Button>
											</div>
										</div>
										<code className={styles.code}>{p.target}</code>
										<p className={styles.subtle}>{p.rationale}</p>
										<p className={styles.mutedSmall}>提交者：{p.author}</p>
									</div>
								);
							})}
						</div>
					)
				) : null}
			</div>
		</div>
	);
}
