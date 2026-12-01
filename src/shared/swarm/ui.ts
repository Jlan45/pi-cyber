import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
  type SelectItem,
} from "@earendil-works/pi-tui";
import {
  showCyberConfirm,
  showCyberInput,
  showSearchSelect,
} from "../cyber-selector.ts";
import { makeCyberFramePainter } from "../cyber-theme.ts";
import { CYBER_UI_REFRESH_EVENT } from "../mode.ts";
import {
  formatSwarmConfigSummary,
  getGlobalSwarmConfigPath,
  getWorkspaceSwarmConfigPath,
  readSwarmConfigFile,
  resolveSwarmConfig,
  VALID_THINKING_LEVELS,
  writeSwarmConfigFile,
  type SwarmConfigFile,
} from "./config.ts";
import { getSwarmManager, type SwarmManager } from "./orchestrator.ts";
import { getRolesForMode } from "./profiles.ts";
import type {
  SwarmMode,
  SwarmRunSummary,
  SwarmWorkerRole,
  SwarmWorkerState,
} from "./types.ts";

export const SWARM_DASHBOARD_WIDTH = 92;
export const SWARM_DASHBOARD_HEIGHT = 24;

type DashboardTab = "workers" | "facts" | "leads" | "proposals" | "runs";

const TABS: Array<{ id: DashboardTab; key: string; label: string }> = [
  { id: "workers", key: "1", label: "Workers" },
  { id: "facts", key: "2", label: "Facts" },
  { id: "leads", key: "3", label: "Leads" },
  { id: "proposals", key: "4", label: "Proposals" },
  { id: "runs", key: "5", label: "Runs" },
];

export type SwarmDashboardAction =
  | { action: "close" }
  | { action: "models" }
  | { action: "directive"; runId: string }
  | { action: "cancel-worker"; runId: string; workerId: string }
  | { action: "cancel-run"; runId: string };

type TuiHandle = { requestRender: () => void };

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

function exactWidth(text: string, width: number): string {
  if (width <= 0) return "";
  const vis = visibleWidth(text);
  if (vis > width) return truncateToWidth(text, width, "…");
  if (vis < width) return text + " ".repeat(width - vis);
  return text;
}

function fitBorder(
  open: string,
  close: string,
  left: string,
  right: string,
  width: number,
  border: (text: string) => string,
): string {
  const fixed = visibleWidth(open) + visibleWidth(close);
  if (width <= fixed) return truncateToWidth(border(open + close), Math.max(1, width), "");
  let l = left;
  let r = right;
  if (l && r && fixed + visibleWidth(l) + 1 + visibleWidth(r) > width) {
    r = "";
  }
  const maxLeft = Math.max(0, width - fixed - visibleWidth(r) - (r ? 1 : 0));
  if (visibleWidth(l) > maxLeft) {
    l = truncateToWidth(l, maxLeft, "…");
  }
  const dashes = Math.max(0, width - fixed - visibleWidth(l) - visibleWidth(r));
  return `${border(open)}${l}${border("─".repeat(dashes))}${r}${border(close)}`;
}

function wrapLines(text: string, maxWidth: number): string[] {
  const safe = Math.max(8, maxWidth);
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw) {
      out.push("");
      continue;
    }
    if (visibleWidth(raw) <= safe) {
      out.push(raw);
      continue;
    }
    let cur = "";
    let curW = 0;
    for (const ch of raw) {
      const cw = visibleWidth(ch);
      if (curW + cw > safe && cur.length > 0) {
        out.push(cur);
        cur = ch === " " ? "" : ch;
        curW = visibleWidth(cur);
      } else {
        cur += ch;
        curW += cw;
      }
    }
    if (cur.length > 0) out.push(cur);
  }
  return out;
}

function workerStatusGlyph(
  status: SwarmWorkerState["status"],
  theme?: Theme,
): string {
  if (status === "running") return fg(theme, "accent", "◐");
  if (status === "completed") return fg(theme, "success", "●");
  if (status === "queued") return fg(theme, "dim", "○");
  if (status === "cancelled") return fg(theme, "warning", "⊘");
  return fg(theme, "error", "✗");
}

function runStatusGlyph(status: SwarmRunSummary["status"], theme?: Theme): string {
  if (status === "running") return fg(theme, "accent", "◐");
  if (status === "completed") return fg(theme, "success", "●");
  if (status === "cancelled") return fg(theme, "warning", "⊘");
  return fg(theme, "error", "✗");
}

/**
 * Real-time fixed-height split-pane Swarm Dashboard overlay supporting live worker tracking,
 * scrollable Facts/Conflicts/Leads, interactive Proposal approval (`a`/`r`), and Run switching.
 */
export class SwarmDashboardOverlay implements Focusable {
  private readonly tui: TuiHandle;
  private readonly theme: Theme | undefined;
  private readonly manager: SwarmManager;
  private readonly workspaceDir: string | null;
  private readonly mode: SwarmMode | null | undefined;
  private readonly onAction: (req: SwarmDashboardAction) => void;
  private readonly unsubRefresh?: () => void;

