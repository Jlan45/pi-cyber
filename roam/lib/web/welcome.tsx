import { Button, Stack } from "@earendil-works/elanor-react";
import type { FolderPath, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { CodeIcon, PolicyIcon, TerminalIcon, useAction, useComponent, useMakeIn } from "@earendil-works/pi-roam/v1/web";
import { LocationPicker, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { useCallback, useEffect, useRef, useState } from "react";
import { type CyberMode, CyberSessionKind, type GuiEngageInput } from "../../contract.ts";
import styles from "./cyber-gui.module.css";
import { Banner, type MachineOption, SafeBoundary } from "./shared-ui.tsx";

function SessionFolderSeed({
	session,
	onSeed,
}: {
	readonly session: SessionId;
	readonly onSeed: (loc: Location | null) => void;
}) {
	const loc = useConversationLocation(session, undefined);
	const sent = useRef(false);
	useEffect(() => {
		if (loc.kind === "ready" && !sent.current) {
			sent.current = true;
			onSeed(loc.chosen);
		}
	}, [loc, onSeed]);
	return null;
}

export function WelcomeScreen({
	workspace,
	session,
	defaultMachineId,
	machines,
	onEngageStarted,
}: {
	readonly workspace: WorkspaceId;
	readonly session?: SessionId;
	readonly defaultMachineId: string;
	readonly machines: readonly MachineOption[];
	readonly onEngageStarted: (args: GuiEngageInput) => void;
}) {
	const [mode, setMode] = useState<"pentest" | "reverse">("pentest");
	const [name, setName] = useState("pentest-engagement");
	const [machineId, setMachineId] = useState(defaultMachineId);
	const [folder, setFolder] = useState("");
	const [targetPath, setTargetPath] = useState("");
	const [bindDir, setBindDir] = useState("");
	const [localError, setLocalError] = useState<string | null>(null);
	const [sessionLoc, setSessionLoc] = useState<Location | null>(null);
	const touchedMachine = useRef(false);
	const touchedFolder = useRef(false);
	const nameEdited = useRef(false);

	const Picker = useComponent(LocationPicker);
	const makeIn = useMakeIn();
	const createAction = useAction();

	useEffect(() => {
		if (defaultMachineId && !touchedMachine.current) setMachineId(defaultMachineId);
	}, [defaultMachineId]);

	const onSeed = useCallback((loc: Location | null) => {
		setSessionLoc(loc);
		if (loc) {
			if (!touchedMachine.current) setMachineId(String(loc.machine));
			if (!touchedFolder.current) setFolder(loc.folder);
		}
	}, []);

	const pickMode = (next: "pentest" | "reverse") => {
		setMode(next);
		if (!nameEdited.current) setName(next === "pentest" ? "pentest-engagement" : "reverse-engagement");
	};

	const pickerValue: Location | null =
		machineId && folder.trim()
			? { machine: machineId as MachineId, folder: folder.trim() as FolderPath }
			: sessionLoc;

	const startCreate = async (kind: "create" | "bind") => {
		setLocalError(null);
		const chosenName = name.trim() || (mode === "pentest" ? "pentest-engagement" : "reverse-engagement");
		const engageArgs: GuiEngageInput = {
			mode,
			machine: machineId || defaultMachineId,
			name: chosenName,
			...(kind === "bind" && bindDir.trim()
				? { workspaceDir: bindDir.trim() }
				: { ...(folder.trim() ? { workspaceRoot: folder.trim() } : {}) }),
			...(targetPath.trim() ? { targetPath: targetPath.trim() } : {}),
		};
		const result = await createAction.run(async (ctx) =>
			makeIn(workspace, CyberSessionKind, { name: chosenName, input: { mode } }, ctx),
		);
		if (result.kind === "done") {
			onEngageStarted(engageArgs);
		} else if (result.kind === "failed") {
			setLocalError(result.error);
		}
	};

	return (
		<div className={styles.welcome} data-cyber-welcome>
			{session ? <SessionFolderSeed session={session} onSeed={onSeed} /> : null}
			<div className={styles.welcomeHero}>
				<div className={styles.row}>
					<TerminalIcon />
					<span className={styles.chip}>PI CYBER · 安全工作台</span>
				</div>
				<h2 className={styles.welcomeTitle}>Cyber 安全工作台</h2>
				<p className={styles.subtle}>
					选择一个工作模式并创建隔离工作区。范围护栏、授权审批、渗透台账、逆向 MCP
					与蜂群协同都可以在图形界面中直接操作。
				</p>
			</div>

			<div className={styles.welcomeModes}>
				<button
					type="button"
					className={`${styles.modeCard} ${mode === "pentest" ? styles.modeCardPentest : ""}`}
					onClick={() => pickMode("pentest")}
					aria-pressed={mode === "pentest"}
					data-cyber-welcome-mode="pentest"
				>
					<span className={styles.modeCardIcon}>
						<PolicyIcon />
					</span>
					<span className={styles.cardTitle}>渗透测试 Pentest</span>
					<span className={styles.subtle}>
						授权范围与噪音护栏、证据台账、漏洞实证追踪、Markdown 报告与协同蜂群。
					</span>
				</button>
				<button
					type="button"
					className={`${styles.modeCard} ${mode === "reverse" ? styles.modeCardReverse : ""}`}
					onClick={() => pickMode("reverse")}
					aria-pressed={mode === "reverse"}
					data-cyber-welcome-mode="reverse"
				>
					<span className={`${styles.modeCardIcon} ${styles.modeCardIconReverse}`}>
						<CodeIcon />
					</span>
					<span className={styles.cardTitle}>逆向工程 Reverse</span>
					<span className={styles.subtle}>
						管理 Ghidra / IDA / Rizin / jadx / apk / ipa MCP 工具，登记并切换分析样本。
					</span>
				</button>
			</div>

			<div className={styles.card}>
				<Stack gap="small" align="stretch">
					<label className={styles.label}>
						<span>项目名称</span>
						<input
							className={styles.input}
							value={name}
							placeholder="例如 target-web"
							onChange={(e) => {
								nameEdited.current = true;
								setName(e.target.value);
							}}
							data-cyber-project-input
						/>
					</label>

					<div className={styles.label}>
						<span>执行机器与保存位置</span>
						<SafeBoundary fallback={<span className={styles.fieldHint}>可使用下方机器和目录输入框</span>}>
							{Picker ? (
								<div style={{ position: "relative", width: "fit-content", maxWidth: "100%", padding: 4 }}>
									<Picker
										workspace={workspace}
										takes="folder"
										value={pickerValue}
										onChange={(loc: Location) => {
											touchedMachine.current = true;
											touchedFolder.current = true;
											setMachineId(String(loc.machine));
											setFolder(loc.folder);
										}}
										look="row"
									/>
								</div>
							) : (
								<span className={styles.fieldHint}>目录选择器暂不可用，请直接输入目录</span>
							)}
						</SafeBoundary>
						<div className={styles.row} style={{ marginTop: 4 }}>
							<select
								className={styles.select}
								style={{ width: 190 }}
								aria-label="执行机器"
								value={machineId}
								onChange={(e) => {
									touchedMachine.current = true;
									setMachineId(e.target.value);
								}}
								data-cyber-welcome-machine
							>
								{machineId && !machines.some((m) => m.id === machineId) ? (
									<option value={machineId}>当前会话机器 ({machineId.slice(0, 8)})</option>
								) : null}
								{machines.map((m) => (
									<option key={m.id} value={m.id}>
										{m.name}
									</option>
								))}
							</select>
							<input
								className={styles.input}
								style={{ flex: 1, minWidth: 180 }}
								placeholder="工作区父目录，例如 ~/cyber-workspaces（留空由服务端选择）"
								aria-label="工作区保存目录"
								value={folder}
								onChange={(e) => {
									touchedFolder.current = true;
									setFolder(e.target.value);
								}}
								data-cyber-workspace-root
							/>
						</div>
						<span className={styles.fieldHint} data-cyber-welcome-machine-display>
							将在所选机器的目录下创建新的 Cyber 工作区目录，并将后台执行与工具绑定到该机器。
						</span>
						{sessionLoc ? (
							<div className={styles.row}>
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() => {
										touchedMachine.current = true;
										touchedFolder.current = true;
										setMachineId(String(sessionLoc.machine));
										setFolder(sessionLoc.folder);
									}}
								>
									使用当前会话目录
								</Button>
								<span className={styles.mutedSmall}>当前会话：{sessionLoc.folder}</span>
							</div>
						) : null}
					</div>

					<label className={styles.label}>
						<span>可选目标样本路径</span>
						<input
							className={styles.input}
							placeholder="可选：样本文件路径，如 ~/app.apk 或 ./target"
							value={targetPath}
							onChange={(e) => setTargetPath(e.target.value)}
							data-cyber-target-input
						/>
					</label>

					<p className={styles.fieldHint}>
						{mode === "pentest"
							? "创建后将显示授权范围编辑、范围检查、渗透台账与报告导出。"
							: "创建后将管理 Ghidra/IDA/Rizin 等 MCP 工具、样本切换与自定义 MCP。"}
					</p>

					{localError || createAction.error ? (
						<Banner kind="error">{localError ?? createAction.error}</Banner>
					) : null}

					<div className={styles.row}>
						<Button
							hierarchy="primary"
							pending={createAction.pending}
							disabled={createAction.pending}
							onClick={() => void startCreate("create")}
							data-cyber-engage-create
						>
							创建工作区并进入 {mode === "pentest" ? "渗透" : "逆向"} 模式
						</Button>
					</div>

					<details className={styles.details}>
						<summary className={styles.summary}>绑定已有 Cyber 工作区目录</summary>
						<Stack gap="small" align="stretch" style={{ marginTop: 8 }}>
							<input
								className={styles.input}
								placeholder="已有工作区目录，如 ~/work/pentest-20261228"
								value={bindDir}
								onChange={(e) => setBindDir(e.target.value)}
								data-cyber-bind-dir
							/>
							<div>
								<Button
									density="compact"
									hierarchy="secondary"
									disabled={!bindDir.trim() || createAction.pending}
									pending={createAction.pending}
									onClick={() => void startCreate("bind")}
									data-cyber-engage-bind
								>
									绑定目录并进入 {mode === "pentest" ? "渗透" : "逆向"}
								</Button>
							</div>
						</Stack>
					</details>
				</Stack>
			</div>
		</div>
	);
}

export function normalizeModeForGui(mode: CyberMode): "pentest" | "reverse" {
	return mode === "reverse" ? "reverse" : "pentest";
}
