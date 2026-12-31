import { Button } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { FolderIcon, LayersIcon } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import styles from "./cyber-gui.module.css";
import { Banner, Chip, type CyberHubHeld, SessionLocationBox, useHubActions } from "./shared-ui.tsx";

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

	const add = () => {
		const trimmed = path.trim();
		if (!trimmed) return;
		void runEdit((edit, ctx) =>
			edit.addTargetGui({ targetPath: trimmed, ...(state.machineId ? { machine: state.machineId } : {}) }, ctx),
		);
		setPath("");
	};

	return (
		<div className={styles.col}>
			<div className={styles.card}>
				<div className={styles.cardHeader}>
					<p className={styles.sectionTitle}>添加目标样本或目录</p>
					<span className={styles.chip}>复制到工作区 targets/</span>
				</div>
				<p className={styles.subtle}>
					文件会被复制到当前 Cyber 工作区的 targets/ 并登记，同时设为默认分析样本；原始文件不会被修改。
				</p>
				<div className={styles.row}>
					<input
						className={styles.input}
						style={{ flex: 1, minWidth: 160 }}
						placeholder="目标文件或目录路径，例如 ~/samples/app.apk"
						value={path}
						disabled={!canEdit}
						onChange={(e) => setPath(e.target.value)}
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
				</div>
			</div>

			<div className={styles.col}>
				<div className={styles.rowBetween}>
					<p className={styles.sectionTitle}>已登记目标（{state.targets.length}）</p>
					{gui.activeTargetPath ? <Chip>当前样本：{gui.activeTargetPath.split(/[\\/]/).pop()}</Chip> : null}
				</div>
				{state.targets.length === 0 ? (
					<p className={styles.subtle}>尚未登记目标。添加样本后可在逆向 MCP 卡片与蜂群任务中直接选用。</p>
				) : (
					<div className={styles.grid}>
						{state.targets.map((t) => {
							const isActive = gui.activeTargetPath === t.path;
							return (
								<div
									key={t.path}
									className={`${styles.card} ${isActive ? styles.cardHighlight : ""}`}
									data-cyber-target-card={t.name}
								>
									<div className={styles.cardHeader}>
										<div className={styles.row}>
											{t.kind === "directory" ? <FolderIcon /> : <LayersIcon />}
											<p className={styles.cardTitle}>{t.name}</p>
										</div>
										<div className={styles.row}>
											<Chip>{t.kind === "directory" ? "目录" : "文件"}</Chip>
											{isActive ? (
												<span
													className={styles.badge}
													style={{ background: "rgba(22,163,74,0.14)", color: "#16a34a" }}
												>
													✓ 当前样本
												</span>
											) : null}
										</div>
									</div>
									<code className={styles.code}>{t.path}</code>
									{t.sourcePath ? <p className={styles.mutedSmall}>来源：{t.sourcePath}</p> : null}
									<div className={styles.row}>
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
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>

			<div className={styles.card}>
				<p className={styles.sectionTitle}>会话运行位置（机器与目录）</p>
				<p className={styles.subtle}>
					Agent 的 bash/read/write、逆向 MCP 进程与后台 worker
					都在会话所选机器上运行。切换机器会同时影响命令执行环境。
				</p>
				{session ? (
					<SessionLocationBox session={session} workspace={workspace} look="row" />
				) : (
					<p className={styles.mutedSmall}>
						工作区绑定机器：{state.machineId || "默认（This device）"} · 目录：{state.workspaceDir || "未绑定"}
					</p>
				)}
			</div>
		</div>
	);
}

export function TargetsNotice({ text }: { readonly text: string }) {
	return <Banner>{text}</Banner>;
}
