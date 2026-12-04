import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { shouldPlayCyberAnimation } from "./cyber-theme.ts";
import { applyCyberEditorStyle } from "./editor-style.ts";
import { playCyberEnterAnimation } from "./enter-animation.ts";

export type CyberModeId = "pentest" | "reverse" | "attribution" | "remediation";

/**
 * Pi loads each extension as its own module instance, so a file-level variable
 * is not shared. The footer is updated by whichever copy ran switchCyberMode,
 * while /runtime and /reverse-tools read another copy and think the mode is off.
 */
const CYBER_MODE_STATE_KEY = "__piCyberActiveMode";

function readBroadcastMode(): CyberModeId | null {
  const value = (globalThis as Record<string, unknown>)[CYBER_MODE_STATE_KEY];
  return value === "pentest" || value === "reverse" || value === "attribution" || value === "remediation"
    ? value
    : null;
}

function writeBroadcastMode(mode: CyberModeId | null): void {
  (globalThis as Record<string, unknown>)[CYBER_MODE_STATE_KEY] = mode;
}

/** Slash commands that stay hidden until a working mode is active. `/cyber` is the only entry. */
export const CYBER_ONLY_COMMANDS = [
  "pentest",
  "reverse",
  "attribution",
  "remediation",
  "runtime",
  "reverse-tools",
  "swarm",
] as const;

/** Commands that only make sense inside one specific mode. Others (mode switches) work in any mode. */
export const CYBER_MODE_COMMANDS: Partial<Record<string, CyberModeId>> = {
  runtime: "pentest",
  "reverse-tools": "reverse",
};

/** Coordinator tools exposed in modes that support Swarm execution. */
export const SWARM_COORDINATOR_TOOLS = [
  "swarm_dispatch",
  "swarm_status",
  "swarm_blackboard",
  "swarm_directive",
  "swarm_wait",
  "swarm_cancel",
] as const;

/** LLM tools per working mode. Only the active mode's tools are declared to the model. */
export const CYBER_TOOLS_BY_MODE: Record<CyberModeId, readonly string[]> = {
  pentest: [
    "pentest_set_scope",
    "pentest_check_scope",
    "pentest_add_target",
    "pentest_set_execution",
    "pentest_fetch",
    "pentest_record_assets",
    "pentest_record_coverage",
    "pentest_record_finding",
    "pentest_render_report",
    ...SWARM_COORDINATOR_TOOLS,
  ],
  reverse: [
    "reverse_add_target",
    "reverse_tool",
    "ghidra_wait_ready",
    ...SWARM_COORDINATOR_TOOLS,
  ],
  attribution: [],
  remediation: [],
};

/** Every cyber-only tool across modes (for hiding when no mode is active). */
export const CYBER_ONLY_TOOLS: readonly string[] = Object.values(CYBER_TOOLS_BY_MODE).flat();

export function getActiveCyberMode(): CyberModeId | null {
  return readBroadcastMode();
}

export function isCyberModeActive(): boolean {
  return readBroadcastMode() !== null;
}

/**
 * Returns true (and tells the user) when the command is not allowed right now.
 * Without `mode`, any working mode is enough; with `mode`, that exact mode must be active.
 */
export function refuseOutsideCyberMode(
  ctx: { ui: { notify: (message: string, type?: "info" | "warning" | "error") => void } },
  mode?: CyberModeId,
): boolean {
  const current = readBroadcastMode();
  if (current === null) {
    ctx.ui.notify("请使用 /cyber 进入工作模式。", "warning");
    return true;
  }
  if (mode && current !== mode) {
    ctx.ui.notify(
      `该命令只在「${CYBER_MODES[mode].label}」模式可用，当前是「${CYBER_MODES[current].label}」。用 /cyber ${mode} 切换。`,
      "warning",
    );
    return true;
  }
  return false;
}

/** Throws when a mode-specific tool is called outside its mode. Tools never switch modes on their own. */
export function requireCyberMode(mode: CyberModeId): void {
  const current = readBroadcastMode();
  if (current !== mode) {
    throw new Error(
      `当前${current ? `是「${CYBER_MODES[current].label}」模式` : "未进入工作模式"}，该工具只在「${CYBER_MODES[mode].label}」模式可用。请先让用户执行 /cyber ${mode}。`,
    );
  }
}

/** Show only the active mode's tools to the model. Other active tools stay as they are. */
export function syncCyberToolSurface(pi: ExtensionAPI): void {
  const active = new Set(pi.getActiveTools());
  for (const name of CYBER_ONLY_TOOLS) active.delete(name);
  const mode = readBroadcastMode();
  if (mode) {
    for (const name of CYBER_TOOLS_BY_MODE[mode]) active.add(name);
  }
  pi.setActiveTools([...active]);
}

