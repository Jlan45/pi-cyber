import { basename } from "node:path";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { makeCyberFramePainter, readCyberSettings } from "./cyber-theme.ts";
import { formatEnvironmentSummary, resolveExecution } from "./execution.ts";
import {
  CYBER_MODES,
  getReverseMcpSnapshot,
  getSwarmHudSnapshot,
  type CyberModeId,
  type ReverseMcpSnapshot,
  type ReverseMcpSnapshotItem,
  type SwarmHudSnapshot,
} from "./mode.ts";
import {
  readPentestAssets,
  readPentestFindings,
  summarizePentestCoverage,
} from "./pentest-ledger.ts";
import { readScope, type NoiseProfile } from "./scope.ts";
import { readManifest, type CyberWorkspaceState } from "./workspace.ts";

export const CYBER_WIDGET_KEY = "pi-cyber-bar";

export interface CyberWidgetState {
  mode: CyberModeId | null;
  workspace: CyberWorkspaceState | null;
}

export interface CyberHudData {
  mode: CyberModeId | null;
  projectLabel: string;
  hasWorkspace: boolean;
  pentest?: {
    execSummary: string;
    execType: "local" | "ssh";
    execError?: string;
    noise: NoiseProfile;
    inScopeCount: number;
    outOfScopeCount: number;
    inScopePreview: string[];
    assetsCount: number;
    coverageTotal: number;
    coverageGapsCount: number;
    findingsVerified: number;
    findingsCandidate: number;
  };
  reverse?: {
    latestTargetName?: string;
    targetCount: number;
    mcpSnapshot?: ReverseMcpSnapshot;
  };
  swarm?: SwarmHudSnapshot;
}

/**
 * Loads all disk-backed workspace/ledger/execution metadata once into a pure view-model
 * so `render(width)` performs zero filesystem I/O.
 */
export function loadCyberHudData(state: CyberWidgetState): CyberHudData {
  const projectLabel = state.workspace ? basename(state.workspace.workspaceDir) : "未绑定";
  const hasWorkspace = Boolean(state.workspace);
  const swarmSnap = getSwarmHudSnapshot();
  const matchingSwarm =
    swarmSnap &&
    state.workspace &&
    swarmSnap.workspaceDir === state.workspace.workspaceDir &&
    swarmSnap.mode === state.mode
      ? swarmSnap
      : undefined;

  if (state.mode === "pentest") {
    const resolved = resolveExecution(state.workspace?.workspaceDir ?? null);
    const scope = state.workspace ? readScope(state.workspace.workspaceDir) : null;
    const noise: NoiseProfile = scope?.noise_profile ?? "balanced";
    const assets = state.workspace ? readPentestAssets(state.workspace.workspaceDir) : [];
    const cov = state.workspace ? summarizePentestCoverage(state.workspace.workspaceDir) : null;
    const findings = state.workspace ? readPentestFindings(state.workspace.workspaceDir) : [];

    return {
      mode: state.mode,
      projectLabel,
      hasWorkspace,
      pentest: {
        execSummary: resolved.error ? resolved.error : formatEnvironmentSummary(resolved.env),
        execType: resolved.env.type,
        execError: resolved.error,
        noise,
        inScopeCount: scope?.in_scope.length ?? 0,
        outOfScopeCount: scope?.out_of_scope.length ?? 0,
        inScopePreview: scope ? scope.in_scope.slice(0, 3) : [],
        assetsCount: assets.length,
        coverageTotal: cov?.total ?? 0,
        coverageGapsCount: cov?.gaps.length ?? 0,
        findingsVerified: findings.filter((f) => f.status === "verified").length,
        findingsCandidate: findings.filter((f) => f.status === "candidate").length,
      },
      swarm: matchingSwarm,
    };
  }

  if (state.mode === "reverse") {
    const manifest = state.workspace ? readManifest(state.workspace.workspaceDir) : null;
    const targets = manifest?.targets ?? [];
    const latest = targets[targets.length - 1];
    return {
      mode: state.mode,
      projectLabel,
      hasWorkspace,
      reverse: {
        latestTargetName: latest?.name,
        targetCount: targets.length,
        mcpSnapshot: getReverseMcpSnapshot(),
      },
      swarm: matchingSwarm,
    };
  }

  return {
    mode: state.mode,
    projectLabel,
    hasWorkspace,
    swarm: matchingSwarm,
  };
}

