// Async, ExecutionEnv-backed pentest ledgers and report rendering for Pi Roam.
// Implements the same rules and file formats as src/shared/pentest-ledger.ts without touching the server's fs.

import { isIP } from "node:net";
import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { formatLocalDateTag } from "./core/path-utils.ts";
import { checkScope, extractHost } from "./core/scope-core.ts";
import { appendLineEnv, existsEnv, readJsonEnv, readTextEnv, writeJsonEnv, writeTextEnv } from "./env-fs.ts";
import { readScopeEnv } from "./scope-io.ts";

export type PentestAssetKind = "domain" | "subdomain" | "ip" | "service" | "endpoint";
export interface PentestAssetInput {
	kind: PentestAssetKind;
	value: string;
	source?: string;
	tags?: string[];
	notes?: string;
}
export interface PentestAsset {
	id: string;
	kind: PentestAssetKind;
	value: string;
	parentId?: string;
	inScope: boolean;
	scopeReason?: string;
	sources: string[];
	tags: string[];
	notes?: string;
	firstSeenAt: string;
	lastSeenAt: string;
}
export type CoverageOutcome = "reported" | "no_issue_found" | "ruled_out" | "not_applicable" | "needs_follow_up";
export interface CoverageEntryInput {
	surface: string;
	risk_area: string;
	outcome: CoverageOutcome;
	asset_id?: string;
	evidence?: string;
	reason?: string;
}
export interface CoverageEntry {
	id: string;
	surface: string;
	riskArea: string;
	outcome: CoverageOutcome;
	assetId?: string;
	evidence?: string;
	reason?: string;
	gap?: string;
	recordedAt: string;
}
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "verified" | "candidate" | "fixed" | "false_positive";
export type RetestStatus = "still_reproducible" | "fixed" | "cannot_confirm";
export interface FalsificationCheck {
	reachability: string;
	preconditions: string;
	downstreamControls: string;
	scopeCheck: string;
	alternativeExplanations: string;
}
export interface PentestFindingInput {
	finding_id?: string;
	title: string;
	severity: FindingSeverity;
	vuln_class: string;
	target: string;
	asset_id?: string;
	parameter?: string;
	description: string;
	remediation: string;
	evidence_path: string;
	evidence_quotes: string[];
	falsification: FalsificationCheck;
	retest_status?: RetestStatus;
	retest_note?: string;
	mark_false_positive?: boolean;
}
export interface PentestFinding {
	id: string;
	title: string;
	severity: FindingSeverity;
	vulnClass: string;
	target: string;
	assetId?: string;
	parameter?: string;
	description: string;
	remediation: string;
	evidencePath: string;
	evidenceQuotes: string[];
	falsification: FalsificationCheck;
	status: FindingStatus;
	proofIssues: string[];
	retestStatus?: RetestStatus;
	retestNote?: string;
	createdAt: string;
	updatedAt: string;
}

const assetsFile = (dir: string) => posix.join(dir, "pentest", "assets.json");
const coverageFile = (dir: string) => posix.join(dir, "pentest", "coverage.jsonl");
const findingsFile = (dir: string) => posix.join(dir, "pentest", "findings.json");

function inferDomainParent(host: string): string | undefined {
	const labels = host.split(".").filter(Boolean);
	return labels.length >= 3 ? `domain:${labels.slice(-2).join(".")}` : undefined;
}

