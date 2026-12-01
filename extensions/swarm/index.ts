import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  CYBER_ACTION_EVENT,
  CYBER_UI_REFRESH_EVENT,
  getActiveCyberMode,
  refuseOutsideCyberMode,
  setSwarmHudSnapshot,
  type CyberActionPayload,
  type CyberModeId,
} from "../../src/shared/mode.ts";
import {
  formatBlackboardQueryResult,
  formatSwarmDigest,
  getSwarmManager,
} from "../../src/shared/swarm/orchestrator.ts";
import { formatSwarmConfigSummary, resolveSwarmConfig } from "../../src/shared/swarm/config.ts";
import { getRolesForMode } from "../../src/shared/swarm/profiles.ts";
import type {
  BlackboardEventType,
  SwarmMode,
  SwarmWorkerRole,
} from "../../src/shared/swarm/types.ts";
import {
  showSwarmModelConfigModal,
  showSwarmMonitor,
} from "../../src/shared/swarm/ui.ts";
import {
  getActiveCyberWorkspace,
  isCyberWorkspaceDir,
  loadCyberWorkspaceFromDir,
  reconstructWorkspaceFromSession,
} from "../../src/shared/workspace.ts";

function isSwarmSupportedMode(mode: CyberModeId | null): mode is SwarmMode {
  return mode === "pentest" || mode === "reverse";
}

function resolveWorkspaceDir(ctx: ExtensionContext): string | null {
  const fromBranch = reconstructWorkspaceFromSession(ctx.sessionManager.getBranch());
  if (fromBranch) return fromBranch.workspaceDir;
  const globalWs = getActiveCyberWorkspace();
  if (globalWs) return globalWs.workspaceDir;
  if (isCyberWorkspaceDir(ctx.cwd)) {
    return loadCyberWorkspaceFromDir(ctx.cwd)?.workspaceDir ?? null;
  }
  return null;
}

function buildSwarmCoordinatorPromptSection(mode: SwarmMode, workspaceDir?: string | null): string {
  const roles = getRolesForMode(mode);
  const roleLines = roles.map((r) => `- \`${r.role}\`（${r.label}）：${r.description}`);
  const { config } = resolveSwarmConfig(workspaceDir);
  const modelLine = `- 模型配置：${formatSwarmConfigSummary(config)}（可在 \`swarm_dispatch\` 用 \`default_model\` 整批覆盖或按 task 的 \`model\` / \`thinking_level\` 单独指定）。`;
  const modeGuidance =
    mode === "pentest"
      ? [
          "- 渗透蜂群会继承当前工作区 `scope.json`、`noise_profile` 与执行环境；`quiet` 档自动限制并发为 1，SSH 环境自动限制共享通道并发并为每个 worker 分配独立远端 `.swarm/<runId>/<workerId>/` 目录。",
          "- 如需隔离职责，为每个 task 指定窄化 `sub_scope`（如单个子域或网段），底层 `bash` 会做硬越界拦截。",
        ]
      : [
          "- 逆向蜂群共享主会话已启动的只读 MCP（Ghidra / IDA / Rizin / jadx / apk / ipa），绝不重复拉起第二份重型 MCP。",
          "- Worker 被禁止直接重命名符号、加注释或修改 IDB/Ghidra；它们会把修改建议写成黑板 `proposal`，由你审核后决定是否应用，也不在蜂群内跑 Frida/GDB 动态执行。",
        ];

  return [
    `【Agent Swarm 蜂群协同能力 (${mode})】`,
    "当任务可以拆分为 2 个以上独立视角、目标分段或并行子系统时，可由你作为 Coordinator 调用 `swarm_dispatch` 派发蜂群 worker：",
    ...roleLines,
    ...modeGuidance,
    modelLine,
    "- 黑板协同：`swarm_dispatch` 返回结构化摘要（Facts / Conflicts / Leads / Proposals）。遇到 Conflicts 或 Proposals 时请亲自核对或裁决；需要后台异步协调时可用 `wait=false` 并配合 `swarm_status` / `swarm_blackboard` / `swarm_directive` / `swarm_cancel`。",
  ].join("\n");
}

