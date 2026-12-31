import { Button } from "@earendil-works/elanor-react";
import { useState } from "react";
import type { CyberStateData } from "../../contract.ts";
import styles from "./cyber-gui.module.css";
import { Banner, type CyberHubHeld, useHubActions } from "./shared-ui.tsx";

interface ListEditorProps {
	readonly title: string;
	readonly hint: string;
	readonly placeholder: string;
	readonly values: readonly string[];
	readonly canEdit: boolean;
	readonly inputAttrs?: Record<string, string>;
	readonly addAttrs?: Record<string, string>;
	readonly onChange: (next: string[]) => void;
}

function ListEditor({ title, hint, placeholder, values, canEdit, inputAttrs, addAttrs, onChange }: ListEditorProps) {
	const [draft, setDraft] = useState("");
	const add = () => {
		const items = draft
			.split(/[\n,]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		if (items.length === 0) return;
		onChange([...new Set([...values, ...items])]);
		setDraft("");
	};
	return (
		<div className={styles.card}>
			<div className={styles.cardHeader}>
				<div className={styles.col} style={{ gap: 2 }}>
					<p className={styles.cardTitle}>{title}</p>
					<span className={styles.fieldHint}>{hint}</span>
				</div>
				<span className={styles.chip}>{values.length}</span>
			</div>
			<div className={styles.row}>
				<input
					className={styles.input}
					style={{ flex: 1, minWidth: 140 }}
					placeholder={placeholder}
					aria-label={`${title} 输入`}
					value={draft}
					disabled={!canEdit}
					onChange={(e) => setDraft(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing) {
							e.preventDefault();
							add();
						}
					}}
					{...inputAttrs}
				/>
				<Button
					density="compact"
					hierarchy="secondary"
					disabled={!canEdit || !draft.trim()}
					onClick={add}
					{...addAttrs}
				>
					添加
				</Button>
			</div>
			{values.length > 0 ? (
				<div className={styles.listBox}>
					{values.map((v) => (
						<div key={v} className={styles.listItem}>
							<span className={styles.listItemValue}>{v}</span>
							<Button
								density="compact"
								hierarchy="tertiary"
								disabled={!canEdit}
								onClick={() => onChange(values.filter((x) => x !== v))}
							>
								移除
							</Button>
						</div>
					))}
				</div>
			) : (
				<span className={styles.mutedSmall}>尚未添加条目</span>
			)}
		</div>
	);
}

export function ScopePanel({ held }: { readonly held: CyberHubHeld }) {
	const state = held.data.cyber;
	const canEditProp = held.can.edit !== undefined;
	return <ScopePanelInner held={held} state={state} canEdit={canEditProp} />;
}

