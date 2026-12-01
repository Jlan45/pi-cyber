import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SelectItem } from "@earendil-works/pi-tui";
import { showSearchSelect } from "./cyber-selector.ts";
import { readCyberSettings } from "./cyber-theme.ts";
import { formatEnvironmentSummary, resolveExecution } from "./execution.ts";
import { CYBER_MODES, getSwarmHudSnapshot, type CyberModeId } from "./mode.ts";
import { resolveSwarmConfig } from "./swarm/config.ts";
import { readScope } from "./scope.ts";
import { readManifest, type CyberWorkspaceState } from "./workspace.ts";

export type CyberHubAction =
  | { action: "switch-project" }
  | { action: "create-project" }
  | { action: "switch-mode"; mode?: CyberModeId }
  | { action: "off" }
  | { action: "pentest:runtime" }
  | { action: "pentest:scope" }
  | { action: "pentest:noise" }
  | { action: "reverse:mcp-menu" }
  | { action: "reverse:mcp-check" }
  | { action: "reverse:add-target" }
  | { action: "swarm:monitor" }
  | { action: "ui:toggle-hud" }
  | { action: "ui:toggle-anim" }
  | { action: "cancel" };

/**
 * Opens the unified Cyber Control Hub selector (`Alt+C`) with context-aware actions.
 * Resolves cleanly before the caller opens any follow-up selector to avoid nested overlays.
 */
export async function showCyberHub(
  ctx: ExtensionContext,
  state: { mode: CyberModeId | null; workspace: CyberWorkspaceState | null },
): Promise<CyberHubAction> {
  const items: SelectItem[] = [];
  const fallbackLabels: string[] = [];

  const push = (value: string, label: string, description: string) => {
    items.push({ value, label, description });
    fallbackLabels.push(`${value} — ${label} — ${description}`);
  };

  if (state.mode === "pentest") {
    const resolved = resolveExecution(state.workspace?.workspaceDir ?? null);
    const scope = state.workspace ? readScope(state.workspace.workspaceDir) : null;
    push(
      "pentest:runtime",
      "切换执行环境 (Runtime)",
      resolved.error ? "配置无效" : formatEnvironmentSummary(resolved.env),
    );
    push(
      "pentest:scope",
      "查看 / 编辑授权范围 (Scope)",
      scope ? `${scope.in_scope.length} in / ${scope.out_of_scope.length} out` : "未绑定工作区",
    );
    push(
      "pentest:noise",
      "切换扫描噪音档位 (Noise Profile)",
      `当前: ${scope?.noise_profile ?? "balanced"} (quiet / balanced / aggressive)`,
    );
  } else if (state.mode === "reverse") {
    const manifest = state.workspace ? readManifest(state.workspace.workspaceDir) : null;
    const targetCount = manifest?.targets.length ?? 0;
    push("reverse:mcp-menu", "管理逆向 MCP (启停/查看)", "IDA Pro / Ghidra / Rizin / jadx / apk / ipa");
    push("reverse:mcp-check", "检查逆向 MCP 环境 (Check)", "真实拉起并执行 JSON-RPC 握手验证");
    push("reverse:add-target", "登记逆向样本 (targets/)", `当前已登记 ${targetCount} 个目标`);
  }

  if (state.mode === "pentest" || state.mode === "reverse") {
    const swarmSnap = getSwarmHudSnapshot();
    const { config: swarmCfg } = resolveSwarmConfig(state.workspace?.workspaceDir);
    const modelHint = swarmCfg.defaultModel ? ` · 模型: ${swarmCfg.defaultModel}` : "";
    const swarmDesc =
      swarmSnap && state.workspace && swarmSnap.workspaceDir === state.workspace.workspaceDir
        ? `最近: ${swarmSnap.runId} (${swarmSnap.status} ${swarmSnap.completed}/${swarmSnap.total})${modelHint}`
        : `查看蜂群黑板、Worker 进度或配置模型${modelHint}`;
    push("swarm:monitor", "蜂群监控与模型配置 (Swarm)", swarmDesc);
  }

  push("switch-project", "打开 / 切换项目工作区", "从已有 Cyber 项目中选择");
  push("create-project", "新建项目工作区", "在工作区根目录下创建新任务");

  if (state.mode === "pentest") {
    push("switch-mode:reverse", "切换至「逆向」模式", "保持当前工作区，切换工具与视角");
  } else if (state.mode === "reverse") {
    push("switch-mode:pentest", "切换至「渗透」模式", "保持当前工作区，切换工具与视角");
  } else {
    push("switch-mode", "选择进入 Cyber 模式", "渗透 / 逆向");
  }

  if (state.mode !== null) {
    const uiSettings = readCyberSettings();
    push(
      "ui:toggle-hud",
      `HUD 状态条布局: ${uiSettings.hudCompact ? "紧凑单行" : "完整多行"}`,
      "点击切换紧凑/展开模式（持久化至 settings.json）",
    );
    push(
      "ui:toggle-anim",
      `开场动画策略: ${uiSettings.animations}`,
      "循环切换 first (仅首次) / always / off",
    );
    push("off", "退出 Cyber 模式", "恢复普通会话（保留工作区目录）");
  }

  const subtitleParts: string[] = [
    `模式: ${state.mode ? CYBER_MODES[state.mode].label : "未开启"}`,
    `工作区: ${state.workspace ? basename(state.workspace.workspaceDir) : "未绑定"}`,
  ];
  if (state.mode === "pentest") {
    const resolved = resolveExecution(state.workspace?.workspaceDir ?? null);
    subtitleParts.push(`Exec: ${resolved.env.name}`);
  } else if (state.mode === "reverse" && state.workspace) {
    const manifest = readManifest(state.workspace.workspaceDir);
    const latest = manifest?.targets[manifest.targets.length - 1];
    subtitleParts.push(`目标: ${latest ? latest.name : "无"}`);
  }

  const picked = await showSearchSelect(ctx, {
    title: "Cyber Control Hub",
    subtitle: subtitleParts.join("  ·  "),
    items,
    fallbackLabels,
    listLayout: { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 34 },
  });

  if (!picked) return { action: "cancel" };
  if (picked === "switch-project") return { action: "switch-project" };
  if (picked === "create-project") return { action: "create-project" };
  if (picked === "switch-mode") return { action: "switch-mode" };
  if (picked === "switch-mode:reverse") return { action: "switch-mode", mode: "reverse" };
  if (picked === "switch-mode:pentest") return { action: "switch-mode", mode: "pentest" };
  if (picked === "off") return { action: "off" };
  if (picked === "pentest:runtime") return { action: "pentest:runtime" };
  if (picked === "pentest:scope") return { action: "pentest:scope" };
  if (picked === "pentest:noise") return { action: "pentest:noise" };
  if (picked === "reverse:mcp-menu") return { action: "reverse:mcp-menu" };
  if (picked === "reverse:mcp-check") return { action: "reverse:mcp-check" };
  if (picked === "reverse:add-target") return { action: "reverse:add-target" };
  if (picked === "swarm:monitor") return { action: "swarm:monitor" };
  if (picked === "ui:toggle-hud") return { action: "ui:toggle-hud" };
  if (picked === "ui:toggle-anim") return { action: "ui:toggle-anim" };
  return { action: "cancel" };
}