  private activeRunId: string | undefined;
  private tab: DashboardTab = "workers";
  private workerIdx = 0;
  private listScroll = 0;
  private detailScroll = 0;
  private tabScroll = 0;
  private proposalIdx = 0;
  private runIdx = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private settled = false;
  private _focused = true;

  get focused(): boolean {
    return this._focused;
  }

  set focused(val: boolean) {
    this._focused = val;
  }

  constructor(
    tui: TuiHandle,
    theme: Theme | undefined,
    options: {
      manager: SwarmManager;
      workspaceDir: string | null;
      mode?: SwarmMode | null;
      initialRunId?: string;
      initialTab?: DashboardTab;
      subscribeRefresh?: (cb: () => void) => () => void;
      onAction: (req: SwarmDashboardAction) => void;
    },
  ) {
    this.tui = tui;
    this.theme = theme;
    this.manager = options.manager;
    this.workspaceDir = options.workspaceDir;
    this.mode = options.mode;
    this.activeRunId = options.initialRunId;
    if (options.initialTab) this.tab = options.initialTab;
    this.onAction = options.onAction;

    if (options.subscribeRefresh) {
      this.unsubRefresh = options.subscribeRefresh(() => {
        if (!this.settled) this.tui.requestRender();
      });
    }

    this.pollTimer = setInterval(() => {
      if (this.settled) {
        this.stopTimers();
        return;
      }
      const run = this.getActiveRun();
      if (run?.status === "running") {
        this.tui.requestRender();
      }
    }, 1000);
    this.pollTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.unsubRefresh?.();
  }

  dispose(): void {
    this.stopTimers();
  }

  invalidate(): void {}

  private finish(req: SwarmDashboardAction): void {
    if (this.settled) return;
    this.settled = true;
    this.stopTimers();
    this.onAction(req);
  }

  private getRuns(): SwarmRunSummary[] {
    return this.manager.listRuns(this.workspaceDir ?? undefined);
  }

  private getActiveRun(): SwarmRunSummary | null {
    if (this.activeRunId) {
      const found = this.manager.getRunSummary(this.activeRunId, this.workspaceDir ?? undefined);
      if (found) return found;
    }
    const runs = this.getRuns();
    if (runs.length > 0) {
      this.activeRunId = runs[0]!.runId;
      return runs[0]!;
    }
    return null;
  }

  handleInput(data: string): void {
    if (this.settled) return;

    if (data === "\x03" || matchesKey(data, "escape") || data === "q" || data === "Q") {
      this.finish({ action: "close" });
      return;
    }

    // Tab switching via number keys or left/right
    if (data >= "1" && data <= "5") {
      const next = TABS[Number.parseInt(data, 10) - 1];
      if (next) {
        this.tab = next.id;
        this.tabScroll = 0;
        this.detailScroll = 0;
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "left") || data === "h") {
      const idx = TABS.findIndex((t) => t.id === this.tab);
      this.tab = TABS[(idx - 1 + TABS.length) % TABS.length]!.id;
      this.tabScroll = 0;
      this.detailScroll = 0;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "right") || data === "l" || matchesKey(data, "tab")) {
      const idx = TABS.findIndex((t) => t.id === this.tab);
      this.tab = TABS[(idx + 1) % TABS.length]!.id;
      this.tabScroll = 0;
      this.detailScroll = 0;
      this.tui.requestRender();
      return;
    }

    if (data === "m" || data === "M") {
      this.finish({ action: "models" });
      return;
    }

    const run = this.getActiveRun();
    if ((data === "d" || data === "D") && run && run.status === "running") {
      this.finish({ action: "directive", runId: run.runId });
      return;
    }
    if ((data === "x" || data === "X") && run && run.status === "running") {
      this.finish({ action: "cancel-run", runId: run.runId });
      return;
    }
    if ((data === "k" || data === "K") && run && run.status === "running") {
      const w = run.workers[this.workerIdx];
      if (w && (w.status === "running" || w.status === "queued")) {
        this.finish({ action: "cancel-worker", runId: run.runId, workerId: w.workerId });
      }
      return;
    }

    if (this.tab === "workers") {
      const workers = run?.workers ?? [];
      if (matchesKey(data, "up") || data === "k") {
        if (workers.length > 0) {
          this.workerIdx = (this.workerIdx - 1 + workers.length) % workers.length;
          this.detailScroll = 0;
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "down") || data === "j") {
        if (workers.length > 0) {
          this.workerIdx = (this.workerIdx + 1) % workers.length;
          this.detailScroll = 0;
          this.tui.requestRender();
        }
        return;
      }
      if (data === "[" || matchesKey(data, "pageUp")) {
        this.detailScroll = Math.max(0, this.detailScroll - 4);
        this.tui.requestRender();
        return;
      }
      if (data === "]" || matchesKey(data, "pageDown")) {
        this.detailScroll += 4;
        this.tui.requestRender();
        return;
      }
      return;
    }

