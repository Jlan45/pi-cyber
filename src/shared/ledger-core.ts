import { Buffer } from "node:buffer";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { formatLocalDateTag } from "./path-utils.ts";
import { checkScope, extractHost, type CyberScope } from "./scope-core.ts";

/**
 * Pure, host-independent pentest ledger logic and types.
 * No fs imports and no host package imports — persistence is delegated to callers.
 */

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

export type CoverageOutcome =
  | "reported"
  | "no_issue_found"
  | "ruled_out"
  | "not_applicable"
  | "needs_follow_up";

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

export interface CoverageSummary {
  total: number;
  byOutcome: Record<CoverageOutcome, number>;
  gaps: CoverageEntry[];
  untestedInScopeAssets: PentestAsset[];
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

export type EvidenceReadResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

function inferDomainParent(host: string): string | undefined {
  const labels = host.split(".").filter(Boolean);
  if (labels.length >= 3) {
    return `domain:${labels.slice(-2).join(".")}`;
  }
  return undefined;
}

/**
 * Computes deterministic ID, normalized value, and parent hierarchy for an asset observation.
 */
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
      return {
        id: `subdomain:${host}`,
        kind: "subdomain",
        value: host,
        parentId: inferDomainParent(host),
      };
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
      if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
        throw new Error(`无效 service 端口: ${raw}`);
      }
      const value = `${host}:${port}/${proto}`;
      const parentId =
        isIP(host) !== 0
          ? `ip:${host}`
          : host.split(".").length >= 3
            ? `subdomain:${host}`
            : `domain:${host}`;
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
      const isDefaultPort =
        (scheme === "http" && u.port === "80") || (scheme === "https" && u.port === "443");
      const port = u.port && !isDefaultPort ? `:${u.port}` : "";
      const effectivePort = u.port || (scheme === "https" ? "443" : scheme === "http" ? "80" : "");
      const path = u.pathname || "/";
      const hostFmt = host.includes(":") ? `[${host}]` : host;
      const value = `${scheme}://${hostFmt}${port}${path}${u.search}`;
      const parentId = effectivePort ? `service:${host}:${effectivePort}/${scheme}` : undefined;
      return { id: `endpoint:${value}`, kind: "endpoint", value, parentId };
    }
  }
}

/**
 * Pure merge/dedup of asset observations into `existing`. Does not mutate `existing` entries
 * in place and performs no fs writes; the caller persists `all`.
 */
