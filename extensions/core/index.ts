import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AutocompleteProviderFactory,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  SessionManager,
  formatSkillsForPrompt,
  isToolCallEventType,
  loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { showCyberConsole } from "../../src/shared/cyber-console.ts";
import { showCyberHub } from "../../src/shared/cyber-hub.ts";
import { playCyberEnterAnimation } from "../../src/shared/enter-animation.ts";
import {
  showCyberConfirm,
  showCyberInput,
  showCyberModeSelector,
  showSearchSelect,
} from "../../src/shared/cyber-selector.ts";
import {
  readCyberSettings,
  shouldPlayCyberAnimation,
  updateCyberSettings,
  type CyberAnimationPreference,
} from "../../src/shared/cyber-theme.ts";
import { updateCyberStatusWidget } from "../../src/shared/cyber-widget.ts";
import { engageInPlace, enterModeWithTarget } from "../../src/shared/engage.ts";
import {
  formatExecutionSummary,
  isRemoteExecutionActive,
  isSshEnvironment,
  previewRemoteEnvironmentInfo,
  resolveExecution,
} from "../../src/shared/execution.ts";
import { classifyReverseSample, detectSampleDrop } from "../../src/shared/intent.ts";
import {
  CYBER_ACTION_EVENT,
  CYBER_MODES,
  CYBER_MODE_COMMANDS,
  CYBER_MODE_EVENT,
  CYBER_ONLY_COMMANDS,
  CYBER_STATUS_KEY,
  CYBER_UI_REFRESH_EVENT,
  CYBER_WORKSPACE_EVENT,
  getActiveCyberMode,
  isCyberModeActive,
  isCyberModeId,
  setCyberStatusLabel,
  switchCyberMode,
  syncCyberToolSurface,
  type CyberActionPayload,
  type CyberModeId,
} from "../../src/shared/mode.ts";
import { formatScopePromptSection, readScope, writeScope, type CyberScope } from "../../src/shared/scope.ts";
import {
  CYBER_WORKSPACE_ENTRY_TYPE,
  addTargetToWorkspace,
  createCyberWorkspace,
  formatWorkspacePromptSection,
  getActiveCyberWorkspace,
  getCyberWorkspaceRoot,
  isCyberWorkspaceDir,
  listCyberProjects,
  loadCyberWorkspaceFromDir,
  migrateSessionToWorkspace,
  quoteShellPath,
  readManifest,
  reconstructWorkspaceFromSession,
  resolvePathInWorkspace,
  setActiveCyberWorkspace,
  updateManifestActiveMode,
  type CyberWorkspaceState,
} from "../../src/shared/workspace.ts";

const PATH_REDIRECT_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../skills");
const CYBER_ONLY_COMMAND_NAMES = new Set<string>(CYBER_ONLY_COMMANDS);

const MODE_IDS = Object.keys(CYBER_MODES) as CyberModeId[];

/** Slash-command / skill suggestions that must not show for the current mode (or no mode). */
function isHiddenSuggestion(value: string, mode: CyberModeId | null): boolean {
  if (mode === null) {
    return (
      CYBER_ONLY_COMMAND_NAMES.has(value) || MODE_IDS.some((id) => value.startsWith(`skill:${id}`))
    );
  }
  const owner = CYBER_MODE_COMMANDS[value];
  if (owner && owner !== mode) return true;
  return MODE_IDS.some((id) => id !== mode && value.startsWith(`skill:${id}`));
}

const hideCyberCommands: AutocompleteProviderFactory = (provider) => {
  return {
    triggerCharacters: provider.triggerCharacters,
    getSuggestions: async (lines, cursorLine, cursorCol, options) => {
      const result = await provider.getSuggestions(lines, cursorLine, cursorCol, options);
      if (!result) return result;
      const mode = getActiveCyberMode();
      const items = result.items.filter((item) => !isHiddenSuggestion(item.value, mode));
      return items.length === result.items.length ? result : { ...result, items };
    },
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
      provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
    shouldTriggerFileCompletion: provider.shouldTriggerFileCompletion?.bind(provider),
  };
};

/**
 * Core extension: unified `/cyber` workspace control + cross-mode path redirect / prompt.
 */