export interface CyberModeMeta {
  id: CyberModeId;
  label: string;
  description: string;
  command: string;
  /** False for modes that only exist as a placeholder: they are not offered in the selector. */
  implemented: boolean;
}

export const CYBER_MODE_EVENT = "pi-cyber:mode-change";
export const CYBER_STATUS_KEY = "pi-cyber-mode";
/** Event payload when a shared engagement workspace is bound / cleared. */
export const CYBER_WORKSPACE_EVENT = "pi-cyber:workspace-change";
/** Event emitted when the Cyber status bar widget should re-render. */
export const CYBER_UI_REFRESH_EVENT = "pi-cyber:ui-refresh";
/** Cross-extension UI / lifecycle action requests dispatched from core hub or hotkeys. */
export const CYBER_ACTION_EVENT = "pi-cyber:action";

export type CyberActionPayload =
  | { action: "pentest:runtime"; ctx: ExtensionContext }
  | { action: "pentest:scope"; ctx: ExtensionContext }
  | { action: "pentest:noise"; ctx: ExtensionContext }
  | { action: "reverse:mcp-menu"; ctx: ExtensionContext }
  | { action: "reverse:mcp-check"; ctx: ExtensionContext; name?: string }
  | { action: "reverse:auto-start"; ctx: ExtensionContext; targetPath: string; targetName?: string }
  | { action: "swarm:monitor"; ctx: ExtensionContext };

const REVERSE_MCP_SUMMARY_KEY = "__piCyberReverseMcpSummary";
const REVERSE_MCP_SNAPSHOT_KEY = "__piCyberReverseMcpSnapshot";
const SWARM_HUD_SNAPSHOT_KEY = "__piCyberSwarmHudSnapshot";

export interface SwarmHudWorkerItem {
  id: string;
  role: string;
  tool?: string;
}

export interface SwarmHudSnapshot {
  runId: string;
  workspaceDir: string;
  mode: "pentest" | "reverse";
  status: "running" | "completed" | "failed" | "cancelled";
  total: number;
  running: number;
  completed: number;
  failed: number;
  activeWorkers: SwarmHudWorkerItem[];
  facts: number;
  leads: number;
  proposals: number;
  conflicts: number;
  startedAt: string;
  finishedAt?: string;
}

export function setSwarmHudSnapshot(snapshot: SwarmHudSnapshot | undefined): void {
  (globalThis as Record<string, unknown>)[SWARM_HUD_SNAPSHOT_KEY] = snapshot;
}

export function getSwarmHudSnapshot(): SwarmHudSnapshot | undefined {
  const val = (globalThis as Record<string, unknown>)[SWARM_HUD_SNAPSHOT_KEY];
  if (!val || typeof val !== "object") return undefined;
  return val as SwarmHudSnapshot;
}

export interface ReverseMcpSnapshotItem {
  name: string;
  status: "stopped" | "starting" | "running" | "error";
}

export interface ReverseMcpSnapshot {
  running: string[];
  starting: string[];
  error: string[];
  total: number;
  items?: ReverseMcpSnapshotItem[];
}

/** Share reverse MCP indicator text across isolated Pi extension module copies. */
export function setReverseMcpStatusSummary(summary: string | undefined): void {
  (globalThis as Record<string, unknown>)[REVERSE_MCP_SUMMARY_KEY] = summary;
}

export function getReverseMcpStatusSummary(): string | undefined {
  const val = (globalThis as Record<string, unknown>)[REVERSE_MCP_SUMMARY_KEY];
  return typeof val === "string" && val.trim() ? val : undefined;
}

/** Share structured reverse MCP status lists across isolated Pi extension module copies. */
export function setReverseMcpSnapshot(snapshot: ReverseMcpSnapshot | undefined): void {
  (globalThis as Record<string, unknown>)[REVERSE_MCP_SNAPSHOT_KEY] = snapshot;
}

export function getReverseMcpSnapshot(): ReverseMcpSnapshot | undefined {
  const val = (globalThis as Record<string, unknown>)[REVERSE_MCP_SNAPSHOT_KEY];
  if (!val || typeof val !== "object") return undefined;
  return val as ReverseMcpSnapshot;
}

export const CYBER_MODES: Record<CyberModeId, CyberModeMeta> = {
  pentest: {
    id: "pentest",
    label: "渗透",
    description: "渗透测试模式：信息收集、漏洞验证与安全评估",
    command: "pentest",
    implemented: true,
  },
  reverse: {
    id: "reverse",
    label: "逆向",
    description: "逆向工程模式：二进制分析、反编译与协议还原",
    command: "reverse",
    implemented: true,
  },
  attribution: {
    id: "attribution",
    label: "溯源",
    description: "溯源取证模式：日志分析、攻击链还原与 IOC 关联",
    command: "attribution",
    implemented: false,
  },
  remediation: {
    id: "remediation",
    label: "漏洞修复",
    description: "漏洞修复模式：补丁生成、安全加固与回归验证",
    command: "remediation",
    implemented: false,
  },
};

