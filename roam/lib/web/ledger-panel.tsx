import {
	Button,
	Card,
	Collapsible,
	Field,
	Heading,
	InlineCode,
	Input,
	KeyValue,
	Stack,
	Tabs,
	Text,
} from "@earendil-works/elanor-react";
import { ChevronRightIcon, ExpandMoreIcon, RefreshIcon } from "@earendil-works/pi-roam/v1/web";
import { Fragment, useState } from "react";
import type { LedgerFindingRow } from "../../contract.ts";
import styles from "./ledger-panel.module.css";
import { Banner, Chip, type CyberHubHeld, EmptyBox, SeverityBadge, StatusBadge, useHubActions } from "./shared-ui.tsx";

type SubTab = "findings" | "assets" | "coverage";

const SUB_TAB_IDS: readonly SubTab[] = ["findings", "assets", "coverage"];

const FINDING_ACTIONS: readonly { id: "reverify" | "false_positive" | "fixed" | "candidate"; label: string }[] = [
	{ id: "reverify", label: "重新核验" },
	{ id: "false_positive", label: "标记误报" },
	{ id: "fixed", label: "标记已修复" },
	{ id: "candidate", label: "恢复候选" },
];

/** The evidence ledger: its summary figures, the refresh and report actions, and the findings, assets and coverage. */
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

	const summary: readonly { readonly label: string; readonly value: number; readonly sub: string }[] = [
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
	];
	const coverage: readonly { readonly label: string; readonly value: number }[] = [
		{ label: "覆盖总数", value: ledger.coverageTotal },
		{ label: "已报告漏洞", value: ledger.coverageReported },
		{ label: "验证无问题", value: ledger.coverageNoIssue },
		{ label: "已排除", value: ledger.coverageRuledOut },
		{ label: "不适用", value: ledger.coverageNotApplicable },
		{ label: "待跟进", value: ledger.coverageFollowUp },
	];

	return (
		<Stack gap="medium" align="stretch" className={styles.root}>
			<Card>
				<KeyValue.Grid className={styles.figures}>
					{summary.map((s) => (
						<Fragment key={s.label}>
							<KeyValue.Key>{s.label}</KeyValue.Key>
							<KeyValue.Value>
								<Stack gap="xxSmall" align="stretch">
									<span className={styles.figureValue}>{s.value}</span>
									<Text className={styles.note}>{s.sub}</Text>
								</Stack>
							</KeyValue.Value>
						</Fragment>
					))}
				</KeyValue.Grid>
			</Card>

			<Card>
				<Stack gap="small" align="stretch">
					<Stack direction="row" align="center" gap="small" wrap="wrap">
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
						<span className={styles.rowEnd}>
							<Text className={styles.note}>
								{ledger.updatedAt ? `更新于 ${ledger.updatedAt}` : "尚未刷新投影"}
							</Text>
						</span>
					</Stack>
					<div className={styles.fields}>
						<Field.Root>
							<Field.Label>报告署名</Field.Label>
							<Input
								placeholder="可选，例如安全研究团队"
								value={author}
								onChange={(e) => setAuthor(e.target.value)}
								data-cyber-report-author
							/>
						</Field.Root>
						<Field.Root>
							<Field.Label>筛选证据</Field.Label>
							<Input
								placeholder="标题、目标、ID、类型或资产值…"
								value={query}
								onChange={(e) => setQuery(e.target.value)}
								aria-label="筛选证据"
								data-cyber-ledger-search
							/>
						</Field.Root>
					</div>
				</Stack>
			</Card>

			<Tabs.Root
				value={subTab}
				onValueChange={(next) => {
					if (next === "findings" || next === "assets" || next === "coverage") setSubTab(next);
				}}
			>
				<Tabs.List aria-label="证据视图" className={styles.tabList}>
					{SUB_TAB_IDS.map((id) => (
						<Tabs.Tab key={id} value={id} data-cyber-ledger-subtab={id}>
							{id === "findings"
								? `漏洞发现 (${findings.length})`
								: id === "assets"
									? `资产清单 (${assets.length})`
									: "覆盖与缺口"}
						</Tabs.Tab>
					))}
				</Tabs.List>

				<Tabs.Panel value="findings" className={styles.tabPanel}>
					{findings.length === 0 ? (
						<EmptyBox
							text={q ? "没有匹配的漏洞发现" : "暂无漏洞发现。进入渗透模式开展测试后点击“刷新证据”查看。"}
						/>
					) : (
						<Stack gap="small" align="stretch">
							{findings.map((f: LedgerFindingRow) => {
								const isOpen = expanded === f.id;
								return (
									<Card key={f.id} data-cyber-finding-card={f.id}>
										<Collapsible.Root open={isOpen} onOpenChange={(open) => setExpanded(open ? f.id : null)}>
											<Collapsible.Trigger className={styles.trigger}>
												<span className={styles.triggerLead}>
													<SeverityBadge severity={f.severity} />
													<StatusBadge status={f.status} />
													{f.vulnClass ? <Chip>{f.vulnClass}</Chip> : null}
												</span>
												<span className={styles.title}>{f.title}</span>
												<span className={styles.triggerEnd}>
													{isOpen ? <ExpandMoreIcon /> : <ChevronRightIcon />}
												</span>
											</Collapsible.Trigger>
											<Text className={styles.note}>目标：{f.target || "—"}</Text>
											<Collapsible.Panel className={styles.triggerPanel}>
												<Stack gap="small" align="stretch">
													{f.description ? <Text className={styles.note}>{f.description}</Text> : null}
													{f.parameter ? (
														<Text className={styles.note}>
															参数 / 位置：<InlineCode>{f.parameter}</InlineCode>
														</Text>
													) : null}
													{f.remediation ? (
														<Stack gap="xSmall" align="stretch">
															<Text className={styles.subheading}>修复建议</Text>
															<pre className={styles.pre}>{f.remediation}</pre>
														</Stack>
													) : null}
													{f.evidencePath ? (
														<Text className={styles.note}>
															证据文件：<InlineCode>{f.evidencePath}</InlineCode>
														</Text>
													) : null}
													{f.evidenceQuotesText ? (
														<Stack gap="xSmall" align="stretch">
															<Text className={styles.subheading}>证据引文</Text>
															<pre className={styles.pre}>{f.evidenceQuotesText}</pre>
														</Stack>
													) : null}
													{f.falsificationText ? (
														<Stack gap="xSmall" align="stretch">
															<Text className={styles.subheading}>证伪记录</Text>
															<pre className={styles.pre}>{f.falsificationText}</pre>
														</Stack>
													) : null}
													{f.proofIssuesText ? (
														<Stack gap="xSmall" align="stretch">
															<Text className={styles.subheading}>证据缺口</Text>
															<pre className={`${styles.pre} ${styles.preNegative}`}>
																{f.proofIssuesText}
															</pre>
														</Stack>
													) : null}
												</Stack>
											</Collapsible.Panel>
										</Collapsible.Root>
										<Stack direction="row" align="center" gap="xSmall" wrap="wrap">
											{FINDING_ACTIONS.map((a) => (
												<Button
													key={a.id}
													density="compact"
													hierarchy="tertiary"
													disabled={!canEdit || action.pending}
													onClick={() =>
														void runEdit((edit, ctx) =>
															edit.findingActionGui(
																{ findingId: f.id, action: a.id, ...machineArg },
																ctx,
															),
														)
													}
													data-cyber-finding-action={a.id}
													data-cyber-finding-id={f.id}
												>
													{a.label}
												</Button>
											))}
										</Stack>
									</Card>
								);
							})}
						</Stack>
					)}
				</Tabs.Panel>

				<Tabs.Panel value="assets" className={styles.tabPanel}>
					{assets.length === 0 ? (
						<EmptyBox text={q ? "没有匹配的资产" : "暂无资产记录"} />
					) : (
						<div className={styles.grid}>
							{assets.map((a) => (
								<Card key={a.id}>
									<Stack gap="xSmall" align="stretch">
										<Stack direction="row" align="center" gap="small" wrap="wrap">
											<Heading level={5}>{a.kind}</Heading>
											<span className={styles.rowEnd}>
												<Chip semantic={a.inScope ? "positive" : "neutral"}>
													{a.inScope ? "范围内" : "范围外"}
												</Chip>
											</span>
										</Stack>
										<InlineCode className={styles.breakAll}>{a.value}</InlineCode>
										{a.scopeReason ? <Text className={styles.note}>{a.scopeReason}</Text> : null}
										<Stack direction="row" align="center" gap="small" wrap="wrap">
											{a.sourcesText ? <Text className={styles.note}>来源：{a.sourcesText}</Text> : null}
											{a.tagsText ? <Text className={styles.note}>标签：{a.tagsText}</Text> : null}
										</Stack>
									</Stack>
								</Card>
							))}
						</div>
					)}
				</Tabs.Panel>

				<Tabs.Panel value="coverage" className={styles.tabPanel}>
					<Stack gap="medium" align="stretch">
						<Card>
							<KeyValue.Grid className={styles.figures}>
								{coverage.map((x) => (
									<Fragment key={x.label}>
										<KeyValue.Key>{x.label}</KeyValue.Key>
										<KeyValue.Value>
											<span className={styles.figureValue}>{x.value}</span>
										</KeyValue.Value>
									</Fragment>
								))}
							</KeyValue.Grid>
						</Card>
						<Card>
							<Stack gap="small" align="stretch">
								<Heading level={4}>覆盖缺口 ({ledger.coverageGaps.length})</Heading>
								{ledger.coverageGaps.length === 0 ? (
									<Text className={styles.note}>没有记录的覆盖缺口。</Text>
								) : (
									<ul className={styles.gapList}>
										{ledger.coverageGaps.map((g, i) => (
											<li key={`${i}-${g.slice(0, 24)}`} className={styles.gapItem}>
												{g}
											</li>
										))}
									</ul>
								)}
							</Stack>
						</Card>
					</Stack>
				</Tabs.Panel>
			</Tabs.Root>

			{state.mode !== "pentest" ? (
				<Banner>提示：当前不在渗透模式，仍可刷新和查看证据记录；生成报告需要已绑定的渗透工作区。</Banner>
			) : null}
		</Stack>
	);
}