    if (this.tab === "proposals" && run) {
      const proposals = run.snapshot.proposals;
      if (matchesKey(data, "up")) {
        if (proposals.length > 0) {
          this.proposalIdx = (this.proposalIdx - 1 + proposals.length) % proposals.length;
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "down")) {
        if (proposals.length > 0) {
          this.proposalIdx = (this.proposalIdx + 1) % proposals.length;
          this.tui.requestRender();
        }
        return;
      }
      if (data === "a" || data === "A") {
        const p = proposals[this.proposalIdx];
        if (p) {
          this.manager.updateProposalStatus(run.runId, p.seq, "applied", this.workspaceDir ?? undefined);
          this.tui.requestRender();
        }
        return;
      }
      if (data === "r" || data === "R") {
        const p = proposals[this.proposalIdx];
        if (p) {
          this.manager.updateProposalStatus(run.runId, p.seq, "rejected", this.workspaceDir ?? undefined);
          this.tui.requestRender();
        }
        return;
      }
      return;
    }

    if (this.tab === "runs") {
      const runs = this.getRuns();
      if (matchesKey(data, "up")) {
        if (runs.length > 0) {
          this.runIdx = (this.runIdx - 1 + runs.length) % runs.length;
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "down")) {
        if (runs.length > 0) {
          this.runIdx = (this.runIdx + 1) % runs.length;
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "return")) {
        const picked = runs[this.runIdx];
        if (picked) {
          this.activeRunId = picked.runId;
          this.workerIdx = 0;
          this.listScroll = 0;
          this.detailScroll = 0;
          this.tab = "workers";
          this.tui.requestRender();
        }
        return;
      }
      return;
    }

