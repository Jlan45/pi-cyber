import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
} from "@earendil-works/pi-tui";
import {
  showCyberInput,
  showCyberModeSelector,
  showCyberProjectSelector,
} from "./cyber-selector.ts";
import { makeCyberFramePainter } from "./cyber-theme.ts";
import {
  CYBER_ASCII_LOGO,
  renderCyberGlitchLogoLine,
  renderCyberMatrixStrip,
} from "./enter-animation.ts";
import { formatEnvironmentSummary, resolveExecution } from "./execution.ts";
import { CYBER_MODES, type CyberModeId, isCyberModeId } from "./mode.ts";
import { readPentestFindings } from "./pentest-ledger.ts";
import { readScope } from "./scope.ts";
import {
  formatLocalDateTag,
  getCyberWorkspaceRoot,
  readManifest,
  sanitizeWorkspaceName,
  type CyberProjectInfo,
} from "./workspace.ts";

export const CYBER_CONSOLE_WIDTH = 88;
export const CYBER_CONSOLE_HEIGHT = 20;

const INTRO_FRAMES = 30;
const INTRO_FRAME_MS = 1000 / 24;

const INTRO_STEPS = [
  "loading engagement workspaces",
  "indexing scope & target manifests",
  "mounting cyber console",
];

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface CyberProjectPreview {
  workspaceDir: string;
  dirName: string;
  name: string;
  activeMode: CyberModeId | null;
  createdAt: string;
  targets: string[];
  inScope: string[];
  outOfScope: string[];
  executionSummary: string;
  executionIsSsh: boolean;
  executionError?: string;
  counts: {
    notes: number;
    evidence: number;
    reports: number;
    pentest: number;
    reverse: number;
  };
  findings?: {
    verified: number;
    candidate: number;
  };
}

export type CyberConsoleResult =
  | { action: "open"; workspaceDir: string; name: string; mode: CyberModeId }
  | { action: "create"; name: string; mode: CyberModeId; initialTarget?: string }
  | { action: "off" }
  | { action: "cancel" };

export interface ShowCyberConsoleOptions {
  projects: CyberProjectInfo[];
  currentWorkspaceDir?: string | null;
  currentMode?: CyberModeId | null;
  playIntro?: boolean;
  initialView?: "browse" | "create";
}

type ConsolePhase = "intro" | "browse" | "create";

type BrowseEntry =
  | { kind: "project"; project: CyberProjectInfo }
  | { kind: "create" }
  | { kind: "off" };

type TuiHandle = { requestRender: () => void };

function countDirFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  try {
    let count = 0;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      try {
        if (statSync(join(dir, name)).isFile()) count += 1;
        else count += 1;
      } catch {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function shortenHome(p: string): string {
  const home = homedir();
  if (p === home) return "~";
  if (p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
  return p;
}

/**
 * Loads workspace metadata (manifest targets, scope rules, runtime env, artifact counts)
 * for previewing a Cyber project in the console.
 */
export function loadCyberProjectPreview(project: CyberProjectInfo): CyberProjectPreview {
  const manifest = readManifest(project.workspaceDir);
  const scope = readScope(project.workspaceDir);
  const exec = resolveExecution(project.workspaceDir);

  return {
    workspaceDir: project.workspaceDir,
    dirName: basename(project.workspaceDir),
    name: manifest?.name ?? project.name,
    activeMode: manifest?.activeMode ?? project.activeMode,
    createdAt: manifest?.createdAt ?? project.createdAt,
    targets: (manifest?.targets ?? []).map((t) => t.name),
    inScope: scope.in_scope,
    outOfScope: scope.out_of_scope,
    executionSummary: exec.error ? `无效: ${exec.error}` : formatEnvironmentSummary(exec.env),
    executionIsSsh: !exec.error && exec.env.type === "ssh",
    executionError: exec.error,
    counts: {
      notes: countDirFiles(join(project.workspaceDir, "notes")),
      evidence: countDirFiles(join(project.workspaceDir, "evidence")),
      reports: countDirFiles(join(project.workspaceDir, "reports")),
      pentest: countDirFiles(join(project.workspaceDir, "pentest")),
      reverse: countDirFiles(join(project.workspaceDir, "reverse")),
    },
    findings: (() => {
      const f = readPentestFindings(project.workspaceDir);
      return {
        verified: f.filter((item) => item.status === "verified").length,
        candidate: f.filter((item) => item.status === "candidate").length,
      };
    })(),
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

function makeBorderPainter(theme?: Theme, mode?: CyberModeId | null): (text: string) => string {
  return makeCyberFramePainter(theme, mode);
}

/** Pads or truncates `text` so `visibleWidth(result) === width` (preserving cursor markers when <= width). */
function exactWidth(text: string, width: number): string {
  if (width <= 0) return "";
  const vis = visibleWidth(text);
  if (vis > width) return truncateToWidth(text, width, "…");
  if (vis < width) return text + " ".repeat(width - vis);
  return text;
}

function centerExact(text: string, width: number): string {
  if (width <= 0) return "";
  const vis = visibleWidth(text);
  if (vis >= width) return truncateToWidth(text, width, "");
  const left = Math.floor((width - vis) / 2);
  const right = width - vis - left;
  return " ".repeat(left) + text + " ".repeat(right);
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

/**
 * Fixed-size centered Cyber Console overlay:
 * plays the Cyber intro animation inside the fixed frame, then switches in-place into
 * a split-pane Project Preview / Mode Launcher and inline New Project creator.
 */
export class CyberConsoleOverlay implements Focusable {
  private readonly tui: TuiHandle;
  private readonly theme: Theme | undefined;
  private readonly options: ShowCyberConsoleOptions;
  private readonly done: (result: CyberConsoleResult) => void;
  private readonly previewCache = new Map<string, CyberProjectPreview>();

  private phase: ConsolePhase;
  private readonly afterIntroPhase: "browse" | "create";
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seed = (Date.now() ^ 0x9e3779b9) >>> 0;
  private settled = false;

  // Browse state
  private readonly searchInput: Input;
  private searchFocused = false;
  private selectedIndex = 0;
  private scrollOffset = 0;
  private selectedMode: CyberModeId;

  // Create state
  private readonly createInput: Input;
  private readonly initialTargetInput: Input;
  private createField: 0 | 1 = 0;
  private createMode: CyberModeId;
  private createError = "";

  private _focused = true;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncInputFocus();
  }

  constructor(
    tui: TuiHandle,
    theme: Theme | undefined,
    options: ShowCyberConsoleOptions,
    done: (result: CyberConsoleResult) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.options = options;
    this.done = done;

    this.afterIntroPhase = options.initialView ?? "browse";
    this.phase = options.playIntro === false ? this.afterIntroPhase : "intro";

    const defaultMode: CyberModeId =
      options.currentMode && CYBER_MODES[options.currentMode].implemented
        ? options.currentMode
        : "pentest";
    this.selectedMode = defaultMode;
    this.createMode = defaultMode;

    this.searchInput = new Input({
      prompt: fg(theme, "accent", "⌕ "),
      placeholder: "输入关键词筛选项目…",
      placeholderStyle: (s) => fg(theme, "dim", s),
    });

    this.createInput = new Input({
      prompt: fg(theme, "accent", "> "),
      placeholder: "engagement",
      placeholderStyle: (s) => fg(theme, "dim", s),
    });

    this.initialTargetInput = new Input({
      prompt: fg(theme, "accent", "> "),
      placeholder: "可选：样本路径 或 逗号分隔域名/IP",
      placeholderStyle: (s) => fg(theme, "dim", s),
    });

    // Preselect current workspace if present.
    const entries = this.getEntries();
    if (options.currentWorkspaceDir) {
      const idx = entries.findIndex(
        (e) => e.kind === "project" && e.project.workspaceDir === options.currentWorkspaceDir,
      );
      if (idx !== -1) this.selectedIndex = idx;
    }
    this.syncSelectedModeFromEntry();
    this.syncInputFocus();

    if (this.phase === "intro") {
      this.timer = setInterval(() => this.tickIntro(), INTRO_FRAME_MS);
    }
  }

  private syncInputFocus(): void {
    this.searchInput.focused = this._focused && this.phase === "browse" && this.searchFocused;
    this.createInput.focused = this._focused && this.phase === "create" && this.createField === 0;
    this.initialTargetInput.focused = this._focused && this.phase === "create" && this.createField === 1;
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tickIntro(): void {
    if (this.settled || this.phase !== "intro") {
      this.stopTimer();
      return;
    }
    this.frame += 1;
    if (this.frame >= INTRO_FRAMES) {
      this.enterMainPhase();
      return;
    }
    this.tui.requestRender();
  }

  private enterMainPhase(): void {
    this.stopTimer();
    this.phase = this.afterIntroPhase;
    this.syncInputFocus();
    this.tui.requestRender();
  }

  private finish(result: CyberConsoleResult): void {
    if (this.settled) return;
    this.settled = true;
    this.stopTimer();
    this.done(result);
  }

  private getEntries(): BrowseEntry[] {
    const q = this.searchInput.getValue().trim();
    const filtered = q
      ? fuzzyFilter(
          this.options.projects,
          q,
          (p) => `${p.name} ${basename(p.workspaceDir)} ${p.activeMode ?? ""}`,
        )
      : this.options.projects;

    const entries: BrowseEntry[] = filtered.map((project) => ({ kind: "project", project }));
    entries.push({ kind: "create" });
    if (this.options.currentMode) {
      entries.push({ kind: "off" });
    }
    return entries;
  }

  private clampSelection(entries: BrowseEntry[]): void {
    if (entries.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    if (this.selectedIndex >= entries.length) {
      this.selectedIndex = entries.length - 1;
    }
    if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
  }

  private syncSelectedModeFromEntry(): void {
    const entries = this.getEntries();
    const current = entries[this.selectedIndex];
    if (
      current?.kind === "project" &&
      current.project.activeMode &&
      isCyberModeId(current.project.activeMode) &&
      CYBER_MODES[current.project.activeMode].implemented
    ) {
      this.selectedMode = current.project.activeMode;
    }
  }

  private getPreview(project: CyberProjectInfo): CyberProjectPreview {
    let cached = this.previewCache.get(project.workspaceDir);
    if (!cached) {
      cached = loadCyberProjectPreview(project);
      this.previewCache.set(project.workspaceDir, cached);
    }
    return cached;
  }

  private toggleMode(current: CyberModeId): CyberModeId {
    return current === "pentest" ? "reverse" : "pentest";
  }

  private formatModeToggle(active: CyberModeId): string {
    const pill = (id: CyberModeId, label: string) => {
      const selected = active === id;
      if (!this.theme) {
        return selected ? `[✓ ${label}]` : `[  ${label}]`;
      }
      if (selected) {
        return this.theme.style(` ✓ ${label} `, {
          fg: this.theme.colors[id === "pentest" ? "success" : "accent"],
          bg: this.theme.colors.selectedBg,
          bold: true,
        });
      }
      return fg(this.theme, "dim", `   ${label} `);
    };
    return `${pill("pentest", "渗透 pentest")}  ${pill("reverse", "逆向 reverse")}`;
  }

  handleInput(data: string): void {
    if (this.settled) return;

    if (this.phase === "intro") {
      if (matchesKey(data, "escape") || data === "\x03") {
        this.finish({ action: "cancel" });
        return;
      }
      this.enterMainPhase();
      return;
    }

    if (this.phase === "create") {
      this.handleCreateInput(data);
      return;
    }

    this.handleBrowseInput(data);
  }

  private handleCreateInput(data: string): void {
    if (data === "\x03") {
      this.finish({ action: "cancel" });
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.afterIntroPhase === "create") {
        this.finish({ action: "cancel" });
      } else {
        this.phase = "browse";
        this.createError = "";
        this.createField = 0;
        this.syncInputFocus();
        this.tui.requestRender();
      }
      return;
    }
    const activeInput = this.createField === 0 ? this.createInput : this.initialTargetInput;
    if (
      matchesKey(data, "tab") ||
      ((matchesKey(data, "left") || matchesKey(data, "right")) && activeInput.getValue().length === 0)
    ) {
      this.createMode = this.toggleMode(this.createMode);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      this.createField = this.createField === 0 ? 1 : 0;
      this.syncInputFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "return")) {
      const name = this.createInput.getValue().trim();
      if (!name) {
        this.createError = "请输入项目名称";
        this.createField = 0;
        this.syncInputFocus();
        this.tui.requestRender();
        return;
      }
      const extra = this.initialTargetInput.getValue().trim();
      this.finish(
        extra
          ? { action: "create", name, mode: this.createMode, initialTarget: extra }
          : { action: "create", name, mode: this.createMode },
      );
      return;
    }

    this.createError = "";
    activeInput.handleInput(data);
    this.tui.requestRender();
  }

  private handleBrowseInput(data: string): void {
    if (data === "\x03") {
      this.finish({ action: "cancel" });
      return;
    }

    const entries = this.getEntries();
    this.clampSelection(entries);

    if (this.searchFocused) {
      if (matchesKey(data, "escape")) {
        if (this.searchInput.getValue()) {
          this.searchInput.setValue("");
          this.selectedIndex = 0;
          this.scrollOffset = 0;
        } else {
          this.searchFocused = false;
          this.syncInputFocus();
        }
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "tab")) {
        this.searchFocused = false;
        this.syncInputFocus();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "up")) {
        if (entries.length > 0) {
          this.selectedIndex = (this.selectedIndex - 1 + entries.length) % entries.length;
          this.syncSelectedModeFromEntry();
        }
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        if (entries.length > 0) {
          this.selectedIndex = (this.selectedIndex + 1) % entries.length;
          this.syncSelectedModeFromEntry();
        }
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "return")) {
        this.activateEntry(entries[this.selectedIndex]);
        return;
      }

      this.searchInput.handleInput(data);
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.syncSelectedModeFromEntry();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "escape")) {
      this.finish({ action: "cancel" });
      return;
    }
    if (matchesKey(data, "tab") || data === "/") {
      this.searchFocused = true;
      this.syncInputFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      if (entries.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + entries.length) % entries.length;
        this.syncSelectedModeFromEntry();
      }
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "down") || data === "j") {
      if (entries.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % entries.length;
        this.syncSelectedModeFromEntry();
      }
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "left") || matchesKey(data, "right") || data === "h" || data === "l") {
      this.selectedMode = this.toggleMode(this.selectedMode);
      this.tui.requestRender();
      return;
    }
    if (data === "n" || data === "N") {
      this.phase = "create";
      this.createError = "";
      this.syncInputFocus();
      this.tui.requestRender();
      return;
    }
    if ((data === "x" || data === "X") && this.options.currentMode) {
      this.finish({ action: "off" });
      return;
    }
    if (matchesKey(data, "return")) {
      this.activateEntry(entries[this.selectedIndex]);
    }
  }

  private activateEntry(entry: BrowseEntry | undefined): void {
    if (!entry) return;
    if (entry.kind === "create") {
      this.phase = "create";
      this.createError = "";
      this.syncInputFocus();
      this.tui.requestRender();
      return;
    }
    if (entry.kind === "off") {
      this.finish({ action: "off" });
      return;
    }
    this.finish({
      action: "open",
      workspaceDir: entry.project.workspaceDir,
      name: entry.project.name,
      mode: this.selectedMode,
    });
  }

  invalidate(): void {
    // Layout depends directly on width and live state.
  }

  dispose(): void {
    this.stopTimer();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(40, width);
    if (this.phase === "intro") return this.renderIntro(safeWidth);
    if (this.phase === "create") return this.renderCreate(safeWidth);
    return this.renderBrowse(safeWidth);
  }

  private renderIntro(width: number): string[] {
    const border = makeBorderPainter(this.theme, this.selectedMode);
    const innerW = width - 4;
    const row = (content: string) =>
      `${border("│ ")}${exactWidth(content, innerW)}${border(" │")}`;

    const lines: string[] = [];
    lines.push(
      fitBorder(
        "╭─",
        "─╮",
        ` ${bold(this.theme, "accent", "CYBER CONSOLE")} `,
        ` ${fg(this.theme, "dim", "INITIALIZING")} `,
        width,
        border,
      ),
    );
    lines.push(row(renderCyberMatrixStrip(innerW, this.frame, this.seed, this.theme)));
    lines.push(row(""));
    const reveal = Math.min(1, this.frame / 10);
    for (let r = 0; r < CYBER_ASCII_LOGO.length; r += 1) {
      lines.push(
        row(
          centerExact(
            renderCyberGlitchLogoLine(
              CYBER_ASCII_LOGO[r]!,
              reveal,
              r,
              this.frame,
              this.seed,
              this.theme,
            ),
            innerW,
          ),
        ),
      );
    }
    lines.push(row(""));

    const sub = "UNIFIED CYBER WORKBENCH // PENTEST · REVERSE";
    const typed = Math.min(sub.length, Math.max(0, (this.frame - 4) * 2));
    const cursor = typed < sub.length && this.frame % 2 === 0 ? "▌" : "";
    lines.push(row(centerExact(fg(this.theme, "accent", sub.slice(0, typed) + cursor), innerW)));
    lines.push(row(""));

    for (let i = 0; i < INTRO_STEPS.length; i += 1) {
      const start = 10 + i * 5;
      if (this.frame < start) {
        lines.push(row(""));
        continue;
      }
      const done = this.frame >= start + 4;
      const mark = done
        ? fg(this.theme, "success", "✔")
        : fg(this.theme, "warning", SPINNER[this.frame % SPINNER.length]!);
      const label = done
        ? fg(this.theme, "dim", INTRO_STEPS[i]!)
        : fg(this.theme, "accent", `${INTRO_STEPS[i]!}…`);
      lines.push(row(centerExact(`${mark} ${label}`, innerW)));
    }

    lines.push(row(""));
    lines.push(row(centerExact(fg(this.theme, "dim", `${this.options.projects.length} 个已有项目`), innerW)));
    lines.push(row(renderCyberMatrixStrip(innerW, this.frame, this.seed, this.theme)));
    lines.push(
      fitBorder("╰─", "─╯", ` ${fg(this.theme, "dim", "任意键跳过 · Esc 关闭")} `, "", width, border),
    );

    // Guarantee exact CYBER_CONSOLE_HEIGHT rows.
    while (lines.length < CYBER_CONSOLE_HEIGHT) {
      lines.splice(lines.length - 1, 0, row(""));
    }
    return lines.slice(0, CYBER_CONSOLE_HEIGHT);
  }

  private renderSearchRow(innerW: number): string {
    if (this.searchFocused) {
      const rendered = this.searchInput.render(innerW)[0] ?? "";
      return exactWidth(rendered, innerW);
    }
    const q = this.searchInput.getValue().trim();
    if (q) {
      return exactWidth(
        `${fg(this.theme, "accent", "⌕ ")}${fg(this.theme, "text", q)}  ${fg(
          this.theme,
          "dim",
          "(Tab/按 / 编辑筛选)",
        )}`,
        innerW,
      );
    }
    return exactWidth(
      `${fg(this.theme, "muted", "⌕ ")}${fg(this.theme, "dim", "按 Tab 或 / 搜索筛选项目…")}`,
      innerW,
    );
  }

  private formatLeftEntry(entry: BrowseEntry, selected: boolean, leftInnerW: number): string {
    const pointer = selected ? fg(this.theme, "accent", "▸ ") : "  ";
    if (entry.kind === "create") {
      const text = selected ? bold(this.theme, "success", "+ 新建项目 [N]") : fg(this.theme, "success", "+ 新建项目 [N]");
      return exactWidth(`${pointer}${text}`, leftInnerW);
    }
    if (entry.kind === "off") {
      const text = selected ? bold(this.theme, "warning", "× 退出 Cyber [X]") : fg(this.theme, "warning", "× 退出 Cyber [X]");
      return exactWidth(`${pointer}${text}`, leftInnerW);
    }

    const isCurrent = this.options.currentWorkspaceDir === entry.project.workspaceDir;
    const dot = isCurrent ? fg(this.theme, "success", "● ") : fg(this.theme, "dim", "○ ");
    const modeTag = entry.project.activeMode ? CYBER_MODES[entry.project.activeMode].label : "—";
    const tagStr = ` [${modeTag}]`;
    const nameMax = Math.max(6, leftInnerW - 4 - visibleWidth(tagStr));
    const dirLabel = truncateToWidth(basename(entry.project.workspaceDir), nameMax, "…");
    const styledName = selected
      ? bold(this.theme, "accent", dirLabel)
      : fg(this.theme, isCurrent ? "text" : "muted", dirLabel);
    const styledTag = fg(this.theme, "dim", tagStr);
    return exactWidth(`${pointer}${dot}${styledName}${styledTag}`, leftInnerW);
  }

  private buildPreviewLines(entry: BrowseEntry | undefined, rightInnerW: number): string[] {
    if (!entry) {
      return [fg(this.theme, "dim", "没有匹配的项目")];
    }

    if (entry.kind === "create") {
      return [
        bold(this.theme, "success", "新建 Cyber 工作区"),
        fg(this.theme, "dim", "─".repeat(Math.max(8, rightInnerW))),
        `${fg(this.theme, "muted", "根目录  ")}${fg(this.theme, "text", shortenHome(getCyberWorkspaceRoot()))}`,
        `${fg(this.theme, "muted", "结构    ")}${fg(this.theme, "dim", "targets/ notes/ evidence/ reports/")}`,
        `${fg(this.theme, "muted", "        ")}${fg(this.theme, "dim", "pentest/ reverse/ scope.json")}`,
        "",
        fg(this.theme, "accent", "按 Enter 或 N 在此窗口内创建项目"),
      ];
    }

    if (entry.kind === "off") {
      return [
        bold(this.theme, "warning", "退出 Cyber 工作模式"),
        fg(this.theme, "dim", "─".repeat(Math.max(8, rightInnerW))),
        fg(this.theme, "muted", "恢复为普通 Pi 会话："),
        fg(this.theme, "dim", "• 停止注入 Cyber 提示词、Skills 与模式工具"),
        fg(this.theme, "dim", "• 保留已有工作区目录与所有产物"),
        "",
        fg(this.theme, "warning", "按 Enter 或 X 确认退出"),
      ];
    }

    const preview = this.getPreview(entry.project);
    const kv = (label: string, val: string, color: ThemeColor = "text") =>
      exactWidth(`${fg(this.theme, "muted", label)}${fg(this.theme, color, val)}`, rightInnerW);

    const createdDate = preview.createdAt ? preview.createdAt.slice(0, 10) : "未知";
    const scopeStr =
      preview.inScope.length === 0 && preview.outOfScope.length === 0
        ? "未配置"
        : `${preview.inScope.length} in / ${preview.outOfScope.length} out · ${preview.inScope
            .slice(0, 2)
            .join(", ")}${preview.inScope.length > 2 ? ", …" : ""}`;
    const targetStr =
      preview.targets.length === 0
        ? "尚未登记"
        : `${preview.targets.length} 个 · ${preview.targets.slice(0, 2).join(", ")}${
            preview.targets.length > 2 ? ", …" : ""
          }`;
    const findingsSuffix =
      preview.findings && (preview.findings.verified > 0 || preview.findings.candidate > 0)
        ? `  漏洞:${preview.findings.verified}✓/${preview.findings.candidate}?`
        : "";
    const countsStr = `notes:${preview.counts.notes}  evidence:${preview.counts.evidence}  reports:${preview.counts.reports}${findingsSuffix}`;
    const modeLabel = preview.activeMode ? CYBER_MODES[preview.activeMode].label : "未设置";

    return [
      exactWidth(bold(this.theme, "accent", `项目预览 · ${preview.dirName}`), rightInnerW),
      fg(this.theme, "dim", "─".repeat(Math.max(8, rightInnerW))),
      kv("名称  ", preview.name),
      kv("模式  ", modeLabel, preview.activeMode ? "accent" : "dim"),
      kv("创建  ", createdDate, "muted"),
      kv("路径  ", shortenHome(preview.workspaceDir), "dim"),
      kv(
        "环境  ",
        preview.executionSummary,
        preview.executionError ? "error" : preview.executionIsSsh ? "warning" : "muted",
      ),
      kv("范围  ", scopeStr, preview.inScope.length > 0 ? "success" : "dim"),
      kv("目标  ", targetStr, preview.targets.length > 0 ? "accent" : "dim"),
      kv("产物  ", countsStr, "muted"),
      "",
      fg(this.theme, "dim", "─".repeat(Math.max(8, rightInnerW))),
      exactWidth(`${fg(this.theme, "muted", "启动模式  ")}${this.formatModeToggle(this.selectedMode)}`, rightInnerW),
      fg(this.theme, "dim", "←/→ 切换启动模式 · Enter 打开项目"),
    ];
  }

  private renderBrowse(width: number): string[] {
    const border = makeBorderPainter(this.theme);
    const entries = this.getEntries();
    this.clampSelection(entries);

    const projectCount = entries.filter((e) => e.kind === "project").length;
    const topLeft = ` ${bold(this.theme, "accent", "CYBER CONSOLE")} `;
    const topRight = ` ${fg(this.theme, "muted", `${projectCount} 项目`)} `;

    const hints = this.searchFocused
      ? " ↑↓ 选择 · Enter 打开 · Tab 退出搜索 · Esc 清空 "
      : " ↑↓ 选择 · ←→ 模式 · Enter 进入 · N 新建 · Tab 搜索 · Esc 关闭 ";
    const compactHints = " ↑↓ 选择 · ←→ 模式 · Enter 进入 · N 新建 · Esc 关闭 ";
    const bottomLeft =
      visibleWidth(hints) <= width - 4
        ? fg(this.theme, "dim", hints)
        : visibleWidth(compactHints) <= width - 4
          ? fg(this.theme, "dim", compactHints)
          : fg(this.theme, "dim", " Enter 进入 · N 新建 · Esc 关闭 ");

    const lines: string[] = [];
    lines.push(fitBorder("╭─", "─╮", topLeft, topRight, width, border));
    lines.push(`${border("│ ")}${this.renderSearchRow(width - 4)}${border(" │")}`);

    const splitPane = width >= 66;
    if (splitPane) {
      const leftW = Math.min(32, Math.max(24, Math.floor((width - 3) * 0.38)));
      const rightW = width - 3 - leftW;
      const bodyRows = CYBER_CONSOLE_HEIGHT - 5; // 15 rows

      if (this.selectedIndex < this.scrollOffset) {
        this.scrollOffset = this.selectedIndex;
      } else if (this.selectedIndex >= this.scrollOffset + bodyRows) {
        this.scrollOffset = this.selectedIndex - bodyRows + 1;
      }

      lines.push(`${border("├")}${border("─".repeat(leftW))}${border("┬")}${border("─".repeat(rightW))}${border("┤")}`);

      const leftInnerW = Math.max(8, leftW - 2);
      const rightInnerW = Math.max(10, rightW - 2);
      const previewLines = this.buildPreviewLines(entries[this.selectedIndex], rightInnerW);

      for (let r = 0; r < bodyRows; r += 1) {
        const entry = entries[this.scrollOffset + r];
        const leftContent = entry
          ? this.formatLeftEntry(entry, this.scrollOffset + r === this.selectedIndex, leftInnerW)
          : " ".repeat(leftInnerW);
        const rightContent = exactWidth(previewLines[r] ?? "", rightInnerW);
        lines.push(
          `${border("│")} ${leftContent} ${border("│")} ${rightContent} ${border("│")}`,
        );
      }

      lines.push(`${border("├")}${border("─".repeat(leftW))}${border("┴")}${border("─".repeat(rightW))}${border("┤")}`);
    } else {
      // Narrow terminal layout: stacked list + compact preview, still fixed at 20 rows.
      const innerW = width - 4;
      const listRows = 11;
      if (this.selectedIndex < this.scrollOffset) {
        this.scrollOffset = this.selectedIndex;
      } else if (this.selectedIndex >= this.scrollOffset + listRows) {
        this.scrollOffset = this.selectedIndex - listRows + 1;
      }

      lines.push(`${border("├")}${border("─".repeat(width - 2))}${border("┤")}`);
      for (let r = 0; r < listRows; r += 1) {
        const entry = entries[this.scrollOffset + r];
        const rowText = entry
          ? this.formatLeftEntry(entry, this.scrollOffset + r === this.selectedIndex, innerW)
          : " ".repeat(innerW);
        lines.push(`${border("│ ")}${rowText}${border(" │")}`);
      }
      lines.push(`${border("├")}${border("─".repeat(width - 2))}${border("┤")}`);

      const selected = entries[this.selectedIndex];
      const summaryRows: string[] = [];
      if (selected?.kind === "project") {
        const p = this.getPreview(selected.project);
        summaryRows.push(
          exactWidth(`${fg(this.theme, "muted", "环境: ")}${fg(this.theme, "text", p.executionSummary)}`, innerW),
        );
        summaryRows.push(
          exactWidth(`${fg(this.theme, "muted", "目标: ")}${p.targets.join(", ") || "无"}`, innerW),
        );
        summaryRows.push(
          exactWidth(`${fg(this.theme, "muted", "模式: ")}${this.formatModeToggle(this.selectedMode)}`, innerW),
        );
      } else {
        const previewLines = this.buildPreviewLines(selected, innerW);
        summaryRows.push(
          exactWidth(previewLines[0] ?? "", innerW),
          exactWidth(previewLines[2] ?? "", innerW),
          exactWidth(previewLines[previewLines.length - 1] ?? "", innerW),
        );
      }
      for (let r = 0; r < 3; r += 1) {
        lines.push(`${border("│ ")}${exactWidth(summaryRows[r] ?? "", innerW)}${border(" │")}`);
      }
      lines.push(`${border("├")}${border("─".repeat(width - 2))}${border("┤")}`);
    }

    lines.push(fitBorder("╰─", "─╯", bottomLeft, "", width, border));
    return lines;
  }

  private renderCreate(width: number): string[] {
    const border = makeBorderPainter(this.theme, this.createMode);
    const innerW = width - 4;
    const rawName = this.createInput.getValue().trim() || "engagement";
    const previewDir = `${sanitizeWorkspaceName(rawName)}-${formatLocalDateTag()}`;
    const fullPreviewPath = shortenHome(join(getCyberWorkspaceRoot(), previewDir));

    const inputWidth = Math.max(12, innerW - 14);
    const inputLine = this.createInput.render(inputWidth)[0] ?? "";
    const targetInputLine = this.initialTargetInput.render(inputWidth)[0] ?? "";
    const extraLabel = this.createMode === "reverse" ? "样本  " : "范围  ";

    const content: string[] = [
      "",
      `  ${bold(this.theme, "accent", "创建新的 Cyber 工作区")}`,
      `  ${fg(this.theme, "dim", "创建后将绑定工作区并直接进入所选工作模式")}`,
      "",
      `  ${fg(this.theme, this.createField === 0 ? "accent" : "muted", "名称  ")}${inputLine}`,
      `  ${fg(this.theme, this.createField === 1 ? "accent" : "muted", extraLabel)}${targetInputLine}`,
      `  ${fg(this.theme, "muted", "目录  ")}${fg(this.theme, "dim", fullPreviewPath)}`,
      "",
      `  ${fg(this.theme, "muted", "模式  ")}${this.formatModeToggle(this.createMode)}`,
      `  ${fg(this.theme, "muted", "说明  ")}${fg(this.theme, "dim", CYBER_MODES[this.createMode].description)}`,
      "",
      this.createError ? `  ${fg(this.theme, "error", `⚠ ${this.createError}`)}` : "",
    ];

    const bodyRows = CYBER_CONSOLE_HEIGHT - 3;
    const lines: string[] = [];
    lines.push(
      fitBorder(
        "╭─",
        "─╮",
        ` ${bold(this.theme, "accent", "CYBER CONSOLE · 新建项目")} `,
        "",
        width,
        border,
      ),
    );
    for (let r = 0; r < bodyRows; r += 1) {
      lines.push(`${border("│ ")}${exactWidth(content[r] ?? "", innerW)}${border(" │")}`);
    }
    lines.push(`${border("├")}${border("─".repeat(width - 2))}${border("┤")}`);
    const backHint =
      this.afterIntroPhase === "create"
        ? " Enter 创建并进入 · ↑↓ 切输入框 · Tab/←→ 切模式 · Esc 取消 "
        : " Enter 创建并进入 · ↑↓ 切输入框 · Tab/←→ 切模式 · Esc 返回列表 ";
    lines.push(fitBorder("╰─", "─╯", fg(this.theme, "dim", backHint), "", width, border));
    return lines;
  }
}

