import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  setSwarmHudSnapshot,
  type SwarmHudSnapshot,
} from "../mode.ts";
import { resolveExecution } from "../execution.ts";
import { readScope } from "../scope.ts";
import { BlackboardStore, sanitizeWorkerId } from "./blackboard.ts";
import {
  resolveEffectiveTaskModelSpec,
  resolveSwarmConfig,
} from "./config.ts";
import { createMcpServerSemaphores } from "./mcp-proxy.ts";
import {
  buildPentestWorkerToolBundle,
  buildReverseWorkerToolBundle,
  isValidRoleForMode,
  type WorkerToolBundle,
} from "./profiles.ts";
import { AsyncSemaphore } from "./semaphore.ts";
import type {
  BlackboardEvent,
  BlackboardEventType,
  BlackboardProposal,
  BlackboardSnapshot,
  SwarmDispatchRequest,
  SwarmDispatchResult,
  SwarmMode,
  SwarmParentContext,
  SwarmRunMeta,
  SwarmRunStatus,
  SwarmRunSummary,
  SwarmWorkerExecutor,
  SwarmWorkerState,
} from "./types.ts";
import { runSwarmWorker } from "./worker-runtime.ts";

const SWARM_MANAGER_KEY = "__piCyberSwarmManager";

interface ManagedSwarmRun {
  runId: string;
  mode: SwarmMode;
  workspaceDir: string;
  goal: string;
  status: SwarmRunStatus;
  maxConcurrency: number;
  createdAt: string;
  finishedAt?: string;
  runDir: string;
  digestPath: string;
  metaPath: string;
  blackboard: BlackboardStore;
  workers: Map<string, SwarmWorkerState>;
  workerControllers: Map<string, AbortController>;
  runController: AbortController;
  completionPromise?: Promise<SwarmDispatchResult>;
}

function generateRunId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `swarm-${stamp}-${randomBytes(2).toString("hex")}`;
}

