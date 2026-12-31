import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { writeTextAtomic } from "../fs-atomic.ts";
import {
  BlackboardIndex,
  filterBlackboardEvents,
  type BlackboardQueryFilter,
  type BlackboardSpillDescriptor,
} from "./blackboard-core.ts";
import type {
  BlackboardClaim,
  BlackboardConflictRecord,
  BlackboardDirective,
  BlackboardEvent,
  BlackboardFact,
  BlackboardLead,
  BlackboardProposal,
  BlackboardSnapshot,
} from "./types.ts";

export {
  BlackboardIndex,
  DEFAULT_CLAIM_TTL_MS,
  MAX_CLAIM_TTL_MS,
  MAX_INLINE_PAYLOAD_BYTES,
  MIN_CLAIM_TTL_MS,
  canonicalJson,
  clampTtlMs,
  filterBlackboardEvents,
  sanitizeWorkerId,
} from "./blackboard-core.ts";
export type {
  BlackboardIndexOptions,
  BlackboardOpResult,
  BlackboardQueryFilter,
  BlackboardSpillDescriptor,
} from "./blackboard-core.ts";

/**
 * Filesystem-persisted BlackboardStore for classic Pi (node:fs).
 * Thin persistence wrapper around pure in-memory `BlackboardIndex`; public method names,
 * arguments, return types, and on-disk layout (events.jsonl, raw spill files, snapshot.json)
 * are unchanged.
 */
export class BlackboardStore {
  readonly workspaceDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly eventsPath: string;
  readonly snapshotPath: string;

  readonly index: BlackboardIndex;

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
    this.index = new BlackboardIndex({ runId, workspaceDir });
  }

  get currentSeq(): number {
    return this.index.currentSeq;
  }

  /** Writes spill payloads first, then appends new events to events.jsonl. */
  private persistEventsAndSpills(res: {
    events: BlackboardEvent[];
    spills: BlackboardSpillDescriptor[];
  }): void {
    for (const spill of res.spills) {
      const absPath = join(this.workspaceDir, ...spill.relPath.split("/"));
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, spill.content, "utf8");
    }
    for (const event of res.events) {
      appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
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
    const res = this.index.postFact(input);
    this.persistEventsAndSpills(res);
    return {
      event: res.event,
      fact: res.fact,
      deduplicated: res.deduplicated,
      conflict: res.conflict,
    };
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
    const res = this.index.claim(input);
    this.persistEventsAndSpills(res);
    return {
      acquired: res.acquired,
      renewed: res.renewed,
      claim: res.claim,
      owner: res.owner,
      expiresAt: res.expiresAt,
    };
  }

  release(input: {
    author: string;
    role: string;
    resourceKey: string;
    outcome?: string;
    now?: Date;
  }): { released: boolean; reason?: string } {
    const res = this.index.release(input);
    this.persistEventsAndSpills(res);
    return {
      released: res.released,
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
    };
  }

  releaseAllForWorker(workerId: string, reason = "worker_exit", now: Date = new Date()): string[] {
    const res = this.index.releaseAllForWorker(workerId, reason, now);
    this.persistEventsAndSpills(res);
    return res.released;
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
    const res = this.index.postLead(input);
    this.persistEventsAndSpills(res);
    return { event: res.event, lead: res.lead };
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
    const res = this.index.postProposal(input);
    this.persistEventsAndSpills(res);
    return { event: res.event, proposal: res.proposal };
  }

  postDirective(input: {
    author?: string;
    targetWorker?: string;
    topic?: string;
    priority?: "high" | "normal";
    message: string;
    now?: Date;
  }): { event: BlackboardEvent; directive: BlackboardDirective } {
    const res = this.index.postDirective(input);
    this.persistEventsAndSpills(res);
    return { event: res.event, directive: res.directive };
  }

  query(filter?: BlackboardQueryFilter): { events: BlackboardEvent[]; snapshot: BlackboardSnapshot } {
    return this.index.query(filter);
  }

  updateProposalStatus(
    seq: number,
    status: "pending" | "applied" | "rejected",
  ): BlackboardProposal | null {
    const res = this.index.updateProposalStatus(seq, status);
    if (res.proposal) {
      this.saveSnapshot();
    }
    return res.proposal;
  }

  getDeltaForWorker(
    workerId: string,
    role: string,
    subscribedTopics: readonly string[] = ["*"],
  ): { text: string; count: number; latestSeq: number } | null {
    return this.index.getDeltaForWorker(workerId, role, subscribedTopics);
  }

  getSnapshot(nowMs: number = Date.now()): BlackboardSnapshot {
    return this.index.getSnapshot(nowMs);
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
