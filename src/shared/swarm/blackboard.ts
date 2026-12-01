import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { writeTextAtomic } from "../fs-atomic.ts";
import type {
  BlackboardClaim,
  BlackboardConflictRecord,
  BlackboardDirective,
  BlackboardEvent,
  BlackboardEventType,
  BlackboardFact,
  BlackboardLead,
  BlackboardProposal,
  BlackboardSnapshot,
} from "./types.ts";

export const MAX_INLINE_PAYLOAD_BYTES = 2048;
export const DEFAULT_CLAIM_TTL_MS = 180_000;
export const MIN_CLAIM_TTL_MS = 10_000;
export const MAX_CLAIM_TTL_MS = 600_000;

export function sanitizeWorkerId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "worker").slice(0, 40);
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function clampTtlMs(ttlMs?: number): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return DEFAULT_CLAIM_TTL_MS;
  return Math.max(MIN_CLAIM_TTL_MS, Math.min(MAX_CLAIM_TTL_MS, Math.floor(ttlMs)));
}

export interface BlackboardQueryFilter {
  types?: BlackboardEventType[];
  topic?: string;
  key?: string;
  sinceSeq?: number;
  limit?: number;
}

export function filterBlackboardEvents(
  events: readonly BlackboardEvent[],
  filter?: BlackboardQueryFilter,
): BlackboardEvent[] {
  const sinceSeq = filter?.sinceSeq ?? 0;
  const topicFilter = filter?.topic?.trim().toLowerCase();
  const keyFilter = filter?.key?.trim().toLowerCase();
  const typesSet = filter?.types && filter.types.length > 0 ? new Set(filter.types) : null;
  const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));

  const matched = events.filter((e) => {
    if (e.seq <= sinceSeq) return false;
    if (typesSet && !typesSet.has(e.type)) return false;
    if (topicFilter && e.topic !== topicFilter) return false;
    if (keyFilter) {
      if (e.type === "fact" && e.key !== keyFilter) return false;
      if ((e.type === "claim" || e.type === "release") && e.resourceKey !== keyFilter) return false;
      if (e.type !== "fact" && e.type !== "claim" && e.type !== "release") return false;
    }
    return true;
  });

  return matched.length > limit ? matched.slice(-limit) : matched;
}

/**
 * In-memory indexed + append-only JSONL workspace Blackboard for Swarm workers and Coordinator.
 */
export class BlackboardStore {
  readonly workspaceDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly eventsPath: string;
  readonly snapshotPath: string;

  private seq = 0;
  private readonly events: BlackboardEvent[] = [];
  private readonly factsByKey = new Map<string, BlackboardFact[]>();
  private readonly conflicts = new Map<string, BlackboardConflictRecord>();
  private readonly claims = new Map<string, BlackboardClaim>();
  private readonly leads: BlackboardLead[] = [];
  private readonly proposals: BlackboardProposal[] = [];
  private readonly directives: BlackboardDirective[] = [];
  private readonly cursorByWorker = new Map<string, number>();

  constructor(workspaceDir: string, runId: string) {
    this.workspaceDir = workspaceDir;
    this.runId = runId;
    this.runDir = join(workspaceDir, ".cyber", "swarm", runId);
    this.eventsPath = join(this.runDir, "events.jsonl");
    this.snapshotPath = join(this.runDir, "snapshot.json");
    mkdirSync(this.runDir, { recursive: true });
    if (!existsSync(this.eventsPath)) {
      writeFileSync(this.eventsPath, "", "utf8");
    }
  }

  get currentSeq(): number {
    return this.seq;
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private appendEvent(event: BlackboardEvent): void {
    this.events.push(event);
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
  }

  private spillIfOversized(
    author: string,
    seq: number,
    label: string,
    data: unknown,
  ): { value: unknown; spilledRef?: string } {
    if (data === undefined) return { value: undefined };
    const serialized = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes <= MAX_INLINE_PAYLOAD_BYTES) {
      return { value: data };
    }

    const safeAuthor = sanitizeWorkerId(author);
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24) || "payload";
    const rawDir = join(this.runDir, "workers", safeAuthor, "raw");
    mkdirSync(rawDir, { recursive: true });
    const ext = typeof data === "string" ? "txt" : "json";
    const fileName = `ev-${String(seq).padStart(4, "0")}-${safeLabel}.${ext}`;
    const absPath = join(rawDir, fileName);
    writeFileSync(absPath, serialized, "utf8");