export function formatSwarmDigest(summary: SwarmRunSummary): string {
  const { snapshot, workers } = summary;
  const completedCount = workers.filter((w) => w.status === "completed").length;
  const failedCount = workers.filter((w) => w.status === "failed" || w.status === "timeout").length;
  const cancelledCount = workers.filter((w) => w.status === "cancelled").length;

  const lines: string[] = [
    `# Swarm Run Digest (${summary.runId})`,
    `- 模式: ${summary.mode} · 状态: ${summary.status} · 目标: ${summary.goal}`,
    `- 并发上限: ${summary.maxConcurrency} · Worker 结果: ${completedCount} completed / ${failedCount} failed / ${cancelledCount} cancelled (总计 ${workers.length})`,
    `- 黑板统计: facts=${snapshot.facts.length}, conflicts=${snapshot.conflicts.length}, leads=${snapshot.leads.length}, proposals=${snapshot.proposals.length}, directives=${snapshot.directives.length}`,
    "",
    "## Worker 执行摘要",
  ];

  for (const w of workers) {
    const modelTag = w.resolvedModel
      ? ` | ${w.resolvedModel} (${w.thinkingLevel ?? "low"})`
      : "";
    const detail = w.error
      ? `error: ${w.error}`
      : (w.summary ?? "").replace(/\s+/g, " ").slice(0, 220) || "(无文本摘要)";
    lines.push(
      `- **${w.workerId}** [${w.role}${modelTag}] — ${w.status} (turns=${w.turns}, tools=${w.toolCalls}): ${detail}`,
    );
    if (w.modelWarning) {
      lines.push(`  - ⚠ ${w.modelWarning}`);
    }
  }

  if (snapshot.conflicts.length > 0) {
    lines.push("", "## ⚠ 黑板冲突（需要 Coordinator 仲裁）");
    for (const c of snapshot.conflicts) {
      lines.push(`- key=\`${c.key}\` (seqs: ${c.seqs.map((s) => `#${s}`).join(", ")}): ${c.summaries.join("  VS  ")}`);
    }
  }

  if (snapshot.facts.length > 0) {
    lines.push("", "## 黑板已验证事实 (Facts)");
    for (const f of snapshot.facts.slice(0, 40)) {
      lines.push(
        `- #${f.seq} [${f.topic}] \`${f.key}\` (${f.author}${f.confirmations > 1 ? `, ×${f.confirmations}` : ""}${f.conflict ? ", CONFLICT" : ""}): ${f.summary}${f.evidenceRef ? ` [ev: ${f.evidenceRef}]` : ""}`,
      );
    }
    if (snapshot.facts.length > 40) {
      lines.push(`- ... 另有 ${snapshot.facts.length - 40} 条，调用 swarm_blackboard 查看`);
    }
  }

  if (snapshot.leads.length > 0) {
    lines.push("", "## 高价值线索与交接 (Leads)");
    const sortedLeads = [...snapshot.leads].sort((a, b) =>
      a.priority === b.priority ? a.seq - b.seq : a.priority === "high" ? -1 : 1,
    );
    for (const l of sortedLeads.slice(0, 30)) {
      lines.push(
        `- #${l.seq} [${l.priority}] ${l.author} -> ${l.targetRole ?? "coordinator"}: ${l.summary} | next: ${l.nextAction}`,
      );
    }
  }

  if (snapshot.proposals.length > 0) {
    lines.push("", "## 写操作提案 (Proposals — 待 Coordinator 审核落地)");
    for (const p of snapshot.proposals) {
      lines.push(
        `- #${p.seq} [${p.status}] ${p.author}: \`${p.action}\` @ \`${p.target}\` — ${p.rationale}`,
      );
    }
  }

  lines.push(
    "",
    "## 工件路径",
    `- 事件日志: ${join(summary.runDir, "events.jsonl")}`,
    `- 黑板快照: ${join(summary.runDir, "snapshot.json")}`,
    `- 摘要文档: ${summary.digestPath ?? join(summary.runDir, "digest.md")}`,
  );

  return lines.join("\n");
}

export function formatBlackboardQueryResult(
  runId: string,
  events: readonly BlackboardEvent[],
  snapshot: BlackboardSnapshot,
): string {
  const lines: string[] = [
    `# Blackboard Query (${runId}) — 匹配 ${events.length} 条事件 (总 seq=${snapshot.seq})`,
    `- 统计: facts=${snapshot.facts.length}, conflicts=${snapshot.conflicts.length}, leads=${snapshot.leads.length}, proposals=${snapshot.proposals.length}, activeClaims=${snapshot.activeClaims.length}`,
    "",
  ];
  if (events.length === 0) {
    lines.push("（没有符合筛选条件的事件）");
    return lines.join("\n");
  }
  for (const e of events) {
    if (e.type === "fact") {
      lines.push(
        `- #${e.seq} [fact/${e.topic}] \`${e.key}\` by ${e.author}: ${e.summary}${e.conflict ? " (CONFLICT)" : ""}${e.evidenceRef ? ` [ev: ${e.evidenceRef}]` : ""}`,
      );
    } else if (e.type === "lead") {
      lines.push(
        `- #${e.seq} [lead/${e.topic}/${e.priority}] by ${e.author} -> ${e.targetRole ?? "all"}: ${e.summary} | next: ${e.nextAction}`,
      );
    } else if (e.type === "proposal") {
      lines.push(
        `- #${e.seq} [proposal/${e.topic}] by ${e.author}: \`${e.action}\` @ \`${e.target}\` — ${e.rationale}`,
      );
    } else if (e.type === "directive") {
      lines.push(
        `- #${e.seq} [directive/${e.priority}] ${e.author} -> ${e.targetWorker ?? "all"}: ${e.message}`,
      );
    } else if (e.type === "claim") {
      lines.push(`- #${e.seq} [claim] \`${e.resourceKey}\` by ${e.author} (ttl=${e.ttlMs}ms)`);
    } else if (e.type === "release") {
      lines.push(
        `- #${e.seq} [release] \`${e.resourceKey}\` by ${e.author}${e.outcome ? ` (${e.outcome})` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

function readPersistedRunSummary(runDir: string): SwarmRunSummary | null {
  const metaPath = join(runDir, "meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SwarmRunMeta;
    const snapshot = BlackboardStore.loadSnapshot(runDir) ?? {
      runId: meta.runId,
      workspaceDir: meta.workspaceDir,
      updatedAt: meta.finishedAt ?? meta.createdAt,
      seq: 0,
      facts: [],
      conflicts: [],
      activeClaims: [],
      leads: [],
      proposals: [],
      directives: [],
    };
    const workers: SwarmWorkerState[] = meta.tasks.map((t) => {
      const workerDir = join(runDir, "workers", t.workerId);
      const resultFile = join(workerDir, "result.json");
      if (existsSync(resultFile)) {
        try {
          return JSON.parse(readFileSync(resultFile, "utf8")) as SwarmWorkerState;
        } catch {
          /* fall through */
        }
      }
      return {
        workerId: t.workerId,
        role: t.role,
        title: t.title,
        status: meta.status === "cancelled" ? "cancelled" : meta.status === "failed" ? "failed" : "completed",
        turns: 0,
        toolCalls: 0,
        artifactDir: workerDir,
        resultPath: resultFile,
      };
    });
    const digestPath = join(runDir, "digest.md");
    return {
      runId: meta.runId,
      mode: meta.mode,
      workspaceDir: meta.workspaceDir,
      goal: meta.goal,
      status: meta.status,
      maxConcurrency: meta.maxConcurrency,
      createdAt: meta.createdAt,
      finishedAt: meta.finishedAt,
      runDir,
      digestPath: existsSync(digestPath) ? digestPath : undefined,
      workers,
      snapshot,
    };
  } catch {
    return null;
  }
}

/**
 * Coordinates Swarm runs, concurrency governance, Blackboard snapshots, directives, and HUD telemetry.
 */
export class SwarmManager {
  private readonly runs = new Map<string, ManagedSwarmRun>();

  private syncHud(run: ManagedSwarmRun, notifyUi?: () => void): void {
    const workers = [...run.workers.values()];
    const snapshot = run.blackboard.getSnapshot();
    const hud: SwarmHudSnapshot = {
      runId: run.runId,
      workspaceDir: run.workspaceDir,
      mode: run.mode,
      status: run.status,
      total: workers.length,
      running: workers.filter((w) => w.status === "running").length,
      completed: workers.filter((w) => w.status === "completed").length,
      failed: workers.filter(
        (w) => w.status === "failed" || w.status === "timeout" || w.status === "cancelled",
      ).length,
      activeWorkers: workers
        .filter((w) => w.status === "running")
        .map((w) => ({ id: w.workerId, role: w.role, tool: w.currentTool })),
      facts: snapshot.facts.length,
      leads: snapshot.leads.length,
      proposals: snapshot.proposals.length,
      conflicts: snapshot.conflicts.length,
      startedAt: run.createdAt,
      finishedAt: run.finishedAt,
    };
    setSwarmHudSnapshot(hud);
    notifyUi?.();
  }

  private toRunSummary(run: ManagedSwarmRun): SwarmRunSummary {
    return {
      runId: run.runId,
      mode: run.mode,
      workspaceDir: run.workspaceDir,
      goal: run.goal,
      status: run.status,
      maxConcurrency: run.maxConcurrency,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      runDir: run.runDir,
      digestPath: run.digestPath,
      workers: [...run.workers.values()],
      snapshot: run.blackboard.getSnapshot(),
    };
  }

  private writeMeta(run: ManagedSwarmRun, tasks: Array<{ workerId: string; role: SwarmWorkerState["role"]; title: string; subScope?: string[]; focusArea?: string }>): void {
    const meta: SwarmRunMeta = {
      runId: run.runId,
      mode: run.mode,
      workspaceDir: run.workspaceDir,
      goal: run.goal,
      status: run.status,
      maxConcurrency: run.maxConcurrency,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      tasks,
    };
    writeFileSync(run.metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }

  async dispatch(
    request: SwarmDispatchRequest,
    parentCtx: SwarmParentContext,
    options?: {
      signal?: AbortSignal;
      onUpdate?: (text: string) => void;
      onEventRefresh?: () => void;
      onComplete?: (result: SwarmDispatchResult) => void;
      executor?: SwarmWorkerExecutor;
    },
  ): Promise<SwarmDispatchResult> {
    if (!request.workspaceDir?.trim()) {
      throw new Error("未绑定 Cyber 工作区，无法启动蜂群。");
    }
    if (!request.tasks || request.tasks.length === 0) {
      throw new Error("swarm_dispatch 至少需要 1 个任务。");
    }
    if (request.tasks.length > 12) {
      throw new Error("单次蜂群最多调度 12 个 worker，请拆分批次。");
    }

    for (const task of request.tasks) {
      if (!isValidRoleForMode(request.mode, task.role)) {
        throw new Error(`角色 "${task.role}" 不适用于「${request.mode}」模式。`);
      }
    }

    let effectiveConcurrency = Math.max(1, Math.min(5, Math.floor(request.maxConcurrency ?? 3)));
    let scope = null;
    let resolvedExecution = null;

    if (request.mode === "pentest") {
      scope = readScope(request.workspaceDir);
      if (scope.in_scope.length === 0) {
        throw new Error("渗透工作区 scope.json 的 in_scope 为空，请先确认授权范围后再启动蜂群。");
      }
      resolvedExecution = resolveExecution(request.workspaceDir);
      if (resolvedExecution.error) {
        throw new Error(`渗透执行环境配置无效: ${resolvedExecution.error}`);
      }
      if (scope.noise_profile === "quiet") {
        effectiveConcurrency = 1;
      }
    }

    const runId = generateRunId();
    const blackboard = new BlackboardStore(request.workspaceDir, runId);
    const runDir = blackboard.runDir;
    mkdirSync(join(runDir, "workers"), { recursive: true });

    const { config: swarmConfig } = resolveSwarmConfig(request.workspaceDir);
    const usedIds = new Set<string>();
    const assignedTasks = request.tasks.map((task, idx) => {
      const base = sanitizeWorkerId(task.id || `${task.role}-${idx + 1}`);
      let candidate = base;
      let suffix = 2;
      while (usedIds.has(candidate)) {
        candidate = `${base.slice(0, 34)}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(candidate);
      const modelSpec = resolveEffectiveTaskModelSpec({
        role: task.role,
        taskModel: task.model,
        taskThinkingLevel: task.thinkingLevel,
        dispatchDefaultModel: request.defaultModel,
        dispatchDefaultThinkingLevel: request.defaultThinkingLevel,
        config: swarmConfig,
      });
      const effectiveTask = {
        ...task,
        ...(modelSpec.requestedModel ? { model: modelSpec.requestedModel } : {}),
        thinkingLevel: modelSpec.thinkingLevel,
      };
      return {
        workerId: candidate,
        task: effectiveTask,
        modelSource: modelSpec.modelSource,
      };
    });

    const runController = new AbortController();
    const workersMap = new Map<string, SwarmWorkerState>();
    const workerControllers = new Map<string, AbortController>();

    for (const { workerId, task, modelSource } of assignedTasks) {
      const workerDir = join(runDir, "workers", workerId);
      mkdirSync(join(workerDir, "raw"), { recursive: true });
      workersMap.set(workerId, {
        workerId,
        role: task.role,
        title: task.title,
        status: "queued",
        ...(task.model ? { requestedModel: task.model } : {}),
        modelSource,
        thinkingLevel: task.thinkingLevel,
        turns: 0,
        toolCalls: 0,
        artifactDir: workerDir,
        resultPath: join(workerDir, "result.json"),
      });
      workerControllers.set(workerId, new AbortController());
    }

    const managedRun: ManagedSwarmRun = {
      runId,
      mode: request.mode,
      workspaceDir: request.workspaceDir,
      goal: request.goal,
      status: "running",
      maxConcurrency: effectiveConcurrency,
      createdAt: new Date().toISOString(),
      runDir,
      digestPath: join(runDir, "digest.md"),
      metaPath: join(runDir, "meta.json"),
      blackboard,
      workers: workersMap,
      workerControllers,
      runController,
    };
    this.runs.set(runId, managedRun);

    const metaTasks = assignedTasks.map(({ workerId, task }) => ({
      workerId,
      role: task.role,
      title: task.title,
      ...(task.subScope ? { subScope: task.subScope } : {}),
      ...(task.focusArea ? { focusArea: task.focusArea } : {}),
    }));
    this.writeMeta(managedRun, metaTasks);
    this.syncHud(managedRun, options?.onEventRefresh);

    const waitMode = request.wait !== false;
    const onParentAbort = () => {
      this.cancel(runId);
    };
    if (waitMode && options?.signal) {
      if (options.signal.aborted) {
        this.cancel(runId);
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const poolSemaphore = new AsyncSemaphore(effectiveConcurrency);
    const sshSemaphore =
      request.mode === "pentest"
        ? new AsyncSemaphore(Math.min(effectiveConcurrency, 3))
        : undefined;
    const mcpSemaphores =
      request.mode === "reverse" ? createMcpServerSemaphores() : undefined;

    const emitUpdateLine = () => {
      if (!options?.onUpdate) return;
      const list = [...managedRun.workers.values()];
      const running = list.filter((w) => w.status === "running");
      const done = list.filter(
        (w) =>
          w.status === "completed" ||
          w.status === "failed" ||
          w.status === "cancelled" ||
          w.status === "timeout",
      ).length;
      const activeText = running
        .map((w) => `${w.workerId}${w.currentTool ? `(${w.currentTool})` : ""}`)
        .join(", ");
      const snap = blackboard.getSnapshot();
      options.onUpdate(
        `[Swarm ${runId}] ${done}/${list.length} done · running: ${activeText || "none"} · facts=${snap.facts.length} leads=${snap.leads.length}`,
      );
    };

    const runPromise = (async (): Promise<SwarmDispatchResult> => {
      try {
        const workerPromises = assignedTasks.map(({ workerId, task, modelSource }) => {
          const workerController = workerControllers.get(workerId)!;
          const forwardRunAbort = () => {
            if (!workerController.signal.aborted) workerController.abort();
          };
          if (runController.signal.aborted) {
            forwardRunAbort();
          } else {
            runController.signal.addEventListener("abort", forwardRunAbort, { once: true });
          }

          return (async () => {
            let toolBundle: WorkerToolBundle;
            if (request.mode === "pentest") {
              toolBundle = buildPentestWorkerToolBundle({
                runId,
                workerId,
                workspaceDir: request.workspaceDir,
                task,
                scope: scope!,
                resolvedExecution: resolvedExecution!,
                sshSemaphore: sshSemaphore!,
                blackboard,
              });
            } else {
              toolBundle = buildReverseWorkerToolBundle({
                runId,
                workerId,
                workspaceDir: request.workspaceDir,
                task,
                parentCtx,
                mcpSemaphores: mcpSemaphores!,
                blackboard,
              });
            }

            try {
              await poolSemaphore.acquire(workerController.signal);
            } catch {
              const cancelledState: SwarmWorkerState = {
                ...managedRun.workers.get(workerId)!,
                status: "cancelled",
                stopReason: "cancelled_before_start",
                finishedAt: new Date().toISOString(),
              };
              managedRun.workers.set(workerId, cancelledState);
              writeFileSync(
                cancelledState.resultPath!,
                `${JSON.stringify(cancelledState, null, 2)}\n`,
                "utf8",
              );
              this.syncHud(managedRun, options?.onEventRefresh);
              emitUpdateLine();
              return;
            }

            try {
              const finalState = await runSwarmWorker({
                runId,
                mode: request.mode,
                workspaceDir: request.workspaceDir,
                workerId,
                task,
                modelSource,
                blackboard,
                systemPrompt: toolBundle.systemPrompt,
                tools: toolBundle.tools,
                hooksExtension: toolBundle.hooksExtension,
                parentCtx,
                signal: workerController.signal,
                sshSemaphore,
                mcpSemaphores,
                executor: options?.executor,
                onProgress: (updated) => {
                  managedRun.workers.set(workerId, updated);
                  this.syncHud(managedRun, options?.onEventRefresh);
                  emitUpdateLine();
                },
              });
              managedRun.workers.set(workerId, finalState);
            } finally {
              poolSemaphore.release();
              runController.signal.removeEventListener("abort", forwardRunAbort);
              this.syncHud(managedRun, options?.onEventRefresh);
              emitUpdateLine();
            }
          })();
        });

        await Promise.allSettled(workerPromises);

        const finalWorkers = [...managedRun.workers.values()];
        const anyCancelled =
          runController.signal.aborted || finalWorkers.some((w) => w.status === "cancelled");
        const allFailed =
          finalWorkers.length > 0 &&
          finalWorkers.every((w) => w.status === "failed" || w.status === "timeout");

        managedRun.status = anyCancelled
          ? "cancelled"
          : allFailed
            ? "failed"
            : "completed";
        managedRun.finishedAt = new Date().toISOString();

        blackboard.saveSnapshot();
        this.writeMeta(managedRun, metaTasks);
        const summary = this.toRunSummary(managedRun);
        const digest = formatSwarmDigest(summary);
        writeFileSync(managedRun.digestPath, `${digest}\n`, "utf8");
        this.syncHud(managedRun, options?.onEventRefresh);

        const finalResult: SwarmDispatchResult = {
          runId,
          runDir,
          status: managedRun.status,
          wait: waitMode,
          effectiveConcurrency,
          digest,
          workers: finalWorkers,
          snapshot: summary.snapshot,
        };
        if (!waitMode && options?.onComplete) {
          try {
            options.onComplete(finalResult);
          } catch {
            /* callback errors must not break run completion */
          }
        }
        return finalResult;
      } finally {
        if (waitMode && options?.signal) {
          options.signal.removeEventListener("abort", onParentAbort);
        }
      }
    })();

    managedRun.completionPromise = runPromise;

    if (!waitMode) {
      runPromise.catch(() => {
        /* errors captured inside run state */
      });
      const initialSummary = this.toRunSummary(managedRun);
      return {
        runId,
        runDir,
        status: "running",
        wait: false,
        effectiveConcurrency,
        digest: [
          `已异步派发后台蜂群 ${runId} (${request.mode}, concurrency=${effectiveConcurrency}, workspace=${basename(request.workspaceDir)})`,
          `Workers (${assignedTasks.length}): ${assignedTasks.map((t) => `${t.workerId}[${t.task.role}]`).join(", ")}`,
          "无需循环轮询 `swarm_status`：可直接向用户说明已启动后台蜂群（可输入 `/swarm` 打开实时看板）并结束当前回合等待自动完成推送，或继续处理其他不依赖其结果的任务。",
          "按需可用：`swarm_status` 查进度、`swarm_blackboard` 查事实/线索/提案、`swarm_directive` 下发纠偏指令、`swarm_wait` 显式等待收口、`swarm_cancel` 中止。",
        ].join("\n"),
        workers: initialSummary.workers,
        snapshot: initialSummary.snapshot,
      };
    }

    return await runPromise;
  }

  async waitForRun(
    runId?: string,
    options?: { workspaceDir?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SwarmDispatchResult> {
    let targetMem = runId ? this.runs.get(runId) : undefined;
    if (!targetMem && !runId) {
      const runningMem = [...this.runs.values()]
        .filter((r) => (!options?.workspaceDir || r.workspaceDir === options.workspaceDir) && r.status === "running")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (runningMem.length > 0) {
        targetMem = runningMem[0];
      }
    }

    const completionPromise = targetMem?.completionPromise;
    if (targetMem && targetMem.status === "running" && completionPromise) {
      const activeRun = targetMem;
      if (options?.signal?.aborted) {
        throw new Error("等待已取消（后台蜂群仍在继续运行，如需停止请调用 swarm_cancel）");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const racers: Promise<SwarmDispatchResult>[] = [completionPromise];
        if (options?.signal) {
          racers.push(
            new Promise<never>((_resolve, reject) => {
              onAbort = () =>
                reject(new Error("等待已取消（后台蜂群仍在继续运行，如需停止请调用 swarm_cancel）"));
              options.signal!.addEventListener("abort", onAbort, { once: true });
            }),
          );
        }
        if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
          racers.push(
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`等待超时（蜂群 ${activeRun.runId} 仍在后台运行）`)),
                options.timeoutMs,
              );
              timer.unref?.();
            }),
          );
        }
        return await Promise.race(racers);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort && options?.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      }
    }

    if (targetMem?.completionPromise) {
      return await targetMem.completionPromise;
    }

    const summary = this.getRunSummary(runId, options?.workspaceDir);
    if (!summary) {
      throw new Error(runId ? `未找到蜂群 ${runId}` : "当前工作区暂无蜂群运行记录。");
    }
    const digest =
      summary.digestPath && existsSync(summary.digestPath)
        ? readFileSync(summary.digestPath, "utf8").trimEnd()
        : formatSwarmDigest(summary);
    return {
      runId: summary.runId,
      runDir: summary.runDir,
      status: summary.status,
      wait: true,
      effectiveConcurrency: summary.maxConcurrency,
      digest,
      workers: summary.workers,
      snapshot: summary.snapshot,
    };
  }

  getRunSummary(runId?: string, workspaceDir?: string): SwarmRunSummary | null {
    if (runId) {
      const mem = this.runs.get(runId);
      if (mem) return this.toRunSummary(mem);
      if (workspaceDir) {
        return readPersistedRunSummary(join(workspaceDir, ".cyber", "swarm", runId));
      }
      return null;
    }

    const memRuns = [...this.runs.values()]
      .filter((r) => !workspaceDir || r.workspaceDir === workspaceDir)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (memRuns.length > 0) {
      return this.toRunSummary(memRuns[0]!);
    }
    if (workspaceDir) {
      const dirs = BlackboardStore.listRunDirs(workspaceDir);
      if (dirs.length > 0) return readPersistedRunSummary(dirs[0]!);
    }
    return null;
  }

  listRuns(workspaceDir?: string): SwarmRunSummary[] {
    const byId = new Map<string, SwarmRunSummary>();
    if (workspaceDir) {
      for (const dir of BlackboardStore.listRunDirs(workspaceDir)) {
        const persisted = readPersistedRunSummary(dir);
        if (persisted) byId.set(persisted.runId, persisted);
      }
    }
    for (const run of this.runs.values()) {
      if (!workspaceDir || run.workspaceDir === workspaceDir) {
        byId.set(run.runId, this.toRunSummary(run));
      }
    }
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  postDirective(
    runId: string,
    message: string,
    options?: { targetWorker?: string; priority?: "high" | "normal"; topic?: string },
  ) {
    const run = this.runs.get(runId);
    if (!run) {
      throw new Error(`未找到运行中的蜂群 ${runId}`);
    }
    if (run.status !== "running") {
      throw new Error(`蜂群 ${runId} 已结束 (${run.status})，无法下发新指令`);
    }
    if (options?.targetWorker && !run.workers.has(options.targetWorker)) {
      throw new Error(`蜂群 ${runId} 中不存在 worker "${options.targetWorker}"`);
    }
    return run.blackboard.postDirective({
      author: "coordinator",
      targetWorker: options?.targetWorker,
      topic: options?.topic ?? "directive",
      priority: options?.priority ?? "high",
      message,
    });
  }

  queryBlackboard(
    runId: string,
    filter?: {
      types?: BlackboardEventType[];
      topic?: string;
      key?: string;
      sinceSeq?: number;
      limit?: number;
    },
    workspaceDir?: string,
  ): {
    snapshot: BlackboardSnapshot;
    events: ReturnType<BlackboardStore["query"]>["events"];
  } {
    const run = this.runs.get(runId);
    if (run) {
      return run.blackboard.query(filter);
    }
    if (workspaceDir) {
      const runDir = join(workspaceDir, ".cyber", "swarm", runId);
      const snap = BlackboardStore.loadSnapshot(runDir);
      if (snap) {
        return { snapshot: snap, events: BlackboardStore.loadEvents(runDir, filter) };
      }
    }
    throw new Error(`未找到蜂群 ${runId} 的黑板记录`);
  }

  updateProposalStatus(
    runId: string,
    seq: number,
    status: "pending" | "applied" | "rejected",
    workspaceDir?: string,
  ): BlackboardProposal | null {
    const run = this.runs.get(runId);
    if (run) {
      const updated = run.blackboard.updateProposalStatus(seq, status);
      if (updated) this.syncHud(run);
      return updated;
    }
    if (workspaceDir) {
      const runDir = join(workspaceDir, ".cyber", "swarm", runId);
      return BlackboardStore.updatePersistedProposalStatus(runDir, seq, status);
    }
    return null;
  }

  cancel(runId?: string, workerId?: string): { cancelled: boolean; detail: string } {
    const targetRun = runId
      ? this.runs.get(runId)
      : [...this.runs.values()].find((r) => r.status === "running");

    if (!targetRun) {
      return { cancelled: false, detail: "没有匹配的活动蜂群运行" };
    }

    if (workerId) {
      const ctrl = targetRun.workerControllers.get(workerId);
      if (!ctrl) {
        return { cancelled: false, detail: `未找到 worker ${workerId}` };
      }
      ctrl.abort();
      const state = targetRun.workers.get(workerId);
      if (state && (state.status === "queued" || state.status === "running")) {
        state.status = "cancelled";
        state.stopReason = "cancelled_by_coordinator";
      }
      this.syncHud(targetRun);
      return { cancelled: true, detail: `已取消 worker ${workerId}` };
    }

    targetRun.runController.abort();
    for (const ctrl of targetRun.workerControllers.values()) {
      ctrl.abort();
    }
    targetRun.status = "cancelled";
    this.syncHud(targetRun);
    return { cancelled: true, detail: `已触发蜂群 ${targetRun.runId} 级联取消` };
  }

  cancelAll(): void {
    for (const run of this.runs.values()) {
      if (run.status === "running") {
        this.cancel(run.runId);
      }
    }
    setSwarmHudSnapshot(undefined);
  }
}

export function getSwarmManager(): SwarmManager {
  const g = globalThis as Record<string, unknown>;
  if (!(g[SWARM_MANAGER_KEY] instanceof SwarmManager)) {
    g[SWARM_MANAGER_KEY] = new SwarmManager();
  }
  return g[SWARM_MANAGER_KEY] as SwarmManager;
}
