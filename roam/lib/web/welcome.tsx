import { Button, Card, Collapsible, Field, Heading, Input, Stack, Text } from "@earendil-works/elanor-react";
import type { FolderPath, SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import {
	ChevronRightIcon,
	CodeIcon,
	ExpandMoreIcon,
	PolicyIcon,
	TerminalIcon,
	useAction,
	useComponent,
	useMakeIn,
} from "@earendil-works/pi-roam/v1/web";
import { LocationPicker, useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type CyberMode, CyberSessionKind, type GuiEngageInput } from "../../contract.ts";
import { Banner, Chip, CyberSelect, type MachineOption, SafeBoundary } from "./shared-ui.tsx";
import styles from "./welcome.module.css";

type WelcomeMode = "pentest" | "reverse";

const MODES: readonly {
	readonly id: WelcomeMode;
	readonly title: string;
	readonly description: string;
	readonly icon: ReactNode;
	readonly after: string;
}[] = [
	{
		id: "pentest",
		title: "渗透测试 Pentest",
		description: "授权范围与噪音护栏、证据、漏洞实证追踪、Markdown 报告与协同蜂群。",
		icon: <PolicyIcon />,
		after: "创建后将显示授权范围编辑、范围检查、证据与报告导出。",
	},
	{
		id: "reverse",
		title: "逆向工程 Reverse",
		description: "管理 Ghidra / IDA / Rizin / jadx / apk / ipa MCP 工具，登记并切换分析样本。",
		icon: <CodeIcon />,
		after: "创建后将管理 Ghidra/IDA/Rizin 等 MCP 工具、样本切换与自定义 MCP。",
	},
];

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
	const [mode, setMode] = useState<WelcomeMode>("pentest");
	const [name, setName] = useState("pentest-engagement");
	const [machineId, setMachineId] = useState(defaultMachineId);
	const [folder, setFolder] = useState("");
	const [targetPath, setTargetPath] = useState("");
	const [bindDir, setBindDir] = useState("");
	const [bindOpen, setBindOpen] = useState(false);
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

	const pickMode = (next: WelcomeMode) => {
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

	const modeText = mode === "pentest" ? "渗透" : "逆向";

	return (
		<Stack gap="large" align="stretch" className={styles.root} data-cyber-welcome>
			{session ? <SessionFolderSeed session={session} onSeed={onSeed} /> : null}
			<Stack gap="xSmall" align="stretch">
				<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
					<TerminalIcon />
					<Chip>PI CYBER · 安全工作台</Chip>
				</Stack>
				<Heading level={2}>Cyber 安全工作台</Heading>
				<Text className={styles.note}>
					选择一个工作模式并创建隔离工作区。范围护栏、授权审批、证据、逆向 MCP
					与蜂群协同都可以在图形界面中直接操作。
				</Text>
			</Stack>

			<div className={styles.modes}>
				{MODES.map((m) => {
					const chosen = mode === m.id;
					return (
						<Card key={m.id} className={styles.modeCard}>
							<Stack gap="small" align="stretch">
								<Stack direction="row" align="center" gap="small" wrap="wrap">
									{m.icon}
									<Heading level={4}>{m.title}</Heading>
								</Stack>
								<Text className={styles.note}>{m.description}</Text>
								<Button
									density="compact"
									hierarchy={chosen ? "secondary" : "tertiary"}
									onClick={() => pickMode(m.id)}
									aria-pressed={chosen}
									data-cyber-welcome-mode={m.id}
								>
									{chosen ? "已选择此模式" : "选择此模式"}
								</Button>
							</Stack>
						</Card>
					);
				})}
			</div>

			<Card>
				<Stack gap="medium" align="stretch">
					<Field.Root>
						<Field.Label>项目名称</Field.Label>
						<Input
							value={name}
							placeholder="例如 target-web"
							onChange={(e) => {
								nameEdited.current = true;
								setName(e.target.value);
							}}
							data-cyber-project-input
						/>
					</Field.Root>

					<Field.Root>
						<Field.Label>执行机器与保存位置</Field.Label>
						<SafeBoundary fallback={<Text className={styles.note}>可使用下方机器和目录输入框</Text>}>
							{Picker ? (
								<div className={styles.picker}>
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
								<Text className={styles.note}>目录选择器暂不可用，请直接输入目录</Text>
							)}
						</SafeBoundary>
						<Stack direction="row" align="center" gap="small" wrap="wrap">
							<CyberSelect
								style={{ width: 190 }}
								ariaLabel="执行机器"
								value={machineId}
								onChange={(v) => {
									touchedMachine.current = true;
									setMachineId(v);
								}}
								dataAttrs={{ "data-cyber-welcome-machine": "" }}
								options={[
									...(machineId && !machines.some((m) => m.id === machineId)
										? [{ value: machineId, label: `当前会话机器 (${machineId.slice(0, 8)})` }]
										: []),
									...machines.map((m) => ({ value: m.id, label: m.name })),
								]}
							/>
							<Input
								className={styles.grow}
								placeholder="工作区父目录，例如 ~/cyber-workspaces（留空由服务端选择）"
								aria-label="工作区保存目录"
								value={folder}
								onChange={(e) => {
									touchedFolder.current = true;
									setFolder(e.target.value);
								}}
								data-cyber-workspace-root
							/>
						</Stack>
						<Field.Description data-cyber-welcome-machine-display>
							将在所选机器的目录下创建新的 Cyber 工作区目录，并将后台执行与工具绑定到该机器。
						</Field.Description>
						{sessionLoc ? (
							<Stack direction="row" align="center" gap="small" wrap="wrap">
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
								<Text className={styles.note}>当前会话：{sessionLoc.folder}</Text>
							</Stack>
						) : null}
					</Field.Root>

					<Field.Root>
						<Field.Label>可选目标样本路径</Field.Label>
						<Input
							placeholder="可选：样本文件路径，如 ~/app.apk 或 ./target"
							value={targetPath}
							onChange={(e) => setTargetPath(e.target.value)}
							data-cyber-target-input
						/>
					</Field.Root>

					<Text className={styles.note}>{MODES.find((m) => m.id === mode)?.after}</Text>

					{localError || createAction.error ? (
						<Banner kind="error">{localError ?? createAction.error}</Banner>
					) : null}

					<Button
						hierarchy="primary"
						pending={createAction.pending}
						disabled={createAction.pending}
						onClick={() => void startCreate("create")}
						data-cyber-engage-create
					>
						创建工作区并进入 {modeText} 模式
					</Button>

					<Collapsible.Root open={bindOpen} onOpenChange={setBindOpen}>
						<Collapsible.Trigger className={styles.trigger}>
							{bindOpen ? <ExpandMoreIcon /> : <ChevronRightIcon />}
							<span>绑定已有 Cyber 工作区目录</span>
						</Collapsible.Trigger>
						<Collapsible.Panel className={styles.triggerPanel}>
							<Stack gap="small" align="stretch">
								<Input
									placeholder="已有工作区目录，如 ~/work/pentest-20261228"
									value={bindDir}
									onChange={(e) => setBindDir(e.target.value)}
									data-cyber-bind-dir
								/>
								<Stack direction="row" wrap="wrap">
									<Button
										density="compact"
										hierarchy="secondary"
										disabled={!bindDir.trim() || createAction.pending}
										pending={createAction.pending}
										onClick={() => void startCreate("bind")}
										data-cyber-engage-bind
									>
										绑定目录并进入 {modeText}
									</Button>
								</Stack>
							</Stack>
						</Collapsible.Panel>
					</Collapsible.Root>
				</Stack>
			</Card>
		</Stack>
	);
}

export function normalizeModeForGui(mode: CyberMode): "pentest" | "reverse" {
	return mode === "reverse" ? "reverse" : "pentest";
}