export function isCyberModeId(value: string): value is CyberModeId {
  return value in CYBER_MODES;
}

export interface ModeModuleContext {
  isActive: () => boolean;
}

export interface ModeModuleOptions {
  onCommand?: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
  /** Optional per-invocation switch options (e.g. skip boot animation before a session migrate). */
  resolveSwitchOptions?: (
    args: string,
    ctx: ExtensionCommandContext,
  ) => SwitchCyberModeOptions | undefined;
}

/**
 * Registers a cyber working-mode extension with a shared mode-switch command and active state tracking.
 */
export function registerModeModule(
  pi: ExtensionAPI,
  meta: CyberModeMeta,
  setup?: (pi: ExtensionAPI, modeCtx: ModeModuleContext) => void,
  options?: ModeModuleOptions,
): void {
  let active = false;

  pi.events.on(CYBER_MODE_EVENT, (data) => {
    const next =
      data && typeof data === "object" && "mode" in data
        ? (data as { mode: CyberModeId | null }).mode
        : (data as CyberModeId | null);
    active = next === meta.id;
  });

  pi.registerCommand(meta.command, {
    description: meta.description,
    handler: async (args, ctx) => {
      if (!meta.implemented) {
        ctx.ui.notify(`「${meta.label}」模式还没有实现。`, "warning");
        return;
      }
      if (refuseOutsideCyberMode(ctx)) return;
      await switchCyberMode(pi, ctx, meta.id, options?.resolveSwitchOptions?.(args, ctx));
      await options?.onCommand?.(args, ctx);
    },
  });

  setup?.(pi, { isActive: () => active });
}

export interface SwitchCyberModeOptions {
  /** Engagement / workspace name shown in footer, e.g. `acme-web-20261118`. */
  engagementName?: string;
  /** Suppress the toast notification (useful during session restore). */
  silent?: boolean;
  /** Skip the enter-mode boot overlay (e.g. tool auto-activate during agent turns). */
  skipAnimation?: boolean;
  /** Skip persisting activeMode to workspace manifest (used when clearing stale process-wide mode). */
  skipManifestUpdate?: boolean;
}

/**
 * Broadcasts a working-mode change across loaded pi-cyber extensions and updates the footer status.
 * When entering a different mode in TUI (and not silent), plays a short boot overlay.
 */
export async function switchCyberMode(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  mode: CyberModeId | null,
  options?: SwitchCyberModeOptions,
): Promise<void> {
  const modeChanged = mode !== readBroadcastMode();
  writeBroadcastMode(mode);
  pi.events.emit(CYBER_MODE_EVENT, { mode, skipManifestUpdate: options?.skipManifestUpdate === true });

  if (mode === null) {
    applyCyberEditorStyle(ctx, false);
    ctx.ui.setStatus(CYBER_STATUS_KEY, undefined);
    syncCyberToolSurface(pi);
    if (!options?.silent) {
      ctx.ui.notify("已退出网络安全工作模式", "info");
    }
    return;
  }

  const meta = CYBER_MODES[mode];
  const suffix = options?.engagementName ? ` (${options.engagementName})` : ` (${meta.id})`;
  ctx.ui.setStatus(CYBER_STATUS_KEY, `Cyber: ${meta.label}${suffix}`);
  applyCyberEditorStyle(ctx, true, mode);

  const shouldAnimate =
    modeChanged &&
    !options?.silent &&
    !options?.skipAnimation &&
    ctx.mode === "tui" &&
    shouldPlayCyberAnimation(`mode:${mode}`);
  if (shouldAnimate) {
    try {
      await playCyberEnterAnimation(ctx, mode, options?.engagementName);
    } catch {
      // Animation must never take down the session / mode switch.
      try {
        ctx.ui.setWidget("pi-cyber-enter", undefined);
      } catch {
        /* ignore */
      }
    }
  }

  syncCyberToolSurface(pi);

  if (!options?.silent) {
    ctx.ui.notify(`已切换至「${meta.label}」工作模式`, "info");
  }
}

/**
 * Updates footer status text for the current mode with an engagement name.
 */
export function setCyberStatusLabel(
  ctx: ExtensionContext,
  mode: CyberModeId | null,
  engagementName?: string,
): void {
  if (mode === null) {
    ctx.ui.setStatus(CYBER_STATUS_KEY, undefined);
    return;
  }
  const meta = CYBER_MODES[mode];
  const suffix = engagementName ? ` (${engagementName})` : ` (${meta.id})`;
  ctx.ui.setStatus(CYBER_STATUS_KEY, `Cyber: ${meta.label}${suffix}`);
}
