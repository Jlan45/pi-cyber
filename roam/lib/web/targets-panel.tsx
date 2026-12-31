import { Button, Card, Field, Heading, InlineCode, Input, Stack, Text } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { FolderIcon, LayersIcon } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import {
	Banner,
	Chip,
	type CyberHubHeld,
	CyberSelect,
	EmptyBox,
	SessionLocationBox,
	useHubActions,
	useMachineList,
} from "./shared-ui.tsx";
import styles from "./targets-panel.module.css";

export function TargetsPanel({
	held,
	session,
	workspace,
}: {
	readonly held: CyberHubHeld;
	readonly session?: SessionId;
	readonly workspace: WorkspaceId;
}) {
	const state = held.data.cyber;
	const gui = held.data.gui;
	const { runEdit, canEdit, action } = useHubActions(held);
	const [path, setPath] = useState("");
	// Moving the Cyber workspace to another machine (the session's own location is the picker below).
	const { machines } = useMachineList(workspace);
	const [machinePick, setMachinePick] = useState(state.machineId || "local");
	const [machineDir, setMachineDir] = useState("");
	const [moving, setMoving] = useState(false);
	const machineOptions = [
		{ value: "local", label: "本机默认环境 (local)" },
		...machines.filter((m) => m.id !== "local").map((m) => ({ value: m.id, label: m.name })),
	];
	const currentMachineName =
		machineOptions.find((o) => o.value === (state.machineId || "local"))?.label ?? state.machineId;
	const moveMachine = async () => {
		if (machinePick === (state.machineId || "local") && !machineDir.trim()) return;
		setMoving(true);
		await runEdit((edit, ctx) =>
			edit.setMachineGui(
				{
					machine: machinePick,
					...(machineDir.trim() ? { workspaceDir: machineDir.trim() } : {}),
				},
				ctx,
			),
		);
		setMoving(false);
		setMachineDir("");
	};

	const add = () => {
		const trimmed = path.trim();
		if (!trimmed) return;
		void runEdit((edit, ctx) =>
			edit.addTargetGui({ targetPath: trimmed, ...(state.machineId ? { machine: state.machineId } : {}) }, ctx),
		);
		setPath("");
	};

	return (
		<Stack className={styles.page} gap="medium" align="stretch">
			<Card>
				<Stack gap="small" align="stretch">
					<Stack direction="row" align="center" gap="xSmall">
						<Heading level={4}>添加目标样本或目录</Heading>
						<span className={styles.end}>
							<Chip>复制到工作区 targets/</Chip>
						</span>
					</Stack>
					<Field.Root disabled={!canEdit}>
						<Field.Description>
							文件会被复制到当前 Cyber 工作区的 targets/ 并登记，同时设为默认分析样本；原始文件不会被修改。
						</Field.Description>
						<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
							<Input
								className={styles.inlineField}
								placeholder="目标文件或目录路径，例如 ~/samples/app.apk"
								aria-label="目标文件或目录路径"
								value={path}
								onValueChange={(next: string) => setPath(next)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && path.trim()) {
										e.preventDefault();
										add();
									}
								}}
								data-cyber-add-target-input
							/>
							<Button
								density="compact"
								hierarchy="primary"
								disabled={!canEdit || !path.trim()}
								pending={action.pending}
								onClick={add}
								data-cyber-add-target
							>
								复制并添加目标
							</Button>
						</Stack>
					</Field.Root>
				</Stack>
			</Card>

			<div className={styles.section}>
				<Stack direction="row" align="center" gap="xSmall">
					<Heading level={4}>已登记目标（{state.targets.length}）</Heading>
					{gui.activeTargetPath ? (
						<span className={styles.end}>
							<Chip>当前样本：{gui.activeTargetPath.split(/[\\/]/).pop()}</Chip>
						</span>
					) : null}
				</Stack>
				{state.targets.length === 0 ? (
					<EmptyBox text="尚未登记目标。添加样本后可在逆向 MCP 卡片与蜂群任务中直接选用。" />
				) : (
					<ul className={styles.grid}>
						{state.targets.map((t) => {
							const isActive = gui.activeTargetPath === t.path;
							return (
								<li key={t.path} className={styles.target}>
									<Card data-cyber-target-card={t.name}>
										<Stack gap="small" align="stretch">
											<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
												{t.kind === "directory" ? <FolderIcon /> : <LayersIcon />}
												<Heading level={5}>{t.name}</Heading>
												<span className={styles.end}>
													<Chip>{t.kind === "directory" ? "目录" : "文件"}</Chip>
												</span>
												{isActive ? <Chip semantic="positive">✓ 当前样本</Chip> : null}
											</Stack>
											<InlineCode className={styles.path}>{t.path}</InlineCode>
											{t.sourcePath ? (
												<Text className={styles.note} render={<span />}>
													来源：
													<InlineCode className={styles.path}>{t.sourcePath}</InlineCode>
												</Text>
											) : null}
											<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
												<Button
													density="compact"
													hierarchy={isActive ? "secondary" : "primary"}
													disabled={!canEdit || isActive || action.pending}
													onClick={() =>
														void runEdit((edit, ctx) => edit.setActiveTargetGui({ path: t.path }, ctx))
													}
												>
													设为当前分析样本
												</Button>
												<Button
													density="compact"
													hierarchy="tertiary"
													disabled={!canEdit || action.pending}
													onClick={() =>
														void runEdit((edit, ctx) => edit.removeTargetGui({ path: t.path }, ctx))
													}
												>
													移除登记
												</Button>
											</Stack>
										</Stack>
									</Card>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			<Card>
				<Stack gap="small" align="stretch">
					<Heading level={4}>会话运行位置（机器与目录）</Heading>
					<Text className={styles.note}>
						Agent 的 bash/read/write、逆向 MCP 进程与后台 worker
						都在会话所选机器上运行。切换机器会同时影响命令执行环境。
					</Text>
					<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
						<Text className={styles.note}>会话 Agent 的运行位置：</Text>
						{session ? (
							<SessionLocationBox session={session} workspace={workspace} look="row" />
						) : (
							<Text className={styles.note}>由会话设置决定</Text>
						)}
					</Stack>
					<Stack gap="xxSmall" align="stretch" data-cyber-machine-card>
						<Text className={styles.note}>
							Cyber 工作区（scope、证据、目标文件、后台 worker）当前所在机器：{currentMachineName} · 目录：
							<InlineCode>{state.workspaceDir || "未绑定"}</InlineCode>
						</Text>
						<Field.Root disabled={!canEdit || moving}>
							<Field.Label>更换执行机器</Field.Label>
							<Stack direction="row" align="end" gap="xSmall" wrap="wrap">
								<Field.Root>
									<Field.Label>机器</Field.Label>
									<CyberSelect
										value={machinePick}
										onChange={setMachinePick}
										ariaLabel="执行机器"
										dataAttrs={{ "data-cyber-machine-select": "" }}
										options={machineOptions}
										disabled={!canEdit || moving}
									/>
								</Field.Root>
								<Field.Root className={styles.inlineField}>
									<Field.Label>新机器上的工作区目录（可选）</Field.Label>
									<Input
										placeholder="留空则在该机器上新建同名工作区"
										value={machineDir}
										onValueChange={(next: string) => setMachineDir(next)}
										data-cyber-machine-dir
										disabled={!canEdit || moving}
									/>
								</Field.Root>
								<Button
									hierarchy="secondary"
									density="compact"
									disabled={!canEdit || moving || !state.workspaceDir}
									onClick={() => void moveMachine()}
									data-cyber-machine-move
								>
									{moving ? "更换中…" : "更换机器"}
								</Button>
							</Stack>
							<Field.Description>
								授权范围（域名/IP/规则）会一并写到新机器；目标文件是原机器上的文件，更换后需要重新添加。
							</Field.Description>
						</Field.Root>
					</Stack>
				</Stack>
			</Card>
		</Stack>
	);
}

export function TargetsNotice({ text }: { readonly text: string }) {
	return <Banner>{text}</Banner>;
}
