// Pure rules for the dual graph: canonical asset identity, intent dedup and lineage validation,
// scope admission, terminal outcome synthesis, role markers and prompt/overview formatting.

import { type CyberScope, checkScope } from "../core/scope-core.ts";
import type {
	AssetRow,
	AssetType,
	CoverageSummary,
	EdgeRow,
	FindingRow,
	GraphMode,
	IntentNote,
	IntentOutcome,
	NodeRow,
	OutcomeStatus,
	PlannerOverview,
	RunCounts,
	RunRow,
	TodoRow,
	WroteCounts,
} from "./types.ts";

export interface AssetSeedInput {
	type: string;
	domain?: string;
	ip?: string;
	url?: string;
	port?: number;
	method?: string;
	serviceType?: string;
	serviceName?: string;
	bundleId?: string;
	appName?: string;
	recordType?: string;
	name?: string;
	label?: string;
	binary?: string;
	address?: string;
	data?: unknown;
}

export interface CanonicalAssetSeed {
	id: string;
	type: AssetType;
	label: string;
	domain: string;
	ip: string;
	url: string;
	port: number;
	method: string;
	parentId: string;
	data?: unknown;
}

const VALID_ASSET_TYPES = new Set<AssetType>([
	"root_domain",
	"subdomain",
	"ip",
	"service",
	"app",
	"endpoint",
	"binary",
	"module",
	"function",
]);

export function normalizeDomain(raw: string): string {
	return raw.trim().toLowerCase().replace(/\.$/, "");
}

export function normalizeUrl(raw: string): string {
	let text = raw.trim();
	if (!text) return text;
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
	try {
		const u = new URL(text);
		u.protocol = u.protocol.toLowerCase();
		u.hostname = u.hostname.toLowerCase();
		u.hash = "";
		if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
		let path = u.pathname || "/";
		if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
		u.pathname = path;
		return u.toString().replace(/\/$/, path === "/" && !u.search ? "" : "/");
	} catch {
		return text.replace(/#.*$/, "").replace(/\/$/, "");
	}
}

function domainFromUrl(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return "";
	}
}

