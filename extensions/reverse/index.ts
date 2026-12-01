import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  showCyberConfirm,
  showCyberForm,
  showCyberTextViewer,
  showSearchSelect,
} from "../../src/shared/cyber-selector.ts";
import { enterModeWithTarget } from "../../src/shared/engage.ts";
import { classifyReverseSample } from "../../src/shared/intent.ts";
import { checkCyberTools, formatMcpCheckReport } from "../../src/shared/mcp-check.ts";
import { resolveToolPaths, writeUserToolPaths } from "../../src/shared/tool-paths.ts";
import {
  CYBER_ACTION_EVENT,
  CYBER_MODE_EVENT,
  CYBER_MODES,
  CYBER_UI_REFRESH_EVENT,
  CYBER_WORKSPACE_EVENT,
  refuseOutsideCyberMode,
  registerModeModule,
  requireCyberMode,
  setReverseMcpSnapshot,
  setReverseMcpStatusSummary,
  type CyberActionPayload,
} from "../../src/shared/mode.ts";
import {
  CyberToolManager,
  executeToolLifecycleAction,
  formatToolsStatusIndicator,
  handleToolsSlashCommand,
  type CyberToolRuntimeContext,
} from "../../src/shared/tools.ts";
import {
  addTargetToWorkspace,
  getActiveCyberWorkspace,
  isCyberWorkspaceDir,
  loadCyberWorkspaceFromDir,
  readManifest,
  reconstructWorkspaceFromSession,
  type CyberWorkspaceState,
} from "../../src/shared/workspace.ts";

const TOOLS_STATUS_KEY = "pi-cyber-reverse-tools";
const TOOLS_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "tools.json");

/**
 * Reverse engineering working-mode extension (shared Cyber workspace).
 */