    const relPath = `.cyber/swarm/${this.runId}/workers/${safeAuthor}/raw/${fileName}`;
    return {
      value: {
        _spilled: true,
        path: relPath,
        bytes,
        preview: serialized.slice(0, 320),
      },
      spilledRef: relPath,
    };
  }

  private pruneExpiredClaims(nowMs: number = Date.now()): void {
    for (const [key, claim] of this.claims.entries()) {
      if (nowMs >= Date.parse(claim.expiresAt)) {
        this.claims.delete(key);
      }
    }
  }

  postFact(input: {
    author: string;
    role: string;
    topic: string;
    key: string;
    summary: string;
    data?: unknown;
    confidence?: "high" | "medium" | "low";
    evidenceRef?: string;
    now?: Date;
  }): {
    event: BlackboardEvent;
    fact: BlackboardFact;
    deduplicated: boolean;
    conflict: boolean;
  } {
    const key = input.key.trim().toLowerCase();
    const summary = input.summary.trim();
    const topic = input.topic.trim().toLowerCase() || "general";
    if (!key) throw new Error("fact 必须提供非空 key");
    if (!summary) throw new Error("fact 必须提供非空 summary");

    const ts = (input.now ?? new Date()).toISOString();
    const fingerprint = `${summary.toLowerCase()}|${canonicalJson(input.data)}`;
    const existingList = this.factsByKey.get(key) ?? [];

    for (const existing of existingList) {
      const existingFp = `${existing.summary.trim().toLowerCase()}|${canonicalJson(existing.data)}`;
      if (existingFp === fingerprint) {
        existing.confirmations += 1;
        if (!existing.confirmedBy.includes(input.author)) {
          existing.confirmedBy.push(input.author);
        }
        const seq = this.nextSeq();
        const event: BlackboardEvent = {
          seq,
          ts,
          type: "fact",
          author: input.author,
          role: input.role,
          topic,
          key,
          summary,
          deduplicated: true,
        };
        this.appendEvent(event);
        return { event, fact: existing, deduplicated: true, conflict: false };
      }
    }

    const seq = this.nextSeq();
    const spilled = this.spillIfOversized(input.author, seq, key, input.data);
    const conflict = existingList.length > 0;
    const conflictWithSeq = conflict ? existingList[0]!.seq : undefined;

    if (conflict) {
      for (const prev of existingList) {
        prev.conflict = true;
      }
      const existingConflict = this.conflicts.get(key);
      if (existingConflict) {
        existingConflict.seqs.push(seq);
        existingConflict.summaries.push(summary);
      } else {
        this.conflicts.set(key, {
          key,
          seqs: [...existingList.map((f) => f.seq), seq],
          summaries: [...existingList.map((f) => f.summary), summary],
        });
      }
    }

    const fact: BlackboardFact = {
      seq,
      ts,
      author: input.author,
      role: input.role,
      topic,
      key,
      summary,
      ...(spilled.value !== undefined ? { data: spilled.value } : {}),
      ...(input.confidence ? { confidence: input.confidence } : {}),
      ...(input.evidenceRef || spilled.spilledRef
        ? { evidenceRef: input.evidenceRef ?? spilled.spilledRef }
        : {}),
      confirmations: 1,
      confirmedBy: [input.author],
      conflict,
      ...(conflictWithSeq !== undefined ? { conflictWithSeq } : {}),
    };
    existingList.push(fact);
    this.factsByKey.set(key, existingList);

    const event: BlackboardEvent = {
      seq,
      ts,
      type: "fact",
      author: input.author,
      role: input.role,
      topic,
      key,
      summary,
      ...(spilled.value !== undefined ? { data: spilled.value } : {}),
      ...(input.confidence ? { confidence: input.confidence } : {}),
      ...(fact.evidenceRef ? { evidenceRef: fact.evidenceRef } : {}),
      ...(conflict ? { conflict: true, conflictWithSeq } : {}),
    };
    this.appendEvent(event);
    return { event, fact, deduplicated: false, conflict };
  }

  claim(input: {
    author: string;
    role: string;
    resourceKey: string;
    ttlMs?: number;
    note?: string;
    now?: Date;
  }): {
    acquired: boolean;
    renewed: boolean;
    claim: BlackboardClaim;
    owner: string;
    expiresAt: string;
  } {
    const resourceKey = input.resourceKey.trim().toLowerCase();
    if (!resourceKey) throw new Error("claim 必须提供 resourceKey");
    const nowDate = input.now ?? new Date();
    const nowMs = nowDate.getTime();
    this.pruneExpiredClaims(nowMs);

    const existing = this.claims.get(resourceKey);
    if (existing && existing.owner !== input.author) {
      return {
        acquired: false,
        renewed: false,
        claim: existing,
        owner: existing.owner,
        expiresAt: existing.expiresAt,
      };
    }

    const ttlMs = clampTtlMs(input.ttlMs);
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const renewed = Boolean(existing && existing.owner === input.author);
    const claim: BlackboardClaim = {
      resourceKey,
      owner: input.author,
      role: input.role,
      acquiredAt: existing?.acquiredAt ?? nowDate.toISOString(),
      expiresAt,
      ttlMs,
      ...(input.note ? { note: input.note.trim() } : {}),
    };
    this.claims.set(resourceKey, claim);

    const seq = this.nextSeq();
    const event: BlackboardEvent = {
      seq,
      ts: nowDate.toISOString(),
      type: "claim",
      author: input.author,
      role: input.role,
      topic: "claims",
      resourceKey,
      ttlMs,
      expiresAt,
      ...(renewed ? { renewed: true } : {}),
      ...(input.note ? { note: input.note.trim() } : {}),
    };
    this.appendEvent(event);

    return {
      acquired: true,
      renewed,
      claim,
      owner: claim.owner,
      expiresAt,
    };
  }

  release(input: {
    author: string;
    role: string;
    resourceKey: string;
    outcome?: string;
    now?: Date;
  }): { released: boolean; reason?: string } {
    const resourceKey = input.resourceKey.trim().toLowerCase();
    const nowDate = input.now ?? new Date();
    this.pruneExpiredClaims(nowDate.getTime());

    const existing = this.claims.get(resourceKey);
    if (!existing) {
      return { released: false, reason: "claim_not_found_or_expired" };
    }
    if (existing.owner !== input.author && input.author !== "coordinator") {
      return { released: false, reason: `owned_by_${existing.owner}` };
    }

    this.claims.delete(resourceKey);
    const seq = this.nextSeq();
    this.appendEvent({
      seq,
      ts: nowDate.toISOString(),
      type: "release",
      author: input.author,
      role: input.role,
      topic: "claims",
      resourceKey,
      ...(input.outcome ? { outcome: input.outcome.trim() } : {}),
    });
    return { released: true };
  }

  releaseAllForWorker(workerId: string, reason = "worker_exit", now: Date = new Date()): string[] {
    const released: string[] = [];
    for (const [key, claim] of this.claims.entries()) {
      if (claim.owner === workerId) {
        this.claims.delete(key);
        released.push(key);
        const seq = this.nextSeq();
        this.appendEvent({
          seq,
          ts: now.toISOString(),
          type: "release",
          author: workerId,
          role: claim.role,
          topic: "claims",
          resourceKey: key,
          outcome: reason,
        });
      }
    }
    return released;
  }

  postLead(input: {
    author: string;
    role: string;
    topic: string;
    targetRole?: string;
    priority?: "high" | "normal";
    summary: string;
    nextAction: string;
    evidenceRef?: string;
    now?: Date;
  }): { event: BlackboardEvent; lead: BlackboardLead } {
    const summary = input.summary.trim();
    const nextAction = input.nextAction.trim();
    const topic = input.topic.trim().toLowerCase() || "leads";
    if (!summary) throw new Error("lead 必须提供 summary");
    if (!nextAction) throw new Error("lead 必须提供 nextAction");

    const seq = this.nextSeq();
    const ts = (input.now ?? new Date()).toISOString();
    const priority = input.priority === "high" ? "high" : "normal";
    const lead: BlackboardLead = {
      seq,
      ts,
      author: input.author,
      role: input.role,
      topic,
      ...(input.targetRole ? { targetRole: input.targetRole.trim() } : {}),
      priority,
      summary,
      nextAction,
      ...(input.evidenceRef ? { evidenceRef: input.evidenceRef.trim() } : {}),
    };
    this.leads.push(lead);

    const event: BlackboardEvent = {
      seq,
      ts,
      type: "lead",
      author: input.author,
      role: input.role,
      topic,
      ...(lead.targetRole ? { targetRole: lead.targetRole } : {}),
      priority,
      summary,
      nextAction,
      ...(lead.evidenceRef ? { evidenceRef: lead.evidenceRef } : {}),
    };
    this.appendEvent(event);
    return { event, lead };
  }

  postProposal(input: {
    author: string;
    role: string;
    topic: string;
    action: string;
    target: string;
    rationale: string;
    payload?: unknown;
    now?: Date;
  }): { event: BlackboardEvent; proposal: BlackboardProposal } {
    const action = input.action.trim();
    const target = input.target.trim();
    const rationale = input.rationale.trim();
    const topic = input.topic.trim().toLowerCase() || "proposals";
    if (!action || !target || !rationale) {
      throw new Error("proposal 必须提供 action、target 与 rationale");
    }

    const seq = this.nextSeq();
    const ts = (input.now ?? new Date()).toISOString();
    const spilled = this.spillIfOversized(input.author, seq, action, input.payload);

    const proposal: BlackboardProposal = {
      seq,
      ts,
      author: input.author,
      role: input.role,
      topic,
      action,
      target,
      rationale,
      ...(spilled.value !== undefined ? { payload: spilled.value } : {}),
      status: "pending",
    };
    this.proposals.push(proposal);

    const event: BlackboardEvent = {
      seq,
      ts,
      type: "proposal",
      author: input.author,
      role: input.role,
      topic,
      action,
      target,
      rationale,
      ...(spilled.value !== undefined ? { payload: spilled.value } : {}),
    };
    this.appendEvent(event);
    return { event, proposal };
  }

  postDirective(input: {
    author?: string;
    targetWorker?: string;
    topic?: string;
    priority?: "high" | "normal";
    message: string;
    now?: Date;
  }): { event: BlackboardEvent; directive: BlackboardDirective } {
    const message = input.message.trim();
    if (!message) throw new Error("directive 必须提供非空 message");

    const seq = this.nextSeq();
    const ts = (input.now ?? new Date()).toISOString();
    const author = input.author?.trim() || "coordinator";
    const topic = input.topic?.trim().toLowerCase() || "directive";
    const priority = input.priority === "normal" ? "normal" : "high";
    const targetWorker = input.targetWorker?.trim() || undefined;

    const directive: BlackboardDirective = {
      seq,
      ts,
      author,
      topic,
      ...(targetWorker ? { targetWorker } : {}),
      priority,
      message,
    };
    this.directives.push(directive);

    const event: BlackboardEvent = {
      seq,
      ts,
      type: "directive",
      author,
      role: "coordinator",
      topic,
      ...(targetWorker ? { targetWorker } : {}),
      priority,
      message,
    };
    this.appendEvent(event);
    return { event, directive };
  }

  query(filter?: BlackboardQueryFilter): { events: BlackboardEvent[]; snapshot: BlackboardSnapshot } {
    const matched = filterBlackboardEvents(this.events, filter);
    return { events: matched, snapshot: this.getSnapshot() };
  }

  updateProposalStatus(
    seq: number,
    status: "pending" | "applied" | "rejected",
  ): BlackboardProposal | null {
    const proposal = this.proposals.find((p) => p.seq === seq);
    if (!proposal) return null;
    proposal.status = status;
    this.saveSnapshot();
    return proposal;
  }

  /**
   * Computes passive delta updates since a worker's last seen seq cursor.
   * Returns null when nothing relevant changed so zero extra tokens are injected.
   */
  getDeltaForWorker(
    workerId: string,
    role: string,
    subscribedTopics: readonly string[] = ["*"],
  ): { text: string; count: number; latestSeq: number } | null {
    const lastSeen = this.cursorByWorker.get(workerId) ?? 0;
    const latestSeq = this.seq;
    this.cursorByWorker.set(workerId, latestSeq);

    if (latestSeq <= lastSeen) return null;

    const topicSet = new Set(subscribedTopics.map((t) => t.trim().toLowerCase()).filter(Boolean));
    const subscribeAll = topicSet.size === 0 || topicSet.has("*");

    const relevant = this.events.filter((e) => {
      if (e.seq <= lastSeen) return false;
      if (e.author === workerId) return false;

      if (e.type === "directive") {
        return !e.targetWorker || e.targetWorker === workerId;
      }
      if (e.type === "lead") {
        return e.priority === "high" || !e.targetRole || e.targetRole === role;
      }
      if (e.type === "fact") {
        if (e.deduplicated) return false;
        return Boolean(e.conflict) || subscribeAll || topicSet.has(e.topic);
      }
      return false;
    });

    if (relevant.length === 0) return null;

    const lines: string[] = [`[BLACKBOARD DELTA since #${lastSeen} -> #${latestSeq}]`];
    let totalLen = lines[0]!.length;
    const MAX_DELTA_CHARS = 1800;

    for (const ev of relevant) {
      let line = "";
      if (ev.type === "directive") {
        const scopeTag = ev.targetWorker ? `@${ev.targetWorker}` : "@all";
        line = `- #${ev.seq} [DIRECTIVE ${scopeTag}] ${ev.message}`;
      } else if (ev.type === "lead") {
        const tag = ev.priority === "high" ? "HIGH LEAD" : "LEAD";
        line = `- #${ev.seq} [${tag} from ${ev.author} topic=${ev.topic}] ${ev.summary} -> next: ${ev.nextAction}`;
      } else if (ev.type === "fact") {
        const cTag = ev.conflict ? " CONFLICT!" : "";
        line = `- #${ev.seq} [FACT${cTag} ${ev.key}] ${ev.summary}`;
      }
      if (!line) continue;
      if (totalLen + line.length + 1 > MAX_DELTA_CHARS) {
        lines.push(`... (${relevant.length - lines.length + 1} more events; call board_query to inspect)`);
        break;
      }
      lines.push(line);
      totalLen += line.length + 1;
    }

    return {
      text: lines.join("\n"),
      count: relevant.length,
      latestSeq,
    };
  }

  getSnapshot(nowMs: number = Date.now()): BlackboardSnapshot {
    this.pruneExpiredClaims(nowMs);
    const facts: BlackboardFact[] = [];
    for (const list of this.factsByKey.values()) {
      facts.push(...list);
    }
    facts.sort((a, b) => a.seq - b.seq);

    return {
      runId: this.runId,
      workspaceDir: this.workspaceDir,
      updatedAt: new Date(nowMs).toISOString(),
      seq: this.seq,
      facts,
      conflicts: [...this.conflicts.values()],
      activeClaims: [...this.claims.values()],
      leads: [...this.leads],
      proposals: [...this.proposals],
      directives: [...this.directives],
    };
  }

  saveSnapshot(nowMs: number = Date.now()): string {
    const snap = this.getSnapshot(nowMs);
    writeTextAtomic(this.snapshotPath, `${JSON.stringify(snap, null, 2)}\n`);
    return this.snapshotPath;
  }

  static loadSnapshot(runDir: string): BlackboardSnapshot | null {
    const snapFile = join(runDir, "snapshot.json");
    if (!existsSync(snapFile)) return null;
    try {
      return JSON.parse(readFileSync(snapFile, "utf8")) as BlackboardSnapshot;
    } catch {
      return null;
    }
  }

  static loadEvents(runDir: string, filter?: BlackboardQueryFilter): BlackboardEvent[] {
    const eventsFile = join(runDir, "events.jsonl");
    if (!existsSync(eventsFile)) return [];
    try {
      const lines = readFileSync(eventsFile, "utf8").split(/\r?\n/);
      const events: BlackboardEvent[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed) as BlackboardEvent);
        } catch {
          // skip malformed line
        }
      }
      return filter ? filterBlackboardEvents(events, filter) : events;
    } catch {
      return [];
    }
  }

  static updatePersistedProposalStatus(
    runDir: string,
    seq: number,
    status: "pending" | "applied" | "rejected",
  ): BlackboardProposal | null {
    const snap = BlackboardStore.loadSnapshot(runDir);
    if (!snap) return null;
    const proposal = snap.proposals.find((p) => p.seq === seq);
    if (!proposal) return null;
    proposal.status = status;
    snap.updatedAt = new Date().toISOString();
    writeTextAtomic(join(runDir, "snapshot.json"), `${JSON.stringify(snap, null, 2)}\n`);
    return proposal;
  }

  static listRunDirs(workspaceDir: string): string[] {
    const root = join(workspaceDir, ".cyber", "swarm");
    if (!existsSync(root)) return [];
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(root, d.name))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }
}