export function canonicalizeAsset(input: PentestAssetInput): {
	id: string;
	kind: PentestAssetKind;
	value: string;
	parentId?: string;
} {
	const raw = input.value.trim();
	if (!raw) throw new Error("资产 value 不能为空");
	switch (input.kind) {
		case "domain": {
			const host = extractHost(raw).replace(/\.+$/, "");
			if (!host) throw new Error(`无效域名: ${raw}`);
			return { id: `domain:${host}`, kind: "domain", value: host };
		}
		case "subdomain": {
			const host = extractHost(raw).replace(/\.+$/, "");
			if (!host) throw new Error(`无效子域: ${raw}`);
			return { id: `subdomain:${host}`, kind: "subdomain", value: host, parentId: inferDomainParent(host) };
		}
		case "ip": {
			const stripped = raw.replace(/^\[(.*)\]$/, "$1").toLowerCase();
			if (isIP(stripped) === 0) throw new Error(`无效 IP 地址: ${raw}`);
			return { id: `ip:${stripped}`, kind: "ip", value: stripped };
		}
		case "service": {
			let host = "";
			let portStr = "";
			let proto = "tcp";
			if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
				const u = new URL(raw);
				host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
				proto = u.protocol.replace(/:$/, "").toLowerCase();
				portStr = u.port || (proto === "https" ? "443" : proto === "http" ? "80" : "");
			} else {
				const [addrPart, protoPart] = raw.split("/");
				if (protoPart?.trim()) proto = protoPart.trim().toLowerCase();
				const m = (addrPart ?? "").match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
				if (!m) throw new Error(`service 格式应为 host:port[/proto]，收到: ${raw}`);
				host = m[1]!.replace(/^\[|\]$/g, "").toLowerCase();
				portStr = m[2]!;
			}
			const port = Number.parseInt(portStr, 10);
			if (!host || !Number.isFinite(port) || port < 1 || port > 65535) throw new Error(`无效 service 端口: ${raw}`);
			const value = `${host}:${port}/${proto}`;
			const parentId =
				isIP(host) !== 0 ? `ip:${host}` : host.split(".").length >= 3 ? `subdomain:${host}` : `domain:${host}`;
			return { id: `service:${value}`, kind: "service", value, parentId };
		}
		case "endpoint": {
			let u: URL;
			try {
				u = new URL(raw);
			} catch {
				throw new Error(`endpoint 必须是完整 URL，收到: ${raw}`);
			}
			const scheme = u.protocol.replace(/:$/, "").toLowerCase();
			const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
			const defaultPort = (scheme === "http" && u.port === "80") || (scheme === "https" && u.port === "443");
			const port = u.port && !defaultPort ? `:${u.port}` : "";
			const effectivePort = u.port || (scheme === "https" ? "443" : scheme === "http" ? "80" : "");
			const hostFmt = host.includes(":") ? `[${host}]` : host;
			const value = `${scheme}://${hostFmt}${port}${u.pathname || "/"}${u.search}`;
			return {
				id: `endpoint:${value}`,
				kind: "endpoint",
				value,
				parentId: effectivePort ? `service:${host}:${effectivePort}/${scheme}` : undefined,
			};
		}
	}
}

export async function loadAssets(env: ExecutionEnv, dir: string, ctx: Context): Promise<PentestAsset[]> {
	const data = await readJsonEnv<{ assets?: unknown }>(env, assetsFile(dir), {}, ctx);
	return Array.isArray(data.assets) ? (data.assets as PentestAsset[]) : [];
}