/**
 * Opens the fixed-size Cyber Console (with optional intro animation, project preview, and inline
 * project creation) in TUI mode, or falls back to standard selectors outside TUI.
 */
export async function showCyberConsole(
  ctx: ExtensionContext,
  options: ShowCyberConsoleOptions,
): Promise<CyberConsoleResult> {
  if (ctx.mode !== "tui") {
    if (options.initialView === "create") {
      const name = (await showCyberInput(ctx, "新建项目名称", "engagement"))?.trim();
      if (!name) return { action: "cancel" };
      const modeChoice = await showCyberModeSelector(ctx, { projectLabel: name, currentMode: null });
      if (modeChoice.action === "cancel") return { action: "cancel" };
      return { action: "create", name, mode: modeChoice.mode };
    }

    const projectChoice = await showCyberProjectSelector(ctx, options.projects, {
      currentWorkspaceDir: options.currentWorkspaceDir,
      modeActive: options.currentMode !== null && options.currentMode !== undefined,
    });
    if (projectChoice.action === "cancel") return { action: "cancel" };
    if (projectChoice.action === "off") return { action: "off" };
    if (projectChoice.action === "create") {
      const name = (await showCyberInput(ctx, "新建项目名称", "engagement"))?.trim();
      if (!name) return { action: "cancel" };
      const modeChoice = await showCyberModeSelector(ctx, { projectLabel: name, currentMode: null });
      if (modeChoice.action === "cancel") return { action: "cancel" };
      return { action: "create", name, mode: modeChoice.mode };
    }

    const modeChoice = await showCyberModeSelector(ctx, {
      projectLabel: basename(projectChoice.workspaceDir),
      currentMode: options.currentMode ?? null,
    });
    if (modeChoice.action === "cancel") return { action: "cancel" };
    return {
      action: "open",
      workspaceDir: projectChoice.workspaceDir,
      name: projectChoice.name,
      mode: modeChoice.mode,
    };
  }

  return ctx.ui.custom<CyberConsoleResult>(
    (tui, theme, _kb, done) => new CyberConsoleOverlay(tui, theme, options, done),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: CYBER_CONSOLE_WIDTH,
        minWidth: 52,
        maxHeight: CYBER_CONSOLE_HEIGHT + 2,
        margin: 1,
      },
    },
  );
}