function fg(theme: Theme | undefined, color: ThemeColor, text: string): string {
  if (!theme) return text;
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

function bold(theme: Theme | undefined, color: ThemeColor, text: string): string {
  if (!theme) return text;
  try {
    return theme.bold(theme.fg(color, text));
  } catch {
    return fg(theme, color, text);
  }
}

function fitBorderLine(
  open: string,
  close: string,
  left: string,
  right: string,
  width: number,
  border: (text: string) => string,
): string {
  const fixed = visibleWidth(open) + visibleWidth(close);
  if (width <= fixed) return truncateToWidth(border(open + close), width, "");

  let leftText = left;
  let rightText = right;
  const minGap = leftText && rightText ? 1 : 0;
  if (fixed + visibleWidth(leftText) + visibleWidth(rightText) + minGap > width) {
    rightText = "";
  }
  const maxLeft = Math.max(0, width - fixed - visibleWidth(rightText) - (rightText ? 1 : 0));
  if (visibleWidth(leftText) > maxLeft) {
    leftText = truncateToWidth(leftText, maxLeft, "…");
  }
  const dashCount = Math.max(0, width - fixed - visibleWidth(leftText) - visibleWidth(rightText));
  return `${border(open)}${leftText}${border("─".repeat(dashCount))}${rightText}${border(close)}`;
}

function frameRow(
  content: string,
  width: number,
  border: (text: string) => string,
): string {
  const innerWidth = Math.max(0, width - 4);
  const clipped =
    visibleWidth(content) > innerWidth ? truncateToWidth(content, innerWidth, "…") : content;
  const pad = Math.max(0, innerWidth - visibleWidth(clipped));
  return `${border("│ ")}${clipped}${" ".repeat(pad)}${border(" │")}`;
}

function wrapPlainText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];
  if (visibleWidth(text) <= maxWidth) return [text];

  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const ch of text) {
    const chWidth = visibleWidth(ch);
    if (currentWidth + chWidth > maxWidth && current.length > 0) {
      lines.push(current.trimEnd());
      const trimmed = ch === " " ? "" : ch;
      current = trimmed;
      currentWidth = visibleWidth(trimmed);
    } else {
      current += ch;
      currentWidth += chWidth;
    }
  }
  if (current.length > 0 || lines.length === 0) {
    lines.push(current.trimEnd());
  }
  return lines;
}

function wrapLabeledValue(
  label: string,
  plainText: string,
  innerWidth: number,
  theme?: Theme,
  valueColor: ThemeColor = "text",
): string[] {
  const labelStyled = fg(theme, "muted", label);
  const labelWidth = visibleWidth(label);
  const contentWidth = Math.max(8, innerWidth - labelWidth);
  const wrapped = wrapPlainText(plainText, contentWidth);
  const indent = " ".repeat(labelWidth);
  return wrapped.map((part, idx) => {
    const prefix = idx === 0 ? labelStyled : indent;
    return `${prefix}${fg(theme, valueColor, part)}`;
  });
}

function formatMcpChip(item: ReverseMcpSnapshotItem, theme?: Theme): string {
  if (item.status === "running") {
    return `${fg(theme, "success", "●")} ${fg(theme, "toolTitle", item.name)}`;
  }
  if (item.status === "starting") {
    return `${fg(theme, "warning", "◐")} ${fg(theme, "warning", item.name)}`;
  }
  if (item.status === "error") {
    return `${fg(theme, "error", "✗")} ${fg(theme, "error", item.name)}`;
  }
  return `${fg(theme, "dim", "○")} ${fg(theme, "dim", item.name)}`;
}