/**
 * Creates the 3 lightweight Blackboard tools exposed to Swarm workers.
 */
export function createBlackboardTools(
  store: BlackboardStore,
  worker: { workerId: string; role: string },
): ToolDefinition[] {
  const boardPost = defineTool({
    name: "board_post",
    defaultActive: true,
    label: "Post to Swarm Blackboard",
    description:
      "向蜂群黑板写入结构化协作信息：fact（已验证事实，按 key 去重并自动检测冲突）、lead（给其他角色的线索/交接）、proposal（写修改建议，如逆向重命名/注释或补丁方案，由 Coordinator 审核应用）。",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("fact"), Type.Literal("lead"), Type.Literal("proposal")], {
        description: "条目类型",
      }),
      topic: Type.String({
        description: "主题标签，如 network / web / vuln / triage / crypto / protocol",
      }),
      summary: Type.Optional(Type.String({ description: "fact 或 lead 的简明摘要（≤ 1-2 句）" })),
      key: Type.Optional(Type.String({ description: "fact 必填：标准化去重键，如 port:443/https 或 func:0x401000" })),
      data: Type.Optional(Type.Unknown({ description: "可选结构化数据（>2KB 会自动转存 raw/ 并保留引用）" })),
      confidence: Type.Optional(
        Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
      ),
      evidence_ref: Type.Optional(Type.String({ description: "工作区内的证据或日志路径引用" })),
      priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("normal")])),
      target_role: Type.Optional(Type.String({ description: "lead 可选指定接收角色" })),
      next_action: Type.Optional(Type.String({ description: "lead 必填：建议下一步验证动作" })),
      action: Type.Optional(Type.String({ description: "proposal 必填：如 rename_function / set_comment" })),
      target: Type.Optional(Type.String({ description: "proposal 必填：目标地址、符号或资产" })),
      rationale: Type.Optional(Type.String({ description: "proposal 必填：修改依据" })),
      payload: Type.Optional(Type.Unknown({ description: "proposal 可选参数载荷" })),
    }),
    async execute(_toolCallId, params) {
      if (params.kind === "fact") {
        if (!params.key?.trim()) throw new Error("board_post kind=fact 需要 key");
        if (!params.summary?.trim()) throw new Error("board_post kind=fact 需要 summary");
        const res = store.postFact({
          author: worker.workerId,
          role: worker.role,
          topic: params.topic,
          key: params.key,
          summary: params.summary,
          data: params.data,
          confidence: params.confidence,
          evidenceRef: params.evidence_ref,
        });
        const status = res.deduplicated
          ? `已确认既有事实 #${res.fact.seq} (confirmations=${res.fact.confirmations})`
          : res.conflict
            ? `已写入冲突事实 #${res.fact.seq} (与 #${res.fact.conflictWithSeq} 冲突，Coordinator 将仲裁)`
            : `已发布事实 #${res.fact.seq} (${res.fact.key})`;
        return {
          content: [{ type: "text", text: status }],
          details: res as unknown,
        };
      }

      if (params.kind === "lead") {
        if (!params.summary?.trim()) throw new Error("board_post kind=lead 需要 summary");
        if (!params.next_action?.trim()) throw new Error("board_post kind=lead 需要 next_action");
        const res = store.postLead({
          author: worker.workerId,
          role: worker.role,
          topic: params.topic,
          targetRole: params.target_role,
          priority: params.priority,
          summary: params.summary,
          nextAction: params.next_action,
          evidenceRef: params.evidence_ref,
        });
        return {
          content: [
            {
              type: "text",
              text: `已发布线索 #${res.lead.seq} [${res.lead.priority}] -> ${res.lead.targetRole ?? "all"}: ${res.lead.summary}`,
            },
          ],
          details: res as unknown,
        };
      }

      if (!params.action?.trim() || !params.target?.trim() || !params.rationale?.trim()) {
        throw new Error("board_post kind=proposal 需要 action、target 与 rationale");
      }
      const res = store.postProposal({
        author: worker.workerId,
        role: worker.role,
        topic: params.topic,
        action: params.action,
        target: params.target,
        rationale: params.rationale,
        payload: params.payload ?? params.data,
      });
      return {
        content: [
          {
            type: "text",
            text: `已提交写提案 #${res.proposal.seq} (${res.proposal.action} @ ${res.proposal.target})，等待 Coordinator 审核应用。`,
          },
        ],
        details: res as unknown,
      };
    },
  });

  const boardClaim = defineTool({
    name: "board_claim",
    defaultActive: true,
    label: "Claim or Release Swarm Resource",
    description:
      "在黑板上对高成本或独占型目标资源（如 URL、函数地址、爆破路径）申请/续期/释放互斥锁（First-Writer-Wins，带 TTL）。避免多个 worker 重复探测同一对象。",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("claim"), Type.Literal("release")]),
      resource_key: Type.String({ description: "资源唯一键，如 scan:https://target/admin 或 decompile:0x401200" }),
      ttl_seconds: Type.Optional(Type.Number({ description: "锁有效期秒数（10-600，默认 180）" })),
      note: Type.Optional(Type.String({ description: "占锁说明" })),
      outcome: Type.Optional(Type.String({ description: "释放时的结果说明" })),
    }),
    async execute(_toolCallId, params) {
      if (params.action === "claim") {
        const res = store.claim({
          author: worker.workerId,
          role: worker.role,
          resourceKey: params.resource_key,
          ttlMs: params.ttl_seconds !== undefined ? params.ttl_seconds * 1000 : undefined,
          note: params.note,
        });
        const text = res.acquired
          ? `${res.renewed ? "已续期" : "已获取"}资源锁: ${res.claim.resourceKey} (expires=${res.expiresAt})`
          : `抢锁失败: ${params.resource_key} 当前由 ${res.owner} 持有 (expires=${res.expiresAt})，请跳过该资源。`;
        return { content: [{ type: "text", text }], details: res as unknown };
      }
      const res = store.release({
        author: worker.workerId,
        role: worker.role,
        resourceKey: params.resource_key,
        outcome: params.outcome,
      });
      return {
        content: [
          {
            type: "text",
            text: res.released
              ? `已释放资源锁: ${params.resource_key}`
              : `释放未执行 (${res.reason ?? "unknown"})`,
          },
        ],
        details: res as unknown,
      };
    },
  });

  const boardQuery = defineTool({
    name: "board_query",
    defaultActive: true,
    label: "Query Swarm Blackboard",
    description:
      "按类型、主题、键或序号拉取黑板事件与当前汇总视图（facts / conflicts / leads / proposals / activeClaims）。",
    parameters: Type.Object({
      types: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Literal("fact"),
            Type.Literal("claim"),
            Type.Literal("release"),
            Type.Literal("lead"),
            Type.Literal("proposal"),
            Type.Literal("directive"),
          ]),
        ),
      ),
      topic: Type.Optional(Type.String()),
      key: Type.Optional(Type.String()),
      since_seq: Type.Optional(Type.Number()),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_toolCallId, params) {
      const res = store.query({
        types: params.types,
        topic: params.topic,
        key: params.key,
        sinceSeq: params.since_seq,
        limit: params.limit,
      });
      const lines: string[] = [
        `黑板当前 seq=#${res.snapshot.seq} | facts=${res.snapshot.facts.length} | conflicts=${res.snapshot.conflicts.length} | leads=${res.snapshot.leads.length} | proposals=${res.snapshot.proposals.length} | activeClaims=${res.snapshot.activeClaims.length}`,
      ];
      for (const ev of res.events) {
        if (ev.type === "fact") {
          lines.push(`#${ev.seq} [fact/${ev.topic}] ${ev.key}: ${ev.summary}${ev.conflict ? " (CONFLICT)" : ""}`);
        } else if (ev.type === "lead") {
          lines.push(`#${ev.seq} [lead/${ev.priority}] ${ev.summary} -> ${ev.nextAction}`);
        } else if (ev.type === "proposal") {
          lines.push(`#${ev.seq} [proposal] ${ev.action} @ ${ev.target}: ${ev.rationale}`);
        } else if (ev.type === "directive") {
          lines.push(`#${ev.seq} [directive -> ${ev.targetWorker ?? "all"}] ${ev.message}`);
        } else if (ev.type === "claim") {
          lines.push(`#${ev.seq} [claim] ${ev.resourceKey} by ${ev.author}`);
        } else if (ev.type === "release") {
          lines.push(`#${ev.seq} [release] ${ev.resourceKey} by ${ev.author}`);
        }
      }
      return { content: [{ type: "text", text: lines.join("\n") }], details: res };
    },
  });

  return [boardPost, boardClaim, boardQuery] as unknown as ToolDefinition[];
}