export function applyPentestAssets(
  existing: PentestAsset[],
  scope: CyberScope,
  inputs: PentestAssetInput[],
  now: Date = new Date(),
): {
  all: PentestAsset[];
  added: PentestAsset[];
  updated: PentestAsset[];
  outOfScope: PentestAsset[];
  total: number;
} {
  const byId = new Map<string, PentestAsset>(existing.map((a) => [a.id, a]));
  const ts = now.toISOString();

  const added: PentestAsset[] = [];
  const updated: PentestAsset[] = [];
  const outOfScope: PentestAsset[] = [];

  for (const input of inputs) {
    const canon = canonicalizeAsset(input);
    const scopeRes = checkScope(scope, canon.value);
    const source = input.source?.trim() || "manual";
    const incomingTags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);

    const prev = byId.get(canon.id);
    if (prev) {
      const mergedSources = [...new Set([...prev.sources, source])];
      const mergedTags = [...new Set([...prev.tags, ...incomingTags])];
      const next: PentestAsset = {
        ...prev,
        inScope: scopeRes.ok,
        ...(scopeRes.ok ? { scopeReason: undefined } : { scopeReason: scopeRes.reason }),
        sources: mergedSources,
        tags: mergedTags,
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        lastSeenAt: ts,
      };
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
        ...(!scopeRes.ok ? { scopeReason: scopeRes.reason } : {}),
        sources: [source],
        tags: [...new Set(incomingTags)],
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
  return { all, added, updated, outOfScope, total: all.length };
}

/**
 * Pure construction of a coverage ledger entry (`COV-001` ...) given the current entry count.
 * The caller appends `entry` to coverage.jsonl (or its persistence backend).
 */
export function buildCoverageEntry(
  existingCount: number,
  input: CoverageEntryInput,
  now: Date = new Date(),
): { entry: CoverageEntry; gap?: string } {
  const surface = input.surface.trim();
  const riskArea = input.risk_area.trim().toLowerCase();
  if (!surface) throw new Error("coverage 记录缺少 surface");
  if (!riskArea) throw new Error("coverage 记录缺少 risk_area");

  const evidence = input.evidence?.trim() || undefined;
  const reason = input.reason?.trim() || undefined;

  let gap: string | undefined;
  if (input.outcome === "no_issue_found" && !evidence) {
    gap = "missing_evidence_for_no_issue_found";
  } else if (
    (input.outcome === "ruled_out" || input.outcome === "not_applicable") &&
    !reason
  ) {
    gap = "missing_reason";
  } else if (input.outcome === "needs_follow_up") {
    gap = "needs_follow_up";
  }

  const entry: CoverageEntry = {
    id: `COV-${String(existingCount + 1).padStart(3, "0")}`,
    surface,
    riskArea,
    outcome: input.outcome,
    ...(input.asset_id?.trim() ? { assetId: input.asset_id.trim() } : {}),
    ...(evidence ? { evidence } : {}),
    ...(reason ? { reason } : {}),
    ...(gap ? { gap } : {}),
    recordedAt: now.toISOString(),
  };

  return { entry, ...(gap ? { gap } : {}) };
}

/**
 * Pure coverage summary computation from already-loaded entries and assets.
 */
export function summarizeCoverageData(
  entries: CoverageEntry[],
  assets: PentestAsset[],
): CoverageSummary {
  const byOutcome: Record<CoverageOutcome, number> = {
    reported: 0,
    no_issue_found: 0,
    ruled_out: 0,
    not_applicable: 0,
    needs_follow_up: 0,
  };
  for (const e of entries) {
    if (e.outcome in byOutcome) byOutcome[e.outcome] += 1;
  }

  const gaps = entries.filter((e) => Boolean(e.gap));
  const testedAssetIds = new Set(entries.map((e) => e.assetId).filter(Boolean));
  const testedSurfaces = entries.map((e) => e.surface.toLowerCase());

  const untestedInScopeAssets = assets.filter((a) => {
    if (!a.inScope) return false;
    if (a.kind !== "endpoint" && a.kind !== "service") return false;
    if (testedAssetIds.has(a.id)) return false;
    const val = a.value.toLowerCase();
    return !testedSurfaces.some((s) => s === val || s.startsWith(val));
  });

  return {
    total: entries.length,
    byOutcome,
    gaps,
    untestedInScopeAssets,
  };
}

/**
 * Pure check that `evidencePath` resolves inside `workspaceDir`, returning the absolute path.
 */
export function resolveEvidencePathInWorkspace(
  workspaceDir: string,
  evidencePath: string,
): { ok: true; abs: string } | { ok: false; error: string } {
  const trimmed = evidencePath.trim();
  if (!trimmed) return { ok: false, error: "缺少 evidence_path" };

  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceDir, trimmed);
  const rel = relative(workspaceDir, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, error: `证据路径必须位于工作区内: ${evidencePath}` };
  }
  return { ok: true, abs };
}

/**
 * Pure byte decoding for evidence files: gunzips `.gz` or gzip magic bytes (0x1f 0x8b) and
 * normalizes CRLF to LF, matching classic pentest-ledger behavior.
 */
export function decodeEvidenceBytes(absPath: string, rawBytes: Uint8Array): string {
  const isGzip =
    absPath.toLowerCase().endsWith(".gz") ||
    (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b);
  const buf = Buffer.from(rawBytes);
  const decoded = isGzip ? gunzipSync(buf) : buf;
  return decoded.toString("utf8").replace(/\r\n/g, "\n");
}

/**
 * Async evidence reader for non-node:fs environments (e.g. Pi Roam ExecutionEnv).
 *
 * - `readBin(absPath)` must return the raw file bytes or `null` when the file does not exist.
 * - Optional `isFile(absPath)` (called before `readBin`) reports false for directories/non-files.
 */