function wrapChipsRow(
  label: string,
  chips: string[],
  innerWidth: number,
  theme?: Theme,
): string[] {
  const labelStyled = fg(theme, "muted", label);
  const labelWidth = visibleWidth(label);
  const indent = " ".repeat(labelWidth);
  const sep = "   ";
  const sepWidth = 3;
  const maxContentWidth = Math.max(8, innerWidth - labelWidth);

  const lines: string[] = [];
  let line = "";
  let lineWidth = 0;

  for (const chip of chips) {
    const chipWidth = visibleWidth(chip);
    if (lineWidth === 0) {
      line = chip;
      lineWidth = chipWidth;
    } else if (lineWidth + sepWidth + chipWidth <= maxContentWidth) {
      line += `${sep}${chip}`;
      lineWidth += sepWidth + chipWidth;
    } else {
      lines.push(line);
      line = chip;
      lineWidth = chipWidth;
    }
  }
  if (line.length > 0) lines.push(line);

  return lines.map((content, idx) => `${idx === 0 ? labelStyled : indent}${content}`);
}

function formatHints(pairs: Array<[string, string]>, theme?: Theme): string {
  const sep = fg(theme, "dim", " · ");
  const body = pairs
    .map(([key, desc]) => `${fg(theme, "muted", key)} ${fg(theme, "dim", desc)}`)
    .join(sep);
  return ` ${body} `;
}

function isSwarmFresh(snap: SwarmHudSnapshot): boolean {
  if (snap.status === "running") return true;
  return snap.finishedAt ? Date.now() - Date.parse(snap.finishedAt) < 5 * 60_000 : true;
}

/**
 * Pure renderer turning a preloaded `CyberHudData` snapshot into exact-width framed widget lines.
 */
