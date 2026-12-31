// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AsyncSemaphore } from "./semaphore.ts";

export type SwarmMode = "pentest" | "reverse";

export type PentestWorkerRole =
  | "recon-network"
  | "recon-web"
  | "surface-analyst"
  | "vuln-verifier"
  | "evidence-auditor";

export type ReverseWorkerRole =
  | "triage-scout"
  | "layer-analyst"
  | "subsystem-analyst"
  | "algo-verifier";

export type SwarmWorkerRole = PentestWorkerRole | ReverseWorkerRole;

export type BlackboardEventType =
  | "fact"
  | "claim"
  | "release"
  | "lead"
  | "proposal"
  | "directive";

export interface BlackboardBaseEvent {
  seq: number;
  ts: string;
  type: BlackboardEventType;
  author: string;
  role: string;
  topic: string;
}

export interface BlackboardFact {
  seq: number;
  ts: string;
  author: string;
  role: string;
  topic: string;
  key: string;
  summary: string;
  data?: unknown;
  confidence?: "high" | "medium" | "low";
  evidenceRef?: string;
  confirmations: number;
  confirmedBy: string[];
  conflict: boolean;
  conflictWithSeq?: number;
}

export interface BlackboardClaim {
  resourceKey: string;
  owner: string;
  role: string;
  acquiredAt: string;
  expiresAt: string;
  ttlMs: number;
  note?: string;
}

export interface BlackboardLead {
  seq: number;
  ts: string;
  author: string;
  role: string;
  topic: string;
  targetRole?: string;
  priority: "high" | "normal";
  summary: string;
  nextAction: string;
  evidenceRef?: string;
}

export interface BlackboardProposal {
  seq: number;
  ts: string;
  author: string;
  role: string;
  topic: string;
  action: string;
  target: string;
  rationale: string;
  payload?: unknown;
  status: "pending" | "applied" | "rejected";
}

export interface BlackboardDirective {
  seq: number;
  ts: string;
  author: string;
  topic: string;
  targetWorker?: string;
  priority: "high" | "normal";
  message: string;
}

export type BlackboardEvent =
  | (BlackboardBaseEvent & {
      type: "fact";
      key: string;
      summary: string;
      data?: unknown;
      confidence?: "high" | "medium" | "low";
      evidenceRef?: string;
      conflict?: boolean;
      conflictWithSeq?: number;
      deduplicated?: boolean;
    })
  | (BlackboardBaseEvent & {
      type: "claim";
      resourceKey: string;
      ttlMs: number;
      expiresAt: string;
      renewed?: boolean;
      note?: string;
    })
  | (BlackboardBaseEvent & {
      type: "release";
      resourceKey: string;
      outcome?: string;
    })
  | (BlackboardBaseEvent & {
      type: "lead";
      targetRole?: string;
      priority: "high" | "normal";
      summary: string;
      nextAction: string;
      evidenceRef?: string;
    })
  | (BlackboardBaseEvent & {
      type: "proposal";
      action: string;
      target: string;
      rationale: string;
      payload?: unknown;
    })
  | (BlackboardBaseEvent & {
      type: "directive";
      targetWorker?: string;
      priority: "high" | "normal";
      message: string;
    });

export interface BlackboardConflictRecord {
  key: string;
  seqs: number[];
  summaries: string[];
}

export interface BlackboardSnapshot {
  runId: string;
  workspaceDir: string;
  updatedAt: string;
  seq: number;
  facts: BlackboardFact[];
  conflicts: BlackboardConflictRecord[];
  activeClaims: BlackboardClaim[];
  leads: BlackboardLead[];
  proposals: BlackboardProposal[];
  directives: BlackboardDirective[];
}

export interface SwarmTaskSpec {
  id?: string;
  role: SwarmWorkerRole;
  title: string;
  prompt: string;
  /** Optional narrowed host/CIDR/URL subset for pentest workers (must stay within scope.json). */
  subScope?: string[];
  /** Optional registered reverse target name or file context. */
  targetName?: string;
  /** Optional module/class/address/subsystem focus hint. */
  focusArea?: string;
  /** Blackboard topics to receive in passive deltas (defaults to role's standard topics). */
  subscribedTopics?: string[];
  maxTurns?: number;
  timeoutMs?: number;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export type SwarmWorkerStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timeout";

export type SwarmModelSource =
  | "task"
  | "dispatch"
  | "role-config"
  | "default-config"
  | "session";

export interface SwarmWorkerState {
  workerId: string;
  role: SwarmWorkerRole;
  title: string;
  status: SwarmWorkerStatus;
  requestedModel?: string;
  resolvedModel?: string;
  modelSource?: SwarmModelSource;
  thinkingLevel?: ThinkingLevel;
  modelWarning?: string;
  startedAt?: string;
  finishedAt?: string;
  turns: number;
  toolCalls: number;
  currentTool?: string;
  stopReason?: string;
  summary?: string;
  error?: string;
  artifactDir: string;
  resultPath?: string;
}

export type SwarmRunStatus = "running" | "completed" | "failed" | "cancelled";

export interface SwarmRunMeta {
  runId: string;
  mode: SwarmMode;
  workspaceDir: string;
  goal: string;
  status: SwarmRunStatus;
  maxConcurrency: number;
  createdAt: string;
  finishedAt?: string;
  tasks: Array<{
    workerId: string;
    role: SwarmWorkerRole;
    title: string;
    subScope?: string[];
    focusArea?: string;
  }>;
}

export interface SwarmRunSummary {
  runId: string;
  mode: SwarmMode;
  workspaceDir: string;
  goal: string;
  status: SwarmRunStatus;
  maxConcurrency: number;
  createdAt: string;
  finishedAt?: string;
  runDir: string;
  digestPath?: string;
  workers: SwarmWorkerState[];
  snapshot: BlackboardSnapshot;
}

export interface SwarmDispatchRequest {
  mode: SwarmMode;
  workspaceDir: string;
  goal: string;
  tasks: SwarmTaskSpec[];
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  maxConcurrency?: number;
  wait?: boolean;
}

export interface SwarmDispatchResult {
  runId: string;
  runDir: string;
  status: SwarmRunStatus;
  wait: boolean;
  effectiveConcurrency: number;
  digest: string;
  workers: SwarmWorkerState[];
  snapshot: BlackboardSnapshot;
}

export interface SwarmWorkerExecutionContext {
  runId: string;
  mode: SwarmMode;
  workspaceDir: string;
  workerId: string;
  workerDir: string;
  task: SwarmTaskSpec;
  systemPrompt: string;
  tools: ToolDefinition[];
  blackboardTools: ToolDefinition[];
  signal: AbortSignal;
  resolvedModel?: string;
  thinkingLevel: ThinkingLevel;
  modelWarning?: string;
  sshSemaphore?: AsyncSemaphore;
  mcpSemaphores?: Map<string, AsyncSemaphore>;
  reportProgress: (patch: Partial<Pick<SwarmWorkerState, "turns" | "toolCalls" | "currentTool">>) => void;
}

export type SwarmWorkerExecutor = (
  ctx: SwarmWorkerExecutionContext,
) => Promise<{
  summary: string;
  turns?: number;
  toolCalls?: number;
  stopReason?: string;
}>;

export interface SwarmParentContext {
  cwd: string;
  model?: ExtensionToolContext["model"];
  modelRegistry?: ExtensionToolContext["modelRegistry"];
  tools?: ExtensionToolContext["tools"];
  executeTool?: ExtensionToolContext["executeTool"];
}
