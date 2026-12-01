import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { BlackboardStore, createBlackboardTools } from "./blackboard.ts";
import type { AsyncSemaphore } from "./semaphore.ts";
import type {
  SwarmMode,
  SwarmModelSource,
  SwarmParentContext,
  SwarmTaskSpec,
  SwarmWorkerExecutor,
  SwarmWorkerState,
} from "./types.ts";

export interface RunSwarmWorkerInput {
  runId: string;
  mode: SwarmMode;
  workspaceDir: string;
  workerId: string;
  task: SwarmTaskSpec;
  modelSource?: SwarmModelSource;
  blackboard: BlackboardStore;
  systemPrompt: string;
  tools: ToolDefinition[];
  hooksExtension: ExtensionFactory;
  parentCtx: SwarmParentContext;
  signal: AbortSignal;
  sshSemaphore?: AsyncSemaphore;
  mcpSemaphores?: Map<string, AsyncSemaphore>;
  onProgress: (state: SwarmWorkerState) => void;
  executor?: SwarmWorkerExecutor;
}

const DEFAULT_MAX_TURNS = 14;
const DEFAULT_TIMEOUT_MS = 180_000;

function formatModelLabel(model: Model<any>): string {
  return `${model.provider}/${model.id}`;
}

function findMatchingModel(models: readonly Model<any>[], needle: string): Model<any> | undefined {
  const exact = models.find(
    (m) => `${m.provider}/${m.id}`.toLowerCase() === needle || m.id.toLowerCase() === needle,
  );
  if (exact) return exact;
  return models.find(
    (m) => `${m.provider}/${m.id}`.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle),
  );
}

/**
 * Resolves a requested model string against available (authenticated) models first, then all
 * registered models, emitting explicit fallback warnings instead of failing silently.
 */
export function resolveWorkerModelDetailed(
  requestedModel: string | undefined,
  parentCtx: SwarmParentContext,
): { model?: Model<any>; resolvedLabel: string; fallbackWarning?: string } {
  const sessionLabel = parentCtx.model ? formatModelLabel(parentCtx.model) : "(default)";
  const trimmed = requestedModel?.trim();
  if (!trimmed) {
    return { model: parentCtx.model, resolvedLabel: sessionLabel };
  }

  const needle = trimmed.toLowerCase();
  const available = parentCtx.modelRegistry?.getAvailable?.() ?? [];
  if (available.length > 0) {
    const availMatch = findMatchingModel(available, needle);
    if (availMatch) {
      return { model: availMatch, resolvedLabel: formatModelLabel(availMatch) };
    }
  }

  const all = parentCtx.modelRegistry?.getAll?.() ?? [];
  if (all.length > 0) {
    const anyMatch = findMatchingModel(all, needle);
    if (anyMatch) {
      const label = formatModelLabel(anyMatch);
      return {
        model: anyMatch,
        resolvedLabel: label,
        ...(available.length > 0
          ? {
              fallbackWarning: `模型 "${label}" 当前未在已认证可用列表中，运行时可能因缺少凭据失败`,
            }
          : {}),
      };
    }
  }

  return {
    model: parentCtx.model,
    resolvedLabel: sessionLabel,
    fallbackWarning: `未找到指定模型 "${trimmed}"，已回退至主会话模型 ${sessionLabel}`,
  };
}

function buildWorkerInitialPrompt(task: SwarmTaskSpec): string {
  const lines = [
    `[SWARM TASK] ${task.title}`,
    `角色: ${task.role}`,
  ];
  if (task.subScope && task.subScope.length > 0) {
    lines.push(`分配子范围 (sub_scope): ${task.subScope.join(", ")}`);
  }
  if (task.targetName) {
    lines.push(`重点样本: ${task.targetName}`);
  }
  if (task.focusArea) {
    lines.push(`负责范围/焦点: ${task.focusArea}`);
  }
  lines.push(
    "",
    task.prompt,
    "",
    "结束前务必将关键结论写入 `board_post`（fact/lead/proposal），并输出简明中文总结。",
  );
  return lines.join("\n");
}

/**
 * Executes a single Swarm worker in an isolated Pi AgentSession (no pi-cyber extensions loaded),
 * persisting transcript & structured result.json and guaranteeing Blackboard claim release on exit.
 */