export function formatCyberStatusWidgetLines(
  width: number,
  data: CyberHudData,
  theme?: Theme,
  options?: { compact?: boolean },
): string[] {
  if (!data.mode || width <= 0) return [];
  const modeMeta = CYBER_MODES[data.mode];

  if (width < 24) {
    return [truncateToWidth(` CYBER · ${modeMeta.label}`, width, "…")];
  }

  const border = makeCyberFramePainter(theme, data.mode);
  const innerWidth = width - 4;
  const accentColor: ThemeColor = data.mode === "pentest" ? "success" : "accent";

  const topLeft = ` ${bold(theme, accentColor, `CYBER · ${modeMeta.label}`)}  ${fg(
    theme,
    data.hasWorkspace ? "muted" : "warning",
    data.projectLabel,
  )} `;

  let topRight = "";
  const bodyRows: string[] = [];
  const compactParts: string[] = [];

  if (data.mode === "pentest" && data.pentest) {
    const p = data.pentest;
    if (p.execError) {
      topRight = ` ${fg(theme, "error", `✗ EXEC · ${p.noise}`)} `;
      bodyRows.push(...wrapLabeledValue("环境  ", `${p.execError} [${p.noise}]`, innerWidth, theme, "error"));
      compactParts.push(fg(theme, "error", `✗ ${p.execError}`));
    } else if (p.execType === "ssh") {
      topRight = ` ${fg(theme, "warning", `● SSH · ${p.noise}`)} `;
      bodyRows.push(
        ...wrapLabeledValue(
          "环境  ",
          `${p.execSummary} · 噪音:${p.noise}`,
          innerWidth,
          theme,
          "warning",
        ),
      );
      compactParts.push(fg(theme, "warning", p.execSummary));
    } else {
      topRight = ` ${fg(theme, "dim", `○ LOCAL · ${p.noise}`)} `;
      bodyRows.push(
        ...wrapLabeledValue(
          "环境  ",
          `${p.execSummary} · 噪音:${p.noise}`,
          innerWidth,
          theme,
          "muted",
        ),
      );
      compactParts.push(fg(theme, "muted", p.execSummary));
    }

    if (data.hasWorkspace) {
      const ledgerSuffix =
        p.assetsCount > 0 || p.coverageTotal > 0 || p.findingsVerified + p.findingsCandidate > 0
          ? ` │ 资产 ${p.assetsCount} · 覆盖 ${p.coverageTotal}${p.coverageGapsCount > 0 ? `(缺口${p.coverageGapsCount})` : ""} · 漏洞 ${p.findingsVerified}✓/${p.findingsCandidate}?`
          : "";

      if (p.inScopeCount === 0 && p.outOfScopeCount === 0) {
        bodyRows.push(
          ...wrapLabeledValue(
            "范围  ",
            `尚未配置（直接说明目标或按 Alt+C 设置）${ledgerSuffix}`,
            innerWidth,
            theme,
            "warning",
          ),
        );
        compactParts.push(fg(theme, "warning", `范围未设${ledgerSuffix}`));
      } else {
        const preview = p.inScopePreview.join(", ") + (p.inScopeCount > 3 ? ", …" : "");
        const outStr = p.outOfScopeCount > 0 ? ` / ${p.outOfScopeCount} out` : "";
        const text = `${p.inScopeCount} in${outStr}${preview ? ` · ${preview}` : ""}${ledgerSuffix}`;
        bodyRows.push(...wrapLabeledValue("范围  ", text, innerWidth, theme, "success"));
        compactParts.push(fg(theme, "success", `${p.inScopeCount} in${outStr}${ledgerSuffix}`));
      }
    }
  } else if (data.mode === "reverse" && data.reverse) {
    const r = data.reverse;
    if (r.latestTargetName) {
      const countSuffix = r.targetCount > 1 ? ` (共 ${r.targetCount} 个)` : "";
      bodyRows.push(
        ...wrapLabeledValue("样本  ", `${r.latestTargetName}${countSuffix}`, innerWidth, theme, "accent"),
      );
      compactParts.push(fg(theme, "accent", `样本:${r.latestTargetName}${countSuffix}`));
    } else {
      bodyRows.push(
        ...wrapLabeledValue("样本  ", "尚未登记（直接拖入样本路径或按 Alt+C 登记）", innerWidth, theme, "warning"),
      );
      compactParts.push(fg(theme, "warning", "未登记样本"));
    }

    const snap = r.mcpSnapshot;
    if (snap && snap.items && snap.items.length > 0) {
      topRight = ` ${fg(
        theme,
        snap.running.length > 0 ? "success" : snap.error.length > 0 ? "error" : "muted",
        `${snap.running.length}/${snap.total} MCP`,
      )} `;
      const chips = snap.items.map((item) => formatMcpChip(item, theme));
      bodyRows.push(...wrapChipsRow("MCP   ", chips, innerWidth, theme));
      const activeChips = snap.items
        .filter((item) => item.status !== "stopped")
        .map((item) => formatMcpChip(item, theme));
      compactParts.push(
        activeChips.length > 0 ? activeChips.join(" ") : fg(theme, "dim", "MCP 待命"),
      );
    } else if (snap && (snap.running.length > 0 || snap.starting.length > 0 || snap.error.length > 0)) {
      topRight = ` ${fg(theme, "accent", `${snap.running.length}/${snap.total} MCP`)} `;
      const items: ReverseMcpSnapshotItem[] = [
        ...snap.running.map((name) => ({ name, status: "running" as const })),
        ...snap.starting.map((name) => ({ name, status: "starting" as const })),
        ...snap.error.map((name) => ({ name, status: "error" as const })),
      ];
      const chips = items.map((item) => formatMcpChip(item, theme));
      bodyRows.push(...wrapChipsRow("MCP   ", chips, innerWidth, theme));
      compactParts.push(chips.join(" "));
    } else {
      topRight = ` ${fg(theme, "dim", "MCP 待命")} `;
      bodyRows.push(
        ...wrapLabeledValue("MCP   ", "按 Alt+R 管理或启动（ida-pro / ghidra / rizin / jadx / apk / ipa）", innerWidth, theme, "dim"),
      );
      compactParts.push(fg(theme, "dim", "MCP 待命"));
    }
  }

  const swarmSnap = data.swarm;
  if (swarmSnap && isSwarmFresh(swarmSnap)) {
    const doneCount = swarmSnap.completed + swarmSnap.failed;
    if (swarmSnap.status === "running") {
      const activeList = swarmSnap.activeWorkers
        .slice(0, 3)
        .map((w) => `${w.id}${w.tool ? `(${w.tool})` : ""}`)
        .join(", ");
      const swarmText = `运行中 ${swarmSnap.running}/${swarmSnap.total} (完成 ${doneCount})${activeList ? ` · ${activeList}` : ""} · 事实 ${swarmSnap.facts} · 线索 ${swarmSnap.leads}`;
      bodyRows.push(...wrapLabeledValue("蜂群  ", swarmText, innerWidth, theme, "accent"));
      compactParts.push(fg(theme, "accent", `蜂群 ${swarmSnap.running}/${swarmSnap.total}`));
    } else {
      const conflictPart = swarmSnap.conflicts > 0 ? ` · 冲突 ${swarmSnap.conflicts}` : "";
      const swarmText = `${swarmSnap.status === "completed" ? "已完成" : swarmSnap.status} ${swarmSnap.completed}/${swarmSnap.total} · 事实 ${swarmSnap.facts} · 线索 ${swarmSnap.leads} · 提案 ${swarmSnap.proposals}${conflictPart}`;
      bodyRows.push(
        ...wrapLabeledValue(
          "蜂群  ",
          swarmText,
          innerWidth,
          theme,
          swarmSnap.failed > 0 || swarmSnap.conflicts > 0 ? "warning" : "success",
        ),
      );
      compactParts.push(
        fg(
          theme,
          swarmSnap.failed > 0 || swarmSnap.conflicts > 0 ? "warning" : "success",
          `蜂群 ${swarmSnap.completed}/${swarmSnap.total}`,
        ),
      );
    }
  }

  const resourceHint =
    data.mode === "pentest" ? "切环境" : data.mode === "reverse" ? "MCP 管理" : "资源";
  const hintCandidates = [
    formatHints(
      [
        ["Alt+C", "控制台"],
        ["Alt+R", resourceHint],
        ["Alt+M", "切模式"],
      ],
      theme,
    ),
    formatHints(
      [
        ["Alt+C", "控制台"],
        ["Alt+R", resourceHint],
      ],
      theme,
    ),
    formatHints([["Alt+C", "控制台"]], theme),
  ];
  const bottomLeft =
    hintCandidates.find((h) => visibleWidth(h) <= width - 4) ?? "";

  if (options?.compact) {
    const compactLine = compactParts.join(fg(theme, "dim", " │ "));
    return [
      fitBorderLine("╭─", "─╮", topLeft, topRight, width, border),
      frameRow(compactLine, width, border),
      fitBorderLine("╰─", "─╯", bottomLeft, "", width, border),
    ];
  }

  return [
    fitBorderLine("╭─", "─╮", topLeft, topRight, width, border),
    ...bodyRows.map((row) => frameRow(row, width, border)),
    fitBorderLine("╰─", "─╯", bottomLeft, "", width, border),
  ];
}