    // Facts / Leads scrolling
    if (matchesKey(data, "up")) {
      this.tabScroll = Math.max(0, this.tabScroll - 1);
      this.tui.requestRender();
    } else if (matchesKey(data, "down")) {
      this.tabScroll += 1;
      this.tui.requestRender();
    } else if (matchesKey(data, "pageUp")) {
      this.tabScroll = Math.max(0, this.tabScroll - 8);
      this.tui.requestRender();
    } else if (matchesKey(data, "pageDown")) {
      this.tabScroll += 8;
      this.tui.requestRender();
    }
  }

  private renderTabBar(run: SwarmRunSummary | null, innerW: number): string {
    const counts: Record<DashboardTab, number> = {
      workers: run?.workers.length ?? 0,
      facts: run?.snapshot.facts.length ?? 0,
      leads: run?.snapshot.leads.length ?? 0,
      proposals: run?.snapshot.proposals.length ?? 0,
      runs: this.getRuns().length,
    };

    const chips = TABS.map((t) => {
      const active = this.tab === t.id;
      const label = `${t.key}:${t.label}(${counts[t.id]})`;
      if (active && this.theme) {
        return this.theme.style(` ${label} `, {
          fg: this.theme.colors.accent,
          bg: this.theme.colors.selectedBg,
          bold: true,
        });
      }
      return active ? `[${label}]` : fg(this.theme, "dim", ` ${label} `);
    });
    return exactWidth(chips.join(" "), innerW);
  }

  private buildWorkerDetailLines(w: SwarmWorkerState | undefined, run: SwarmRunSummary, rightW: number): string[] {
    if (!w) {
      return [fg(this.theme, "dim", "暂无 Worker 记录")];
    }
    const modelStr = w.resolvedModel
      ? `${w.resolvedModel} (${w.thinkingLevel ?? "low"}${w.modelSource ? `, ${w.modelSource}` : ""})`
      : "默认会话模型";
    const out: string[] = [
      bold(this.theme, "accent", `${w.workerId} · ${w.title}`),
      fg(this.theme, "dim", "─".repeat(Math.max(8, rightW))),
      `${fg(this.theme, "muted", "角色   ")}${fg(this.theme, "text", w.role)}`,
      `${fg(this.theme, "muted", "状态   ")}${workerStatusGlyph(w.status, this.theme)} ${fg(this.theme, "text", w.status)}${w.stopReason ? fg(this.theme, "dim", ` (${w.stopReason})`) : ""}`,
      `${fg(this.theme, "muted", "模型   ")}${fg(this.theme, "text", modelStr)}`,
      `${fg(this.theme, "muted", "进度   ")}${fg(this.theme, "text", `turns=${w.turns} · tools=${w.toolCalls}${w.currentTool ? ` · running=${w.currentTool}` : ""}`)}`,
    ];
    if (w.modelWarning) {
      out.push(...wrapLines(`⚠ ${w.modelWarning}`, rightW).map((l) => fg(this.theme, "warning", l)));
    }
    if (w.error) {
      out.push(...wrapLines(`✗ 错误: ${w.error}`, rightW).map((l) => fg(this.theme, "error", l)));
    }
    out.push(fg(this.theme, "dim", "─".repeat(Math.max(8, rightW))));
    const summaryText = w.summary?.trim() || (w.status === "running" ? "Worker 正在执行分析任务…" : "(暂无文本摘要)");
    out.push(...wrapLines(summaryText, rightW).map((l) => fg(this.theme, "text", l)));
    out.push("", fg(this.theme, "dim", `产物: ${w.artifactDir}`));
    out.push(fg(this.theme, "dim", `黑板: seq=#${run.snapshot.seq} · facts=${run.snapshot.facts.length} · conflicts=${run.snapshot.conflicts.length}`));
    return out;
  }

  private renderBodyRows(run: SwarmRunSummary | null, width: number, bodyRows: number, border: (s: string) => string): string[] {
    const innerW = width - 4;
    if (!run && this.tab !== "runs") {
      const empty = [
        "",
        fg(this.theme, "muted", "  当前工作区暂无蜂群运行记录。"),
        fg(this.theme, "dim", "  可按 [M] 配置蜂群默认/角色模型，或在对话中让助手调用 swarm_dispatch。"),
      ];
      return Array.from({ length: bodyRows }, (_, r) =>
        `${border("│ ")}${exactWidth(empty[r] ?? "", innerW)}${border(" │")}`,
      );
    }

    if (this.tab === "workers" && run) {
      const workers = run.workers;
      if (this.workerIdx >= workers.length) this.workerIdx = Math.max(0, workers.length - 1);

      if (width >= 68) {
        const leftW = Math.min(34, Math.max(24, Math.floor((width - 3) * 0.38)));
        const rightW = width - 3 - leftW;
        const leftInnerW = Math.max(8, leftW - 2);
        const rightInnerW = Math.max(10, rightW - 2);

        if (this.workerIdx < this.listScroll) this.listScroll = this.workerIdx;
        else if (this.workerIdx >= this.listScroll + bodyRows) {
          this.listScroll = this.workerIdx - bodyRows + 1;
        }

        const detailAll = this.buildWorkerDetailLines(workers[this.workerIdx], run, rightInnerW);
        const maxDetailScroll = Math.max(0, detailAll.length - bodyRows);
        if (this.detailScroll > maxDetailScroll) this.detailScroll = maxDetailScroll;
        const detailVisible = detailAll.slice(this.detailScroll, this.detailScroll + bodyRows);

        const rows: string[] = [];
        for (let r = 0; r < bodyRows; r += 1) {
          const w = workers[this.listScroll + r];
          let leftText = " ".repeat(leftInnerW);
          if (w) {
            const sel = this.listScroll + r === this.workerIdx;
            const ptr = sel ? fg(this.theme, "accent", "▸ ") : "  ";
            const glyph = workerStatusGlyph(w.status, this.theme);
            const toolSuffix = w.currentTool ? ` (${w.currentTool})` : ` t=${w.turns}`;
            const label = sel
              ? bold(this.theme, "accent", w.workerId)
              : fg(this.theme, "text", w.workerId);
            leftText = exactWidth(`${ptr}${glyph} ${label}${fg(this.theme, "dim", toolSuffix)}`, leftInnerW);
          }
          const rightText = exactWidth(detailVisible[r] ?? "", rightInnerW);
          rows.push(`${border("│")} ${leftText} ${border("│")} ${rightText} ${border("│")}`);
        }
        return rows;
      }

      // Narrow stacked fallback
      const w = workers[this.workerIdx];
      const detail = this.buildWorkerDetailLines(w, run, innerW);
      return Array.from({ length: bodyRows }, (_, r) =>
        `${border("│ ")}${exactWidth(detail[r] ?? "", innerW)}${border(" │")}`,
      );
    }

    const lines: string[] = [];
    if (this.tab === "facts" && run) {
      if (run.snapshot.conflicts.length > 0) {
        lines.push(bold(this.theme, "warning", `⚠ 冲突仲裁项 (${run.snapshot.conflicts.length})`));
        for (const c of run.snapshot.conflicts) {
          lines.push(...wrapLines(`! key=${c.key}: ${c.summaries.join(" VS ")}`, innerW).map((l) => fg(this.theme, "warning", l)));
        }
        lines.push("");
      }
      if (run.snapshot.facts.length === 0) {
        lines.push(fg(this.theme, "dim", "暂无已发布 Fact。"));
      } else {
        for (const f of run.snapshot.facts) {
          const header = `#${f.seq} [${f.topic}] ${f.key} (${f.author}${f.confirmations > 1 ? ` ×${f.confirmations}` : ""}${f.conflict ? " CONFLICT" : ""})`;
          lines.push(fg(this.theme, f.conflict ? "warning" : "accent", header));
          lines.push(...wrapLines(`  ${f.summary}`, innerW).map((l) => fg(this.theme, "text", l)));
        }
      }
    } else if (this.tab === "leads" && run) {
      if (run.snapshot.leads.length === 0) {
        lines.push(fg(this.theme, "dim", "暂无交接线索 Lead。"));
      } else {
        const sorted = [...run.snapshot.leads].sort((a, b) =>
          a.priority === b.priority ? a.seq - b.seq : a.priority === "high" ? -1 : 1,
        );
        for (const l of sorted) {
          const tag = `#${l.seq} [${l.priority.toUpperCase()}] ${l.author} -> ${l.targetRole ?? "coordinator"}`;
          lines.push(fg(this.theme, l.priority === "high" ? "warning" : "accent", tag));
          lines.push(...wrapLines(`  ${l.summary} | next: ${l.nextAction}`, innerW).map((s) => fg(this.theme, "text", s)));
        }
      }
    } else if (this.tab === "proposals" && run) {
      const props = run.snapshot.proposals;
      if (props.length === 0) {
        lines.push(fg(this.theme, "dim", "暂无写操作提案 Proposal。"));
      } else {
        if (this.proposalIdx >= props.length) this.proposalIdx = Math.max(0, props.length - 1);
        for (let i = 0; i < props.length; i += 1) {
          const p = props[i]!;
          const sel = i === this.proposalIdx;
          const ptr = sel ? fg(this.theme, "accent", "▸ ") : "  ";
          const stColor: ThemeColor =
            p.status === "applied" ? "success" : p.status === "rejected" ? "error" : "warning";
          lines.push(`${ptr}${fg(this.theme, stColor, `[${p.status}]`)} #${p.seq} ${bold(this.theme, "text", `${p.action} @ ${p.target}`)} (${p.author})`);
          lines.push(...wrapLines(`    依据: ${p.rationale}`, innerW).map((s) => fg(this.theme, "dim", s)));
        }
      }
    } else if (this.tab === "runs") {
      const runs = this.getRuns();
      if (runs.length === 0) {
        lines.push(fg(this.theme, "dim", "暂无历史蜂群记录。"));
      } else {
        if (this.runIdx >= runs.length) this.runIdx = Math.max(0, runs.length - 1);
        for (let i = 0; i < runs.length; i += 1) {
          const r = runs[i]!;
          const sel = i === this.runIdx;
          const isCur = r.runId === run?.runId;
          const ptr = sel ? fg(this.theme, "accent", "▸ ") : "  ";
          const mark = isCur ? fg(this.theme, "success", "●") : runStatusGlyph(r.status, this.theme);
          const done = r.workers.filter((w) => w.status === "completed").length;
          lines.push(`${ptr}${mark} ${bold(this.theme, sel ? "accent" : "text", r.runId)} [${r.mode}/${r.status}] ${done}/${r.workers.length} · ${r.goal}`);
        }
      }
    }

    const maxScroll = Math.max(0, lines.length - bodyRows);
    if (this.tabScroll > maxScroll) this.tabScroll = maxScroll;
    const visible = lines.slice(this.tabScroll, this.tabScroll + bodyRows);
    return Array.from({ length: bodyRows }, (_, r) =>
      `${border("│ ")}${exactWidth(visible[r] ?? "", innerW)}${border(" │")}`,
    );
  }

  render(width: number): string[] {
    const safeWidth = Math.max(44, width);
    const innerW = safeWidth - 4;
    const border = makeCyberFramePainter(this.theme, this.mode ?? undefined);
    const run = this.getActiveRun();

    const titleLeft = ` ${bold(this.theme, "accent", "CYBER SWARM MONITOR")} `;
    const statusText = run
      ? ` ${runStatusGlyph(run.status, this.theme)} ${fg(this.theme, "muted", `${run.runId} · ${run.status}`)} `
      : ` ${fg(this.theme, "dim", "空闲")} `;

    const goalLine = run
      ? exactWidth(
          `${fg(this.theme, "muted", "目标: ")}${fg(this.theme, "text", run.goal)}  ${fg(
            this.theme,
            "dim",
            `[并发=${run.maxConcurrency} · 事实=${run.snapshot.facts.length} · 冲突=${run.snapshot.conflicts.length}]`,
          )}`,
          innerW,
        )
      : exactWidth(fg(this.theme, "dim", formatSwarmConfigSummary(resolveSwarmConfig(this.workspaceDir).config)), innerW);

    const tabBar = this.renderTabBar(run, innerW);

    const bodyRows = SWARM_DASHBOARD_HEIGHT - 5;
    const body = this.renderBodyRows(run, safeWidth, bodyRows, border);

    const isRunning = run?.status === "running";
    const hints =
      this.tab === "proposals"
        ? " ↑↓ 选提案 · A 批准 · R 驳回 · 1-5 切页 · M 模型 · Esc 关闭 "
        : this.tab === "runs"
          ? " ↑↓ 选运行 · Enter 切换查看 · 1-5 切页 · M 模型 · Esc 关闭 "
          : isRunning
            ? " ↑↓ 选择 · 1-5/←→ 切页 · D 发指令 · K 停Worker · X 停全部 · M 模型 · Esc 关闭 "
            : " ↑↓ 选择 · 1-5/←→ 切页 · [/] 滚详情 · M 模型配置 · Esc 关闭 ";
    const compactHints = isRunning
      ? " 1-5 切页 · D 指令 · K/X 取消 · M 模型 · Esc 关闭 "
      : " 1-5 切页 · M 模型 · Esc 关闭 ";
    const bottomLeft =
      visibleWidth(hints) <= innerW
        ? fg(this.theme, "dim", hints)
        : fg(this.theme, "dim", compactHints);

    return [
      fitBorder("╭─", "─╮", titleLeft, statusText, safeWidth, border),
      `${border("│ ")}${goalLine}${border(" │")}`,
      `${border("│ ")}${tabBar}${border(" │")}`,
      `${border("├")}${border("─".repeat(safeWidth - 2))}${border("┤")}`,
      ...body,
      fitBorder("╰─", "─╯", bottomLeft, "", safeWidth, border),
    ];
  }
}