/** Program-computed asset identity and hierarchy (never LLM-assigned IDs). */
export function canonicalAsset(input: AssetSeedInput): CanonicalAssetSeed {
	const typeRaw = input.type.trim() as AssetType;
	if (!VALID_ASSET_TYPES.has(typeRaw)) throw new Error(`不支持的资产类型: ${input.type}`);
	const type = typeRaw;
	const domain = normalizeDomain(input.domain ?? (input.url ? domainFromUrl(input.url) : ""));
	const ip = (input.ip ?? "").trim();
	const port = input.port ?? 0;
	const method = (input.method ?? "GET").trim().toUpperCase();
	const url = input.url ? normalizeUrl(input.url) : "";

	if (type === "root_domain") {
		if (!domain) throw new Error("root_domain 资产缺少 domain");
		return {
			id: `root_domain:${domain}`,
			type,
			label: domain,
			domain,
			ip: "",
			url: "",
			port: 0,
			method: "",
			parentId: "",
		};
	}
	if (type === "ip") {
		if (!ip) throw new Error("ip 资产缺少 ip");
		return { id: `ip:${ip}`, type, label: ip, domain, ip, url: "", port: 0, method: "", parentId: "" };
	}
	if (type === "subdomain") {
		if (!domain) throw new Error("subdomain 资产缺少 domain");
		const rt = (input.recordType ?? "").trim().toUpperCase();
		const root = domain.split(".").slice(-2).join(".");
		return {
			id: `subdomain:${domain}${rt ? `:${rt}` : ""}`,
			type,
			label: domain,
			domain,
			ip,
			url: "",
			port: 0,
			method: "",
			parentId: `root_domain:${root}`,
		};
	}
	if (type === "app") {
		const bundle = (input.bundleId ?? "").trim();
		const appName = (input.appName ?? input.name ?? "").trim();
		if (!bundle && !appName) throw new Error("app 资产需要 bundleId 或 appName");
		const label = appName || bundle;
		return {
			id: bundle ? `app:bundle:${bundle}` : `app:name:${appName.toLowerCase()}`,
			type,
			label,
			domain,
			ip,
			url,
			port,
			method: "",
			parentId: "",
		};
	}
	if (type === "service") {
		const http = input.serviceType === "http" || /^https?:\/\//i.test(url);
		if (http) {
			const serviceUrl = normalizeUrl(
				url || `${input.domain ? `http://${input.domain}` : `http://${ip}`}${port ? `:${port}` : ""}`,
			);
			const host = domainFromUrl(serviceUrl);
			return {
				id: `service:http:${serviceUrl}`,
				type,
				label: serviceUrl,
				domain: host || domain,
				ip,
				url: serviceUrl,
				port: port || (serviceUrl.startsWith("https:") ? 443 : 80),
				method: "",
				parentId: host ? `subdomain:${host}` : "",
			};
		}
		const serviceName = (input.serviceName ?? "").trim();
		const keyHost = domain || ip;
		if (!keyHost || !port) throw new Error("非 HTTP service 需要 domain/ip 与 port");
		return {
			id: `service:other:${keyHost}:${port}:${serviceName}`,
			type,
			label: `${serviceName || "service"} ${keyHost}:${port}`,
			domain,
			ip,
			url: "",
			port,
			method: "",
			parentId: domain ? `subdomain:${domain}` : ip ? `ip:${ip}` : "",
		};
	}
	if (type === "endpoint") {
		if (!url) throw new Error("endpoint 资产缺少 url");
		let label = `${method} ${url}`;
		try {
			const u = new URL(url);
			label = `${method} ${u.pathname}${u.search}`;
		} catch {
			// keep full url label
		}
		let origin = "";
		try {
			origin = new URL(url).origin;
		} catch {
			origin = "";
		}
		return {
			id: `endpoint:${method}:${url}`,
			type,
			label,
			domain,
			ip,
			url,
			port: port || 0,
			method,
			parentId: origin ? `service:http:${normalizeUrl(origin)}` : "",
			data: input.data,
		};
	}
	if (type === "binary") {
		const path =
			(input.label || input.name || input.domain || "").trim() ||
			(input.data && typeof input.data === "object" && "path" in input.data
				? String((input.data as { path: unknown }).path)
				: "");
		const value = path || (typeof input.data === "string" ? input.data : "");
		if (!value) throw new Error("binary 资产缺少路径/名称");
		return {
			id: `binary:${value}`,
			type,
			label: value,
			domain: "",
			ip: "",
			url: "",
			port: 0,
			method: "",
			parentId: "",
		};
	}
	if (type === "module") {
		const name = (input.name || input.label || "").trim();
		if (!name) throw new Error("module 资产缺少名称");
		return {
			id: `module:${name}`,
			type,
			label: name,
			domain: "",
			ip: "",
			url: "",
			port: 0,
			method: "",
			parentId: "",
		};
	}
	// function
	const name = (input.name || input.label || input.address || "").trim();
	if (!name) throw new Error("function 资产缺少名称或地址");
	const bin = (input.binary ?? "").trim();
	return {
		id: `function:${bin}:${name}`,
		type,
		label: bin ? `${bin}!${name}` : name,
		domain: "",
		ip: "",
		url: "",
		port: 0,
		method: "",
		parentId: bin ? `binary:${bin}` : "",
	};
}

export function assetHost(asset: Pick<AssetRow, "domain" | "ip" | "url">): string {
	return asset.domain || asset.ip || (asset.url ? domainFromUrl(asset.url) : "");
}

/** Deterministic scope admission for intent anchor assets. Returns offending hosts. */
export function outOfScopeAnchorHosts(
	scope: CyberScope | undefined,
	assets: Array<Pick<AssetRow, "domain" | "ip" | "url">>,
): string[] {
	if (!scope) return [];
	const mode = scope.enforcement ?? "confirm";
	if (mode === "off" || mode === "prompt-only") return [];
	const bad = new Set<string>();
	for (const asset of assets) {
		const host = assetHost(asset);
		if (!host) continue; // reverse artifact (binary/function) or non-network anchor
		if (!checkScope(scope, host).ok) bad.add(host);
	}
	return [...bad];
}

