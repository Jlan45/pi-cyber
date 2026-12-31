// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

import { Buffer } from "node:buffer";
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
} from "./swarm-types.ts";

/**
 * Pure in-memory blackboard state machine and indexes — NO node:fs or host imports.
 * Synchronous methods update in-memory state and return:
 *  - the business result fields (matching BlackboardStore),
 *  - `events`: the exact new BlackboardEvent objects appended in this call (in seq order),
 *  - `spills`: oversized payload spill descriptors to write to disk before returning to callers.
 */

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

export function canonicalJson(value: unknown): string {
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

export function clampTtlMs(ttlMs?: number): number {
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
 * Oversized payload spill descriptor. The event/fact/proposal already carries the inline
 * `{ _spilled: true, path: relPath, bytes, preview }` placeholder; persistence wrappers must
 * write `content` (UTF-8 text) to `<workspaceDir>/<relPath>` BEFORE returning to their callers.
 */
export interface BlackboardSpillDescriptor {
  /** Original author passed by the caller (unsanitized). */
  author: string;
  /** Sequence number assigned to the event carrying this payload. */
  seq: number;
  /** Original label (fact key or proposal action). */
  label: string;
  /** Original un-serialized data/payload value. */
  data: unknown;
  /** Workspace-relative POSIX path: `.cyber/swarm/<runId>/workers/<safeAuthor>/raw/<fileName>`. */
  relPath: string;
  /** Basename of `relPath`. */
  fileName: string;
  /** Exact UTF-8 file content to write. */
  content: string;
  /** Byte length of `content` in UTF-8. */
  bytes: number;
  /** Preview (first 320 chars of `content`) already embedded in the placeholder. */
  preview: string;
}

/**
 * Generic return wrapper for BlackboardIndex mutation methods:
 * all business result fields of BlackboardStore plus `events` and `spills` for persistence.
 */
export type BlackboardOpResult<T> = T & {
  events: BlackboardEvent[];
  spills: BlackboardSpillDescriptor[];
};

export interface BlackboardIndexOptions {
  runId: string;
  workspaceDir?: string;
}

export class BlackboardIndex {
  readonly runId: string;
  readonly workspaceDir: string;

  seq = 0;
  readonly events: BlackboardEvent[] = [];
  readonly factsByKey = new Map<string, BlackboardFact[]>();
  readonly conflicts = new Map<string, BlackboardConflictRecord>();
  readonly claims = new Map<string, BlackboardClaim>();
  readonly leads: BlackboardLead[] = [];
  readonly proposals: BlackboardProposal[] = [];
  readonly directives: BlackboardDirective[] = [];
  readonly cursorByWorker = new Map<string, number>();

  constructor(options: BlackboardIndexOptions) {
    this.runId = options.runId;
    this.workspaceDir = options.workspaceDir ?? "";
  }

  get currentSeq(): number {
    return this.seq;
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private spillIfOversized(
    author: string,
    seq: number,
    label: string,
    data: unknown,
  ): { value: unknown; spilledRef?: string; spill?: BlackboardSpillDescriptor } {
    if (data === undefined) return { value: undefined };
    const serialized = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes <= MAX_INLINE_PAYLOAD_BYTES) {
      return { value: data };
    }

    const safeAuthor = sanitizeWorkerId(author);
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24) || "payload";
    const ext = typeof data === "string" ? "txt" : "json";
    const fileName = `ev-${String(seq).padStart(4, "0")}-${safeLabel}.${ext}`;
    const relPath = `.cyber/swarm/${this.runId}/workers/${safeAuthor}/raw/${fileName}`;
    const preview = serialized.slice(0, 320);

    return {
      value: {
        _spilled: true,
        path: relPath,
        bytes,
        preview,
      },
      spilledRef: relPath,
      spill: {
        author,
        seq,
        label,
        data,
        relPath,
        fileName,
        content: serialized,
        bytes,
        preview,
      },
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
  }): BlackboardOpResult<{
    event: BlackboardEvent;
    fact: BlackboardFact;
    deduplicated: boolean;
    conflict: boolean;
  }> {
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
        this.events.push(event);
        return {
          event,
          fact: existing,
          deduplicated: true,
          conflict: false,
          events: [event],
          spills: [],
        };
      }
    }

    const seq = this.nextSeq();
    const spilled = this.spillIfOversized(input.author, seq, key, input.data);
    const spills = spilled.spill ? [spilled.spill] : [];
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
    this.events.push(event);
    return { event, fact, deduplicated: false, conflict, events: [event], spills };
  }

  claim(input: {
    author: string;
    role: string;
    resourceKey: string;
    ttlMs?: number;
    note?: string;
    now?: Date;
  }): BlackboardOpResult<{
    acquired: boolean;
    renewed: boolean;
    claim: BlackboardClaim;
    owner: string;
    expiresAt: string;
  }> {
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
        events: [],
        spills: [],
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
    this.events.push(event);

    return {
      acquired: true,
      renewed,
      claim,
      owner: claim.owner,
      expiresAt,
      events: [event],
      spills: [],
    };
  }

  release(input: {
    author: string;
    role: string;
    resourceKey: string;
    outcome?: string;
    now?: Date;
  }): BlackboardOpResult<{ released: boolean; reason?: string }> {
    const resourceKey = input.resourceKey.trim().toLowerCase();
    const nowDate = input.now ?? new Date();
    this.pruneExpiredClaims(nowDate.getTime());

    const existing = this.claims.get(resourceKey);
    if (!existing) {
      return {
        released: false,
        reason: "claim_not_found_or_expired",
        events: [],
        spills: [],
      };
    }
    if (existing.owner !== input.author && input.author !== "coordinator") {
      return {
        released: false,
        reason: `owned_by_${existing.owner}`,
        events: [],
        spills: [],
      };
    }

    this.claims.delete(resourceKey);
    const seq = this.nextSeq();
    const event: BlackboardEvent = {
      seq,
      ts: nowDate.toISOString(),
      type: "release",
      author: input.author,
      role: input.role,
      topic: "claims",
      resourceKey,
      ...(input.outcome ? { outcome: input.outcome.trim() } : {}),
    };
    this.events.push(event);
    return { released: true, events: [event], spills: [] };
  }

  /**
   * Releases all active claims owned by `workerId`. Returns `{ released: string[], events, spills }`.
   */
  releaseAllForWorker(
    workerId: string,
    reason = "worker_exit",
    now: Date = new Date(),
  ): BlackboardOpResult<{ released: string[] }> {
    const released: string[] = [];
    const events: BlackboardEvent[] = [];
    for (const [key, claim] of this.claims.entries()) {
      if (claim.owner === workerId) {
        this.claims.delete(key);
        released.push(key);
        const seq = this.nextSeq();
        const event: BlackboardEvent = {
          seq,
          ts: now.toISOString(),
          type: "release",
          author: workerId,
          role: claim.role,
          topic: "claims",
          resourceKey: key,
          outcome: reason,
        };
        this.events.push(event);
        events.push(event);
      }
    }
    return { released, events, spills: [] };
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
  }): BlackboardOpResult<{ event: BlackboardEvent; lead: BlackboardLead }> {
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
    this.events.push(event);
    return { event, lead, events: [event], spills: [] };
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
  }): BlackboardOpResult<{ event: BlackboardEvent; proposal: BlackboardProposal }> {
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
    const spills = spilled.spill ? [spilled.spill] : [];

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
    this.events.push(event);
    return { event, proposal, events: [event], spills };
  }

  postDirective(input: {
    author?: string;
    targetWorker?: string;
    topic?: string;
    priority?: "high" | "normal";
    message: string;
    now?: Date;
  }): BlackboardOpResult<{ event: BlackboardEvent; directive: BlackboardDirective }> {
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
    this.events.push(event);
    return { event, directive, events: [event], spills: [] };
  }

  query(filter?: BlackboardQueryFilter): { events: BlackboardEvent[]; snapshot: BlackboardSnapshot } {
    const matched = filterBlackboardEvents(this.events, filter);
    return { events: matched, snapshot: this.getSnapshot() };
  }

  /** Alias of `query` for stores naming read operations `read`. */
  read(filter?: BlackboardQueryFilter): { events: BlackboardEvent[]; snapshot: BlackboardSnapshot } {
    return this.query(filter);
  }

  /** Current passive-delta cursor for a worker without advancing it. */
  cursorOf(workerId: string): number {
    return this.cursorByWorker.get(workerId) ?? 0;
  }

  updateProposalStatus(
    seq: number,
    status: "pending" | "applied" | "rejected",
  ): BlackboardOpResult<{ proposal: BlackboardProposal | null }> {
    const proposal = this.proposals.find((p) => p.seq === seq) ?? null;
    if (proposal) proposal.status = status;
    return { proposal, events: [], spills: [] };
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

  /** Alias of `getDeltaForWorker`. */
  delta(
    workerId: string,
    role: string,
    subscribedTopics: readonly string[] = ["*"],
  ): { text: string; count: number; latestSeq: number } | null {
    return this.getDeltaForWorker(workerId, role, subscribedTopics);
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

  /** Alias of `getSnapshot` for status inspection. */
  status(nowMs: number = Date.now()): BlackboardSnapshot {
    return this.getSnapshot(nowMs);
  }
}