/**
 * Swarm Coordinator extension: exposes `swarm_*` Coordinator tools and `/swarm` monitor in active
 * `pentest` and `reverse` Cyber modes without adding overhead to normal Pi sessions.
 */
export default function (pi: ExtensionAPI) {
  const manager = getSwarmManager();

  const emitRefresh = () => {
    pi.events.emit(CYBER_UI_REFRESH_EVENT, {});
  };

  const subscribeRefresh = (cb: () => void) => {
    let active = true;
    pi.events.on(CYBER_UI_REFRESH_EVENT, () => {
      if (active) cb();
    });
    return () => {
      active = false;
    };
  };

  pi.events.on(CYBER_ACTION_EVENT, async (data) => {
    const payload = data as CyberActionPayload;
    if (!payload || payload.action !== "swarm:monitor") return;
    const mode = getActiveCyberMode();
    if (!isSwarmSupportedMode(mode)) {
      payload.ctx.ui.notify("蜂群功能仅在「渗透」或「逆向」模式可用。", "warning");
      return;
    }
    const workspaceDir = resolveWorkspaceDir(payload.ctx);
    await showSwarmMonitor(payload.ctx, workspaceDir, emitRefresh, mode, subscribeRefresh);
  });

  pi.registerCommand("swarm", {
    description: "打开 Cyber Swarm 监控与模型配置（`/swarm models` 直达模型配置）",
    handler: async (args, ctx) => {
      if (refuseOutsideCyberMode(ctx)) return;
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        ctx.ui.notify("蜂群仅在「渗透」和「逆向」模式可用。", "warning");
        return;
      }
      const workspaceDir = resolveWorkspaceDir(ctx);
      if (args.trim().toLowerCase() === "models") {
        await showSwarmModelConfigModal(ctx, workspaceDir, mode);
        return;
      }
      await showSwarmMonitor(ctx, workspaceDir, emitRefresh, mode, subscribeRefresh);
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const mode = getActiveCyberMode();
    if (!isSwarmSupportedMode(mode)) return;
    event.systemPromptOptions.sections["cyber-swarm"] = buildSwarmCoordinatorPromptSection(
      mode,
      resolveWorkspaceDir(ctx),
    );
  });

  pi.on("session_shutdown", async () => {
    manager.cancelAll();
    setSwarmHudSnapshot(undefined);
  });

  pi.registerTool({
    name: "swarm_dispatch",
    defaultActive: false,
    label: "Dispatch Cyber Swarm",
    description:
      "在当前 Cyber 工作区（pentest 或 reverse）派发一组专业分工的 Swarm worker 并行执行任务，通过共享黑板（fact/claim/lead/proposal）实时协同并汇总报告。",
    parameters: Type.Object({
      goal: Type.String({ description: "本次蜂群协同的总目标描述" }),
      tasks: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: "可选自定义 worker ID，默认按角色自动编号" })),
          role: Type.String({
            description:
              "pentest: recon-network | recon-web | surface-analyst | vuln-verifier | evidence-auditor；reverse: triage-scout | layer-analyst | subsystem-analyst | algo-verifier",
          }),
          title: Type.String({ description: "简短子任务标题" }),
          prompt: Type.String({ description: "给该 worker 的清晰任务说明与完成标准" }),
          sub_scope: Type.Optional(
            Type.Array(Type.String(), {
              description: "pentest 可选：限定该 worker 的子范围主机/URL/CIDR（须在 scope.json 内）",
            }),
          ),
          target_name: Type.Optional(Type.String({ description: "reverse 可选：重点分析的已登记样本名" })),
          focus_area: Type.Optional(
            Type.String({ description: "reverse 可选：指定负责的函数地址、类或子系统" }),
          ),
          subscribed_topics: Type.Optional(
            Type.Array(Type.String(), { description: "黑板增量订阅主题列表，如 ['network','web']" }),
          ),
          max_turns: Type.Optional(Type.Number({ description: "该 worker 最大回合数（1-40，默认 14）" })),
          timeout_sec: Type.Optional(Type.Number({ description: "超时秒数（默认 180）" })),
          model: Type.Optional(Type.String({ description: "可选覆盖模型（如 provider/id 或 id）" })),
          thinking_level: Type.Optional(
            Type.Union([
              Type.Literal("off"),
              Type.Literal("minimal"),
              Type.Literal("low"),
              Type.Literal("medium"),
              Type.Literal("high"),
              Type.Literal("xhigh"),
            ]),
          ),
        }),
        { minItems: 1, maxItems: 12 },
      ),
      max_concurrency: Type.Optional(
        Type.Number({ description: "同时运行的 worker 上限（1-5，默认 3；pentest quiet 档自动为 1）" }),
      ),
      default_model: Type.Optional(
        Type.String({
          description: "整批 worker 默认使用的模型（provider/id 或 id，优先级低于单个 task.model，高于全局/工作区 swarm.json）",
        }),
      ),
      default_thinking_level: Type.Optional(
        Type.Union(
          [
            Type.Literal("off"),
            Type.Literal("minimal"),
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
            Type.Literal("xhigh"),
          ],
          { description: "整批 worker 默认思考深度（默认按配置或 low）" },
        ),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description: "是否等待所有 worker 完成再返回完整汇总（默认 true；false 时立即返回 runId 供异步轮询）",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        throw new Error("swarm_dispatch 仅在「渗透」或「逆向」工作模式下可用。");
      }
      const workspaceDir = resolveWorkspaceDir(ctx);
      if (!workspaceDir) {
        throw new Error("当前未绑定 Cyber 工作区，请先使用 cyber_enter 或 /cyber 绑定工作区。");
      }

      const result = await manager.dispatch(
        {
          mode,
          workspaceDir,
          goal: params.goal,
          defaultModel: params.default_model,
          defaultThinkingLevel: params.default_thinking_level,
          maxConcurrency: params.max_concurrency,
          wait: params.wait,
          tasks: params.tasks.map((t) => ({
            id: t.id,
            role: t.role as SwarmWorkerRole,
            title: t.title,
            prompt: t.prompt,
            subScope: t.sub_scope,
            targetName: t.target_name,
            focusArea: t.focus_area,
            subscribedTopics: t.subscribed_topics,
            maxTurns: t.max_turns,
            timeoutMs: t.timeout_sec !== undefined ? t.timeout_sec * 1000 : undefined,
            model: t.model,
            thinkingLevel: t.thinking_level,
          })),
        },
        {
          cwd: ctx.cwd,
          model: ctx.model,
          modelRegistry: ctx.modelRegistry,
          tools: ctx.tools,
          executeTool: ctx.executeTool,
        },
        {
          signal,
          onEventRefresh: emitRefresh,
          onUpdate: (text) => {
            onUpdate?.({
              content: [{ type: "text", text }],
              details: { streaming: true },
            });
          },
        },
      );

      emitRefresh();
      return {
        content: [{ type: "text", text: result.digest }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "swarm_status",
    defaultActive: false,
    label: "Check Swarm Status",
    description: "查看当前或指定蜂群 runId 的 worker 运行进度、回合数、当前工具及黑板统计。",
    parameters: Type.Object({
      run_id: Type.Optional(Type.String({ description: "不传则返回当前工作区最近一次运行" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        throw new Error("swarm_status 仅在渗透或逆向模式下可用。");
      }
      const workspaceDir = resolveWorkspaceDir(ctx);
      const summary = manager.getRunSummary(params.run_id, workspaceDir ?? undefined);
      if (!summary) {
        return {
          content: [{ type: "text", text: "当前工作区暂无蜂群运行记录。" }],
          details: { found: false },
        };
      }
      const lines = [
        `Run: ${summary.runId} [${summary.mode}/${summary.status}] (concurrency=${summary.maxConcurrency})`,
        `Goal: ${summary.goal}`,
        `Blackboard: facts=${summary.snapshot.facts.length}, conflicts=${summary.snapshot.conflicts.length}, leads=${summary.snapshot.leads.length}, proposals=${summary.snapshot.proposals.length}, activeClaims=${summary.snapshot.activeClaims.length}`,
        "Workers:",
        ...summary.workers.map(
          (w) =>
            `- ${w.workerId} [${w.role}${w.resolvedModel ? ` | model=${w.resolvedModel}/${w.thinkingLevel ?? "low"}` : ""}] ${w.status} turns=${w.turns} tools=${w.toolCalls}${w.currentTool ? ` running=${w.currentTool}` : ""}${w.modelWarning ? ` warn="${w.modelWarning}"` : ""}${w.error ? ` err=${w.error}` : ""}`,
        ),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: summary,
      };
    },
  });

  pi.registerTool({
    name: "swarm_blackboard",
    defaultActive: false,
    label: "Inspect Swarm Blackboard",
    description: "读取蜂群黑板的完整快照、冲突、线索、写提案或按 topic/type/since_seq 过滤事件。",
    parameters: Type.Object({
      run_id: Type.Optional(Type.String({ description: "不传则取最近一次运行" })),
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
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        throw new Error("swarm_blackboard 仅在渗透或逆向模式下可用。");
      }
      const workspaceDir = resolveWorkspaceDir(ctx);
      const summary = manager.getRunSummary(params.run_id, workspaceDir ?? undefined);
      if (!summary) {
        throw new Error("未找到任何蜂群运行记录。");
      }
      const res = manager.queryBlackboard(
        summary.runId,
        {
          types: params.types as BlackboardEventType[] | undefined,
          topic: params.topic,
          key: params.key,
          sinceSeq: params.since_seq,
          limit: params.limit,
        },
        workspaceDir ?? undefined,
      );
      const hasFilter = Boolean(
        (params.types && params.types.length > 0) ||
          params.topic?.trim() ||
          params.key?.trim() ||
          params.since_seq !== undefined ||
          params.limit !== undefined,
      );
      return {
        content: [
          {
            type: "text",
            text: hasFilter
              ? formatBlackboardQueryResult(summary.runId, res.events, res.snapshot)
              : formatSwarmDigest({ ...summary, snapshot: res.snapshot }),
          },
        ],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: "swarm_directive",
    defaultActive: false,
    label: "Send Swarm Directive",
    description: "向正在运行的蜂群黑板下发 Coordinator 指导指令（广播或定向 worker），会在 worker 下次工具返回时自动注入。",
    parameters: Type.Object({
      run_id: Type.String({ description: "运行中的蜂群 runId" }),
      message: Type.String({ description: "指导指令内容" }),
      target_worker: Type.Optional(Type.String({ description: "可选目标 workerId，不传则全员广播" })),
      priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("normal")])),
      topic: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params) {
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        throw new Error("swarm_directive 仅在渗透或逆向模式下可用。");
      }
      const res = manager.postDirective(params.run_id, params.message, {
        targetWorker: params.target_worker,
        priority: params.priority,
        topic: params.topic,
      });
      emitRefresh();
      return {
        content: [
          {
            type: "text",
            text: `已下发 Directive #${res.directive.seq} (${params.target_worker ?? "broadcast"}): ${params.message}`,
          },
        ],
        details: res,
      };
    },
  });

  pi.registerTool({
    name: "swarm_cancel",
    defaultActive: false,
    label: "Cancel Swarm Run or Worker",
    description: "中止运行中的蜂群（整批级联取消或仅取消单个 worker_id），并释放其黑板锁。",
    parameters: Type.Object({
      run_id: Type.Optional(Type.String({ description: "目标 runId，不传则取消当前活动蜂群" })),
      worker_id: Type.Optional(Type.String({ description: "可选仅取消指定 workerId" })),
    }),
    async execute(_toolCallId, params) {
      const mode = getActiveCyberMode();
      if (!isSwarmSupportedMode(mode)) {
        throw new Error("swarm_cancel 仅在渗透或逆向模式下可用。");
      }
      const res = manager.cancel(params.run_id, params.worker_id);
      emitRefresh();
      return {
        content: [{ type: "text", text: res.detail }],
        details: res,
      };
    },
  });
}