/** FNV-1a 64-bit-ish deterministic pair hash (browser-safe, no node imports). */
export function stableHash(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
	}
	return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0") + text.length.toString(36);
}

export function normalizeIntentText(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, " ")
		.trim();
}

export function intentDedupKey(summary: string, assetIds: readonly string[]): string {
	const assets = [...new Set(assetIds)].sort().join(",");
	return stableHash(`${normalizeIntentText(summary)}|${assets}`);
}

export function validateIntentParents(
	nodesById: ReadonlyMap<string, NodeRow>,
	parentIds: readonly string[],
): { ok: true; resolved: string[] } | { ok: false; error: string } {
	const resolved = [...new Set(parentIds.map((p) => p.trim()).filter(Boolean))];
	for (const id of resolved) {
		const node = nodesById.get(id);
		if (!node) return { ok: false, error: `parent_id ${id} 不存在` };
		if (node.kind !== "fact" && node.kind !== "finding") {
			return { ok: false, error: `parent_id ${id} 是 ${node.kind} 节点；意图只能锚在已确认的 fact/finding 上` };
		}
		if (node.state === "dismissed" || node.state === "deleted") {
			return { ok: false, error: `parent_id ${id} 已被排除或删除` };
		}
	}
	return { ok: true, resolved };
}

export function deriveIntentOutcome(input: {
	state: string;
	lastText?: string;
	note?: IntentNote | null;
	wrote: WroteCounts;
	reason?: string;
	traceStartSeq?: number;
	traceEndSeq?: number;
	stepIds?: number[];
	now?: number;
}): IntentOutcome {
	const now = input.now ?? Date.now();
	const lastText = (input.lastText ?? "").trim();
	const summaryOf = (fallback: string) => (lastText ? lastText.slice(0, 600) : fallback);
	let status: OutcomeStatus;
	let summary: string;
	let reason = input.reason;

	if (input.state === "stopped") {
		status = "interrupted";
		summary = input.reason || "已停止（手动终止、planner kill 或目标达成）";
	} else if (input.note) {
		status = input.note.status;
		summary = input.note.reason || summaryOf(`结果: ${input.note.status}`);
		if (!reason) reason = input.note.reason;
	} else if (input.state === "done") {
		if (input.wrote.findings > 0) {
			status = "verified";
			summary = summaryOf(`产出 ${input.wrote.findings} 项发现（同时新增 ${input.wrote.facts} 条事实）`);
		} else if (input.wrote.facts > 0 || input.wrote.assets > 0) {
			status = "explored";
			summary = summaryOf(
				`探索完成：新增 ${input.wrote.facts} 条事实、${input.wrote.assets} 个资产、0 项漏洞（含未突破/排除方向）`,
			);
		} else {
			status = "explored";
			summary = summaryOf("已执行完毕但未写入新事实/漏洞（未突破或无新发现，详见该意图 trace）");
			reason = reason ?? "no_new_fact_recorded";
		}
	} else if (input.state === "exhausted") {
		status = "exhausted";
		summary = summaryOf(
			`撞预算/超时上限（exhausted），已收尾写回 ${input.wrote.facts} 条事实、${input.wrote.findings} 项漏洞、${input.wrote.assets} 个资产`,
		);
	} else if (input.state === "blocked") {
		status = "blocked";
		summary = summaryOf(reason || "执行受阻（模型/网络/工具错误），未完成探索");
	} else {
		status = "interrupted";
		summary = summaryOf(reason || `以状态 ${input.state} 结束`);
	}
	return {
		status,
		summary,
		...(reason ? { reason } : {}),
		evidencePaths: input.note?.evidencePaths ?? [],
		stepIds: input.stepIds ?? input.note?.stepIds ?? [],
		wrote: input.wrote,
		reportedBy: input.note ? "worker" : "engine",
		closedAt: now,
		...(input.traceStartSeq !== undefined ? { traceStartSeq: input.traceStartSeq } : {}),
		...(input.traceEndSeq !== undefined ? { traceEndSeq: input.traceEndSeq } : {}),
	};
}