export async function recordAssetsEnv(env: ExecutionEnv, dir: string, inputs: PentestAssetInput[], ctx: Context) {
	const existing = await loadAssets(env, dir, ctx);
	const byId = new Map(existing.map((a) => [a.id, a]));
	const scope = await readScopeEnv(env, dir, ctx);
	const ts = new Date().toISOString();
	const added: PentestAsset[] = [];
	const updated: PentestAsset[] = [];
	const outOfScope: PentestAsset[] = [];

	for (const input of inputs) {
		const canon = canonicalizeAsset(input);
		const scopeRes = checkScope(scope, canon.value);
		const source = input.source?.trim() || "manual";
		const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
		const prev = byId.get(canon.id);
		if (prev) {
			const next: PentestAsset = {
				...prev,
				inScope: scopeRes.ok,
				...(scopeRes.ok ? {} : { scopeReason: scopeRes.reason }),
				sources: [...new Set([...prev.sources, source])],
				tags: [...new Set([...prev.tags, ...tags])],
				...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
				lastSeenAt: ts,
			};
			if (scopeRes.ok) delete (next as { scopeReason?: string }).scopeReason;
			byId.set(canon.id, next);
			updated.push(next);
			if (!next.inScope) outOfScope.push(next);
		} else {
			const created: PentestAsset = {
				id: canon.id,
				kind: canon.kind,
				value: canon.value,
				...(canon.parentId ? { parentId: canon.parentId } : {}),
				inScope: scopeRes.ok,
				...(scopeRes.ok ? {} : { scopeReason: scopeRes.reason }),
				sources: [source],
				tags: [...new Set(tags)],
				...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
				firstSeenAt: ts,
				lastSeenAt: ts,
			};
			byId.set(canon.id, created);
			added.push(created);
			if (!created.inScope) outOfScope.push(created);
		}
	}
	const all = [...byId.values()];
	await writeJsonEnv(env, assetsFile(dir), { updatedAt: ts, assets: all }, ctx);
	return { added, updated, outOfScope, total: all.length };
}

export async function loadCoverage(env: ExecutionEnv, dir: string, ctx: Context): Promise<CoverageEntry[]> {
	const text = await readTextEnv(env, coverageFile(dir), ctx);
	if (!text) return [];
	const out: CoverageEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as CoverageEntry);
		} catch {
			// skip malformed line
		}
	}
	return out;
}

export function summarizeCoverageEntries(entries: CoverageEntry[], assets: PentestAsset[]) {
	const byOutcome: Record<CoverageOutcome, number> = {
		reported: 0,
		no_issue_found: 0,
		ruled_out: 0,
		not_applicable: 0,
		needs_follow_up: 0,
	};
	for (const e of entries) if (e.outcome in byOutcome) byOutcome[e.outcome] += 1;
	const gaps = entries.filter((e) => Boolean(e.gap));
	const testedIds = new Set(entries.map((e) => e.assetId).filter(Boolean));
	const surfaces = entries.map((e) => e.surface.toLowerCase());
	const untestedInScopeAssets = assets.filter((a) => {
		if (!a.inScope || (a.kind !== "endpoint" && a.kind !== "service")) return false;
		if (testedIds.has(a.id)) return false;
		const val = a.value.toLowerCase();
		return !surfaces.some((s) => s === val || s.startsWith(val));
	});
	return { total: entries.length, byOutcome, gaps, untestedInScopeAssets };
}

export async function recordCoverageEnv(env: ExecutionEnv, dir: string, input: CoverageEntryInput, ctx: Context) {
	const surface = input.surface.trim();
	const riskArea = input.risk_area.trim().toLowerCase();
	if (!surface) throw new Error("coverage 记录缺少 surface");
	if (!riskArea) throw new Error("coverage 记录缺少 risk_area");
	const evidence = input.evidence?.trim() || undefined;
	const reason = input.reason?.trim() || undefined;
	let gap: string | undefined;
	if (input.outcome === "no_issue_found" && !evidence) gap = "missing_evidence_for_no_issue_found";
	else if ((input.outcome === "ruled_out" || input.outcome === "not_applicable") && !reason) gap = "missing_reason";
	else if (input.outcome === "needs_follow_up") gap = "needs_follow_up";
	const existing = await loadCoverage(env, dir, ctx);
	const entry: CoverageEntry = {
		id: `COV-${String(existing.length + 1).padStart(3, "0")}`,
		surface,
		riskArea,
		outcome: input.outcome,
		...(input.asset_id?.trim() ? { assetId: input.asset_id.trim() } : {}),
		...(evidence ? { evidence } : {}),
		...(reason ? { reason } : {}),
		...(gap ? { gap } : {}),
		recordedAt: new Date().toISOString(),
	};
	await appendLineEnv(env, coverageFile(dir), JSON.stringify(entry), ctx);
	return { entry, gap };
}

