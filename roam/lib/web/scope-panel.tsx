import { Button, Card, Field, Heading, Input, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { useState } from "react";
import type { CyberStateData } from "../../contract.ts";
import styles from "./scope-panel.module.css";
import { Banner, Chip, type CyberHubHeld, CyberSelect, useHubActions } from "./shared-ui.tsx";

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

/** One scope list (in_scope, out_of_scope, allow_always): a field that adds entries and the entries themselves. */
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
		<Card>
			<Stack gap="small" align="stretch">
				<Stack direction="row" align="center" gap="xSmall">
					<Heading level={4}>{title}</Heading>
					<span className={styles.end}>
						<Chip>{values.length}</Chip>
					</span>
				</Stack>
				<Field.Root disabled={!canEdit}>
					<Field.Description>{hint}</Field.Description>
					<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
						<Input
							className={styles.inlineField}
							placeholder={placeholder}
							aria-label={`${title} 输入`}
							value={draft}
							onValueChange={(next: string) => setDraft(next)}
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
					</Stack>
				</Field.Root>
				{values.length > 0 ? (
					<ul className={styles.list} aria-label={title}>
						{values.map((v) => (
							<li key={v} className={styles.item}>
								<Text className={styles.itemValue} render={<span />}>
									{v}
								</Text>
								<Button
									density="compact"
									hierarchy="tertiary"
									disabled={!canEdit}
									aria-label={`移除 ${v}`}
									onClick={() => onChange(values.filter((x) => x !== v))}
								>
									移除
								</Button>
							</li>
						))}
					</ul>
				) : (
					<Text className={styles.note}>尚未添加条目</Text>
				)}
			</Stack>
		</Card>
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

	const scopeCheck = held.data.gui.scopeCheck;

	return (
		<Stack className={styles.page} gap="medium" align="stretch">
			<Card data-cyber-enforcement-card="true">
				<Stack gap="small" align="stretch">
					<Heading level={4}>Scope 护栏开关（点击立即生效，无需翻到底部保存）</Heading>
					<Text className={styles.note}>
						当前模式：{enforcement} — scope 的目标清单仍用于提示词与资产归属；只有切到 confirm / block
						才会按目标外主机拦截。
					</Text>
					<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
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
					</Stack>
				</Stack>
			</Card>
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

			<Card>
				<Stack gap="small" align="stretch">
					<Heading level={4}>护栏策略</Heading>
					<div className={styles.gridNarrow}>
						<Field.Root disabled={!canEdit}>
							<Field.Label>授权状态 authorization</Field.Label>
							<CyberSelect
								value={authorization}
								disabled={!canEdit}
								onChange={(v) => setAuthorization(v as CyberStateData["authorization"])}
								options={[
									{ value: "explicit", label: "explicit — 已获明确授权" },
									{ value: "assumed", label: "assumed — 推定授权（需谨慎）" },
									{ value: "unknown", label: "unknown — 未确认授权" },
								]}
							/>
						</Field.Root>
						<Field.Root disabled={!canEdit}>
							<Field.Label>噪音档位 noise_profile</Field.Label>
							<CyberSelect
								value={noiseProfile}
								disabled={!canEdit}
								onChange={(v) => setNoiseProfile(v as CyberStateData["noiseProfile"])}
								options={[
									{ value: "quiet", label: "quiet — 低噪音（慢速/单线程）" },
									{ value: "balanced", label: "balanced — 均衡（默认）" },
									{ value: "aggressive", label: "aggressive — 高并发（需确认）" },
								]}
							/>
						</Field.Root>
						<Field.Root disabled={!canEdit}>
							<Field.Label>Scope 作用模式 enforcement</Field.Label>
							<CyberSelect
								value={enforcement}
								disabled={!canEdit}
								onChange={(v) => setEnforcement(v as CyberStateData["enforcement"])}
								options={[
									{ value: "off", label: "off — 仅作为目标声明（默认，不做 scope 拦截）" },
									{ value: "confirm", label: "confirm — 越界人工确认审批" },
									{ value: "block", label: "block — 硬拦截" },
									{ value: "prompt-only", label: "prompt-only — 仅提示约束" },
								]}
							/>
						</Field.Root>
					</div>
					<Field.Root disabled={!canEdit}>
						<Field.Label>授权说明 notes</Field.Label>
						<TextArea
							rows={2}
							placeholder="记录客户授权单、允许时间窗口与特殊限制…"
							value={notes}
							onValueChange={(next: string) => setNotes(next)}
						/>
					</Field.Root>
					<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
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
					</Stack>
				</Stack>
			</Card>

			<Card>
				<Stack gap="small" align="stretch">
					<Heading level={4}>实时范围检查</Heading>
					<Field.Root>
						<Field.Description>输入域名、IP 或 URL，直接按当前已保存的范围与排除规则判定。</Field.Description>
						<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
							<Input
								className={styles.inlineField}
								placeholder="输入要检查的目标，例如 example.com"
								aria-label="要检查的目标"
								value={checkTarget}
								onValueChange={(next: string) => setCheckTarget(next)}
								data-cyber-check-input
							/>
							<Button
								density="compact"
								hierarchy="secondary"
								disabled={!canEdit || !checkTarget.trim()}
								pending={action.pending}
								onClick={() =>
									void runEdit((edit, ctx) => edit.checkTargetGui({ target: checkTarget.trim() }, ctx))
								}
								data-cyber-check-run
							>
								检查范围
							</Button>
						</Stack>
					</Field.Root>
					{scopeCheck.text ? (
						<Banner
							kind={scopeCheck.ok ? "ok" : "error"}
							data-cyber-check-result
							data-cyber-check-ok={String(scopeCheck.ok)}
						>
							{scopeCheck.text}
						</Banner>
					) : null}
				</Stack>
			</Card>
		</Stack>
	);
}
