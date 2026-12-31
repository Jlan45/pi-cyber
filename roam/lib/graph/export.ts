// Pure Markdown export of a dual-graph run report (no Chord / React dependencies).

import { countsFromNodes } from "./rules.ts";
import type {
	AssetRow,
	CoverageSummary,
	EdgeRow,
	FindingRow,
	IntentOutcome,
	NodeRow,
	RunRow,
	TodoRow,
} from "./types.ts";

export function formatRunMarkdown(input: {
	run: RunRow | null;
	nodes: NodeRow[];
	edges: EdgeRow[];
	findings: FindingRow[];
	todos: TodoRow[];
	assets: AssetRow[];
	anchors: Array<{ node: string; asset: string }>;
	activityTotal: number;
	coverage: CoverageSummary;
}): string {
	const { run, nodes, edges, findings, todos, assets, anchors, activityTotal, coverage } = input;
	const nodeById = new Map(nodes.map((n) => [n.id, n]));
	const assetById = new Map(assets.map((a) => [a.id, a]));
	const iso = (ts: number) => (ts > 0 ? new Date(ts).toISOString() : "（未完成）");
	const short = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
	const traceText = (o: IntentOutcome) =>
		o.traceStartSeq !== undefined || o.traceEndSeq !== undefined
			? `${o.traceStartSeq ?? "?"}~${o.traceEndSeq ?? "?"}`
			: "未记录";
	const todoMark = (status: string) => (status === "completed" ? "✔" : status === "in_progress" ? "▶" : "☐");

	const lines: string[] = [];
	lines.push(`# ${run?.mode === "reverse" ? "逆向分析" : "渗透探索"}报告：${run?.goal ?? "未知任务"}`);
	lines.push("");
	lines.push("## 任务元信息");
	lines.push("");
	if (run) {
		lines.push(`- 任务 ID: \`${run.id}\``);
		lines.push(`- 会话 (session): ${run.session || "（无）"}`);
		lines.push(`- 目标 (goal): ${run.goal}`);
		lines.push(`- 模式 (mode): ${run.mode}`);
		lines.push(
			`- 状态 (status): ${run.status}${run.paused ? "（paused=true）" : ""}${run.draining ? "（draining=true）" : ""}`,
		);
		lines.push(`- 停止模式 (stopMode): ${run.stopMode}`);
		lines.push(
			`- 并发与预算: maxWorkers=${run.maxWorkers}, maxTurns=${run.maxTurns}, intentTimeoutSeconds=${run.intentTimeoutSeconds}, maxRetries=${run.maxRetries}`,
		);
		lines.push(`- 工作目录: ${run.workspaceDir || "（无）"}`);
		lines.push(`- 授权范围 in_scope: ${run.scope?.in_scope?.join(", ") || "（空）"}`);
		lines.push(`- 排除范围 out_of_scope: ${run.scope?.out_of_scope?.join(", ") || "（无）"}`);
		lines.push(`- 创建时间: ${iso(run.createdAt)}（${run.createdAt}）`);
		lines.push(`- 最近更新: ${iso(run.updatedAt)}（${run.updatedAt}）`);
		lines.push(`- 完成时间: ${iso(run.completedAt)}`);
		lines.push(`- 备注: ${run.note || "（无）"}`);
	} else {
		lines.push("- 未找到任务行（run 为 null）");
	}
	const counts = countsFromNodes(nodes);
	lines.push(
		`- 节点统计 (counts): open=${counts.open}, running=${counts.running}, paused=${counts.paused}, done=${counts.done}, exhausted=${counts.exhausted}, blocked=${counts.blocked}, stopped=${counts.stopped}, deleted=${counts.deleted}, goalOpen=${counts.goalOpen}, goalMet=${counts.goalMet}, facts=${counts.facts}, findings=${counts.findings}, hintsActive=${counts.hintsActive}`,
	);
	lines.push(
		`- 覆盖度: 已测 ${coverage.testedAssets}/${coverage.totalScopedAssets}（${coverage.percent}%），未测资产 ${coverage.untestedAssetIds.length} 个`,
	);
	lines.push(`- Activity 过程记录总条数: ${activityTotal}`);
	lines.push("");

	lines.push("## 目标列表（Goals）");
	lines.push("");
	const goals = nodes.filter((n) => n.kind === "goal").sort((a, b) => a.num - b.num);
	if (goals.length === 0) lines.push("暂无");
	for (const g of goals) {
		const mark = g.state === "met" ? "✔" : g.state === "abandoned" ? "✖" : "☐";
		lines.push(`- ${mark} #${g.num} \`${g.id}\` [${g.state}] ${g.summary}`);
	}
	lines.push("");

	lines.push("## 共享 Todo");
	lines.push("");
	const sortedTodos = [...todos].sort((a, b) => a.position - b.position);
	if (sortedTodos.length === 0) lines.push("暂无");
	for (const t of sortedTodos) {
		lines.push(
			`- ${todoMark(t.status)} [${t.itemKey}]（${t.status}）${t.title}${t.dependsOn.length ? `；依赖=${t.dependsOn.join(",")}` : ""}${t.factIds.length ? `；事实=${t.factIds.join(",")}` : ""}`,
		);
	}
	lines.push("");

	const intents = nodes.filter((n) => n.kind === "intent").sort((a, b) => a.num - b.num);
	const anchorAssetIdsOfNode = (nodeId: string): string[] => {
		const ids = new Set<string>();
		for (const a of anchors) if (a.node === nodeId) ids.add(a.asset);
		return [...ids];
	};

	lines.push("## 全量探索路径 / 意图清单");
	lines.push("");
	if (intents.length === 0) lines.push("暂无");
	for (const n of intents) {
		lines.push(`### 意图 #${n.num}: ${n.summary}`);
		lines.push("");
		lines.push(`- 节点 ID: \`${n.id}\``);
		lines.push(`- 状态: ${n.state}${n.control ? `（control=${n.control}）` : ""}`);
		lines.push(`- 优先级 (priority): ${n.priority}`);
		lines.push(`- 来源 (origin): ${n.origin}`);
		lines.push(`- 执行者 (owner): ${n.owner || "（未分配）"}`);
		lines.push(`- 尝试次数 (attempts): ${n.attempts}，纠偏次数 (steers): ${n.steers}`);
		lines.push(`- 会话 (conversation): ${n.conversation || "（无）"}`);
		lines.push(`- 创建时间: ${iso(n.createdAt)}；完成/更新时间: ${iso(n.completedAt)} / ${iso(n.updatedAt)}`);
		const assetIds = [...new Set([...n.assetIds, ...anchorAssetIdsOfNode(n.id)])];
		const anchorLabels = assetIds.map((id) => {
			const a = assetById.get(id);
			return a ? `\`${a.id}\`（${a.label}，#${a.num} ${a.type}）` : `\`${id}\``;
		});
		lines.push(`- 锚定资产: ${anchorLabels.length ? anchorLabels.join("；") : "（未绑定具体资产）"}`);
		const upIds = edges.filter((e) => e.dst === n.id && e.rel === "derived_from").map((e) => e.src);
		const upTexts = [...new Set(upIds)].map((pid) => {
			const p = nodeById.get(pid);
			return p ? `\`${p.id}\`（#${p.num} ${p.kind} ${short(p.summary, 80)}）` : `\`${pid}\``;
		});
		lines.push(`- 上游来源 (derived_from): ${upTexts.length ? upTexts.join("；") : "（无）"}`);
		if (n.outcome) {
			const o = n.outcome;
			lines.push(`- 终态 outcome: status=${o.status}，summary=${o.summary}`);
			if (o.reason) lines.push(`  - reason: ${o.reason}`);
			lines.push(`  - wrote: facts=${o.wrote.facts}, findings=${o.wrote.findings}, assets=${o.wrote.assets}`);
			lines.push(`  - trace: ${traceText(o)}；stepIds: ${o.stepIds.join(", ") || "（无）"}`);
			lines.push(`  - evidencePaths: ${o.evidencePaths.join(", ") || "（无）"}`);
		} else {
			lines.push(`- 终态 outcome: 暂无（当前状态 ${n.state}）`);
		}
		if (n.outcomeNote) {
			const note = n.outcomeNote;
			lines.push(
				`- 提交结论 outcomeNote: status=${note.status}，reason=${note.reason}，reportedAt=${iso(note.reportedAt)}`,
			);
			lines.push(
				`  - evidencePaths: ${note.evidencePaths.join(", ") || "（无）"}；stepIds: ${note.stepIds.join(", ") || "（无）"}`,
			);
		}
		if (n.blockedReason) lines.push(`- blockedReason: ${n.blockedReason}`);
		lines.push("");
	}

	lines.push("## 已排除 / 未突破 / 中途耗尽负结果路径汇总");
	lines.push("");
	const negative = intents.filter(
		(n) =>
			n.outcome?.status === "ruled_out" ||
			n.state === "exhausted" ||
			n.state === "blocked" ||
			(n.state === "done" &&
				(n.outcome?.wrote.facts ?? 0) === 0 &&
				(n.outcome?.wrote.findings ?? 0) === 0 &&
				(n.outcome?.wrote.assets ?? 0) === 0),
	);
	if (negative.length === 0) {
		lines.push("暂无");
	} else {
		for (const n of negative) {
			const o = n.outcome;
			const reason = o?.reason || n.outcomeNote?.reason || o?.summary || n.blockedReason || n.summary;
			const trace = o ? traceText(o) : "未记录";
			const wrote = o
				? `facts=${o.wrote.facts}/findings=${o.wrote.findings}/assets=${o.wrote.assets}`
				: "facts=0/findings=0/assets=0";
			const evidence = o?.evidencePaths?.length
				? o.evidencePaths.join(", ")
				: n.outcomeNote?.evidencePaths?.join(", ") || "（无）";
			lines.push(`- \`${n.id}\`（#${n.num} [${n.state}${o ? `/${o.status}` : ""}]）${short(n.summary, 120)}`);
			lines.push(`  - 负结果理由: ${reason}`);
			lines.push(`  - wrote: ${wrote}；trace: ${trace}；证据: ${evidence}`);
		}
	}
	lines.push("");

	lines.push("## 已确认漏洞明细");
	lines.push("");
	if (findings.length === 0) lines.push("暂无");
	for (const f of [...findings].sort((a, b) => a.createdAt - b.createdAt)) {
		lines.push(`### [${f.severity || "unknown"}] ${f.name || f.vulnclass || f.id}`);
		lines.push("");
		lines.push(`- Finding ID: \`${f.id}\`（图节点 \`${f.node}\`，status=${f.status}，worker=${f.worker || "未知"}）`);
		lines.push(`- 严重度: ${f.severity || "未标注"}；vulnclass: ${f.vulnclass || "未分类"}`);
		lines.push(`- 摘要: ${f.summary}`);
		lines.push(`- 证据 (evidence): ${f.evidence || "（无）"}`);
		if (f.report) {
			lines.push("- 报告 (report):");
			for (const line of f.report.split("\n")) lines.push(`  > ${line}`);
		}
		lines.push(`- evidencePaths: ${f.evidencePaths.join(", ") || "（无）"}`);
		lines.push(`- traceNodeIds: ${f.traceNodeIds.join(", ") || "（无）"}`);
		lines.push(`- assetIds: ${f.assetIds.join(", ") || "（无）"}`);
		lines.push("");
	}

	lines.push("## 资产清单");
	lines.push("");
	const sortedAssets = [...assets].sort((a, b) => a.num - b.num);
	if (sortedAssets.length === 0) lines.push("暂无");
	for (const a of sortedAssets) {
		const factAnchors: string[] = [];
		const intentAnchors: string[] = [];
		for (const an of anchors) {
			if (an.asset !== a.id) continue;
			const n = nodeById.get(an.node);
			if (!n) continue;
			if (n.kind === "fact" && n.state !== "dismissed")
				factAnchors.push(`\`${n.id}\`（#${n.num} ${short(n.summary, 60)}）`);
			if (n.kind === "intent" && n.state !== "deleted")
				intentAnchors.push(`\`${n.id}\`（#${n.num} [${n.state}] ${short(n.summary, 60)}）`);
		}
		lines.push(`- \`${a.id}\`（#${a.num}，type=${a.type}，label=${a.label}）`);
		lines.push(
			`  - 属性: domain=${a.domain || "-"}，url=${a.url || "-"}，ip=${a.ip || "-"}，port=${a.port}，method=${a.method || "-"}`,
		);
		lines.push(`  - 锚定它的 fact: ${factAnchors.length ? factAnchors.join("；") : "（无）"}`);
		lines.push(`  - 打过它的 intent: ${intentAnchors.length ? intentAnchors.join("；") : "（无）"}`);
	}
	lines.push("");

	lines.push("## 派生血缘边列表");
	lines.push("");
	if (edges.length === 0) lines.push("暂无");
	for (const e of edges) {
		lines.push(`- \`${e.src} --${e.rel}--> ${e.dst}\``);
	}
	lines.push("");
	return lines.join("\n");
}