function ScopePanelInner({
	held,
	state,
	canEdit,
}: {
	readonly held: Parameters<typeof useHubActions>[0];
	readonly state: CyberStateData;
	readonly canEdit: boolean;
}) {
	const { runEdit, action } = useHubActions(held);
	const signature = JSON.stringify([
		state.inScope,
		state.outOfScope,
		state.allowAlways,
		state.authorization,
		state.noiseProfile,
		state.enforcement,
		state.scopeNotes,
	]);
	const [prevSig, setPrevSig] = useState(signature);
	const [inScope, setInScope] = useState<string[]>(state.inScope);
	const [outOfScope, setOutOfScope] = useState<string[]>(state.outOfScope);
	const [allowAlways, setAllowAlways] = useState<string[]>(state.allowAlways);
	const [authorization, setAuthorization] = useState<CyberStateData["authorization"]>(state.authorization);
	const [noiseProfile, setNoiseProfile] = useState<CyberStateData["noiseProfile"]>(state.noiseProfile);
	const [enforcement, setEnforcement] = useState<CyberStateData["enforcement"]>(state.enforcement);
	const [notes, setNotes] = useState(state.scopeNotes);
	const [checkTarget, setCheckTarget] = useState("");

	if (signature !== prevSig) {
		setPrevSig(signature);
		setInScope(state.inScope);
		setOutOfScope(state.outOfScope);
		setAllowAlways(state.allowAlways);
		setAuthorization(state.authorization);
		setNoiseProfile(state.noiseProfile);
		setEnforcement(state.enforcement);
		setNotes(state.scopeNotes);
	}

	const save = () =>
		void runEdit((edit, ctx) =>
			edit.saveScopeGui({ inScope, outOfScope, allowAlways, authorization, noiseProfile, enforcement, notes }, ctx),
		);

	const quickModes: Array<{ id: CyberStateData["enforcement"]; label: string; desc: string }> = [
		{ id: "off", label: "仅作目标（不拦截）", desc: "默认，不做 scope 拦截、不弹审批卡" },
		{ id: "confirm", label: "confirm · 越界弹确认", desc: "命令越界时弹人工确认卡" },
		{ id: "block", label: "block · 越界硬拦", desc: "越界命令直接拒绝执行" },
	];

	return (
		<div className={styles.col}>
			<div className={styles.card} data-cyber-enforcement-card="true">
				<div className={styles.col} style={{ gap: 6 }}>
					<p className={styles.sectionTitle}>Scope 护栏开关（点击立即生效，无需翻到底部保存）</p>
					<span className={styles.fieldHint}>
						当前模式：{enforcement} — scope 的目标清单仍用于提示词与资产归属；只有切到 confirm / block
						才会按目标外主机拦截。
					</span>
					<div className={styles.row} style={{ flexWrap: "wrap" }}>
						{quickModes.map((m) => (
							<Button
								key={m.id}
								hierarchy={enforcement === m.id ? "primary" : "secondary"}
								density="compact"
								disabled={!canEdit || action.pending}
								title={m.desc}
								data-cyber-enforcement-mode={m.id}
								onClick={() => {
									setEnforcement(m.id);
									void runEdit((edit, ctx) => edit.saveScopeGui({ enforcement: m.id }, ctx));
								}}
							>
								{m.label}
							</Button>
						))}
					</div>
				</div>
			</div>
			{state.mode !== "pentest" ? (
				<Banner>当前未处于渗透模式；仍可预先编辑授权范围，进入渗透模式或检查范围时会立即使用这份配置。</Banner>
			) : null}

			<div className={styles.grid}>
				<ListEditor
					title="授权范围 in_scope"
					hint="域名、IP、CIDR 或 URL；授权内的目标才允许测试"
					placeholder="例如 example.com"
					values={inScope}
					canEdit={canEdit}
					inputAttrs={{ "data-cyber-in-scope-input": "true" }}
					addAttrs={{ "data-cyber-in-scope-add": "true" }}
					onChange={setInScope}
				/>
				<ListEditor
					title="排除范围 out_of_scope"
					hint="明确禁止触碰的域名、IP 或路径（优先级高于范围）"
					placeholder="例如 admin.example.com"
					values={outOfScope}
					canEdit={canEdit}
					onChange={setOutOfScope}
				/>
				<ListEditor
					title="基础设施白名单 allow_always"
					hint="DNS、软件源等非目标基础设施，开启 confirm/block 护栏时命中白名单不判越界；默认 off 模式下本就不拦截"
					placeholder="例如 archive.ubuntu.com"
					values={allowAlways}
					canEdit={canEdit}
					onChange={setAllowAlways}
				/>
			</div>

			<div className={styles.card}>
				<p className={styles.sectionTitle}>护栏策略</p>
				<div className={styles.gridNarrow}>
					<label className={styles.label}>
						<span>授权状态 authorization</span>
						<select
							className={styles.select}
							value={authorization}
							disabled={!canEdit}
							onChange={(e) => setAuthorization(e.target.value as CyberStateData["authorization"])}
						>
							<option value="explicit">explicit — 已获明确授权</option>
							<option value="assumed">assumed — 推定授权（需谨慎）</option>
							<option value="unknown">unknown — 未确认授权</option>
						</select>
					</label>
					<label className={styles.label}>
						<span>噪音档位 noise_profile</span>
						<select
							className={styles.select}
							value={noiseProfile}
							disabled={!canEdit}
							onChange={(e) => setNoiseProfile(e.target.value as CyberStateData["noiseProfile"])}
						>
							<option value="quiet">quiet — 低噪音（慢速/单线程）</option>
							<option value="balanced">balanced — 均衡（默认）</option>
							<option value="aggressive">aggressive — 高并发（需确认）</option>
						</select>
					</label>
					<label className={styles.label}>
						<span>Scope 作用模式 enforcement</span>
						<select
							className={styles.select}
							value={enforcement}
							disabled={!canEdit}
							onChange={(e) => setEnforcement(e.target.value as CyberStateData["enforcement"])}
						>
							<option value="off">off — 仅作为目标声明（默认，不做 scope 拦截）</option>
							<option value="confirm">confirm — 越界人工确认审批</option>
							<option value="block">block — 硬拦截</option>
							<option value="prompt-only">prompt-only — 仅提示约束</option>
						</select>
					</label>
				</div>
				<label className={styles.label}>
					<span>授权说明 notes</span>
					<textarea
						className={styles.textarea}
						rows={2}
						placeholder="记录客户授权单、允许时间窗口与特殊限制…"
						value={notes}
						disabled={!canEdit}
						onChange={(e) => setNotes(e.target.value)}
					/>
				</label>
				<div className={styles.rowBetween}>
					<Button
						hierarchy="primary"
						density="compact"
						disabled={!canEdit}
						pending={action.pending}
						onClick={save}
						data-cyber-scope-save
					>
						保存授权范围
					</Button>
					<Button
						hierarchy="tertiary"
						density="compact"
						disabled={!canEdit}
						onClick={() => {
							setInScope(state.inScope);
							setOutOfScope(state.outOfScope);
							setAllowAlways(state.allowAlways);
							setAuthorization(state.authorization);
							setNoiseProfile(state.noiseProfile);
							setEnforcement(state.enforcement);
							setNotes(state.scopeNotes);
						}}
					>
						重置为已保存配置
					</Button>
				</div>
			</div>

			<div className={styles.card}>
				<div className={styles.col} style={{ gap: 2 }}>
					<p className={styles.sectionTitle}>实时范围检查</p>
					<span className={styles.fieldHint}>输入域名、IP 或 URL，直接按当前已保存的范围与排除规则判定。</span>
				</div>
				<div className={styles.row}>
					<input
						className={styles.input}
						style={{ flex: 1, minWidth: 150 }}
						placeholder="输入要检查的目标，例如 example.com"
						value={checkTarget}
						onChange={(e) => setCheckTarget(e.target.value)}
						data-cyber-check-input
					/>
					<Button
						density="compact"
						hierarchy="secondary"
						disabled={!canEdit || !checkTarget.trim()}
						pending={action.pending}
						onClick={() => void runEdit((edit, ctx) => edit.checkTargetGui({ target: checkTarget.trim() }, ctx))}
						data-cyber-check-run
					>
						检查范围
					</Button>
				</div>
				{held.data.gui.scopeCheck.text ? (
					<div
						className={`${styles.notice} ${held.data.gui.scopeCheck.ok ? styles.noticeOk : styles.noticeError}`}
						data-cyber-check-result
						data-cyber-check-ok={String(held.data.gui.scopeCheck.ok)}
					>
						{held.data.gui.scopeCheck.text}
					</div>
				) : null}
			</div>
		</div>
	);
}