export async function runSwarmWorker(input: RunSwarmWorkerInput): Promise<SwarmWorkerState> {
  const {
    runId,
    mode,
    workspaceDir,
    workerId,
    task,
    modelSource,
    blackboard,
    systemPrompt,
    tools,
    hooksExtension,
    parentCtx,
    signal,
    sshSemaphore,
    mcpSemaphores,
    onProgress,
    executor,
  } = input;

  const workerDir = join(workspaceDir, ".cyber", "swarm", runId, "workers", workerId);
  const rawDir = join(workerDir, "raw");
  const resultPath = join(workerDir, "result.json");
  mkdirSync(rawDir, { recursive: true });

  const modelResolution = resolveWorkerModelDetailed(task.model, parentCtx);
  const effectiveThinking = task.thinkingLevel ?? "low";

  const state: SwarmWorkerState = {
    workerId,
    role: task.role,
    title: task.title,
    status: "running",
    ...(task.model ? { requestedModel: task.model } : {}),
    resolvedModel: modelResolution.resolvedLabel,
    ...(modelSource ? { modelSource } : {}),
    thinkingLevel: effectiveThinking,
    ...(modelResolution.fallbackWarning ? { modelWarning: modelResolution.fallbackWarning } : {}),
    startedAt: new Date().toISOString(),
    turns: 0,
    toolCalls: 0,
    artifactDir: workerDir,
    resultPath,
  };
  onProgress({ ...state });

  const blackboardTools = createBlackboardTools(blackboard, { workerId, role: task.role });
  const timeoutMs = Math.max(5_000, task.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxTurns = Math.max(1, Math.min(40, task.maxTurns ?? DEFAULT_MAX_TURNS));

  const timeoutController = new AbortController();
  const combinedController = new AbortController();
  let timedOut = false;

  const forwardAbort = () => {
    if (!combinedController.signal.aborted) {
      combinedController.abort();
    }
  };

  if (signal.aborted) {
    forwardAbort();
  } else {
    signal.addEventListener("abort", forwardAbort, { once: true });
  }
  timeoutController.signal.addEventListener("abort", forwardAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  let sessionDispose: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;

  try {
    if (combinedController.signal.aborted) {
      state.status = timedOut ? "timeout" : "cancelled";
      state.finishedAt = new Date().toISOString();
      state.stopReason = timedOut ? "timeout" : "aborted";
      return state;
    }

    if (executor) {
      const outcome = await executor({
        runId,
        mode,
        workspaceDir,
        workerId,
        workerDir,
        task,
        systemPrompt,
        tools,
        blackboardTools,
        signal: combinedController.signal,
        resolvedModel: modelResolution.resolvedLabel,
        thinkingLevel: effectiveThinking,
        ...(modelResolution.fallbackWarning ? { modelWarning: modelResolution.fallbackWarning } : {}),
        sshSemaphore,
        mcpSemaphores,
        reportProgress: (patch) => {
          Object.assign(state, patch);
          onProgress({ ...state });
        },
      });
      if (combinedController.signal.aborted) {
        state.status = timedOut ? "timeout" : "cancelled";
        state.stopReason = timedOut ? "timeout" : "aborted";
      } else {
        state.status = "completed";
        state.summary = outcome.summary;
        state.turns = outcome.turns ?? Math.max(1, state.turns);
        state.toolCalls = outcome.toolCalls ?? state.toolCalls;
        state.stopReason = outcome.stopReason ?? "completed";
      }
      state.finishedAt = new Date().toISOString();
      return state;
    }

    const agentDir = getAgentDir();
    const settingsManager = SettingsManager.create(workspaceDir, agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd: workspaceDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt,
      extensionFactories: [hooksExtension],
    });
    await resourceLoader.reload();

    const allCustomTools = [...tools, ...blackboardTools];
    const sessionManager = SessionManager.create(workspaceDir, workerDir);

    const { session } = await createAgentSession({
      cwd: workspaceDir,
      agentDir,
      model: modelResolution.model,
      thinkingLevel: effectiveThinking,
      noTools: "builtin",
      customTools: allCustomTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    sessionDispose = () => session.dispose();

    session.setActiveToolsByName(allCustomTools.map((t) => t.name));

    let turnCapReached = false;
    const onCombinedAbort = () => {
      void session.abort();
    };
    combinedController.signal.addEventListener("abort", onCombinedAbort, { once: true });

    unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_end") {
        state.turns += 1;
        state.currentTool = undefined;
        onProgress({ ...state });
        if (state.turns >= maxTurns && !turnCapReached) {
          turnCapReached = true;
          void session.abort();
        }
      } else if (event.type === "tool_execution_start") {
        state.toolCalls += 1;
        state.currentTool = event.toolName;
        onProgress({ ...state });
      } else if (event.type === "tool_execution_end") {
        state.currentTool = undefined;
        onProgress({ ...state });
      }
    });

    await session.prompt(buildWorkerInitialPrompt(task), { expandPromptTemplates: false });
    await session.waitForIdle();

    const lastText = session.getLastAssistantText()?.trim() ?? "";
    if (signal.aborted && !timedOut && !turnCapReached) {
      state.status = "cancelled";
      state.stopReason = "cancelled";
      state.summary = lastText || "(已取消)";
    } else if (timedOut) {
      state.status = "timeout";
      state.stopReason = "timeout";
      state.summary = lastText || `(运行超过 ${Math.round(timeoutMs / 1000)}s 已中止)`;
    } else {
      state.status = "completed";
      state.stopReason = turnCapReached ? "max_turns" : "completed";
      state.summary = lastText || "(worker 未产出文本总结，请查看黑板与 artifacts)";
    }
    state.currentTool = undefined;
    state.finishedAt = new Date().toISOString();
    return state;
  } catch (err) {
    state.currentTool = undefined;
    state.finishedAt = new Date().toISOString();
    if (signal.aborted) {
      state.status = "cancelled";
      state.stopReason = "cancelled";
    } else if (timedOut) {
      state.status = "timeout";
      state.stopReason = "timeout";
    } else {
      state.status = "failed";
      state.stopReason = "error";
      state.error = err instanceof Error ? err.message : String(err);
    }
    return state;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forwardAbort);
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    try {
      sessionDispose?.();
    } catch {
      /* ignore */
    }
    blackboard.releaseAllForWorker(workerId, `worker_${state.status}`);
    try {
      writeFileSync(resultPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    } catch {
      /* ignore write error on teardown */
    }
    onProgress({ ...state });
  }
}