export default function (pi: ExtensionAPI) {
  let activeWorkspace: CyberWorkspaceState | null = null;
  let activeMode: CyberModeId | null = null;
  let lastCtx: ExtensionContext | null = null;
  let commandFilterInstalled = false;

  pi.registerFlag("cyber", {
    description: "启动即进入指定 Cyber 工作模式 (pentest | reverse)",
    type: "string",
  });
  pi.registerFlag("cyber-target", {
    description: "配合 --cyber 启动时自动登记的目标样本或资产路径",
    type: "string",
  });

  const refreshWidget = (ctx?: ExtensionContext | null) => {
    const targetCtx = ctx ?? lastCtx;
    if (!targetCtx) return;
    updateCyberStatusWidget(targetCtx, {
      mode: activeMode,
      workspace: activeWorkspace,
    });
  };

  const bindWorkspace = (ctx: ExtensionContext, workspace: CyberWorkspaceState, persist: boolean) => {
    activeWorkspace = workspace;
    setActiveCyberWorkspace(workspace);
    lastCtx = ctx;
    if (persist) {
      pi.appendEntry(CYBER_WORKSPACE_ENTRY_TYPE, workspace);
    }
    pi.events.emit(CYBER_WORKSPACE_EVENT, workspace);
    if (activeMode) {
      setCyberStatusLabel(ctx, activeMode, basename(workspace.workspaceDir));
    }
    refreshWidget(ctx);
  };

  const reconstructWorkspace = (ctx: ExtensionContext) => {
    activeWorkspace = reconstructWorkspaceFromSession(ctx.sessionManager.getBranch());
    if (!activeWorkspace && isCyberWorkspaceDir(ctx.cwd)) {
      activeWorkspace = loadCyberWorkspaceFromDir(ctx.cwd);
    }
    setActiveCyberWorkspace(activeWorkspace);
    if (activeWorkspace) {
      pi.events.emit(CYBER_WORKSPACE_EVENT, activeWorkspace);
    }
  };

  const safeSetStatus = (
    mode: CyberModeId | null,
    engagementName?: string,
  ) => {
    if (!lastCtx) return;
    try {
      if (mode) {
        setCyberStatusLabel(lastCtx, mode, engagementName);
      } else {
        setCyberStatusLabel(lastCtx, null);
      }
    } catch {
      // ctx may be stale across session replacement; drop it
      lastCtx = null;
    }
  };

  pi.events.on(CYBER_WORKSPACE_EVENT, (data) => {
    const workspace = data as CyberWorkspaceState | null;
    activeWorkspace = workspace;
    setActiveCyberWorkspace(workspace);
    if (activeMode) {
      safeSetStatus(
        activeMode,
        workspace ? basename(workspace.workspaceDir) : undefined,
      );
    }
    refreshWidget();
  });

  pi.events.on(CYBER_MODE_EVENT, (data) => {
    const payload =
      data && typeof data === "object" && "mode" in data
        ? (data as { mode: CyberModeId | null; skipManifestUpdate?: boolean })
        : { mode: data as CyberModeId | null, skipManifestUpdate: false };
    const nextMode = payload.mode;
    activeMode = nextMode;
    const ws = activeWorkspace ?? getActiveCyberWorkspace();
    if (ws) {
      if (!payload.skipManifestUpdate) {
        updateManifestActiveMode(ws.workspaceDir, nextMode);
      }
      safeSetStatus(
        nextMode,
        nextMode ? basename(ws.workspaceDir) : undefined,
      );
    }
    refreshWidget();
  });

  pi.events.on(CYBER_UI_REFRESH_EVENT, () => {
    refreshWidget();
  });

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    if (!commandFilterInstalled && ctx.hasUI) {
      commandFilterInstalled = true;
      ctx.ui.addAutocompleteProvider(hideCyberCommands);
    }
    reconstructWorkspace(ctx);
    const manifest = activeWorkspace ? readManifest(activeWorkspace.workspaceDir) : null;
    const flagModeRaw = pi.getFlag("cyber");
    const flagMode =
      typeof flagModeRaw === "string" &&
      isCyberModeId(flagModeRaw.toLowerCase()) &&
      CYBER_MODES[flagModeRaw.toLowerCase() as CyberModeId].implemented
        ? (flagModeRaw.toLowerCase() as CyberModeId)
        : null;
    const flagTargetRaw = pi.getFlag("cyber-target");
    const flagTarget = typeof flagTargetRaw === "string" && flagTargetRaw.trim() ? flagTargetRaw.trim() : undefined;

    if (activeWorkspace && manifest?.activeMode && isCyberModeId(manifest.activeMode)) {
      await switchCyberMode(pi, ctx, manifest.activeMode, {
        engagementName: basename(activeWorkspace.workspaceDir),
        silent: true,
      });
    } else if (flagMode) {
      try {
        const engaged = await engageInPlace(pi, ctx, {
          mode: flagMode,
          targetPath: flagTarget,
          skipAnimation: true,
          silent: true,
          onBound: (ws) => {
            activeWorkspace = ws;
          },
        });
        if (flagMode === "reverse" && engaged.target) {
          const payload: CyberActionPayload = {
            action: "reverse:auto-start",
            ctx,
            targetPath: engaged.target.path,
            targetName: engaged.target.name,
          };
          pi.events.emit(CYBER_ACTION_EVENT, payload);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`--cyber 启动失败: ${msg}`, "warning");
      }
    } else {
      // The mode flag is process-wide. A session that has no mode to restore (a plain session,
      // another directory, /resume, /new) must not inherit it from the previous one.
      if (isCyberModeActive()) {
        await switchCyberMode(pi, ctx, null, { silent: true, skipManifestUpdate: true });
      }
      if (activeWorkspace) {
        ctx.ui.setStatus(
          CYBER_STATUS_KEY,
          `Cyber: 工作区 (${basename(activeWorkspace.workspaceDir)})`,
        );
      }
    }
    syncCyberToolSurface(pi);
    refreshWidget(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    lastCtx = ctx;
    reconstructWorkspace(ctx);
    refreshWidget(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    updateCyberStatusWidget(ctx, { mode: null, workspace: null });
    lastCtx = null;
  });

  // Single lightweight always-active entry tool so users can enter Cyber workflows naturally
  // in conversation without memorizing slash commands.
  pi.registerTool({
    name: "cyber_enter",
    defaultActive: true,
    label: "Enter Cyber Mode",
    description:
      "在当前会话直接创建或绑定 Cyber 工作区并进入渗透（pentest）或逆向（reverse）模式。仅当用户明确要求进行渗透测试、安全评估、漏洞验证或二进制/APK/IPA 逆向分析时调用；普通编码、调试或问答切勿调用。",
    parameters: Type.Object({
      mode: Type.Union([Type.Literal("pentest"), Type.Literal("reverse")], {
        description: "目标工作模式：pentest（渗透测试）或 reverse（逆向工程）",
      }),
      project_name: Type.Optional(
        Type.String({ description: "新建工作区时的项目名称（如 acme-web 或样本名）" }),
      ),
      target_path: Type.Optional(
        Type.String({ description: "本地样本文件或目录路径，自动复制到 targets/ 并登记" }),
      ),
      in_scope: Type.Optional(
        Type.Array(Type.String(), {
          description: "pentest 模式可选：授权范围内的域名、URL、IP 或 CIDR",
        }),
      ),
      out_of_scope: Type.Optional(
        Type.Array(Type.String(), { description: "pentest 模式可选：排除的目标列表" }),
      ),
      auto_start_mcp: Type.Optional(
        Type.Boolean({
          description: "reverse 模式登记样本后是否自动预启动推荐 MCP（默认 true）",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      const engaged = await engageInPlace(pi, ctx, {
        mode: params.mode,
        projectName: params.project_name,
        targetPath: params.target_path,
        skipAnimation: true,
        onBound: (ws) => {
          activeWorkspace = ws;
        },
      });

      const preExecution = params.mode === "pentest" ? resolveExecution(engaged.workspace.workspaceDir) : null;
      const previewRemote =
        preExecution && !preExecution.error && isSshEnvironment(preExecution.env)
          ? previewRemoteEnvironmentInfo(preExecution.env, basename(engaged.workspace.workspaceDir))
          : null;

      const notes: string[] = [
        `已进入「${CYBER_MODES[params.mode].label}」模式`,
        ...(previewRemote
          ? [
              `- 远程执行工作区 (CWD): ${previewRemote.cwd} (${preExecution!.env.type === "ssh" ? preExecution!.env.target : ""})`,
              `- 本机控制面归档: ${engaged.workspace.workspaceDir}${engaged.createdNew ? " (新建)" : ""}`,
            ]
          : [`- 工作区: ${engaged.workspace.workspaceDir}${engaged.createdNew ? " (新建)" : ""}`]),
      ];
      if (engaged.target) {
        notes.push(`- 已登记目标: ${engaged.target.name} → ${engaged.target.path}`);
      }

      if (params.mode === "pentest") {
        if ((params.in_scope && params.in_scope.length > 0) || (params.out_of_scope && params.out_of_scope.length > 0)) {
          const current = readScope(engaged.workspace.workspaceDir);
          const next: CyberScope = {
            engagement: current.engagement || engaged.workspace.engagementName,
            authorization: current.authorization,
            in_scope: params.in_scope ?? current.in_scope,
            out_of_scope: params.out_of_scope ?? current.out_of_scope,
            notes: current.notes,
            ...(current.noise_profile ? { noise_profile: current.noise_profile } : {}),
            ...(current.enforcement ? { enforcement: current.enforcement } : {}),
            ...(current.allow_always ? { allow_always: current.allow_always } : {}),
          };
          let confirmed = true;
          if (ctx.hasUI) {
            confirmed = await showCyberConfirm(
              ctx,
              "确认渗透授权范围",
              [
                `in_scope: ${next.in_scope.join(", ") || "(空)"}`,
                `out_of_scope: ${next.out_of_scope.join(", ") || "(无)"}`,
                "写入工作区 scope.json？",
              ].join("\n"),
            );
          }
          if (confirmed) {
            writeScope(engaged.workspace.workspaceDir, next);
            notes.push(`- 授权范围已写入: ${formatScopePromptSection(next)}`);
          } else {
            notes.push("- 授权范围写入已取消，请稍后确认 scope.json。");
          }
        }
        const resolved = resolveExecution(engaged.workspace.workspaceDir);
        notes.push(`- 当前执行环境: ${formatExecutionSummary(resolved)}`);
      } else if (params.mode === "reverse" && engaged.target) {
        const cls = classifyReverseSample(engaged.target.path);
        if (cls.isSample && cls.recommendedMcp) {
          notes.push(`- 识别样本类型: ${cls.kind}（推荐 MCP: ${cls.recommendedMcp}）`);
          if (params.auto_start_mcp !== false) {
            const payload: CyberActionPayload = {
              action: "reverse:auto-start",
              ctx,
              targetPath: engaged.target.path,
              targetName: engaged.target.name,
            };
            pi.events.emit(CYBER_ACTION_EVENT, payload);
            notes.push(`- 已在后台预启动 ${cls.recommendedMcp} MCP`);
          }
        }
      }

      refreshWidget(ctx);
      return {
        content: [{ type: "text", text: notes.join("\n") }],
        details: {
          mode: params.mode,
          workspace: engaged.workspace,
          target: engaged.target,
        },
      };
    },
  });

  // Smart file-drop / sample-path detection: one Enter key puts the user straight into reverse mode.
  pi.on("input", async (event, ctx) => {
    lastCtx = ctx;
    if (event.source !== "interactive") return { action: "continue" };
    const trimmed = event.text.trim();
    if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("!")) {
      return { action: "continue" };
    }
    if (!ctx.hasUI) return { action: "continue" };

    const detected = detectSampleDrop(event.text, activeWorkspace?.rootCwd ?? ctx.cwd);
    if (!detected) return { action: "continue" };

    const sampleName = basename(detected.path);
    const { kind, recommendedMcp } = detected.classification;

    if (activeMode !== "reverse") {
      const ok = await showCyberConfirm(
        ctx,
        "检测到逆向样本",
        [
          `文件: ${sampleName} (${kind ?? "binary"})`,
          `路径: ${detected.path}`,
          `是否立即进入「逆向」工作区、登记样本${recommendedMcp ? `并预启动 ${recommendedMcp} MCP` : ""}？`,
        ].join("\n"),
      );
      if (!ok) return { action: "continue" };

      const engaged = await engageInPlace(pi, ctx, {
        mode: "reverse",
        targetPath: detected.path,
        skipAnimation: true,
        onBound: (ws) => {
          activeWorkspace = ws;
        },
      });
      if (recommendedMcp && engaged.target) {
        const payload: CyberActionPayload = {
          action: "reverse:auto-start",
          ctx,
          targetPath: engaged.target.path,
          targetName: engaged.target.name,
        };
        pi.events.emit(CYBER_ACTION_EVENT, payload);
      }
      refreshWidget(ctx);
      return {
        action: "transform",
        text: `${event.text}\n\n[pi-cyber] 已自动进入逆向工作区 (${basename(engaged.workspace.workspaceDir)}) 并登记样本 ${engaged.target?.name ?? sampleName} (${engaged.target?.path ?? detected.path})，类型: ${kind ?? "binary"}${recommendedMcp ? `，已后台预启动 ${recommendedMcp} MCP` : ""}。`,
        ...(event.images ? { images: event.images } : {}),
      };
    }

    if (activeWorkspace) {
      const manifest = readManifest(activeWorkspace.workspaceDir);
      const already = manifest?.targets.some(
        (t) => t.sourcePath === detected.path || t.path === detected.path,
      );
      if (already) return { action: "continue" };

      const ok = await showCyberConfirm(
        ctx,
        "登记新逆向样本",
        `将 ${sampleName} (${kind ?? "binary"}) 复制登记到当前工作区 targets/？`,
      );
      if (!ok) return { action: "continue" };

      const summary = await addTargetToWorkspace(activeWorkspace, detected.path);
      if (recommendedMcp) {
        const payload: CyberActionPayload = {
          action: "reverse:auto-start",
          ctx,
          targetPath: summary.path,
          targetName: summary.name,
        };
        pi.events.emit(CYBER_ACTION_EVENT, payload);
      }
      refreshWidget(ctx);
      return {
        action: "transform",
        text: `${event.text}\n\n[pi-cyber] 已登记样本 ${summary.name} (${summary.path})，类型: ${kind ?? "binary"}${recommendedMcp ? `，已后台预启动 ${recommendedMcp} MCP` : ""}。`,
        ...(event.images ? { images: event.images } : {}),
      };
    }

    return { action: "continue" };
  });

  const openCyberHubFromShortcut = async (ctx: ExtensionContext) => {
    lastCtx = ctx;
    const choice = await showCyberHub(ctx, { mode: activeMode, workspace: activeWorkspace });
    if (choice.action === "cancel") return;

    if (choice.action === "off") {
      if (activeWorkspace) {
        updateManifestActiveMode(activeWorkspace.workspaceDir, null);
      }
      await switchCyberMode(pi, ctx, null);
      refreshWidget(ctx);
      return;
    }

    if (choice.action === "ui:toggle-hud") {
      const cur = readCyberSettings();
      const next = updateCyberSettings({ hudCompact: !cur.hudCompact });
      refreshWidget(ctx);
      ctx.ui.notify(`HUD 状态条已切换为: ${next.hudCompact ? "紧凑单行" : "完整多行"}`, "info");
      return;
    }

    if (choice.action === "ui:toggle-anim") {
      const order: CyberAnimationPreference[] = ["first", "always", "off"];
      const cur = readCyberSettings().animations;
      const nextAnim = order[(order.indexOf(cur) + 1) % order.length]!;
      updateCyberSettings({ animations: nextAnim });
      ctx.ui.notify(`开场动画策略已切换为: ${nextAnim}`, "info");
      return;
    }

    if (choice.action === "switch-project" || choice.action === "create-project") {
      const launchRoot = activeWorkspace?.rootCwd ?? ctx.cwd;
      const projects = listCyberProjects(getCyberWorkspaceRoot(), launchRoot);
      const result = await showCyberConsole(ctx, {
        projects,
        currentWorkspaceDir: activeWorkspace?.workspaceDir ?? null,
        currentMode: activeMode,
        playIntro: false,
        initialView: choice.action === "create-project" ? "create" : "browse",
      });
      if (result.action === "cancel") return;
      if (result.action === "off") {
        if (activeWorkspace) updateManifestActiveMode(activeWorkspace.workspaceDir, null);
        await switchCyberMode(pi, ctx, null);
        refreshWidget(ctx);
        return;
      }
      if (result.action === "create") {
        const engaged = await engageInPlace(pi, ctx, {
          mode: result.mode,
          projectName: result.name,
          ...(result.mode === "reverse" && result.initialTarget ? { targetPath: result.initialTarget } : {}),
          skipAnimation: true,
          onBound: (ws) => {
            activeWorkspace = ws;
          },
        });
        if (result.mode === "pentest" && result.initialTarget) {
          const list = result.initialTarget.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
          if (list.length > 0) {
            const curScope = readScope(engaged.workspace.workspaceDir);
            writeScope(engaged.workspace.workspaceDir, { ...curScope, in_scope: list });
          }
        } else if (result.mode === "reverse" && engaged.target) {
          pi.events.emit(CYBER_ACTION_EVENT, {
            action: "reverse:auto-start",
            ctx,
            targetPath: engaged.target.path,
            targetName: engaged.target.name,
          } satisfies CyberActionPayload);
        }
        refreshWidget(ctx);
        return;
      }
      await engageInPlace(pi, ctx, {
        mode: result.mode,
        workspaceDir: result.workspaceDir,
        skipAnimation: true,
        onBound: (bound) => {
          activeWorkspace = bound;
        },
      });
      refreshWidget(ctx);
      return;
    }

    if (choice.action === "switch-mode") {
      let targetMode = choice.mode;
      if (!targetMode) {
        const picked = await showCyberModeSelector(ctx, {
          projectLabel: activeWorkspace ? basename(activeWorkspace.workspaceDir) : undefined,
          currentMode: activeMode,
        });
        if (picked.action === "cancel") return;
        targetMode = picked.mode;
      }
      await engageInPlace(pi, ctx, {
        mode: targetMode,
        skipAnimation: true,
        onBound: (ws) => {
          activeWorkspace = ws;
        },
      });
      refreshWidget(ctx);
      return;
    }

    if (choice.action === "reverse:add-target") {
      if (!activeWorkspace) {
        ctx.ui.notify("尚未绑定工作区。", "warning");
        return;
      }
      const rawPath = (await showCyberInput(ctx, "输入待登记样本路径", "/path/to/sample"))?.trim();
      if (!rawPath) return;
      try {
        const summary = await addTargetToWorkspace(activeWorkspace, rawPath);
        ctx.ui.notify(`已登记样本: ${summary.name} → ${summary.path}`, "info");
        const payload: CyberActionPayload = {
          action: "reverse:auto-start",
          ctx,
          targetPath: summary.path,
          targetName: summary.name,
        };
        pi.events.emit(CYBER_ACTION_EVENT, payload);
        refreshWidget(ctx);
      } catch (err) {
        ctx.ui.notify(`登记样本失败: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
      return;
    }

    const actionPayload: CyberActionPayload = {
      action: choice.action,
      ctx,
    };
    pi.events.emit(CYBER_ACTION_EVENT, actionPayload);
  };

  pi.registerShortcut("alt+c", {
    description: "打开 Cyber Control Hub（项目 / 模式 / Runtime / MCP）",
    handler: async (ctx) => {
      if (!ctx.hasUI) return;
      await openCyberHubFromShortcut(ctx);
    },
  });

  pi.registerShortcut("alt+m", {
    description: "快速切换 Cyber 工作模式 (pentest ↔ reverse)",
    handler: async (ctx) => {
      if (!ctx.hasUI) return;
      lastCtx = ctx;
      if (activeMode === "pentest" || activeMode === "reverse") {
        const nextMode: CyberModeId = activeMode === "pentest" ? "reverse" : "pentest";
        await engageInPlace(pi, ctx, {
          mode: nextMode,
          skipAnimation: true,
          onBound: (ws) => {
            activeWorkspace = ws;
          },
        });
        refreshWidget(ctx);
        return;
      }
      const picked = await showCyberModeSelector(ctx, {
        projectLabel: activeWorkspace ? basename(activeWorkspace.workspaceDir) : undefined,
        currentMode: activeMode,
      });
      if (picked.action === "cancel") return;
      await engageInPlace(pi, ctx, {
        mode: picked.mode,
        skipAnimation: true,
        onBound: (ws) => {
          activeWorkspace = ws;
        },
      });
      refreshWidget(ctx);
    },
  });

  pi.registerShortcut("alt+r", {
    description: "打开当前模式资源面板（渗透 Runtime / 逆向 MCP）",
    handler: async (ctx) => {
      if (!ctx.hasUI) return;
      lastCtx = ctx;
      if (activeMode === "pentest") {
        const payload: CyberActionPayload = { action: "pentest:runtime", ctx };
        pi.events.emit(CYBER_ACTION_EVENT, payload);
        return;
      }
      if (activeMode === "reverse") {
        const payload: CyberActionPayload = { action: "reverse:mcp-menu", ctx };
        pi.events.emit(CYBER_ACTION_EVENT, payload);
        return;
      }
      await openCyberHubFromShortcut(ctx);
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    // Outside a working mode the session is a normal one: no workspace context, no skills.
    if (!activeMode) return;
    if (activeWorkspace) {
      if (activeMode === "pentest" && isRemoteExecutionActive()) {
        const execResolved = resolveExecution(activeWorkspace.workspaceDir);
        const sshEnv = !execResolved.error && isSshEnvironment(execResolved.env) ? execResolved.env : null;
        const preview = sshEnv
          ? previewRemoteEnvironmentInfo(sshEnv, basename(activeWorkspace.workspaceDir))
          : null;
        const remoteCwd =
          event.systemPromptOptions.cwd && event.systemPromptOptions.cwd !== ctx.cwd
            ? event.systemPromptOptions.cwd
            : preview?.cwd;
        if (remoteCwd) {
          event.systemPromptOptions.cwd = remoteCwd;
          event.systemPromptOptions.sections["cyber-workspace"] = formatWorkspacePromptSection(
            activeWorkspace,
            { remoteCwd, remoteHostLabel: sshEnv?.target },
          );
        } else {
          event.systemPromptOptions.sections["cyber-workspace"] =
            formatWorkspacePromptSection(activeWorkspace);
        }
      } else {
        event.systemPromptOptions.sections["cyber-workspace"] =
          formatWorkspacePromptSection(activeWorkspace);
      }
    }
    const loaded = loadSkillsFromDir({
      dir: join(SKILLS_DIR, activeMode),
      source: "pi-cyber",
    });
    if (loaded.skills.length === 0) return;
    event.systemPromptOptions.sections["cyber-skills"] = formatSkillsForPrompt(loaded.skills, "read");
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!activeMode || !activeWorkspace) return;
    if (isRemoteExecutionActive()) return;
    if (activeWorkspace.workspaceDir === ctx.cwd) return;

    if (isToolCallEventType("bash", event)) {
      event.input.command = `cd ${quoteShellPath(activeWorkspace.workspaceDir)} && ${event.input.command}`;
      return;
    }

    if (PATH_REDIRECT_TOOLS.has(event.toolName)) {
      const input = event.input as { path?: string };
      input.path = resolvePathInWorkspace(activeWorkspace.workspaceDir, input.path);
    }
  });

  pi.registerCommand("cyber", {
    description:
      "Cyber 工作区总控: /cyber 选择项目→模式；或 [name | pentest|… | reverse <样本路径> | off]",
    getArgumentCompletions: (prefix) => {
      // The first word is a mode or a project name; `reverse` takes a sample path after it.
      if (!prefix.includes(" ")) {
        return [
          { value: "pentest", label: "pentest", description: "进入渗透测试模式" },
          { value: "reverse", label: "reverse", description: "进入逆向工程模式（可跟样本路径）" },
          { value: "off", label: "off", description: "退出 Cyber 工作模式" },
          ...listCyberProjects()
            .map((project) => project.name)
            .filter((name) => name.startsWith(prefix.trim()))
            .map((name) => ({ value: name, label: name, description: "打开已有 Cyber 工作区" })),
        ].filter((item) => item.value.startsWith(prefix.trim()) || prefix.trim() === "");
      }
      return null;
    },
    handler: async (args, ctx) => {
      lastCtx = ctx;
      const raw = args.trim();
      const target = raw.toLowerCase();
      const firstWord = raw.split(/\s+/)[0] ?? "";
      const restArg = raw.slice(firstWord.length).trim();

      if (target === "off" || target === "none") {
        if (activeWorkspace) {
          updateManifestActiveMode(activeWorkspace.workspaceDir, null);
        }
        await switchCyberMode(pi, ctx, null);
        return;
      }

      if (restArg && isCyberModeId(firstWord.toLowerCase())) {
        const mode = firstWord.toLowerCase() as CyberModeId;
        if (mode !== "reverse") {
          ctx.ui.notify(
            `「${CYBER_MODES[mode].label}」模式不接受路径参数。用法: /cyber ${mode}，或 /cyber reverse <样本路径>`,
            "warning",
          );
          return;
        }
        try {
          await enterModeWithTarget(pi, ctx, mode, restArg, (ws) => bindWorkspace(ctx, ws, false));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          try {
            ctx.ui.notify(`登记逆向目标失败: ${message}`, "error");
          } catch {
            /* ignore stale ctx after successful switchSession */
          }
        }
        return;
      }

      if (isCyberModeId(target) && !CYBER_MODES[target].implemented) {
        ctx.ui.notify(`「${CYBER_MODES[target].label}」模式还没有实现。`, "warning");
        return;
      }

      if (isCyberModeId(target)) {
        if (!activeWorkspace) {
          if (isCyberWorkspaceDir(ctx.cwd)) {
            const ws = loadCyberWorkspaceFromDir(ctx.cwd);
            if (ws) bindWorkspace(ctx, ws, true);
          }
        }
        if (!activeWorkspace) {
          ctx.ui.notify("尚未绑定 Cyber 工作区。请先 `/cyber` 选择或新建项目。", "warning");
          return;
        }
        await switchCyberMode(pi, ctx, target, {
          engagementName: basename(activeWorkspace.workspaceDir),
        });
        return;
      }

      if (!raw) {
        await openCyberWizard(pi, ctx, {
          activeWorkspace,
          activeMode,
          bindWorkspace,
        });
        return;
      }

      // Treat remaining args as engagement name → create + migrate
      try {
        await createAndMigrate(pi, ctx, raw, bindWorkspace);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          ctx.ui.notify(`创建 Cyber 工作区失败: ${message}`, "error");
        } catch {
          /* ignore stale ctx */
        }
      }
    },
  });
}

async function openCyberWizard(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  state: {
    activeWorkspace: CyberWorkspaceState | null;
    activeMode: CyberModeId | null;
    bindWorkspace: (
      ctx: ExtensionContext,
      workspace: CyberWorkspaceState,
      persist: boolean,
    ) => void;
  },
): Promise<void> {
  const launchRoot = state.activeWorkspace?.rootCwd ?? ctx.cwd;
  const projects = listCyberProjects(getCyberWorkspaceRoot(), launchRoot);

  const choice = await showCyberConsole(ctx, {
    projects,
    currentWorkspaceDir: state.activeWorkspace?.workspaceDir ?? null,
    currentMode: state.activeMode,
    playIntro: shouldPlayCyberAnimation("console"),
    initialView: "browse",
  });

  if (choice.action === "cancel") return;

  if (choice.action === "off") {
    if (state.activeWorkspace) {
      updateManifestActiveMode(state.activeWorkspace.workspaceDir, null);
    }
    await switchCyberMode(pi, ctx, null);
    return;
  }

  if (choice.action === "create") {
    try {
      await createAndMigrate(pi, ctx, choice.name, state.bindWorkspace, choice.mode, {
        skipAnimation: true,
        initialTarget: choice.initialTarget,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        ctx.ui.notify(`创建 Cyber 工作区失败: ${message}`, "error");
      } catch {
        /* ignore stale ctx */
      }
    }
    return;
  }

  const ws = loadCyberWorkspaceFromDir(choice.workspaceDir, launchRoot);
  if (!ws) {
    ctx.ui.notify(`无法加载项目: ${choice.workspaceDir}`, "error");
    return;
  }

  try {
    await openExistingProject(pi, ctx, ws, choice.mode, state.bindWorkspace, {
      skipAnimation: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      ctx.ui.notify(`打开 Cyber 项目失败: ${message}`, "error");
    } catch {
      /* ignore stale ctx */
    }
  }
}

async function openExistingProject(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  workspace: CyberWorkspaceState,
  mode: CyberModeId,
  bindWorkspace: (
    ctx: ExtensionContext,
    workspace: CyberWorkspaceState,
    persist: boolean,
  ) => void,
  options?: { skipAnimation?: boolean },
): Promise<void> {
  updateManifestActiveMode(workspace.workspaceDir, mode);
  const workspaceName = basename(workspace.workspaceDir);

  if (ctx.cwd === workspace.workspaceDir) {
    bindWorkspace(ctx, workspace, true);
    await switchCyberMode(pi, ctx, mode, {
      engagementName: workspaceName,
      skipAnimation: options?.skipAnimation,
    });
    return;
  }

  let targetSessionFile: string;
  let resumedExisting = false;
  const savedSessions = await SessionManager.list(workspace.workspaceDir).catch(() => []);
  if (savedSessions.length > 0) {
    const hasCurrentMessages = ctx.sessionManager.getEntries().some((e) => e.type === "message");
    let useExisting = !hasCurrentMessages;
    if (hasCurrentMessages && ctx.hasUI) {
      const picked = await showSearchSelect(ctx, {
        title: `打开项目 · ${workspaceName}`,
        subtitle: `该项目已有 ${savedSessions.length} 个历史会话`,
        items: [
          {
            value: "resume",
            label: `恢复该项目上次会话 (${savedSessions[0]!.messageCount} 条消息)`,
            description: savedSessions[0]!.firstMessage?.slice(0, 60) || "继续上次分析上下文",
          },
          {
            value: "migrate",
            label: "将当前会话迁移至该项目",
            description: "保留当前对话历史作为新会话起点",
          },
        ],
        fallbackLabels: ["resume — 恢复项目历史会话", "migrate — 迁移当前会话"],
      });
      if (!picked) return;
      useExisting = picked === "resume";
    }
    targetSessionFile = useExisting
      ? savedSessions[0]!.path
      : migrateSessionToWorkspace(ctx.sessionManager, workspace);
    resumedExisting = useExisting;
  } else {
    targetSessionFile = migrateSessionToWorkspace(ctx.sessionManager, workspace);
  }

  const result = await ctx.switchSession(targetSessionFile, {
    withSession: async (newCtx: ExtensionCommandContext) => {
      if (!options?.skipAnimation && shouldPlayCyberAnimation(`mode:${mode}`)) {
        try {
          await playCyberEnterAnimation(newCtx, mode, workspaceName);
        } catch {
          /* animation must not fail the handoff */
        }
      }
      newCtx.ui.notify(
        `已${resumedExisting ? "恢复" : "切换至"} Cyber 项目: ${workspaceName} · ${CYBER_MODES[mode].label}`,
        "info",
      );
    },
  });

  if (result.cancelled) {
    bindWorkspace(ctx, workspace, true);
    await switchCyberMode(pi, ctx, mode, {
      engagementName: workspaceName,
      skipAnimation: options?.skipAnimation,
    });
    ctx.ui.notify("会话切换被取消，已在当前会话绑定该项目", "warning");
  }
}

async function createAndMigrate(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  engagementName: string,
  bindWorkspace: (
    ctx: ExtensionContext,
    workspace: CyberWorkspaceState,
    persist: boolean,
  ) => void,
  mode?: CyberModeId,
  options?: { skipAnimation?: boolean; initialTarget?: string },
): Promise<void> {
  const workspace = createCyberWorkspace(getCyberWorkspaceRoot(), engagementName, new Date(), ctx.cwd);
  if (mode) {
    updateManifestActiveMode(workspace.workspaceDir, mode);
  }
  if (options?.initialTarget) {
    if (mode === "reverse") {
      await addTargetToWorkspace(workspace, options.initialTarget);
    } else if (mode === "pentest") {
      const list = options.initialTarget.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      if (list.length > 0) {
        const curScope = readScope(workspace.workspaceDir);
        writeScope(workspace.workspaceDir, { ...curScope, in_scope: list });
      }
    }
  }
  const migratedSessionFile = migrateSessionToWorkspace(ctx.sessionManager, workspace);
  const workspaceName = basename(workspace.workspaceDir);
  const workspaceDir = workspace.workspaceDir;

  const result = await ctx.switchSession(migratedSessionFile, {
    withSession: async (newCtx: ExtensionCommandContext) => {
      if (mode && !options?.skipAnimation && shouldPlayCyberAnimation(`mode:${mode}`)) {
        try {
          await playCyberEnterAnimation(newCtx, mode, workspaceName);
        } catch {
          /* animation must not fail the handoff */
        }
      }
      newCtx.ui.notify(
        mode
          ? `已创建并进入: ${workspaceName} · ${CYBER_MODES[mode].label} (${workspaceDir})`
          : `已创建并迁移会话至 Cyber 工作区: ${workspaceName} (${workspaceDir})`,
        "info",
      );
    },
  });

  if (result.cancelled) {
    bindWorkspace(ctx, workspace, true);
    if (mode) {
      await switchCyberMode(pi, ctx, mode, { engagementName: workspaceName });
    }
    ctx.ui.notify("会话切换被取消，Cyber 工作区已创建但未切换会话", "warning");
  }
}