export async function readEvidenceVia(
  readBin: (absPath: string) => Promise<Uint8Array | null>,
  workspaceDir: string,
  evidencePath: string,
  isFile?: (absPath: string) => Promise<boolean>,
): Promise<EvidenceReadResult> {
  const resolved = resolveEvidencePathInWorkspace(workspaceDir, evidencePath);
  if (!resolved.ok) return resolved;
  const { abs } = resolved;

  try {
    if (isFile && !(await isFile(abs))) {
      return { ok: false, error: `证据路径不是文件: ${evidencePath}` };
    }
    const rawBytes = await readBin(abs);
    if (rawBytes === null) {
      return { ok: false, error: `证据文件不存在: ${evidencePath}` };
    }
    return { ok: true, text: decodeEvidenceBytes(abs, rawBytes) };
  } catch (err) {
    return {
      ok: false,
      error: `读取证据文件失败 (${evidencePath}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Pure proof verification given scope and already-loaded evidence content.
 * Verifies scope compliance, evidence availability (when failed, `evidence.error` is reported),
 * verbatim quote match, and all 5 adversarial falsification axes.
 */
export function verifyFindingProofWith(
  scope: CyberScope,
  evidence: EvidenceReadResult,
  candidate: {
    target: string;
    evidencePath: string;
    evidenceQuotes: string[];
    falsification: FalsificationCheck;
  },
): { verified: boolean; issues: string[]; matchedQuotes: number; totalQuotes: number } {
  const issues: string[] = [];

  const scopeRes = checkScope(scope, candidate.target);
  if (!scopeRes.ok) {
    issues.push(`目标不在授权范围: ${scopeRes.reason}`);
  }

  const axes: Array<[keyof FalsificationCheck, string]> = [
    ["reachability", "可达性 (reachability)"],
    ["preconditions", "前置条件 (preconditions)"],
    ["downstreamControls", "下游控制/WAF (downstreamControls)"],
    ["scopeCheck", "范围核验 (scopeCheck)"],
    ["alternativeExplanations", "非漏洞替代解释 (alternativeExplanations)"],
  ];
  for (const [key, label] of axes) {
    if (!candidate.falsification[key]?.trim()) {
      issues.push(`5 轴证伪门控缺失: ${label}`);
    }
  }

  const quotes = candidate.evidenceQuotes.map((q) => q.replace(/\r\n/g, "\n").trim()).filter(Boolean);
  if (quotes.length === 0) {
    issues.push("缺少原文引证 (evidence_quotes)");
  }

  let matchedQuotes = 0;
  if (!evidence.ok) {
    issues.push(evidence.error);
  } else {
    for (const q of quotes) {
      if (evidence.text.includes(q)) {
        matchedQuotes += 1;
      } else {
        const preview = q.length > 60 ? `${q.slice(0, 57)}...` : q;
        issues.push(`证据文件中未找到原文引证: "${preview}"`);
      }
    }
  }

  return {
    verified: issues.length === 0,
    issues,
    matchedQuotes,
    totalQuotes: quotes.length,
  };
}

function buildFindingRecord(
  existing: PentestFinding[],
  scope: CyberScope,
  loadedEvidence: EvidenceReadResult,
  input: PentestFindingInput,
  now: Date,
): { finding: PentestFinding; proofIssues: string[]; created: boolean; all: PentestFinding[] } {
  const findings = [...existing];
  const ts = now.toISOString();

  const proof = verifyFindingProofWith(scope, loadedEvidence, {
    target: input.target,
    evidencePath: input.evidence_path,
    evidenceQuotes: input.evidence_quotes,
    falsification: input.falsification,
  });

  let status: FindingStatus;
  if (input.mark_false_positive) {
    status = "false_positive";
  } else if (input.retest_status === "fixed") {
    status = "fixed";
  } else if (proof.verified) {
    status = "verified";
  } else {
    status = "candidate";
  }

  const requestedId = input.finding_id?.trim();
  const existingIdx = requestedId ? findings.findIndex((f) => f.id === requestedId) : -1;

  if (existingIdx !== -1) {
    const prev = findings[existingIdx]!;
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
    findings[existingIdx] = updated;
    return { finding: updated, proofIssues: proof.issues, created: false, all: findings };
  }

  const nextNum =
    findings.reduce((max, f) => {
      const m = f.id.match(/^VL-(\d+)$/);
      return m ? Math.max(max, Number.parseInt(m[1]!, 10)) : max;
    }, 0) + 1;
  const id = requestedId || `VL-${String(nextNum).padStart(3, "0")}`;

  const createdFinding: PentestFinding = {
    id,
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

  findings.push(createdFinding);
  return { finding: createdFinding, proofIssues: proof.issues, created: true, all: findings };
}

/**
 * Synchronous pure variant of `applyFindingRecord` for classic node:fs callers.
 */
export function applyFindingRecordSync(
  existing: PentestFinding[],
  scope: CyberScope,
  evidenceReader: (evidencePath: string) => EvidenceReadResult,
  input: PentestFindingInput,
  now: Date = new Date(),
): { finding: PentestFinding; proofIssues: string[]; created: boolean; all: PentestFinding[] } {
  return buildFindingRecord(
    existing,
    scope,
    evidenceReader(input.evidence_path),
    input,
    now,
  );
}

/**
 * Async pure finding record/upsert (`VL-001` ...). Reads evidence via the injected `evidenceReader`
 * (which may be sync or async), enforces scope + verbatim quote + 5-axis falsification gating,
 * downgrades unproven findings to `candidate`, and returns the next findings array (`all`) for the
 * caller to persist. Never touches fs itself.
 */
export async function applyFindingRecord(
  existing: PentestFinding[],
  scope: CyberScope,
  evidenceReader: (
    evidencePath: string,
  ) => EvidenceReadResult | Promise<EvidenceReadResult>,
  input: PentestFindingInput,
  now: Date = new Date(),
): Promise<{
  finding: PentestFinding;
  proofIssues: string[];
  created: boolean;
  all: PentestFinding[];
}> {
  const loaded = await evidenceReader(input.evidence_path);
  return buildFindingRecord(existing, scope, loaded, input, now);
}

/**
 * Pure Markdown pentest report generator — exact content produced by classic renderPentestReport.
 */
export function buildPentestReportMarkdown(input: {
  scope: CyberScope;
  assets: PentestAsset[];
  coverageEntries?: CoverageEntry[];
  findings: PentestFinding[];
  now?: Date;
  author?: string;
}): {
  markdown: string;
  stats: { verified: number; candidate: number; gaps: number; untestedAssets: number };
} {
  const now = input.now ?? new Date();
  const { scope, assets, findings } = input;
  const coverage = summarizeCoverageData(input.coverageEntries ?? [], assets);

  const verified = findings.filter((f) => f.status === "verified");
  const fixed = findings.filter((f) => f.status === "fixed");
  const candidates = findings.filter((f) => f.status === "candidate");
  const falsePositives = findings.filter((f) => f.status === "false_positive");

  const lines: string[] = [
    `# 渗透测试评估报告 — ${scope.engagement || "Engagement"}`,
    "",
    `- 报告日期: ${now.toISOString().slice(0, 10)}`,
    `- 评估人员: ${input.author?.trim() || "pi-cyber"}`,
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

  const renderFindingBlock = (f: PentestFinding) => {
    lines.push(`### ${f.id} · ${f.title} [${f.severity.toUpperCase()} · ${f.status}]`, "");
    lines.push("| 属性 | 值 |", "|---|---|");
    lines.push(`| 漏洞类型 | ${f.vulnClass} |`);
    lines.push(`| 目标 | \`${f.target}\` |`);
    if (f.parameter) lines.push(`| 参数/入口 | \`${f.parameter}\` |`);
    lines.push(`| 证据路径 | \`${f.evidencePath}\` |`);
    if (f.retestStatus) {
      lines.push(`| 复测状态 | ${f.retestStatus}${f.retestNote ? ` (${f.retestNote})` : ""} |`);
    }
    lines.push("");
    lines.push("**漏洞描述**", "", f.description, "");
    lines.push("**原文证据引证**", "");
    for (const q of f.evidenceQuotes) {
      lines.push("```text", q, "```");
    }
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
    if (f.proofIssues.length > 0) {
      lines.push("**核验未通过项**", ...f.proofIssues.map((i) => `- ${i}`), "");
    }
    lines.push("**修复建议**", "", f.remediation, "");
  };

  lines.push("## 2. 已实证发现 (Verified Findings)", "");
  if (verified.length === 0) {
    lines.push("暂无通过完整实证与 5 轴核验的漏洞。", "");
  } else {
    for (const f of verified) renderFindingBlock(f);
  }

  if (fixed.length > 0) {
    lines.push("## 3. 已复测修复项 (Fixed)", "");
    for (const f of fixed) renderFindingBlock(f);
  }

  if (candidates.length > 0) {
    lines.push("## 4. 未核实 / 待补充证据项 (Candidates — 未计入确认漏洞)", "");
    for (const f of candidates) renderFindingBlock(f);
  }

  lines.push("## 5. 覆盖度与未测盲区 (Coverage Ledger)", "");
  lines.push(
    `- reported: ${coverage.byOutcome.reported} | no_issue_found: ${coverage.byOutcome.no_issue_found} | ruled_out: ${coverage.byOutcome.ruled_out} | not_applicable: ${coverage.byOutcome.not_applicable} | needs_follow_up: ${coverage.byOutcome.needs_follow_up}`,
    "",
  );
  if (coverage.gaps.length > 0) {
    lines.push("### 覆盖缺口 (Gaps)", "");
    for (const g of coverage.gaps) {
      lines.push(`- [${g.id}] \`${g.surface}\` (${g.riskArea}) — outcome=${g.outcome}, gap=\`${g.gap}\``);
    }
    lines.push("");
  }
  if (coverage.untestedInScopeAssets.length > 0) {
    lines.push("### 尚未覆盖的授权内服务/端点", "");
    for (const a of coverage.untestedInScopeAssets) {
      lines.push(`- [${a.kind}] \`${a.value}\``);
    }
    lines.push("");
  }

  lines.push("## 6. 资产清单", "");
  if (assets.length === 0) {
    lines.push("尚未通过 `pentest_record_assets` 登记结构化资产。", "");
  } else {
    for (const a of assets) {
      const scopeTag = a.inScope ? "in_scope" : "out_of_scope";
      lines.push(`- \`${a.id}\` (${scopeTag}) — 来源: ${a.sources.join(", ")}`);
    }
    lines.push("");
  }

  return {
    markdown: lines.join("\n"),
    stats: {
      verified: verified.length,
      candidate: candidates.length,
      gaps: coverage.gaps.length,
      untestedAssets: coverage.untestedInScopeAssets.length,
    },
  };
}

/**
 * Pure live digest of assets, coverage gaps, and findings for prompts.
 * Returns `null` when the ledger is completely empty (matching classic formatPentestLedgerPromptSection).
 */
export function formatPentestLedgerPromptText(
  assets: PentestAsset[],
  coverageEntries: CoverageEntry[],
  findings: PentestFinding[],
  _scope?: CyberScope,
): string | null {
  const coverage = summarizeCoverageData(coverageEntries, assets);

  if (assets.length === 0 && coverage.total === 0 && findings.length === 0) {
    return null;
  }

  const verified = findings.filter((f) => f.status === "verified").length;
  const candidate = findings.filter((f) => f.status === "candidate").length;
  const lines = [
    "当前工作区渗透账本摘要（pentest/）：",
    `- 资产: ${assets.length}（授权内 ${assets.filter((a) => a.inScope).length}），未覆盖服务/端点: ${coverage.untestedInScopeAssets.length}`,
    `- 覆盖记录: ${coverage.total}（缺口 gaps: ${coverage.gaps.length}）`,
    `- 漏洞记录: ${findings.length}（已实证 verified: ${verified}，待核实 candidate: ${candidate}）`,
  ];

  if (coverage.gaps.length > 0) {
    lines.push(
      `待补齐覆盖缺口: ${coverage.gaps
        .slice(0, 3)
        .map((g) => `${g.surface}[${g.riskArea}:${g.gap}]`)
        .join("；")}`,
    );
  }
  if (coverage.untestedInScopeAssets.length > 0) {
    lines.push(
      `待测授权内资产: ${coverage.untestedInScopeAssets
        .slice(0, 3)
        .map((a) => a.value)
        .join(", ")}`,
    );
  }
  return lines.join("\n");
}
