import { Button } from "@earendil-works/elanor-react";
import { RefreshIcon } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import type { LedgerFindingRow } from "../../contract.ts";
import styles from "./cyber-gui.module.css";
import { Banner, Chip, type CyberHubHeld, EmptyBox, SeverityBadge, StatusBadge, useHubActions } from "./shared-ui.tsx";

type SubTab = "findings" | "assets" | "coverage";

const FINDING_ACTIONS: readonly { id: "reverify" | "false_positive" | "fixed" | "candidate"; label: string }[] = [
	{ id: "reverify", label: "重新核验" },
	{ id: "false_positive", label: "标记误报" },
	{ id: "fixed", label: "标记已修复" },
	{ id: "candidate", label: "恢复候选" },
];

export function LedgerPanel({ held }: { readonly held: CyberHubHeld }) {
	const { ledger } = held.data.gui;
	const state = held.data.cyber;
	const { runEdit, canEdit, action } = useHubActions(held);
	const [author, setAuthor] = useState("");
	const [query, setQuery] = useState("");
	const [subTab, setSubTab] = useState<SubTab>("findings");
	const [expanded, setExpanded] = useState<string | null>(null);

	const q = query.trim().toLowerCase();
	const findings = q
		? ledger.findings.filter((f) =>
				[f.id, f.title, f.target, f.vulnClass, f.severity, f.status].some((v) => v.toLowerCase().includes(q)),
			)
		: ledger.findings;
	const assets = q
		? ledger.assets.filter((a) =>
				[a.id, a.kind, a.value, a.sourcesText, a.tagsText].some((v) => v.toLowerCase().includes(q)),
			)
		: ledger.assets;

	const verifiedCount = ledger.findings.filter((f) => f.status === "verified").length;
	const candidateCount = ledger.findings.filter((f) => f.status === "candidate").length;
	const inScopeAssets = ledger.assets.filter((a) => a.inScope).length;
	const machineArg = state.machineId ? { machine: state.machineId } : {};

	return (
		<div className={styles.col}>
			<div className={styles.gridNarrow}>
				{[
					{ label: "资产总数", value: ledger.assets.length, sub: `范围内 ${inScopeAssets}` },
					{
						label: "已实证漏洞",
						value: verifiedCount,
						sub: `候选 ${candidateCount} · 共 ${ledger.findings.length}`,
					},
					{
						label: "覆盖记录",
						value: ledger.coverageTotal,
						sub: `已报告 ${ledger.coverageReported} · 无问题 ${ledger.coverageNoIssue}`,
					},
					{
						label: "覆盖缺口",
						value: ledger.coverageGapCount,
						sub: `待跟进 ${ledger.coverageFollowUp} · 排除 ${ledger.coverageRuledOut}`,
					},
				].map((s) => (
					<div key={s.label} className={styles.card}>
						<span className={styles.fieldHint}>{s.label}</span>
						<p className={styles.statValue}>{s.value}</p>
						<span className={styles.mutedSmall}>{s.sub}</span>
					</div>
				))}
			</div>

			<div className={styles.card}>
				<div className={styles.rowBetween}>
					<div className={styles.row}>
						<Button
							density="compact"
							hierarchy="secondary"
							iconStart={<RefreshIcon />}
							disabled={!canEdit}
							pending={action.pending}
							onClick={() => void runEdit((edit, ctx) => edit.refreshLedgerGui(machineArg, ctx))}
							data-cyber-ledger-refresh
						>
							刷新证据
						</Button>
						<Button
							density="compact"
							hierarchy="primary"
							disabled={!canEdit}
							pending={action.pending}
							onClick={() =>
								void runEdit((edit, ctx) =>
									edit.renderReportGui(
										{ ...machineArg, ...(author.trim() ? { author: author.trim() } : {}) },
										ctx,
									),
								)
							}
							data-cyber-ledger-report
						>
							生成 Markdown 报告
						</Button>
					</div>
					<span className={styles.mutedSmall}>
						{ledger.updatedAt ? `更新于 ${ledger.updatedAt}` : "尚未刷新投影"}
					</span>
				</div>
				<div className={styles.row}>
					<input
						className={styles.input}
						style={{ flex: 1, minWidth: 180 }}
						placeholder="报告署名（可选，例如安全研究团队）"
						value={author}
						onChange={(e) => setAuthor(e.target.value)}
						data-cyber-report-author
					/>
					<input
						className={styles.input}
						style={{ flex: 1, minWidth: 180 }}
						placeholder="筛选标题、目标、ID、类型或资产值…"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						aria-label="筛选证据"
						data-cyber-ledger-search
					/>
				</div>
			</div>

			<div className={styles.pillSelect} style={{ alignSelf: "flex-start" }}>
				{[
					{ id: "findings", label: `漏洞发现 (${findings.length})` },
					{ id: "assets", label: `资产清单 (${assets.length})` },
					{ id: "coverage", label: "覆盖与缺口" },
				].map((t) => (
					<button
						key={t.id}
						type="button"
						className={`${styles.subTabButton} ${subTab === t.id ? styles.subTabActive : ""}`}
						onClick={() => setSubTab(t.id as SubTab)}
						data-cyber-ledger-subtab={t.id}
					>
						{t.label}
					</button>
				))}
			</div>

			{subTab === "findings" ? (
				findings.length === 0 ? (
					<EmptyBox text={q ? "没有匹配的漏洞发现" : "暂无漏洞发现。进入渗透模式开展测试后点击“刷新证据”查看。"} />
				) : (
					<div className={styles.scrollList}>
						{findings.map((f: LedgerFindingRow) => {
							const isOpen = expanded === f.id;
							return (
								<div key={f.id} className={styles.card} data-cyber-finding-card={f.id}>
									<div className={styles.cardHeader}>
										<div className={styles.col} style={{ gap: 5 }}>
											<div className={styles.row}>
												<SeverityBadge severity={f.severity} />
												<StatusBadge status={f.status} />
												{f.vulnClass ? <Chip>{f.vulnClass}</Chip> : null}
											</div>
											<p className={styles.cardTitle}>{f.title}</p>
										</div>
										<Button
											density="compact"
											hierarchy="tertiary"
											onClick={() => setExpanded(isOpen ? null : f.id)}
										>
											{isOpen ? "收起" : "详情"}
										</Button>
									</div>
									<p className={styles.subtle}>目标：{f.target || "—"}</p>
									{isOpen ? (
										<div className={styles.col}>
											{f.description ? <p className={styles.subtle}>{f.description}</p> : null}
											{f.parameter ? <p className={styles.fieldHint}>参数 / 位置：{f.parameter}</p> : null}
											{f.remediation ? (
												<div>
													<p className={styles.sectionTitle}>修复建议</p>
													<pre className={styles.pre}>{f.remediation}</pre>
												</div>
											) : null}
											{f.evidencePath ? (
												<code className={styles.code}>证据文件：{f.evidencePath}</code>
											) : null}
											{f.evidenceQuotesText ? (
												<div>
													<p className={styles.sectionTitle}>证据引文</p>
													<pre className={styles.pre}>{f.evidenceQuotesText}</pre>
												</div>
											) : null}
											{f.falsificationText ? (
												<div>
													<p className={styles.sectionTitle}>证伪记录</p>
													<pre className={styles.pre}>{f.falsificationText}</pre>
												</div>
											) : null}
											{f.proofIssuesText ? (
												<div>
													<p className={styles.sectionTitle}>证据缺口</p>
													<pre className={styles.pre} style={{ color: "#dc2626" }}>
														{f.proofIssuesText}
													</pre>
												</div>
											) : null}
										</div>
									) : null}
									<div className={styles.row}>
										{FINDING_ACTIONS.map((a) => (
											<Button
												key={a.id}
												density="compact"
												hierarchy="tertiary"
												disabled={!canEdit || action.pending}
												onClick={() =>
													void runEdit((edit, ctx) =>
														edit.findingActionGui({ findingId: f.id, action: a.id, ...machineArg }, ctx),
													)
												}
												data-cyber-finding-action={a.id}
												data-cyber-finding-id={f.id}
											>
												{a.label}
											</Button>
										))}
									</div>
								</div>
							);
						})}
					</div>
				)
			) : null}

			{subTab === "assets" ? (
				assets.length === 0 ? (
					<EmptyBox text={q ? "没有匹配的资产" : "暂无资产记录"} />
				) : (
					<div className={styles.grid}>
						{assets.map((a) => (
							<div key={a.id} className={styles.card}>
								<div className={styles.cardHeader}>
									<p className={styles.cardTitle}>{a.kind}</p>
									<Chip>{a.inScope ? "范围内" : "范围外"}</Chip>
								</div>
								<code className={styles.code}>{a.value}</code>
								{a.scopeReason ? <p className={styles.mutedSmall}>{a.scopeReason}</p> : null}
								<div className={styles.row}>
									{a.sourcesText ? <span className={styles.mutedSmall}>来源：{a.sourcesText}</span> : null}
									{a.tagsText ? <span className={styles.mutedSmall}>标签：{a.tagsText}</span> : null}
								</div>
							</div>
						))}
					</div>
				)
			) : null}

			{subTab === "coverage" ? (
				<div className={styles.col}>
					<div className={styles.gridNarrow}>
						{[
							{ label: "覆盖总数", v: ledger.coverageTotal },
							{ label: "已报告漏洞", v: ledger.coverageReported },
							{ label: "验证无问题", v: ledger.coverageNoIssue },
							{ label: "已排除", v: ledger.coverageRuledOut },
							{ label: "不适用", v: ledger.coverageNotApplicable },
							{ label: "待跟进", v: ledger.coverageFollowUp },
						].map((x) => (
							<div key={x.label} className={styles.card}>
								<span className={styles.fieldHint}>{x.label}</span>
								<p className={styles.statValue}>{x.v}</p>
							</div>
						))}
					</div>
					<div className={styles.card}>
						<p className={styles.sectionTitle}>覆盖缺口 ({ledger.coverageGaps.length})</p>
						{ledger.coverageGaps.length === 0 ? (
							<p className={styles.subtle}>没有记录的覆盖缺口。</p>
						) : (
							<div className={styles.listBox}>
								{ledger.coverageGaps.map((g, i) => (
									<div key={`${i}-${g.slice(0, 24)}`} className={styles.listItem}>
										<span className={styles.listItemValue}>{g}</span>
									</div>
								))}
							</div>
						)}
					</div>
				</div>
			) : null}

			{state.mode !== "pentest" ? (
				<Banner>提示：当前不在渗透模式，仍可刷新和查看证据记录；生成报告需要已绑定的渗透工作区。</Banner>
			) : null}
		</div>
	);
}