/**
 * Renders a rounded-frame multi-line Cyber HUD widget above the editor, wrapping labeled rows and
 * MCP status chips cleanly within `width`.
 */
export function renderCyberStatusWidgetLines(
  width: number,
  state: CyberWidgetState,
  theme?: Theme,
  options?: { compact?: boolean },
): string[] {
  return formatCyberStatusWidgetLines(width, loadCyberHudData(state), theme, options);
}

/** Backwards-compatible single-line helper returning the widget header line. */
export function renderCyberStatusBarLine(
  width: number,
  state: CyberWidgetState,
  theme?: Theme,
): string {
  return renderCyberStatusWidgetLines(width, state, theme)[0] ?? "";
}

/**
 * Installs or clears the rounded-frame Cyber HUD widget above the editor, preloading disk
 * metadata once per state refresh and caching formatted lines by `(width, appearance)`.
 */
export function updateCyberStatusWidget(
  ctx: ExtensionContext,
  state: CyberWidgetState,
): void {
  if (!ctx.hasUI || ctx.mode !== "tui") return;

  try {
    if (!state.mode) {
      ctx.ui.setWidget(CYBER_WIDGET_KEY, undefined);
      return;
    }

    const data = loadCyberHudData({
      mode: state.mode,
      workspace: state.workspace,
    });
    const compact = readCyberSettings().hudCompact;

    ctx.ui.setWidget(
      CYBER_WIDGET_KEY,
      (_tui, theme) => {
        let cached: { width: number; appearance?: string; lines: string[] } | null = null;
        return {
          render(width: number): string[] {
            const appearance = theme?.appearance;
            if (cached && cached.width === width && cached.appearance === appearance) {
              return cached.lines;
            }
            const lines = formatCyberStatusWidgetLines(width, data, theme, { compact });
            cached = { width, appearance, lines };
            return lines;
          },
          invalidate(): void {
            cached = null;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  } catch {
    // Widget rendering must never break agent execution or mode switching.
  }
}