// --- Persistent conversation role markers (survive worker/server restarts via agent instructions) ---

export function workerRoleMarker(runId: string, nodeId: string): string {
	return `[[pi-cyber-graph:worker run=${runId} node=${nodeId}]]`;
}

export function plannerRoleMarker(runId: string): string {
	return `[[pi-cyber-graph:planner run=${runId}]]`;
}

export function parseGraphRoleMarker(
	instructions: string | undefined | null,
): { role: "worker" | "planner"; runId: string; nodeId?: string } | null {
	if (!instructions) return null;
	const m = /^\[\[pi-cyber-graph:(worker|planner)\s+run=([^\]\s]+)(?:\s+node=([^\]\s]+))?\]\]/m.exec(instructions);
	if (!m) return null;
	return m[1] === "worker"
		? { role: "worker", runId: m[2]!, ...(m[3] ? { nodeId: m[3] } : {}) }
		: { role: "planner", runId: m[2]! };
}

export function formatScopeForPrompt(scope: CyberScope | undefined, mode: GraphMode = "pentest"): string {
	if (!scope)
		return mode === "review"
			? "（通用任务：没有授权范围限制，也没有 scope 护栏；只做目标里要求的事）"
			: "（未设置 scope）";
	if (mode === "review") {
		return [
			`- 本轮范围（参考）: ${scope.in_scope.length ? scope.in_scope.join(", ") : "（未限定，按任务目标执行）"}`,
			scope.out_of_scope.length ? `- 明确不做: ${scope.out_of_scope.join(", ")}` : "",
			scope.notes ? `- 备注: ${scope.notes}` : "",
		]
			.filter(Boolean)
			.join("\n");
	}
	return [
		`- 渗透目标 in_scope: ${scope.in_scope.length ? scope.in_scope.join(", ") : "（空）"}`,
		`- scope 模式 enforcement: ${scope.enforcement ?? "off"}${(scope.enforcement ?? "off") === "off" ? "（仅作目标声明，不做命令/资产锚点硬拦截）" : ""}`,
		`- 明确排除 out_of_scope: ${scope.out_of_scope.length ? scope.out_of_scope.join(", ") : "（无）"}`,
		`- 噪音档位: ${scope.noise_profile}，授权依据: ${scope.authorization}`,
		scope.notes ? `- 备注: ${scope.notes}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

export function formatAssetLine(asset: AssetRow): string {
	return `${asset.id}（#${asset.num} ${asset.type} ${asset.label}）`;
}

export function formatIntentLine(node: NodeRow): string {
	const anchors = node.assetIds.length
		? ` 资产=[${node.assetIds.slice(0, 6).join(", ")}${node.assetIds.length > 6 ? "…" : ""}]`
		: "";
	const outcome = node.outcome ? ` 结果=${node.outcome.status}: ${node.outcome.summary.slice(0, 180)}` : "";
	return `#${node.num}(${node.id}) [${node.state}] P${node.priority} ${node.summary}${anchors}${outcome}`;
}

export function renderOverviewText(overview: Omit<PlannerOverview, "text">): string {
	const lines: string[] = [];
	lines.push(
		`任务目标: ${overview.goal}（模式 stopMode=${overview.stopMode}，状态 ${overview.status}，第 ${overview.roundNo} 轮）`,
	);
	lines.push(
		`统计: open=${overview.counts.open}, running=${overview.counts.running}, paused=${overview.counts.paused}, done=${overview.counts.done}, exhausted=${overview.counts.exhausted}, blocked=${overview.counts.blocked}, stopped=${overview.counts.stopped}, facts=${overview.counts.facts}, findings=${overview.counts.findings}`,
	);
	lines.push(
		`覆盖度: ${overview.coverage.percent}%（被 fact 锚定的范围内资产 ${overview.coverage.testedAssets}/${overview.coverage.totalScopedAssets}）`,
	);
	lines.push("\n【目标 goals】");
	for (const g of overview.goals.slice(0, 20)) lines.push(`- ${g.id} [${g.state}] ${g.summary}`);
	lines.push("\n【在跑意图 running】");
	for (const n of overview.runningIntents.slice(0, 40)) lines.push(`- ${formatIntentLine(n)} (owner=${n.owner})`);
	lines.push("\n【排队意图 open（按优先级）】");
	for (const n of overview.openIntents.slice(0, 40)) lines.push(`- ${formatIntentLine(n)}`);
	const paused = overview.counts.paused > 0 ? `\n（另有 ${overview.counts.paused} 条 paused 意图未列出）` : "";
	if (paused) lines.push(paused);
	lines.push("\n【最近完成 done 意图】");
	for (const n of overview.recentDoneIntents.slice(0, 15)) lines.push(`- ${formatIntentLine(n)}`);
	lines.push("\n【最近 exhausted / blocked 意图（需看 trace 决定是否续跑/换法，不视为已覆盖）】");
	for (const n of overview.recentExhaustedIntents.slice(0, 10)) lines.push(`- ${formatIntentLine(n)}`);
	for (const n of overview.recentBlockedIntents.slice(0, 10)) lines.push(`- ${formatIntentLine(n)}`);
	lines.push("\n【最近事实 facts】");
	for (const f of overview.recentFacts.slice(0, 25)) lines.push(`- ${f.id} (#${f.num}) ${f.summary.slice(0, 260)}`);
	lines.push("\n【已确认漏洞 findings】");
	for (const f of overview.findings.slice(0, 20))
		lines.push(`- ${f.id} [${f.severity}] ${f.name || f.vulnclass}: ${f.summary.slice(0, 180)}`);
	lines.push("\n【范围内未测资产（前 25 个）】");
	for (const a of overview.untestedAssets.slice(0, 25)) lines.push(`- ${formatAssetLine(a)}`);
	lines.push("\n【跨唤醒共享计划 Todo（用 cyber_graph_update_todos 更新）】");
	if (overview.todos.length === 0) lines.push("- （空）串行攻击链请用 cyber_graph_update_todos 建立分步清单");
	for (const t of overview.todos) {
		const mark = t.status === "completed" ? "✔" : t.status === "in_progress" ? "▶" : "☐";
		lines.push(
			`- ${mark} [${t.itemKey}] (${t.status}) ${t.title}${t.dependsOn.length ? ` 依赖=${t.dependsOn.join(",")}` : ""}`,
		);
	}
	lines.push("\n【活跃人工提示 hints】");
	for (const h of overview.activeHints.slice(0, 15)) lines.push(`- ${h.id}: ${h.summary}`);
	if (overview.recentTriggers.length) {
		lines.push("\n【本次触发本轮的实际变动】");
		for (const t of overview.recentTriggers.slice(0, 20))
			lines.push(`- ${t.nodeId} (${t.kind} -> ${t.state}) ${t.summary}`);
	}
	return lines.join("\n");
}

export function buildWorkerInstructions(args: {
	run: RunRow;
	intent: NodeRow;
	assets: AssetRow[];
	parentFacts: NodeRow[];
	scopeText: string;
}): string {
	const marker = workerRoleMarker(args.run.id, args.intent.id);
	const review = args.run.mode === "review";
	return [
		marker,
		review
			? `你是多 Agent 蜂群的一名 Worker（单意图执行者），负责完成且只完成这一条方向（通用探索/验证任务，不是安全测试），完成后立即结束汇报。`
			: `你是网络安全蜂群的一名 Worker（单意图执行者），负责完成且只完成这一条探索方向，完成后立即结束汇报。`,
		`【你的意图】#${args.intent.num}: ${args.intent.summary}`,
		review
			? `【任务范围与边界】\n${args.scopeText}\n- 只做本条意图范围内的事，不要修改项目配置或派发其它 worker（禁止 swarm_* 控制工具）。`
			: `【授权范围与边界】\n${args.scopeText}\n- 严禁修改 scope（禁止调用 pentest_set_scope 等），严禁重启/停止共享 MCP 服务（禁止 reverse_tool 生命周期操作），严禁派发或指挥其它 worker（禁止 swarm_* 控制工具）。`,
		args.assets.length
			? `【目标资产锚点】\n${args.assets.map((a) => `- ${formatAssetLine(a)}`).join("\n")}`
			: review
				? "【范围】未绑定具体资产或文件，按意图描述在项目内执行。"
				: "【目标资产锚点】全局侦察方向（未绑定具体资产），但仍须严格遵守授权范围。",
		args.parentFacts.length
			? `【上游依据事实/漏洞】\n${args.parentFacts.map((f) => `- ${f.id}: ${f.summary}`).join("\n")}`
			: "",
		"【执行与留痕纪律】",
		"1. 优先用真实工具验证；你的每一步工具调用与结果都会被系统自动记录为 trace，无需重复粘贴全文。",
		"2. 边探索边写回：新资产用 cyber_graph_insert_assets（系统算规范 ID），已确认事实用 cyber_graph_record_fact（负结果/排除依据也可写成事实并说明证据），漏洞用 cyber_graph_add_finding（先查 list_findings 避免重复上报）。要让漏洞算作已实证，必须附 evidence_paths、evidence_quotes（逐字请求/响应片段）和 5 轴证伪（reachability / preconditions / downstream_controls / scope_check / alternative_explanations，每条写清依据而非只写“无”）；缺项会被记为候选（candidate），返回文本会列出缺什么。",
		"3. 需要别人过程里的报错片段/隐藏参数时，用 cyber_graph_search_traces 搜索其他 worker 的过程，再用 cyber_graph_get_trace 拉全文；不要重复做别人刚做过的方向。",
		"4. 结束前务必调用 cyber_graph_submit_outcome 交代本条意图结局：有实证用 verified，探明事实用 explored，确认此路不通/已排除用 ruled_out（必须写明排除理由和证据要点），前置条件不足无法做用 blocked。",
		"5. 做完这一条就停止，不要自行扩展到其它无关方向，最后输出精炼的中文总结（含关键证据位置）。",
	]
		.filter(Boolean)
		.join("\n");
}

export function buildPlannerInstructions(args: { run: RunRow; scopeText: string }): string {
	const marker = plannerRoleMarker(args.run.id);
	return [
		marker,
		args.run.mode === "review"
			? `你是蜂群的 Planner（唯一的意图生产者，通用探索/验证任务）。你不执行命令（你没有 bash/文件/MCP 工具），只读探索图态势、搜索/查看 worker trace，并决定派哪些新方向。`
			: `你是蜂群的 Planner（唯一的探索意图生产者）。你不执行扫描或命令（你没有 bash/文件/MCP 工具），只读探索图态势、搜索/查看 worker trace，并决定派哪些新方向。`,
		args.run.mode === "review"
			? `【任务边界】\n${args.scopeText}\n- 围绕任务目标拆分方向；可用 asset_ids（list_assets 返回的真实资产 id）把方向关联到具体文件/模块/资产。`
			: `【授权边界】\n${args.scopeText}\n- 只能针对授权范围内资产生成方向；给方向传 asset_ids（用 list_assets 返回的真实资产 id）关联到具体资产。`,
		"【工作方式】",
		"1. 每轮 user 消息已附上 graph_overview 态势与本轮触发变动、当前共享 Todo；无需重复查 overview（除非要翻页/细看某节点）。",
		"2. 用 add_intent 产出新方向（支持批量 intents 数组）：parent_ids 只能填已存在的 fact/finding 节点 id（不能填 intent/goal/hint），多个事实综合出的方向传多个父节点；全新顶层方向留空会自动挂根事实。系统会按 dedupKey 拒重，不要换措辞重复已 open/running 的方向。",
		"3. 串行利用链（如 注入点→拿凭证→横向→提权）用 cyber_graph_update_todos 把整条链记成待办，本轮只派前置已满足（依赖 fact 已存在）的那一步；相互独立的方向才并行派多条。目标未达成且当前没有任何 open/running 意图时，本轮【必须】至少产出 1 个不重复的新意图，不能让它停摆。",
		"4. 看到 exhausted / blocked 意图时先用 cyber_graph_get_trace / get_worker_output 看真实进度：快突破被掐断的用 continue/retry 思路再派（指明接着哪条 intent 的结果继续）或 steer_work 纠偏；纯故障可重派；老卡同一处换打法。steer_work 可在正在跑的 worker 下一次工具调用前纠偏；方向彻底错误用 kill_work 止损。",
		"5. 只有拿到真实目标成果/实证漏洞时才用 prove_goal（可指定 goal_id）。记住 stopMode=exhaust_frontier 时即使目标达成也会继续遍历剩余路径直到 frontier 真正抽干，所以仍需派完有价值的分支；没有未覆盖新方向时允许产出 0 个新意图。",
		"6. 本轮结束前把已完成的 todo 标 completed（update_todo），把人工 hint 已经吸收转化进意图的无需手动处理（系统会自动归档本轮已见 hint）。",
	].join("\n");
}

export function buildWrapUpPrompt(reason: string): string {
	return [
		`【收尾阶段 Settlement】你刚才的运行因「${reason}」进入收尾，不能再继续扩展探索。`,
		"请立刻把你已经获得但还没写进图里的成果补齐写入（用 cyber_graph_insert_assets / cyber_graph_record_fact / cyber_graph_add_finding，附具体证据），然后调用 cyber_graph_submit_outcome 总结当前进度、已尝试到哪儿、排除或卡在哪里，最后输出一段简短总结结束。",
	].join("\n");
}

export function countsFromNodes(nodes: readonly NodeRow[]): RunCounts {
	const counts: RunCounts = {
		open: 0,
		running: 0,
		paused: 0,
		done: 0,
		exhausted: 0,
		blocked: 0,
		stopped: 0,
		deleted: 0,
		goalOpen: 0,
		goalMet: 0,
		facts: 0,
		findings: 0,
		hintsActive: 0,
	};
	for (const n of nodes) {
		if (n.kind === "intent") {
			if (n.state in counts) (counts as unknown as Record<string, number>)[n.state]!++;
		} else if (n.kind === "goal") {
			if (n.state === "open") counts.goalOpen++;
			if (n.state === "met") counts.goalMet++;
		} else if (n.kind === "fact") {
			if (n.state !== "origin") counts.facts++;
		} else if (n.kind === "finding") {
			if (n.state !== "dismissed") counts.findings++;
		} else if (n.kind === "hint" && n.state === "active") {
			counts.hintsActive++;
		}
	}
	return counts;
}

export function computeCoverage(
	scopeAssets: readonly AssetRow[],
	testedAssetIds: ReadonlySet<string>,
): CoverageSummary {
	const total = scopeAssets.length;
	const tested = scopeAssets.filter((a) => testedAssetIds.has(a.id)).length;
	return {
		enabled: true,
		totalScopedAssets: total,
		testedAssets: tested,
		percent: total === 0 ? 0 : Math.round((tested / total) * 10000) / 100,
		untestedAssetIds: scopeAssets.filter((a) => !testedAssetIds.has(a.id)).map((a) => a.id),
	};
}

export function sortFrontier(intents: readonly NodeRow[]): NodeRow[] {
	return [...intents].sort((a, b) => b.priority - a.priority || a.num - b.num);
}

export function edgeId(src: string, rel: string, dst: string): string {
	return `${src}|${rel}|${dst}`;
}

export function latestLines(text: string, maxLen: number): string {
	const t = text.trim();
	return t.length <= maxLen ? t : `${t.slice(0, maxLen)}…`;
}

export type { EdgeRow, FindingRow, TodoRow };