async function pickModelIdentifier(
  ctx: ExtensionContext,
  title: string,
  subtitle: string,
  allowClear: boolean,
): Promise<{ action: "set"; model: string } | { action: "clear" } | { action: "cancel" }> {
  const available = ctx.modelRegistry?.getAvailable?.() ?? [];
  const all = available.length > 0 ? available : (ctx.modelRegistry?.getAll?.() ?? []);
  const items: SelectItem[] = [];

  if (allowClear) {
    items.push({
      value: "__clear__",
      label: "清除当前覆盖（沿用上层默认）",
      description: "删除此配置项",
    });
  }
  items.push({
    value: "__manual__",
    label: "手动输入模型名 / provider/id",
    description: "自定义或输入模糊匹配关键词",
  });

  const seen = new Set<string>();
  for (const m of all) {
    const id = `${m.provider}/${m.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      value: `model:${id}`,
      label: id,
      description: m.name || (m.reasoning ? "reasoning" : "standard"),
    });
  }

  const picked = await showSearchSelect(ctx, {
    title,
    subtitle,
    items,
    fallbackLabels: items.map((i) => `${i.value} — ${i.label}`),
    listLayout: { minPrimaryColumnWidth: 28, maxPrimaryColumnWidth: 42 },
  });

  if (!picked) return { action: "cancel" };
  if (picked === "__clear__") return { action: "clear" };
  if (picked === "__manual__") {
    const typed = (await showCyberInput(ctx, title, "provider/modelId 或模型关键词"))?.trim();
    if (!typed) return { action: "cancel" };
    return { action: "set", model: typed };
  }
  if (picked.startsWith("model:")) {
    return { action: "set", model: picked.slice("model:".length) };
  }
  return { action: "cancel" };
}

async function pickThinkingLevel(
  ctx: ExtensionContext,
  title: string,
  allowClear: boolean,
): Promise<{ action: "set"; level: ThinkingLevel } | { action: "clear" } | { action: "cancel" }> {
  const items: SelectItem[] = [];
  if (allowClear) {
    items.push({
      value: "__clear__",
      label: "清除思考深度覆盖（沿用上层默认）",
      description: "删除此配置项",
    });
  }
  for (const lvl of VALID_THINKING_LEVELS) {
    items.push({
      value: `lvl:${lvl}`,
      label: lvl,
      description: lvl === "low" ? "默认推荐（轻量快速）" : "",
    });
  }
  const picked = await showSearchSelect(ctx, {
    title,
    subtitle: "选择 worker 思考深度 (thinkingLevel)",
    items,
    fallbackLabels: items.map((i) => i.label),
  });
  if (!picked) return { action: "cancel" };
  if (picked === "__clear__") return { action: "clear" };
  if (picked.startsWith("lvl:")) {
    return { action: "set", level: picked.slice("lvl:".length) as ThinkingLevel };
  }
  return { action: "cancel" };
}

/**
 * Centered modal Swarm model configurator (`/swarm models` or from Swarm Monitor).
 * Supports persistent global (`~/.pi/agent/pi-cyber/swarm.json`) and workspace (`.cyber/swarm.json`)
 * default model & per-role overrides.
 */
export async function showSwarmModelConfigModal(
  ctx: ExtensionContext,
  workspaceDir: string | null,
  mode?: SwarmMode | null,
): Promise<void> {
  let targetPath = workspaceDir ? getWorkspaceSwarmConfigPath(workspaceDir) : getGlobalSwarmConfigPath();
  let scopeLabel = workspaceDir ? "工作区覆盖 (.cyber/swarm.json)" : "全局默认 (~/.pi/agent/pi-cyber/swarm.json)";

  if (workspaceDir) {
    const scopeChoice = await showSearchSelect(ctx, {
      title: "配置蜂群模型 · 选择保存作用域",
      subtitle: formatSwarmConfigSummary(resolveSwarmConfig(workspaceDir).config),
      items: [
        {
          value: "workspace",
          label: "工作区覆盖 (.cyber/swarm.json)",
          description: "仅对当前工作区生效，优先于全局默认",
        },
        {
          value: "global",
          label: "全局默认 (~/.pi/agent/pi-cyber/swarm.json)",
          description: "对所有 Cyber 工作区生效",
        },
      ],
      fallbackLabels: ["workspace — 当前工作区", "global — 全局默认"],
    });
    if (!scopeChoice) return;
    if (scopeChoice === "global") {
      targetPath = getGlobalSwarmConfigPath();
      scopeLabel = "全局默认 (~/.pi/agent/pi-cyber/swarm.json)";
    }
  }

  const roles =
    mode === "pentest" || mode === "reverse"
      ? getRolesForMode(mode)
      : [...getRolesForMode("pentest"), ...getRolesForMode("reverse")];

  while (true) {
    const current = readSwarmConfigFile(targetPath);
    const items: SelectItem[] = [
      {
        value: "__default_model__",
        label: "默认模型 (defaultModel)",
        description: current.defaultModel ?? "(未设置 · 沿用主会话)",
      },
      {
        value: "__default_thinking__",
        label: "默认思考深度 (defaultThinkingLevel)",
        description: current.defaultThinkingLevel ?? "(未设置 · 默认 low)",
      },
      ...roles.map((r) => {
        const entry = current.roleModels?.[r.role];
        const desc = entry
          ? `${entry.model ?? "(沿用默认)"} · thinking=${entry.thinkingLevel ?? "(沿用默认)"}`
          : "(沿用 defaultModel)";
        return {
          value: `role:${r.role}`,
          label: `角色 · ${r.role} (${r.label})`,
          description: desc,
        };
      }),
      {
        value: "__reset_all__",
        label: "清空该作用域的全部配置",
        description: targetPath,
      },
      {
        value: "__done__",
        label: "完成并返回",
        description: formatSwarmConfigSummary(resolveSwarmConfig(workspaceDir).config),
      },
    ];

    const slot = await showSearchSelect(ctx, {
      title: `蜂群模型配置 · ${scopeLabel}`,
      subtitle: formatSwarmConfigSummary(resolveSwarmConfig(workspaceDir).config),
      items,
      fallbackLabels: items.map((i) => `${i.label} — ${i.description}`),
      listLayout: { minPrimaryColumnWidth: 28, maxPrimaryColumnWidth: 38 },
    });

    if (!slot || slot === "__done__") return;

    if (slot === "__default_model__") {
      const picked = await pickModelIdentifier(
        ctx,
        "设置蜂群默认模型",
        `当前: ${current.defaultModel ?? "(未设置)"}`,
        Boolean(current.defaultModel),
      );
      if (picked.action === "cancel") continue;
      const next: SwarmConfigFile = { ...current };
      if (picked.action === "clear") delete next.defaultModel;
      else next.defaultModel = picked.model;
      writeSwarmConfigFile(targetPath, next);
      ctx.ui.notify(
        picked.action === "clear" ? "已清除蜂群默认模型" : `已保存默认模型: ${picked.model}`,
        "info",
      );
      continue;
    }

    if (slot === "__default_thinking__") {
      const picked = await pickThinkingLevel(
        ctx,
        "设置蜂群默认思考深度",
        Boolean(current.defaultThinkingLevel),
      );
      if (picked.action === "cancel") continue;
      const next: SwarmConfigFile = { ...current };
      if (picked.action === "clear") delete next.defaultThinkingLevel;
      else next.defaultThinkingLevel = picked.level;
      writeSwarmConfigFile(targetPath, next);
      continue;
    }

    if (slot === "__reset_all__") {
      const ok = await showCyberConfirm(ctx, "确认清空", `清空 ${targetPath} 的所有蜂群模型配置？`);
      if (!ok) continue;
      writeSwarmConfigFile(targetPath, {});
      ctx.ui.notify("已清空蜂群模型配置。", "info");
      continue;
    }

    if (slot.startsWith("role:")) {
      const role = slot.slice("role:".length) as SwarmWorkerRole;
      const roleEntry = current.roleModels?.[role];
      const modelPick = await pickModelIdentifier(
        ctx,
        `选择角色 ${role} 的模型`,
        `当前: ${roleEntry?.model ?? "(沿用默认)"}`,
        Boolean(roleEntry?.model || roleEntry?.thinkingLevel),
      );
      if (modelPick.action === "cancel") continue;

      const nextRoles = { ...(current.roleModels ?? {}) };
      if (modelPick.action === "clear") {
        delete nextRoles[role];
      } else {
        const thinkingPick = await pickThinkingLevel(ctx, `角色 ${role} 的思考深度`, true);
        nextRoles[role] = {
          model: modelPick.model,
          ...(thinkingPick.action === "set" ? { thinkingLevel: thinkingPick.level } : {}),
        };
      }
      writeSwarmConfigFile(targetPath, { ...current, roleModels: nextRoles });
      ctx.ui.notify(`已更新角色 ${role} 模型配置`, "info");
    }
  }
}

/**
 * Centered real-time Swarm Monitor dashboard (`/swarm` or `Alt+C` -> Swarm Monitor).
 * Resolves before opening follow-up sub-modals and returns to the dashboard smoothly.
 */
export async function showSwarmMonitor(
  ctx: ExtensionContext,
  workspaceDir: string | null,
  onUiRefresh?: () => void,
  mode?: SwarmMode | null,
  subscribeRefresh?: (cb: () => void) => () => void,
): Promise<void> {
  const manager = getSwarmManager();

  if (ctx.mode !== "tui") {
    const runs = manager.listRuns(workspaceDir ?? undefined);
    if (runs.length === 0) {
      await showSwarmModelConfigModal(ctx, workspaceDir, mode);
      onUiRefresh?.();
      return;
    }
    const picked = await showSearchSelect(ctx, {
      title: "Cyber Swarm Monitor",
      items: [
        { value: "__models__", label: "⚙ 配置蜂群模型", description: "" },
        ...runs.map((r) => ({
          value: r.runId,
          label: r.runId,
          description: `[${r.mode}/${r.status}] ${r.goal}`,
        })),
      ],
      fallbackLabels: runs.map((r) => `${r.runId} — ${r.status}`),
    });
    if (picked === "__models__") {
      await showSwarmModelConfigModal(ctx, workspaceDir, mode);
      onUiRefresh?.();
    }
    return;
  }

  let currentRunId: string | undefined;
  while (true) {
    const req = await ctx.ui.custom<SwarmDashboardAction>(
      (tui, theme, _kb, done) =>
        new SwarmDashboardOverlay(tui, theme, {
          manager,
          workspaceDir,
          mode,
          initialRunId: currentRunId,
          subscribeRefresh,
          onAction: done,
        }),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: SWARM_DASHBOARD_WIDTH,
          minWidth: 52,
          maxHeight: SWARM_DASHBOARD_HEIGHT + 2,
          margin: 1,
        },
      },
    );

    if (!req || req.action === "close") return;

    if (req.action === "models") {
      await showSwarmModelConfigModal(ctx, workspaceDir, mode);
      onUiRefresh?.();
      continue;
    }

    currentRunId = req.runId;

    if (req.action === "directive") {
      const run = manager.getRunSummary(req.runId, workspaceDir ?? undefined);
      const targetItems: SelectItem[] = [
        { value: "__all__", label: "@all 全员广播", description: "所有活跃 Worker 均会在下次工具返回收到" },
        ...(run?.workers ?? [])
          .filter((w) => w.status === "running" || w.status === "queued")
          .map((w) => ({
            value: w.workerId,
            label: `@${w.workerId}`,
            description: `${w.role} (${w.status})`,
          })),
      ];
      const pickedTarget = await showSearchSelect(ctx, {
        title: `下发指令 · ${req.runId}`,
        subtitle: "选择接收对象",
        items: targetItems,
        fallbackLabels: targetItems.map((i) => `${i.value} — ${i.label}`),
      });
      if (!pickedTarget) continue;
      const message = (
        await showCyberInput(
          ctx,
          `Directive -> ${pickedTarget === "__all__" ? "全员广播" : pickedTarget}`,
          "例如：跳过 /static，集中核验 /api/v1/export",
        )
      )?.trim();
      if (!message) continue;
      try {
        manager.postDirective(req.runId, message, {
          targetWorker: pickedTarget === "__all__" ? undefined : pickedTarget,
          priority: "high",
        });
        onUiRefresh?.();
        ctx.ui.notify(`已写入黑板指令 -> ${req.runId}`, "info");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
      }
      continue;
    }

    if (req.action === "cancel-worker") {
      const ok = await showCyberConfirm(
        ctx,
        "确认中止单个 Worker",
        `中止 ${req.runId} 中的 worker ${req.workerId}？`,
      );
      if (ok) {
        const res = manager.cancel(req.runId, req.workerId);
        onUiRefresh?.();
        ctx.ui.notify(res.detail, "warning");
      }
      continue;
    }

    if (req.action === "cancel-run") {
      const ok = await showCyberConfirm(
        ctx,
        "确认中止蜂群运行",
        `立即中止 ${req.runId} 的全部运行中与排队中 worker？`,
      );
      if (ok) {
        const res = manager.cancel(req.runId);
        onUiRefresh?.();
        ctx.ui.notify(res.detail, "warning");
      }
    }
  }
}

export function emitUiRefresh(events: { emit: (channel: string, data: unknown) => void }): void {
  events.emit(CYBER_UI_REFRESH_EVENT, {});
}
