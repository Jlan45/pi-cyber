import { Button, Stack, Text } from "@earendil-works/elanor-react";
import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import type { CyberMode, CyberStateData } from "../../contract.ts";

export interface ScopeFormValues {
	inScopeText: string;
	outOfScopeText: string;
	allowAlwaysText: string;
	noiseProfile: CyberStateData["noiseProfile"];
	enforcement: CyberStateData["enforcement"];
	authorization: CyberStateData["authorization"];
	notes: string;
}

export function scopeValuesOf(state: CyberStateData): ScopeFormValues {
	return {
		inScopeText: state.inScope.join(", "),
		outOfScopeText: state.outOfScope.join(", "),
		allowAlwaysText: state.allowAlways.join(", "),
		noiseProfile: state.noiseProfile,
		enforcement: state.enforcement,
		authorization: state.authorization,
		notes: state.scopeNotes,
	};
}

export function splitList(text: string): string[] {
	return text
		.split(/[\n,]+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

export interface CyberDashboardProps {
	state: CyberStateData;
	canEdit: boolean;
	busy?: boolean;
	error?: string;
	onMode: (mode: CyberMode) => void;
	onSaveScope: (values: ScopeFormValues) => void;
	onBindWorkspace: (workspaceDir: string, mode: "pentest" | "reverse") => void;
	onAddTarget: (targetPath: string) => void;
}

const inputStyle: CSSProperties = {
	width: "100%",
	boxSizing: "border-box",
	padding: "6px 8px",
	borderRadius: 6,
	border: "1px solid rgba(128,128,128,0.35)",
	background: "transparent",
	color: "inherit",
	font: "inherit",
	fontSize: 13,
};

const labelStyle: CSSProperties = {
	display: "flex",
	flexDirection: "column",
	gap: 4,
	fontSize: 12,
	flex: 1,
	minWidth: 120,
};
const smallText: CSSProperties = { fontSize: 12, margin: 0, opacity: 0.85 };
const sectionTitle: CSSProperties = { fontSize: 12, fontWeight: 600, margin: 0 };
const badgeStyle: CSSProperties = {
	fontSize: 11,
	padding: "2px 8px",
	borderRadius: 999,
	background: "rgba(128,128,128,0.16)",
};

export function CyberDashboard({
	state,
	canEdit,
	busy,
	error,
	onMode,
	onSaveScope,
	onBindWorkspace,
	onAddTarget,
}: CyberDashboardProps) {
	const [scope, setScope] = useState<ScopeFormValues>(() => scopeValuesOf(state));
	const [wsDir, setWsDir] = useState(state.workspaceDir);
	const [bindMode, setBindMode] = useState<"pentest" | "reverse">(state.mode === "reverse" ? "reverse" : "pentest");
	const [targetPath, setTargetPath] = useState("");

	useEffect(() => {
		setScope(scopeValuesOf(state));
		setWsDir(state.workspaceDir);
	}, [state]);

	const modeLabel =
		state.mode === "off"
			? "未开启"
			: state.mode === "pentest"
				? "渗透"
				: state.mode === "reverse"
					? "逆向"
					: state.mode;

	return (
		<Stack gap="medium" align="stretch" style={{ padding: 12, width: "100%", boxSizing: "border-box" }}>
			<Stack direction="row" gap="small" align="center" style={{ justifyContent: "space-between" }}>
				<Text style={{ fontWeight: 600, margin: 0 }}>Cyber 工作区</Text>
				<span style={badgeStyle} data-cyber-mode-badge={state.mode}>
					{modeLabel}
				</span>
			</Stack>

			{state.workspaceDir ? (
				<p style={{ ...smallText, wordBreak: "break-all" }}>
					{state.engagementName} · {state.workspaceDir}
					{state.runtimeName ? ` · ${state.runtimeName}` : ""}
				</p>
			) : null}

			<Stack direction="row" gap="small" wrap="wrap">
				<Button
					density="compact"
					disabled={!canEdit || busy}
					hierarchy={state.mode === "pentest" ? "primary" : "tertiary"}
					onClick={() => onMode("pentest")}
				>
					渗透模式
				</Button>
				<Button
					density="compact"
					disabled={!canEdit || busy}
					hierarchy={state.mode === "reverse" ? "primary" : "tertiary"}
					onClick={() => onMode("reverse")}
				>
					逆向模式
				</Button>
				<Button density="compact" disabled={!canEdit || busy} hierarchy="tertiary" onClick={() => onMode("off")}>
					退出模式
				</Button>
			</Stack>

			{!canEdit ? <p style={smallText}>当前账号在该工作区没有修改权限（需要 Edit 权限）。</p> : null}

			{state.mode === "pentest" ? (
				<Stack gap="small" align="stretch">
					<p style={sectionTitle}>授权范围与护栏</p>
					<label style={labelStyle}>
						<span>in_scope（逗号或换行分隔）</span>
						<textarea
							rows={2}
							style={inputStyle}
							value={scope.inScopeText}
							onChange={(e) => setScope({ ...scope, inScopeText: e.target.value })}
						/>
					</label>
					<label style={labelStyle}>
						<span>out_of_scope</span>
						<textarea
							rows={1}
							style={inputStyle}
							value={scope.outOfScopeText}
							onChange={(e) => setScope({ ...scope, outOfScopeText: e.target.value })}
						/>
					</label>
					<label style={labelStyle}>
						<span>allow_always（非目标基础设施白名单）</span>
						<input
							style={inputStyle}
							value={scope.allowAlwaysText}
							onChange={(e) => setScope({ ...scope, allowAlwaysText: e.target.value })}
						/>
					</label>
					<Stack direction="row" gap="small" wrap="wrap">
						<label style={labelStyle}>
							<span>噪音档位</span>
							<select
								style={inputStyle}
								value={scope.noiseProfile}
								onChange={(e) =>
									setScope({ ...scope, noiseProfile: e.target.value as ScopeFormValues["noiseProfile"] })
								}
							>
								<option value="quiet">quiet</option>
								<option value="balanced">balanced</option>
								<option value="aggressive">aggressive</option>
							</select>
						</label>
						<label style={labelStyle}>
							<span>越界执行策略</span>
							<select
								style={inputStyle}
								value={scope.enforcement}
								onChange={(e) =>
									setScope({ ...scope, enforcement: e.target.value as ScopeFormValues["enforcement"] })
								}
							>
								<option value="confirm">confirm（人工确认）</option>
								<option value="block">block（硬拦截）</option>
								<option value="prompt-only">prompt-only</option>
							</select>
						</label>
					</Stack>
					<label style={labelStyle}>
						<span>授权说明</span>
						<input
							style={inputStyle}
							value={scope.notes}
							onChange={(e) => setScope({ ...scope, notes: e.target.value })}
						/>
					</label>
					<Button density="compact" disabled={!canEdit || busy} onClick={() => onSaveScope(scope)} pending={busy}>
						保存授权范围
					</Button>
				</Stack>
			) : null}

			{state.swarmRunId ? (
				<Stack gap="small" align="stretch">
					<p style={sectionTitle}>蜂群状态 · {state.swarmStatus}</p>
					<pre
						style={{
							fontSize: 11,
							whiteSpace: "pre-wrap",
							margin: 0,
							maxHeight: 200,
							overflow: "auto",
							padding: 8,
							borderRadius: 6,
							background: "rgba(128,128,128,0.08)",
						}}
					>
						{state.swarmSummary || state.swarmRunId}
					</pre>
				</Stack>
			) : null}

			<Stack gap="small" align="stretch">
				<p style={sectionTitle}>已登记目标 ({state.targets.length})</p>
				{state.targets.slice(-10).map((t) => (
					<p key={t.path} style={{ ...smallText, wordBreak: "break-all" }}>
						• {t.name} — <code>{t.path}</code>
					</p>
				))}
				<Stack direction="row" gap="small">
					<input
						style={inputStyle}
						placeholder="添加目标样本或资产路径"
						value={targetPath}
						onChange={(e) => setTargetPath(e.target.value)}
					/>
					<Button
						density="compact"
						disabled={!canEdit || busy || !targetPath.trim()}
						onClick={() => {
							onAddTarget(targetPath.trim());
							setTargetPath("");
						}}
					>
						添加
					</Button>
				</Stack>
			</Stack>

			<Stack gap="small" align="stretch">
				<p style={sectionTitle}>绑定已有 Cyber 目录</p>
				<Stack direction="row" gap="small">
					<input
						style={inputStyle}
						placeholder="/path/to/engagement-YYYYMMDD"
						value={wsDir}
						onChange={(e) => setWsDir(e.target.value)}
					/>
					<select
						style={{ ...inputStyle, width: 90 }}
						value={bindMode}
						onChange={(e) => setBindMode(e.target.value as "pentest" | "reverse")}
					>
						<option value="pentest">渗透</option>
						<option value="reverse">逆向</option>
					</select>
					<Button
						density="compact"
						disabled={!canEdit || busy || !wsDir.trim()}
						onClick={() => onBindWorkspace(wsDir.trim(), bindMode)}
					>
						绑定
					</Button>
				</Stack>
				<p style={{ ...smallText, opacity: 0.7 }}>
					提示：在对话中输入 /cyber pentest 或直接描述渗透/逆向目标，Agent 会自动调用 cyber_enter 创建标准工作区。
				</p>
			</Stack>

			{error ? <p style={{ ...smallText, color: "#c0392b" }}>{error}</p> : null}
		</Stack>
	);
}