export default function (pi: ExtensionAPI) {
  let activeWorkspace: CyberWorkspaceState | null = null;
  let lastCtx: ExtensionContext | null = null;
  let preferredTargetName: string | undefined;
  let ghidraNotReady = false;
  let ghidraAutoResumeSent = false;
  let ghidraWaitInProgress = false;
  const toolManager = new CyberToolManager(pi, TOOLS_CONFIG_PATH, {
    label: "逆向",
    toolCommandName: "reverse_tool",
    configHint: "extensions/reverse/tools.json",
  });

  const updateToolsStatusUI = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    const statuses = toolManager.getStatusList();
    const text = formatToolsStatusIndicator(statuses, ctx.ui?.theme);
    ctx.ui.setStatus(TOOLS_STATUS_KEY, text);
    setReverseMcpStatusSummary(text);
    setReverseMcpSnapshot({
      running: statuses.filter((s) => s.status === "running").map((s) => s.name),
      starting: statuses.filter((s) => s.status === "starting").map((s) => s.name),
      error: statuses.filter((s) => s.status === "error").map((s) => s.name),
      total: statuses.length,
      items: statuses.map((s) => ({ name: s.name, status: s.status })),
    });
    pi.events.emit(CYBER_UI_REFRESH_EVENT, {});
  };

  const clearToolsStatusUI = (ctx?: ExtensionContext | null) => {
    ctx?.ui.setStatus(TOOLS_STATUS_KEY, undefined);
    setReverseMcpStatusSummary(undefined);
    setReverseMcpSnapshot(undefined);
    pi.events.emit(CYBER_UI_REFRESH_EVENT, {});
  };

  const syncWorkspace = (ctx: ExtensionContext) => {
    lastCtx = ctx;
    const prevWs = activeWorkspace?.workspaceDir;
    activeWorkspace =
      reconstructWorkspaceFromSession(ctx.sessionManager.getBranch()) ??
      getActiveCyberWorkspace();
    if (!activeWorkspace && isCyberWorkspaceDir(ctx.cwd)) {
      activeWorkspace = loadCyberWorkspaceFromDir(ctx.cwd);
    }
    if (activeWorkspace?.workspaceDir !== prevWs) {
      const manifest = activeWorkspace ? readManifest(activeWorkspace.workspaceDir) : null;
      if (preferredTargetName && !manifest?.targets.some((t) => t.name === preferredTargetName)) {
        preferredTargetName = undefined;
      }
    }
  };

  /** Picks the named target, preferred active target, or the most recently registered one. */
  const buildToolRuntimeContext = (
    ctx: ExtensionContext,
    targetName?: string,
  ): CyberToolRuntimeContext => {
    const ws = activeWorkspace ?? getActiveCyberWorkspace();
    const manifest = ws ? readManifest(ws.workspaceDir) : null;
    const effectiveName = targetName ?? preferredTargetName;
    let primary = manifest?.targets[manifest.targets.length - 1] ?? manifest?.targets[0];
    if (targetName) {
      primary = manifest?.targets.find((t) => t.name === targetName);
      if (!primary) {
        const known = manifest?.targets.map((t) => t.name).join("、") || "（还没有登记目标）";
        throw new Error(`没有名为 "${targetName}" 的目标。已登记: ${known}`);
      }
    } else if (effectiveName && manifest) {
      const matched = manifest.targets.find((t) => t.name === effectiveName);
      if (matched) primary = matched;
    }
    return {
      cwd: ctx.cwd,
      workspaceDir: ws?.workspaceDir ?? ctx.cwd,
      sessionId: ctx.sessionManager.getSessionId(),
      targetPath: primary?.path,
      targetName: primary?.name,
    };
  };

  const requireWorkspace = (): CyberWorkspaceState => {
    if (!activeWorkspace) {
      activeWorkspace = getActiveCyberWorkspace();
    }
    if (!activeWorkspace) {
      throw new Error("尚未绑定 Cyber 工作区。请先使用 `/cyber <任务名>`、`/reverse <目标路径>` 或 `cyber_enter`。");
    }
    return activeWorkspace;
  };

  const openReverseMcpMenu = async (ctx: ExtensionContext): Promise<void> => {
    syncWorkspace(ctx);
    const items = toolManager.getStatusList();
    const manifest = activeWorkspace ? readManifest(activeWorkspace.workspaceDir) : null;
    const targets = manifest?.targets ?? [];
    const currentCtx = buildToolRuntimeContext(ctx);
    const pickTargetAction = "__pick_target__";
    const checkAction = "__check_all__";
    const editPathsAction = "__edit_paths__";

    const selectItems = [
      ...(targets.length > 0
        ? [
            {
              value: pickTargetAction,
              label: "🎯 切换分析目标样本",
              description: `当前: ${currentCtx.targetName ?? "无"} (共 ${targets.length} 个已登记样本)`,
            },
          ]
        : []),
      ...items.map((item) => {
        const icon =
          item.status === "running"
            ? "●"
            : item.status === "starting"
              ? "◐"
              : item.status === "error"
                ? "✗"
                : "○";
        const actionHint =
          item.status === "running" || item.status === "starting" ? "点击停止" : "点击启动";
        const liveCount =
          item.status === "running" ? toolManager.liveToolNames(item.name).length : 0;
        const statusExtra =
          item.status === "running"
            ? ` · ${liveCount} tools`
            : item.status === "error" && item.lastError
              ? ` · ${item.lastError.slice(0, 48)}`
              : "";
        return {
          value: item.name,
          label: `${icon} ${item.name}`,
          description: `${item.status}${statusExtra} (${actionHint}) · ${item.description}`,
        };
      }),
      {
        value: checkAction,
        label: "+ 真实检查全部 MCP (check)",
        description: "逐一拉起并执行 JSON-RPC 握手诊断",
      },
      {
        value: editPathsAction,
        label: "⚙ 配置工具路径 (tool-paths.json)",
        description: "编辑 uv / javaHome / Ghidra / Rizin / jadx 路径",
      },
    ];

    const picked = await showSearchSelect(ctx, {
      title: "Reverse MCP Manager",
      subtitle: currentCtx.targetName
        ? `当前样本: ${currentCtx.targetName} · 选择工具切换启停`
        : "选择工具切换启停，或运行真实环境检查",
      items: selectItems,
      fallbackLabels: selectItems.map((i) => `${i.value} — ${i.label} — ${i.description}`),
      listLayout: { minPrimaryColumnWidth: 22, maxPrimaryColumnWidth: 34 },
    });

    if (!picked) return;

    if (picked === pickTargetAction) {
      const chosenTarget = await showSearchSelect(ctx, {
        title: "选择当前分析样本 (Active Target)",
        subtitle: `工作区 targets/ 共 ${targets.length} 个目标`,
        preselect: currentCtx.targetName,
        items: targets.map((t) => ({
          value: t.name,
          label: t.name === currentCtx.targetName ? `✓ ${t.name}` : `  ${t.name}`,
          description: `${t.kind} · ${t.path}`,
        })),
        fallbackLabels: targets.map((t) => `${t.name} — ${t.path}`),
      });
      if (!chosenTarget) return;
      preferredTargetName = chosenTarget;
      const targetDepTools = ["ghidra", "ida-pro", "rizin"];
      const activeTargetDeps = toolManager
        .getStatusList()
        .filter((s) => targetDepTools.includes(s.name) && (s.status === "running" || s.status === "starting"));
      if (activeTargetDeps.length > 0 && chosenTarget !== currentCtx.targetName) {
        const ok = await showCyberConfirm(
          ctx,
          "切换目标重启 MCP",
          `已将当前样本切换为 ${chosenTarget}。\n是否重启正在运行的 ${activeTargetDeps.map((t) => t.name).join(", ")} 以加载新样本？`,
        );
        if (ok) {
          const nextRuntime = buildToolRuntimeContext(ctx, chosenTarget);
          for (const t of activeTargetDeps) {
            toolManager.start(t.name, nextRuntime, { force: true });
          }
        }
      }
      updateToolsStatusUI(ctx);
      ctx.ui.notify(`当前逆向分析目标: ${chosenTarget}`, "info");
      return;
    }

    if (picked === editPathsAction) {
      const currentPaths = resolveToolPaths();
      const pathKeys = [
        { id: "uv", label: "uv" },
        { id: "uvx", label: "uvx" },
        { id: "javaHome", label: "javaHome" },
        { id: "ghidraInstallDir", label: "ghidraInstallDir" },
        { id: "ghidraMcpJar", label: "ghidraMcpJar" },
        { id: "rizinBin", label: "rizinBin" },
        { id: "rizinMcp", label: "rizinMcp" },
        { id: "jadxJar", label: "jadxJar" },
      ];
      const res = await showCyberForm(ctx, {
        title: "配置逆向工具路径 (tool-paths.json)",
        subtitle: "留空则保留自动探测结果",
        submitLabel: "保存路径",
        fields: pathKeys.map((k) => ({
          id: k.id,
          kind: "text" as const,
          label: k.label,
          initialValue: currentPaths[k.id] ?? "",
          placeholder: `(自动探测)`,
        })),
      });
      if (res.action !== "submit") return;
      const savedPath = writeUserToolPaths(res.values);
      ctx.ui.notify(`已保存逆向工具路径 -> ${savedPath}`, "info");
      return;
    }

    if (picked === checkAction || picked.includes("检查全部")) {
      ctx.ui.notify("正在逐一拉起逆向 MCP 并执行 JSON-RPC 握手诊断…", "info");
      const report = await checkCyberTools({
        configPath: toolManager.getConfigPath(),
        targetPath: currentCtx.targetPath,
      });
      updateToolsStatusUI(ctx);
      const reportText = formatMcpCheckReport(report.results, {
        toolPathsFile: report.toolPathsFile,
      });
      await showCyberTextViewer(ctx, {
        title: "Reverse MCP 环境检查报告",
        subtitle: `tool-paths.json: ${report.toolPathsFile}`,
        content: reportText,
      });
      return;
    }

    const current = items.find((i) => i.name === picked);
    if (!current) return;
    if (current.status === "running" || current.status === "starting") {
      toolManager.stop(current.name);
      updateToolsStatusUI(ctx);
      ctx.ui.notify(`已停止逆向 MCP: ${current.name}`, "info");
    } else {
      const info = toolManager.start(current.name, currentCtx);
      updateToolsStatusUI(ctx);
      ctx.ui.notify(`正在启动逆向 MCP: ${info.name} (status=${info.status})`, "info");
    }
  };

  pi.events.on(CYBER_ACTION_EVENT, (data) => {
    const payload = data as CyberActionPayload;
    if (payload.action === "reverse:mcp-menu") {
      void openReverseMcpMenu(payload.ctx).catch((err) => {
        payload.ctx.ui.notify(
          `打开 MCP 管理器失败: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      });
    } else if (payload.action === "reverse:mcp-check") {
      syncWorkspace(payload.ctx);
      void handleToolsSlashCommand(
        toolManager,
        payload.name ? `check ${payload.name}` : "check",
        buildToolRuntimeContext(payload.ctx),
        {
          commandName: "reverse-tools",
          label: "逆向",
          notify: (message, type) => payload.ctx.ui.notify(message, type),
          onAfter: () => updateToolsStatusUI(payload.ctx),
        },
      );
    } else if (payload.action === "reverse:auto-start") {
      syncWorkspace(payload.ctx);
      const cls = classifyReverseSample(payload.targetPath);
      const recommended = cls.recommendedMcp;
      if (!recommended) return;
      const existing = toolManager.getStatusList(recommended)[0];
      if (existing && (existing.status === "running" || existing.status === "starting")) return;
      try {
        const info = toolManager.start(
          recommended,
          buildToolRuntimeContext(payload.ctx, payload.targetName),
        );
        updateToolsStatusUI(payload.ctx);
        payload.ctx.ui.notify(
          `已为 ${cls.kind ?? "样本"} 自动预启动推荐 MCP: ${info.name} (status=${info.status})`,
          "info",
        );
      } catch (err) {
        payload.ctx.ui.notify(
          `自动预启动 ${recommended} 失败: ${err instanceof Error ? err.message : String(err)}`,
          "warning",
        );
      }
    }
  });

  pi.events.on(CYBER_WORKSPACE_EVENT, (data) => {
    activeWorkspace = data as CyberWorkspaceState | null;
  });

  pi.events.on(CYBER_MODE_EVENT, (data) => {
    const nextMode =
      data && typeof data === "object" && "mode" in data
        ? (data as { mode: string | null }).mode
        : (data as string | null);
    if (nextMode !== "reverse") {
      toolManager.stopAll();
      ghidraNotReady = false;
      ghidraAutoResumeSent = false;
      clearToolsStatusUI(lastCtx);
    } else if (lastCtx) {
      updateToolsStatusUI(lastCtx);
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    ghidraNotReady = false;
    ghidraAutoResumeSent = false;
    syncWorkspace(ctx);
    if (activeWorkspace) {
      const manifest = readManifest(activeWorkspace.workspaceDir);
      if (manifest?.activeMode === "reverse") {
        toolManager.autoLoad(buildToolRuntimeContext(ctx));
        updateToolsStatusUI(ctx);
      }
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    syncWorkspace(ctx);
  });

  pi.on("mcp_servers_change", async (_event, ctx) => {
    lastCtx = ctx;
    // Registration is not connection — wait for Pi to finish connect/fail, then sync lights.
    toolManager.scheduleReconcile(() => {
      if (lastCtx) updateToolsStatusUI(lastCtx);
    });
    updateToolsStatusUI(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    toolManager.stopAll();
    ghidraNotReady = false;
    ghidraAutoResumeSent = false;
    clearToolsStatusUI(ctx);
    lastCtx = null;
  });

  registerModeModule(
    pi,
    CYBER_MODES.reverse,
    (api, modeCtx) => {
      api.registerTool({
        name: "reverse_add_target",
        defaultActive: false,
        label: "Add Reverse Target",
        description:
          "将待逆向的二进制文件或目录包复制到当前 Cyber 工作区的 targets/ 并登记，供逆向工具使用。",
        parameters: Type.Object({
          target_path: Type.String({
            description: "待逆向的二进制文件或目录包路径（支持绝对路径、相对路径或 ~/ 路径）",
          }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          requireCyberMode("reverse");
          const workspace = requireWorkspace();
          const summary = await addTargetToWorkspace(workspace, params.target_path);
          toolManager.autoLoad(buildToolRuntimeContext(ctx));
          updateToolsStatusUI(ctx);
          return {
            content: [
              {
                type: "text",
                text: [
                  `已登记逆向目标:`,
                  `- 名称: ${summary.name}`,
                  `- 工作区副本: ${summary.path}`,
                  `- 原始路径: ${summary.sourcePath}`,
                  `- 类型: ${summary.kind}`,
                ].join("\n"),
              },
            ],
            details: summary,
          };
        },
      });

      api.registerTool({
        name: "reverse_tool",
        defaultActive: false,
        label: "Reverse Tool Lifecycle",
        description:
          "归一化管理并检查插件配置的逆向工具（如 Ghidra、IDA Pro、Rizin 等）：status / check / start / stop / reload。check 会真实拉起 MCP 并完成 JSON-RPC 握手以排查环境问题；start 会等到 MCP 工具出现或失败才返回。",
        parameters: Type.Object({
          action: Type.Union(
            [
              Type.Literal("status"),
              Type.Literal("check"),
              Type.Literal("start"),
              Type.Literal("stop"),
              Type.Literal("reload"),
            ],
            { description: "操作类型：status | check | start | stop | reload" },
          ),
          name: Type.Optional(
            Type.String({
              description: "工具名称（start / stop 时必填；status / check / reload 时可选）",
            }),
          ),
          target: Type.Optional(
            Type.String({
              description:
                "start / check / reload 时要分析的已登记目标名（targets/ 下的文件名）。省略则用最近登记的目标（check 时会自动用最小测试样本）。切换目标会重启该工具。",
            }),
          ),
          timeout_sec: Type.Optional(
            Type.Number({
              description: "action=check 时单个工具的检查超时秒数（默认取配置与 90s 的较小值）",
              minimum: 5,
              maximum: 600,
            }),
          ),
        }),
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
          requireCyberMode("reverse");
          const runtimeCtx = buildToolRuntimeContext(ctx, params.target);
          const result = await executeToolLifecycleAction(
            toolManager,
            params.action,
            params.name,
            runtimeCtx,
            {
              signal,
              timeoutSec: params.timeout_sec,
              onUpdate: (message) => {
                onUpdate?.({
                  content: [{ type: "text", text: message }],
                  details: { name: params.name },
                });
              },
              onStop: (toolName) => {
                if (toolName === "ghidra") {
                  ghidraNotReady = false;
                  ghidraAutoResumeSent = false;
                }
              },
            },
          );
          let outputText = result.text;
          if (params.action === "start" && params.name && result.tools[0]?.status !== "running") {
            try {
              onUpdate?.({
                content: [{ type: "text", text: `${params.name} 启动未就绪，正在执行快速环境诊断…` }],
                details: { name: params.name },
              });
              const diag = await checkCyberTools({
                configPath: toolManager.getConfigPath(),
                names: [params.name],
                targetPath: runtimeCtx.targetPath,
                timeoutSec: 15,
                signal,
              });
              outputText = `${outputText}\n\n[自动环境诊断]\n${formatMcpCheckReport(diag.results, {
                toolPathsFile: diag.toolPathsFile,
              })}`;
            } catch {
              // ignore secondary diagnostic errors
            }
          }
          updateToolsStatusUI(ctx);
          return {
            content: [{ type: "text", text: outputText }],
            details: {
              tools: result.tools,
              ...(result.checkResults ? { checkResults: result.checkResults } : {}),
            },
          };
        },
      });

      const GHIDRA_PROBE_TOOL = "mcp__ghidra__get_program_info";

      const textOf = (content: { type: string; text?: string }[]): string =>
        content
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text ?? "")
          .join("\n");

      const looksNotReady = (text: string): boolean =>
        /NOT_READY|\(analyzing\)|still analyzing/i.test(text);

      const sleep = (ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });

      api.registerTool({
        name: "ghidra_wait_ready",
        defaultActive: false,
        label: "Wait Ghidra Analysis",
        description:
          "阻塞等待当前 Ghidra headless 初步自动分析完成。遇到 MCP [NOT_READY]/analyzing 时调用一次；完成后返回 get_program_info。不要改让用户干等。",
        parameters: Type.Object({
          timeout_sec: Type.Optional(
            Type.Number({
              description: "最长等待秒数，默认 1800，最大 3600",
              minimum: 30,
              maximum: 3600,
            }),
          ),
        }),
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
          if (!modeCtx.isActive()) {
            throw new Error("请先进入逆向模式（/reverse）并启动 ghidra MCP。");
          }
          const timeoutMs = Math.min(Math.max((params.timeout_sec ?? 1800) * 1000, 30_000), 3_600_000);
          const started = Date.now();
          let interval = 8_000;
          ghidraWaitInProgress = true;
          try {
            const probeName =
              ctx.tools?.find((tool) => tool.name === GHIDRA_PROBE_TOOL)?.name ??
              ctx.tools?.find(
                (tool) =>
                  tool.name.startsWith("mcp__ghidra__") && tool.name.includes("get_program_info"),
              )?.name ??
              GHIDRA_PROBE_TOOL;

            while (Date.now() - started < timeoutMs) {
              if (signal?.aborted) throw new Error("aborted");
              const outcome = await ctx.executeTool(probeName, {});
              const text = textOf(outcome.result?.content ?? []);
              const missing =
                outcome.isError &&
                /unknown tool|disabled|no longer available|still starting/i.test(text);
              if (missing) {
                throw new Error("Ghidra MCP 未就绪。请先调用 reverse_tool（action=start, name=ghidra，需已登记 target）。");
              }
              if (text && !looksNotReady(text) && !outcome.isError) {
                ghidraNotReady = false;
                ghidraAutoResumeSent = false;
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: `Ghidra 初步分析已完成（等待 ${Math.round((Date.now() - started) / 1000)}s）。\n${text}`,
                    },
                  ],
                  details: { ready: true, elapsedMs: Date.now() - started },
                };
              }
              const elapsed = Math.round((Date.now() - started) / 1000);
              onUpdate?.({
                content: [{ type: "text", text: `Ghidra 分析中… ${elapsed}s` }],
                details: { ready: false, elapsedMs: Date.now() - started },
              });
              await sleep(interval, signal);
              interval = Math.min(interval + 2_000, 20_000);
            }
            throw new Error(
              `等待 Ghidra 初步分析超时（${Math.round(timeoutMs / 1000)}s）。可再次调用 ghidra_wait_ready。`,
            );
          } finally {
            ghidraWaitInProgress = false;
          }
        },
      });

      api.on("tool_result", async (event) => {
        if (!modeCtx.isActive()) return;
        if (!event.toolName.startsWith("mcp__ghidra__")) return;
        const text = textOf(event.content);
        if (!looksNotReady(text)) return;
        ghidraNotReady = true;
        ghidraAutoResumeSent = false;
        return {
          content: [
            ...event.content,
            {
              type: "text" as const,
              text: "\n[pi-cyber] 分析尚未完成。请立刻调用 ghidra_wait_ready，不要结束本回合，也不要询问用户是否继续。",
            },
          ],
        };
      });

      api.on("agent_end", async () => {
        if (!modeCtx.isActive()) return;
        if (!ghidraNotReady || ghidraAutoResumeSent || ghidraWaitInProgress) return;
        ghidraAutoResumeSent = true;
        pi.sendUserMessage(
          "Ghidra 仍在自动分析。请调用 ghidra_wait_ready 直到初步分析完成，然后从上次中断处继续逆向，不要再向用户确认。",
          { deliverAs: "followUp" },
        );
      });

      api.registerCommand("reverse-tools", {
        description:
          "管理并检查逆向工具 MCP: /reverse-tools 打开面板；或 [status | check [name] | start <name> | stop <name> | reload [name]]",
        handler: async (args, ctx) => {
          if (refuseOutsideCyberMode(ctx, "reverse")) return;
          if (!args.trim() && ctx.mode === "tui") {
            await openReverseMcpMenu(ctx);
            return;
          }
          await handleToolsSlashCommand(toolManager, args, buildToolRuntimeContext(ctx), {
            commandName: "reverse-tools",
            label: "逆向",
            notify: (message, type) => ctx.ui.notify(message, type),
            onAfter: () => updateToolsStatusUI(ctx),
          });
        },
      });

      api.on("before_agent_start", async (event) => {
        if (!modeCtx.isActive()) return;

        event.systemPromptOptions.sections["reverse-tools"] = [
          toolManager.formatPromptSection(),
          "",
          "Ghidra MCP 就绪约定：",
          "- 返回 `[NOT_READY] ... (analyzing)` 时，立刻调用一次 `ghidra_wait_ready`，不要向用户询问是否继续，也不要自己空转轮询。",
          "- `ghidra_wait_ready` 会阻塞到初步分析完成（或超时）再返回；返回后再调用 get_program_info / decompile。",
          "- 若本回合已经结束，插件会自动发起下一回合，要求调用 `ghidra_wait_ready` 后继续。",
          "- 工程目录持久化在 `.cyber-tools/ghidra/projects/<targetName>/`；同一样本再次启动通常可复用已分析结果。",
          "MCP 默认不启动。用户点名 IDA、Ghidra、Rizin、jadx、apk、ipa 时，先调用 reverse_tool，action=start，name 用对应名字（IDA 是 ida-pro）。如需排查哪些逆向 MCP 能真实拉起，可调用 reverse_tool（action=check，可选 name），或让用户运行 `/reverse-tools check`。",
          "reverse_tool start 会阻塞到 MCP 连上（返回「启动成功」和工具名清单）或失败（返回原因）才结束。成功后 `mcp__<name>__*` 工具才可调用，ida-pro 的 reference、execute_python 也是如此；失败时把原因告诉用户，不要编造这些调用，也不要无脑重试。同一个工具已在运行时再次 start 不会重启。要换样本，给 start 传 target 参数（会重启该工具）。",
          "- 原生二进制（ELF/PE/Mach-O）：ghidra、rizin 或 ida-pro。ida-pro 是官方 Hex-Rays MCP，启动时已打开样本；用 reference 查 API，用 execute_python 做反编译。",
          "- Android APK：apk 看 smali/manifest/资源；jadx 看 Java 反编译（启动后调用 load_apk，path 传 APK）。",
          "- iOS IPA 或 .app：ipa。用 parse_ipa_tool 或 full_static_analysis，参数 path 传目标路径。",
        ].join("\n");

        if (activeWorkspace) {
          const manifest = readManifest(activeWorkspace.workspaceDir);
          const targets =
            manifest && manifest.targets.length > 0
              ? manifest.targets.map((t) => `- ${t.name}: ${t.path}`).join("\n")
              : "- (尚未登记目标，可用 `reverse_add_target` 或 `/reverse <路径>`)";

          event.systemPromptOptions.sections["reverse-workspace"] = [
            "当前处于「逆向工程」工作模式，已绑定统一 Cyber 工作区：",
            `- 工作区 (CWD): ${activeWorkspace.workspaceDir}`,
            `- 逆向产物目录: ${join(activeWorkspace.workspaceDir, "reverse")}`,
            `- 目标资产 (targets/):`,
            targets,
            "反编译脚本、符号笔记、报告等默认写入工作区（优先 reverse/ notes/ reports/）。",
          ].join("\n");
        } else {
          event.systemPromptOptions.sections["reverse-workspace"] = [
            "当前处于「逆向工程」工作模式，但尚未绑定 Cyber 工作区。",
            "请使用 `/cyber <任务名>` 创建工作区，或 `/reverse <二进制或包路径>` 自动创建工作区并登记目标。",
          ].join("\n");
        }
      });
    },
    {
      // Outside an existing cyber cwd, /reverse <path> will switchSession — defer boot animation
      // until withSession on the fresh ctx. Inside a workspace, animate on the normal mode switch.
      resolveSwitchOptions: (args, ctx) =>
        args.trim() && !isCyberWorkspaceDir(ctx.cwd) ? { skipAnimation: true } : undefined,
      onCommand: async (args, ctx) => {
        const target = args.trim();
        syncWorkspace(ctx);

        if (!target) {
          toolManager.autoLoad(buildToolRuntimeContext(ctx));
          updateToolsStatusUI(ctx);
          if (activeWorkspace) {
            ctx.ui.notify(`当前 Cyber 工作区: ${activeWorkspace.workspaceDir}`, "info");
          } else {
            ctx.ui.notify(
              "提示: 可使用 `/cyber <任务名>` 创建工作区，或 `/reverse <二进制或包路径>` 创建工作区并登记目标",
              "info",
            );
          }
          return;
        }

        try {
          await enterModeWithTarget(pi, ctx, "reverse", target, (workspace) => {
            activeWorkspace = workspace;
            pi.events.emit(CYBER_WORKSPACE_EVENT, workspace);
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          try {
            ctx.ui.notify(`登记逆向目标失败: ${message}`, "error");
          } catch {
            /* ignore stale ctx after successful switchSession */
          }
        }
      },
    },
  );
}