export function resolveInsideWorkspace(workspaceDir: string, rawPath: string): string | null {
	const abs = posix.resolve(workspaceDir, rawPath.trim());
	const normRoot = posix.normalize(workspaceDir).replace(/\/+$/, "");
	return abs === normRoot || abs.startsWith(`${normRoot}/`) ? abs : null;
}

export async function readEvidenceEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	evidencePath: string,
	ctx: Context,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
	const trimmed = evidencePath.trim();
	if (!trimmed) return { ok: false, error: "缺少 evidence_path" };
	const abs = resolveInsideWorkspace(workspaceDir, trimmed);
	if (!abs) return { ok: false, error: `证据路径必须位于工作区内: ${evidencePath}` };
	try {
		const info = await env.fileInfo(abs, ctx);
		if (!info.ok) return { ok: false, error: `证据文件不存在: ${evidencePath}` };
		if (info.value.kind !== "file") return { ok: false, error: `证据路径不是文件: ${evidencePath}` };
		const bin = await env.readBinaryFile(abs, ctx);
		if (!bin.ok) return { ok: false, error: `读取证据文件失败 (${evidencePath}): ${bin.error.message}` };
		const raw = Buffer.from(bin.value);
		const isGz = abs.toLowerCase().endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
		const decoded = isGz ? gunzipSync(raw) : raw;
		return { ok: true, text: decoded.toString("utf8").replace(/\r\n/g, "\n") };
	} catch (err) {
		return {
			ok: false,
			error: `读取证据文件失败 (${evidencePath}): ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export async function loadFindings(env: ExecutionEnv, dir: string, ctx: Context): Promise<PentestFinding[]> {
	const data = await readJsonEnv<{ findings?: unknown }>(env, findingsFile(dir), {}, ctx);
	return Array.isArray(data.findings) ? (data.findings as PentestFinding[]) : [];
}

/** Minimum length for each of the 5 falsification axes and for each verbatim quote; one-word answers are not proof. */
export const PROOF_AXIS_MIN_CHARS = 20;
export const PROOF_QUOTE_MIN_CHARS = 20;

export const FALSIFICATION_AXES: ReadonlyArray<readonly [keyof FalsificationCheck, string]> = [
	["reachability", "可达性 (reachability)"],
	["preconditions", "前置条件 (preconditions)"],
	["downstreamControls", "下游控制/WAF (downstreamControls)"],
	["scopeCheck", "范围核验 (scopeCheck)"],
	["alternativeExplanations", "非漏洞替代解释 (alternativeExplanations)"],
] as const;

// Bare negations / placeholders that fill a field without saying anything ("none", "n/a", "无", "TODO", "...").
const PLACEHOLDER_RE =
	/^(?:-+|n\/?a|nil|null|none|unknown|tbd|todo|pending|placeholder|same as above|see above|无|没有|不适用|未知|待定|待补充|同上|略|\.{2,}|…+|[-–—/|]+)$/i;

/** A field counts as a real axis answer only when it is long enough and not a bare negation/placeholder. */
export function isMeaningfulProofText(text: string | undefined, minChars = PROOF_AXIS_MIN_CHARS): boolean {
	const t = (text ?? "").replace(/\s+/g, " ").trim();
	if (t.length < minChars) return false;
	if (PLACEHOLDER_RE.test(t)) return false;
	// A negation padded with punctuation ("none.", "无 ---", "n/a !!!") is still a bare negation.
	const compact = t.replace(/[\s.,;:!?，。；：！？\-–—_/|()（）[\]]+/g, "").toLowerCase();
	return !PLACEHOLDER_RE.test(compact);
}

/**
 * Pure part of the proof gate shared with the graph tool: validates the 5 axes and quote lengths.
 * Quote-to-source matching is done by the caller (ledger file vs. trace library) because the sources differ.
 */
export function checkFindingProofTexts(
	falsification: Partial<Record<keyof FalsificationCheck, string>> | undefined,
	evidenceQuotes: readonly string[],
): string[] {
	const issues: string[] = [];
	for (const [key, label] of FALSIFICATION_AXES) {
		if (!isMeaningfulProofText(falsification?.[key])) issues.push(`5 轴证伪门控缺失或过于简略: ${label}`);
	}
	const quotes = evidenceQuotes.map((q) => q.replace(/\r\n/g, "\n").trim()).filter(Boolean);
	if (quotes.length === 0) issues.push("缺少原文引证 (evidence_quotes)");
	for (const q of quotes) {
		if (q.length < PROOF_QUOTE_MIN_CHARS) {
			issues.push(`原文引证过短 (<${PROOF_QUOTE_MIN_CHARS} 字符，需逐字请求/响应片段): "${q.slice(0, 40)}"`);
		}
	}
	return issues;
}

export async function verifyFindingProofEnv(
	env: ExecutionEnv,
	dir: string,
	candidate: { target: string; evidencePath: string; evidenceQuotes: string[]; falsification: FalsificationCheck },
	ctx: Context,
) {
	const issues: string[] = [];
	const scope = await readScopeEnv(env, dir, ctx);
	const scopeRes = checkScope(scope, candidate.target);
	if (!scopeRes.ok) issues.push(`目标不在授权范围: ${scopeRes.reason}`);
	issues.push(...checkFindingProofTexts(candidate.falsification, candidate.evidenceQuotes));
	const quotes = candidate.evidenceQuotes.map((q) => q.replace(/\r\n/g, "\n").trim()).filter(Boolean);
	let matchedQuotes = 0;
	const loaded = await readEvidenceEnv(env, dir, candidate.evidencePath, ctx);
	if (!loaded.ok) issues.push(loaded.error);
	else {
		for (const q of quotes) {
			if (loaded.text.includes(q)) matchedQuotes += 1;
			else {
				const preview = q.length > 60 ? `${q.slice(0, 57)}...` : q;
				issues.push(`证据文件中未找到原文引证: "${preview}"`);
			}
		}
	}
	return { verified: issues.length === 0, issues, matchedQuotes, totalQuotes: quotes.length };
}

export async function recordFindingEnv(env: ExecutionEnv, dir: string, input: PentestFindingInput, ctx: Context) {
	const findings = await loadFindings(env, dir, ctx);
	const ts = new Date().toISOString();
	const proof = await verifyFindingProofEnv(
		env,
		dir,
		{
			target: input.target,
			evidencePath: input.evidence_path,
			evidenceQuotes: input.evidence_quotes,
			falsification: input.falsification,
		},
		ctx,
	);
	// A retest claiming "fixed" must still carry the original proof (evidence quotes + 5 axes); otherwise it stays a
	// candidate so an unproven "fixed" cannot be used to close a finding that was never demonstrated.
	const status: FindingStatus = input.mark_false_positive
		? "false_positive"
		: input.retest_status === "fixed" && proof.verified
			? "fixed"
			: proof.verified
				? "verified"
				: "candidate";
	const requestedId = input.finding_id?.trim();
	const idx = requestedId ? findings.findIndex((f) => f.id === requestedId) : -1;
	if (idx !== -1) {
		const prev = findings[idx]!;
		const updated: PentestFinding = {
			...prev,
			title: input.title.trim(),
			severity: input.severity,
			vulnClass: input.vuln_class.trim(),
			target: input.target.trim(),
			...(input.asset_id?.trim() ? { assetId: input.asset_id.trim() } : {}),
			...(input.parameter?.trim() ? { parameter: input.parameter.trim() } : {}),
			description: input.description.trim(),
			remediation: input.remediation.trim(),
			evidencePath: input.evidence_path.trim(),
			evidenceQuotes: input.evidence_quotes,
			falsification: input.falsification,
			status,
			proofIssues: proof.issues,
			...(input.retest_status ? { retestStatus: input.retest_status } : {}),
			...(input.retest_note?.trim() ? { retestNote: input.retest_note.trim() } : {}),
			updatedAt: ts,
		};
		findings[idx] = updated;
		await writeJsonEnv(env, findingsFile(dir), { updatedAt: ts, findings }, ctx);
		return { finding: updated, proofIssues: proof.issues, created: false };
	}
	const nextNum =
		findings.reduce((max, f) => {
			const m = f.id.match(/^VL-(\d+)$/);
			return m ? Math.max(max, Number.parseInt(m[1]!, 10)) : max;
		}, 0) + 1;
	const created: PentestFinding = {
		id: requestedId || `VL-${String(nextNum).padStart(3, "0")}`,
		title: input.title.trim(),
		severity: input.severity,
		vulnClass: input.vuln_class.trim(),
		target: input.target.trim(),
		...(input.asset_id?.trim() ? { assetId: input.asset_id.trim() } : {}),
		...(input.parameter?.trim() ? { parameter: input.parameter.trim() } : {}),
		description: input.description.trim(),
		remediation: input.remediation.trim(),
		evidencePath: input.evidence_path.trim(),
		evidenceQuotes: input.evidence_quotes,
		falsification: input.falsification,
		status,
		proofIssues: proof.issues,
		...(input.retest_status ? { retestStatus: input.retest_status } : {}),
		...(input.retest_note?.trim() ? { retestNote: input.retest_note.trim() } : {}),
		createdAt: ts,
		updatedAt: ts,
	};
	findings.push(created);
	await writeJsonEnv(env, findingsFile(dir), { updatedAt: ts, findings }, ctx);
	return { finding: created, proofIssues: proof.issues, created: true };
}

export async function renderReportEnv(
	env: ExecutionEnv,
	dir: string,
	options: { outputPath?: string; author?: string },
	ctx: Context,
) {
	const now = new Date();
	const scope = await readScopeEnv(env, dir, ctx);
	const assets = await loadAssets(env, dir, ctx);
	const coverage = summarizeCoverageEntries(await loadCoverage(env, dir, ctx), assets);
	const findings = await loadFindings(env, dir, ctx);
	const verified = findings.filter((f) => f.status === "verified");
	const fixed = findings.filter((f) => f.status === "fixed");
	const candidates = findings.filter((f) => f.status === "candidate");
	const falsePositives = findings.filter((f) => f.status === "false_positive");
	const lines: string[] = [
		`# 渗透测试评估报告 — ${scope.engagement || "Engagement"}`,
		"",
		`- 报告日期: ${now.toISOString().slice(0, 10)}`,
		`- 评估人员: ${options.author?.trim() || "pi-cyber"}`,
		`- 授权状态: ${scope.authorization}`,
		`- 噪音档位: ${scope.noise_profile ?? "balanced"}`,
		`- 授权范围 (in_scope): ${scope.in_scope.length > 0 ? scope.in_scope.join(", ") : "(空)"}`,
		`- 排除范围 (out_of_scope): ${scope.out_of_scope.length > 0 ? scope.out_of_scope.join(", ") : "(无)"}`,
		"",
		"## 1. 摘要统计",
		"",
		"| 指标 | 数量 |",
		"|---|---|",
		`| 已实证漏洞 (verified) | ${verified.length} |`,
		`| 已复测修复 (fixed) | ${fixed.length} |`,
		`| 待核实候选 (candidate) | ${candidates.length} |`,
		`| 误报排除 (false_positive) | ${falsePositives.length} |`,
		`| 已登记资产 | ${assets.length} |`,
		`| 覆盖测试记录 | ${coverage.total} |`,
		`| 覆盖缺口 (gaps) | ${coverage.gaps.length} |`,
		`| 未覆盖范围内资产 | ${coverage.untestedInScopeAssets.length} |`,
		"",
	];
	const block = (f: PentestFinding) => {
		lines.push(`### ${f.id} · ${f.title} [${f.severity.toUpperCase()} · ${f.status}]`, "");
		lines.push("| 属性 | 值 |", "|---|---|");
		lines.push(`| 漏洞类型 | ${f.vulnClass} |`, `| 目标 | \`${f.target}\` |`);
		if (f.parameter) lines.push(`| 参数/入口 | \`${f.parameter}\` |`);
		lines.push(`| 证据路径 | \`${f.evidencePath}\` |`);
		if (f.retestStatus) lines.push(`| 复测状态 | ${f.retestStatus}${f.retestNote ? ` (${f.retestNote})` : ""} |`);
		lines.push("", "**漏洞描述**", "", f.description, "", "**原文证据引证**", "");
		for (const q of f.evidenceQuotes) lines.push("```text", q, "```");
		lines.push(
			"",
			"**5 轴证伪核验**",
			`- 可达性: ${f.falsification.reachability}`,
			`- 前置条件: ${f.falsification.preconditions}`,
			`- 下游防护/WAF: ${f.falsification.downstreamControls}`,
			`- 范围边界: ${f.falsification.scopeCheck}`,
			`- 非漏洞替代解释: ${f.falsification.alternativeExplanations}`,
			"",
		);
		if (f.proofIssues.length > 0) lines.push("**核验未通过项**", ...f.proofIssues.map((i) => `- ${i}`), "");
		lines.push("**修复建议**", "", f.remediation, "");
	};
	lines.push("## 2. 已实证发现 (Verified Findings)", "");
	if (verified.length === 0) lines.push("暂无通过完整实证与 5 轴核验的漏洞。", "");
	else for (const f of verified) block(f);
	if (fixed.length > 0) {
		lines.push("## 3. 已复测修复项 (Fixed)", "");
		for (const f of fixed) block(f);
	}
	if (candidates.length > 0) {
		lines.push("## 4. 未核实 / 待补充证据项 (Candidates — 未计入确认漏洞)", "");
		for (const f of candidates) block(f);
	}
	lines.push(
		"## 5. 覆盖度与未测盲区 (Coverage Ledger)",
		"",
		`- reported: ${coverage.byOutcome.reported} | no_issue_found: ${coverage.byOutcome.no_issue_found} | ruled_out: ${coverage.byOutcome.ruled_out} | not_applicable: ${coverage.byOutcome.not_applicable} | needs_follow_up: ${coverage.byOutcome.needs_follow_up}`,
		"",
	);
	if (coverage.gaps.length > 0) {
		lines.push("### 覆盖缺口 (Gaps)", "");
		for (const g of coverage.gaps)
			lines.push(`- [${g.id}] \`${g.surface}\` (${g.riskArea}) — outcome=${g.outcome}, gap=\`${g.gap}\``);
		lines.push("");
	}
	if (coverage.untestedInScopeAssets.length > 0) {
		lines.push("### 尚未覆盖的授权内服务/端点", "");
		for (const a of coverage.untestedInScopeAssets) lines.push(`- [${a.kind}] \`${a.value}\``);
		lines.push("");
	}
	lines.push("## 6. 资产清单", "");
	if (assets.length === 0) lines.push("尚未通过 `pentest_record_assets` 登记结构化资产。", "");
	else {
		for (const a of assets)
			lines.push(`- \`${a.id}\` (${a.inScope ? "in_scope" : "out_of_scope"}) — 来源: ${a.sources.join(", ")}`);
		lines.push("");
	}
	const markdown = lines.join("\n");
	const relOut = options.outputPath?.trim() || posix.join("reports", `pentest-report-${formatLocalDateTag(now)}.md`);
	const absOut = resolveInsideWorkspace(dir, relOut);
	if (!absOut || absOut === dir) throw new Error(`报告路径必须位于工作区内: ${relOut}`);
	await writeTextEnv(env, absOut, markdown, ctx);
	return {
		path: absOut,
		markdown,
		stats: {
			verified: verified.length,
			candidate: candidates.length,
			gaps: coverage.gaps.length,
			untestedAssets: coverage.untestedInScopeAssets.length,
		},
	};
}

export { existsEnv };
