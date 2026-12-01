import {
  getSelectListTheme,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  CURSOR_MARKER,
  fuzzyFilter,
  getKeybindings,
  Input,
  matchesKey,
  parseColor,
  renderFakeCursor,
  SelectList,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
  type Focusable,
  type SelectItem,
} from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { CYBER_MODES, type CyberModeId, isCyberModeId } from "./mode.ts";
import type { CyberProjectInfo } from "./workspace.ts";

const DEFAULT_SELECT_LIST_LAYOUT = {
  minPrimaryColumnWidth: 14,
  maxPrimaryColumnWidth: 36,
};

const CREATE_ACTION = "__create__";
const OFF_ACTION = "__off__";

const MODAL_FRAME_COLORS = {
  dark: parseColor("#3a7a3a"),
  light: parseColor("#2d6a36"),
} as const;

const SELECT_OVERLAY_OPTIONS = {
  overlay: true as const,
  overlayOptions: {
    anchor: "center" as const,
    width: "74%" as const,
    minWidth: 50,
    maxHeight: "82%" as const,
    margin: 1,
  },
};

const DIALOG_OVERLAY_OPTIONS = {
  overlay: true as const,
  overlayOptions: {
    anchor: "center" as const,
    width: "64%" as const,
    minWidth: 44,
    maxHeight: "75%" as const,
    margin: 1,
  },
};

export type CyberProjectChoice =
  | { action: "existing"; workspaceDir: string; name: string }
  | { action: "create" }
  | { action: "off" }
  | { action: "cancel" };

export type CyberModeChoice =
  | { action: "mode"; mode: CyberModeId }
  | { action: "cancel" };

function makeModalBorderPainter(theme?: Theme): (text: string) => string {
  if (!theme) return (text) => text;
  try {
    const color =
      theme.appearance === "light" ? MODAL_FRAME_COLORS.light : MODAL_FRAME_COLORS.dark;
    return (text: string) => theme.style(text, { fg: color });
  } catch {
    return (text) => theme.fg("border", text);
  }
}

function fitModalBorder(
  open: string,
  close: string,
  left: string,
  width: number,
  border: (text: string) => string,
): string {
  const fixed = visibleWidth(open) + visibleWidth(close);
  if (width <= fixed) return truncateToWidth(border(open + close), width, "");
  const maxLeft = Math.max(0, width - fixed);
  const clipped =
    visibleWidth(left) > maxLeft ? truncateToWidth(left, maxLeft, "…") : left;
  const dashes = Math.max(0, width - fixed - visibleWidth(clipped));
  return `${border(open)}${clipped}${border("─".repeat(dashes))}${border(close)}`;
}

/**
 * Wraps inner rendered lines into a rounded modal box (`╭─ title ─╮` / `│ ... │` / `╰─ hints ─╯`)
 * with exact `visibleWidth === width` on every line.
 */
export function wrapModalBox(
  title: string,
  hints: string,
  innerLines: string[],
  width: number,
  theme?: Theme,
): string[] {
  if (width < 12) {
    return innerLines.map((line) => truncateToWidth(line, Math.max(1, width), ""));
  }

  const border = makeModalBorderPainter(theme);
  const innerWidth = width - 4;
  const titleText = theme ? theme.bold(theme.fg("accent", ` ${title} `)) : ` ${title} `;
  const hintText = hints
    ? theme
      ? theme.fg("dim", ` ${hints} `)
      : ` ${hints} `
    : "";

  const top = fitModalBorder("╭─", "─╮", titleText, width, border);
  const bottom = fitModalBorder("╰─", "─╯", hintText, width, border);
  const body = innerLines.map((line) => {
    const clipped =
      visibleWidth(line) > innerWidth ? truncateToWidth(line, innerWidth, "…") : line;
    const pad = Math.max(0, innerWidth - visibleWidth(clipped));
    return `${border("│ ")}${clipped}${" ".repeat(pad)}${border(" │")}`;
  });

  return [top, `${border("│ ")}${" ".repeat(innerWidth)}${border(" │")}`, ...body, `${border("│ ")}${" ".repeat(innerWidth)}${border(" │")}`, bottom];
}

function wrapPlainParagraph(text: string, maxWidth: number): string[] {
  const safeWidth = Math.max(8, maxWidth);
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      out.push("");
      continue;
    }
    if (visibleWidth(rawLine) <= safeWidth) {
      out.push(rawLine);
      continue;
    }
    let current = "";
    let currentWidth = 0;
    for (const ch of rawLine) {
      const chWidth = visibleWidth(ch);
      if (currentWidth + chWidth > safeWidth && current.length > 0) {
        out.push(current);
        current = ch === " " ? "" : ch;
        currentWidth = visibleWidth(current);
      } else {
        current += ch;
        currentWidth += chWidth;
      }
    }
    if (current.length > 0) out.push(current);
  }
  return out;
}

class SearchSelectComponent extends Container implements Focusable {
  private title: string;
  private theme: Theme;
  private searchInput: Input;
  private selectList: SelectList;
  private selectListChildIndex: number;
  private filteredCount: number;
  private allItems: SelectItem[];
  private listLayout: { minPrimaryColumnWidth: number; maxPrimaryColumnWidth: number };
  private onSelect: (value: string) => void;
  private onCancel: () => void;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(
    title: string,
    subtitle: string | undefined,
    items: SelectItem[],
    preselect: string | undefined,
    listLayout: { minPrimaryColumnWidth: number; maxPrimaryColumnWidth: number },
    theme: Theme,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ) {
    super();
    this.title = title;
    this.theme = theme;
    this.onSelect = onSelect;
    this.onCancel = onCancel;
    this.allItems = items;
    this.filteredCount = items.length;
    this.listLayout = listLayout;

    if (subtitle) {
      this.addChild(new Text(theme.fg("muted", subtitle), 0, 0));
      this.addChild(new Spacer(1));
    }

    this.searchInput = new Input({
      prompt: theme.fg("accent", "⌕ "),
      placeholder: "输入关键词筛选…",
      placeholderStyle: (s) => theme.fg("dim", s),
    });
    this.searchInput.onSubmit = () => {
      if (this.filteredCount > 0) this.selectList.handleInput("\r");
    };
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));

    this.selectList = this.buildSelectList(this.allItems, preselect);
    this.selectListChildIndex = this.children.length;
    if (this.allItems.length === 0) {
      this.addChild(new Text(this.theme.fg("dim", "  (暂无可选项)"), 0, 0));
    } else {
      this.addChild(this.selectList);
    }
  }

  private buildSelectList(items: SelectItem[], preselect: string | undefined): SelectList {
    const list = new SelectList(
      items,
      Math.min(Math.max(1, items.length), 12),
      getSelectListTheme(),
      this.listLayout,
    );
    const currentIndex = items.findIndex((item) => item.value === preselect);
    if (currentIndex !== -1) {
      list.setSelectedIndex(currentIndex);
    }
    list.onSelect = (item) => this.onSelect(item.value);
    list.onCancel = () => this.onCancel();
    return list;
  }

  private applyFilter(query: string): void {
    const filtered = query
      ? fuzzyFilter(this.allItems, query, (item) => `${item.value} ${item.label} ${item.description ?? ""}`)
      : this.allItems;
    this.filteredCount = filtered.length;
    if (filtered.length === 0) {
      this.children[this.selectListChildIndex] = new Text(
        this.theme.fg("dim", "  (无匹配项 — 按 Backspace 修改筛选或 Esc 取消)"),
        0,
        0,
      );
      return;
    }
    const selectedValue = this.selectList.getSelectedItem()?.value;
    const newList = this.buildSelectList(filtered, selectedValue);
    this.children[this.selectListChildIndex] = newList;
    this.selectList = newList;
  }

  override render(width: number): string[] {
    const innerWidth = Math.max(20, width - 4);
    const innerLines = super.render(innerWidth);
    return wrapModalBox(
      this.title,
      "↑↓ 移动 · Enter 确认 · Esc 取消 · 输入筛选",
      innerLines,
      width,
      this.theme,
    );
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancel();
      return;
    }
    if (kb.matches(keyData, "tui.select.confirm")) {
      if (this.filteredCount > 0) this.selectList.handleInput(keyData);
      return;
    }
    const isNav =
      kb.matches(keyData, "tui.select.up") ||
      kb.matches(keyData, "tui.select.down") ||
      kb.matches(keyData, "tui.select.pageUp") ||
      kb.matches(keyData, "tui.select.pageDown");
    if (isNav) {
      if (this.filteredCount > 0) this.selectList.handleInput(keyData);
      return;
    }
    this.searchInput.handleInput(keyData);
    this.applyFilter(this.searchInput.getValue());
  }

  getSelectList(): SelectList {
    return this.selectList;
  }
}

export async function showSearchSelect(
  ctx: ExtensionContext,
  options: {
    title: string;
    subtitle?: string;
    items: SelectItem[];
    preselect?: string;
    fallbackLabels: string[];
    listLayout?: { minPrimaryColumnWidth: number; maxPrimaryColumnWidth: number };
  },
): Promise<string | null> {
  if (ctx.mode !== "tui") {
    const picked = await ctx.ui.select(options.title, options.fallbackLabels);
    if (!picked) return null;
    // Prefer matching by leading token before " — "
    const token = picked.split(" — ")[0]?.replace(/^[✓*]\s*/, "").trim();
    const byLabel = options.items.find(
      (i) => i.value === token || i.label.trim() === picked || i.label.includes(token ?? ""),
    );
    if (byLabel) return byLabel.value;
    if (picked.includes("新建") || picked.startsWith("+")) return CREATE_ACTION;
    if (picked.includes("退出") || token === "off") return OFF_ACTION;
    return token || null;
  }

  return ctx.ui.custom<string | null>(
    (tui, theme, _kb, done) => {
      const component = new SearchSelectComponent(
        options.title,
        options.subtitle,
        options.items,
        options.preselect,
        options.listLayout ?? DEFAULT_SELECT_LIST_LAYOUT,
        theme,
        (v) => done(v),
        () => done(null),
      );
      component.focused = true;
      return {
        capturesViewportInput: component.getSelectList().capturesViewportInput,
        render(width: number) {
          return component.render(width);
        },
        invalidate() {
          component.invalidate();
        },
        handleInput(data: string) {
          component.handleInput(data);
          tui.requestRender();
        },
      };
    },
    SELECT_OVERLAY_OPTIONS,
  );
}

/**
 * Centered modal confirmation dialog in TUI (`overlay: true`), with standard confirm fallback outside TUI.
 */
export async function showCyberConfirm(
  ctx: ExtensionContext,
  title: string,
  message: string,
): Promise<boolean> {
  if (ctx.mode !== "tui") {
    return ctx.ui.confirm(title, message);
  }

  return ctx.ui.custom<boolean>(
    (tui, theme, _kb, done) => {
      let selectedConfirm = true;
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        done(value);
      };

      const renderButton = (label: string, active: boolean, activeColor: "success" | "error") => {
        if (active) {
          return theme.style(` ${label} `, {
            fg: theme.colors[activeColor],
            bg: theme.colors.selectedBg,
            bold: true,
          });
        }
        return theme.fg("muted", ` ${label} `);
      };

      return {
        focused: true,
        render(width: number): string[] {
          const innerWidth = Math.max(20, width - 4);
          const wrappedMessage = wrapPlainParagraph(message, innerWidth).map((line) =>
            theme.fg("text", line),
          );
          const buttons = `${renderButton("✓ 确认 (Enter)", selectedConfirm, "success")}   ${renderButton(
            "✗ 取消 (Esc)",
            !selectedConfirm,
            "error",
          )}`;
          return wrapModalBox(
            title,
            "←/→ 切换 · Y 确认 · N / Esc 取消",
            [...wrappedMessage, "", buttons],
            width,
            theme,
          );
        },
        invalidate() {},
        handleInput(data: string) {
          if (matchesKey(data, "escape") || data === "\x03" || data === "n" || data === "N") {
            finish(false);
            return;
          }
          if (data === "y" || data === "Y") {
            finish(true);
            return;
          }
          if (matchesKey(data, "return")) {
            finish(selectedConfirm);
            return;
          }
          if (
            matchesKey(data, "left") ||
            matchesKey(data, "right") ||
            matchesKey(data, "tab") ||
            data === "h" ||
            data === "l"
          ) {
            selectedConfirm = !selectedConfirm;
            tui.requestRender();
          }
        },
      };
    },
    DIALOG_OVERLAY_OPTIONS,
  );
}

/**
 * Renders a single-line `Input` with secret masking (`•`), preserving cursor marker and scrolling.
 * Never exposes the plaintext value in the returned ANSI/text string when non-empty.
 */
export function renderMaskedInputLine(
  input: Input,
  width: number,
  prompt: string,
  _placeholder: string,
  _theme?: Theme,
): string {
  const val = input.getValue();
  if (val.length === 0) {
    return input.render(width)[0] ?? prompt;
  }

  const availableWidth = width - visibleWidth(prompt);
  if (availableWidth <= 0) {
    return truncateToWidth(prompt, Math.max(1, width), "");
  }

  const rawCursor = (input as unknown as { cursor?: number }).cursor ?? val.length;
  const totalCols = [...val].length;
  const cursorCol = Math.max(0, Math.min(totalCols, [...val.slice(0, rawCursor)].length));

  let startCol = 0;
  let visibleCount = totalCols;
  const scrollWidth = cursorCol === totalCols ? Math.max(1, availableWidth - 1) : availableWidth;
  if (totalCols >= availableWidth) {
    const half = Math.floor(scrollWidth / 2);
    if (cursorCol < half) {
      startCol = 0;
    } else if (cursorCol > totalCols - half) {
      startCol = Math.max(0, totalCols - scrollWidth);
    } else {
      startCol = Math.max(0, cursorCol - half);
    }
    visibleCount = Math.min(totalCols - startCol, scrollWidth);
  }

  const relCursor = Math.max(0, Math.min(visibleCount, cursorCol - startCol));
  const before = "•".repeat(relCursor);
  const atChar = relCursor < visibleCount ? "•" : " ";
  const after = relCursor < visibleCount ? "•".repeat(Math.max(0, visibleCount - relCursor - 1)) : "";
  const marker = input.focused ? CURSOR_MARKER : "";
  const cursorCell = input.focused ? renderFakeCursor(atChar) : atChar === " " ? "" : atChar;
  const textWithCursor = `${before}${marker}${cursorCell}${after}`;
  const pad = Math.max(0, availableWidth - visibleWidth(textWithCursor));
  return `${prompt}${textWithCursor}${" ".repeat(pad)}`;
}

/**
 * Centered modal single-line input dialog in TUI (`overlay: true`), with standard input fallback outside TUI.
 */
export async function showCyberInput(
  ctx: ExtensionContext,
  title: string,
  placeholder?: string,
  options?: {
    initialValue?: string;
    subtitle?: string;
    mask?: boolean;
    validate?: (value: string) => string | null;
  },
): Promise<string | undefined> {
  if (ctx.mode !== "tui") {
    return ctx.ui.input(title, options?.initialValue ?? placeholder);
  }

  return ctx.ui.custom<string | undefined>(
    (tui, theme, _kb, done) => {
      let settled = false;
      let validationError = "";
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        done(value);
      };

      const prompt = theme.fg("accent", "> ");
      const input = new Input({
        prompt,
        placeholder: placeholder ?? "",
        placeholderStyle: (s) => theme.fg("dim", s),
      });
      if (options?.initialValue) {
        input.setValue(options.initialValue);
      }
      input.focused = true;
      input.onSubmit = (val) => {
        if (options?.validate) {
          const err = options.validate(val);
          if (err) {
            validationError = err;
            tui.requestRender();
            return;
          }
        }
        finish(val);
      };
      input.onEscape = () => finish(undefined);

      return {
        get focused() {
          return input.focused;
        },
        set focused(val: boolean) {
          input.focused = val;
        },
        render(width: number): string[] {
          const innerWidth = Math.max(20, width - 4);
          const body: string[] = [];
          if (options?.subtitle) {
            body.push(
              ...wrapPlainParagraph(options.subtitle, innerWidth).map((l) => theme.fg("muted", l)),
              "",
            );
          }
          if (options?.mask) {
            body.push(renderMaskedInputLine(input, innerWidth, prompt, placeholder ?? "", theme));
          } else {
            body.push(...input.render(innerWidth));
          }
          if (validationError) {
            body.push("", theme.fg("error", `⚠ ${validationError}`));
          }
          return wrapModalBox(title, "Enter 提交 · Esc 取消", body, width, theme);
        },
        invalidate() {
          input.invalidate();
        },
        handleInput(data: string) {
          if (data === "\x03") {
            finish(undefined);
            return;
          }
          validationError = "";
          input.handleInput(data);
          tui.requestRender();
        },
      };
    },
    DIALOG_OVERLAY_OPTIONS,
  );
}

/**
 * Centered scrollable modal text viewer for long diagnostic reports / digests.
 */
export async function showCyberTextViewer(
  ctx: ExtensionContext,
  options: { title: string; subtitle?: string; content: string },
): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify(options.content, "info");
    return;
  }

  await ctx.ui.custom<void>(
    (tui, theme, _kb, done) => {
      let scroll = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        done();
      };

      const VIEW_ROWS = 18;
      return {
        focused: true,
        render(width: number): string[] {
          const innerWidth = Math.max(24, width - 4);
          const wrapped = wrapPlainParagraph(options.content, innerWidth);
          const maxScroll = Math.max(0, wrapped.length - VIEW_ROWS);
          if (scroll > maxScroll) scroll = maxScroll;
          const visible = wrapped.slice(scroll, scroll + VIEW_ROWS);
          const startLine = wrapped.length === 0 ? 0 : scroll + 1;
          const endLine = scroll + visible.length;
          const body: string[] = [];
          if (options.subtitle) {
            body.push(theme.fg("muted", options.subtitle), "");
          }
          body.push(...visible.map((l) => theme.fg("text", l)));
          while (body.length < VIEW_ROWS + (options.subtitle ? 2 : 0)) {
            body.push("");
          }
          const rangeTag = `[行 ${startLine}-${endLine} / 共 ${wrapped.length}]`;
          return wrapModalBox(
            options.title,
            `↑↓/PgUp/PgDn 滚动 · Esc/Enter/Q 关闭 · ${rangeTag}`,
            body,
            width,
            theme,
          );
        },
        invalidate() {},
        handleInput(data: string) {
          if (
            matchesKey(data, "escape") ||
            matchesKey(data, "return") ||
            data === "\x03" ||
            data === "q" ||
            data === "Q"
          ) {
            finish();
            return;
          }
          if (matchesKey(data, "up") || data === "k") {
            scroll = Math.max(0, scroll - 1);
            tui.requestRender();
          } else if (matchesKey(data, "down") || data === "j") {
            scroll += 1;
            tui.requestRender();
          } else if (matchesKey(data, "pageUp")) {
            scroll = Math.max(0, scroll - 10);
            tui.requestRender();
          } else if (matchesKey(data, "pageDown")) {
            scroll += 10;
            tui.requestRender();
          } else if (matchesKey(data, "home") || data === "g") {
            scroll = 0;
            tui.requestRender();
          } else if (matchesKey(data, "end") || data === "G") {
            scroll = Number.MAX_SAFE_INTEGER;
            tui.requestRender();
          }
        },
      };
    },
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "80%",
        minWidth: 52,
        maxHeight: "84%",
        margin: 1,
      },
    },
  );
}

/**
 * Step 1: pick an engagement project (or create / off).
 */
export async function showCyberProjectSelector(
  ctx: ExtensionContext,
  projects: CyberProjectInfo[],
  options?: {
    currentWorkspaceDir?: string | null;
    modeActive?: boolean;
  },
): Promise<CyberProjectChoice> {
  const currentDir = options?.currentWorkspaceDir
    ? basename(options.currentWorkspaceDir)
    : undefined;

  const items: SelectItem[] = projects.map((p) => {
    const dirName = basename(p.workspaceDir);
    const isCurrent = options?.currentWorkspaceDir === p.workspaceDir;
    const mode = p.activeMode ? CYBER_MODES[p.activeMode].label : "无模式";
    return {
      value: p.workspaceDir,
      label: isCurrent ? `✓ ${dirName}` : `  ${dirName}`,
      description: `${p.name} · ${mode}`,
    };
  });

  items.push({
    value: CREATE_ACTION,
    label: "+ 新建项目",
    description: "创建新的 Cyber 工作区并迁移会话",
  });

  if (options?.modeActive) {
    items.push({
      value: OFF_ACTION,
      label: "  off",
      description: "退出当前工作模式（保留目录）",
    });
  }

  const subtitle = currentDir
    ? `当前: ${currentDir}`
    : projects.length === 0
      ? "尚未发现项目，可新建"
      : undefined;

  const value = await showSearchSelect(ctx, {
    title: "Select Cyber Project",
    subtitle,
    items,
    preselect: options?.currentWorkspaceDir ?? undefined,
    fallbackLabels: [
      ...projects.map((p) => {
        const dirName = basename(p.workspaceDir);
        const mode = p.activeMode ? CYBER_MODES[p.activeMode].label : "无模式";
        const mark = options?.currentWorkspaceDir === p.workspaceDir ? "✓ " : "";
        return `${mark}${dirName} — ${p.name} · ${mode}`;
      }),
      "+ 新建项目 — 创建新的 Cyber 工作区并迁移会话",
      ...(options?.modeActive ? ["off — 退出当前工作模式（保留目录）"] : []),
    ],
  });

  if (!value) return { action: "cancel" };
  if (value === CREATE_ACTION) return { action: "create" };
  if (value === OFF_ACTION) return { action: "off" };

  const project = projects.find((p) => p.workspaceDir === value);
  if (!project) return { action: "cancel" };
  return { action: "existing", workspaceDir: project.workspaceDir, name: project.name };
}

/**
 * Step 2: pick a working mode for the chosen project.
 */
export async function showCyberModeSelector(
  ctx: ExtensionContext,
  options?: {
    projectLabel?: string;
    currentMode?: CyberModeId | null;
  },
): Promise<CyberModeChoice> {
  const selectable = Object.values(CYBER_MODES).filter((meta) => meta.implemented);
  const items: SelectItem[] = selectable.map((meta) => {
    const active = options?.currentMode === meta.id;
    return {
      value: meta.id,
      label: active ? `✓ ${meta.id}` : `  ${meta.id}`,
      description: `${meta.label} — ${meta.description}`,
    };
  });

  const value = await showSearchSelect(ctx, {
    title: "Select Cyber Mode",
    subtitle: options?.projectLabel ? `项目: ${options.projectLabel}` : undefined,
    items,
    preselect: options?.currentMode ?? undefined,
    fallbackLabels: selectable.map((meta) => {
      const mark = options?.currentMode === meta.id ? "✓ " : "";
      return `${mark}${meta.id} — ${meta.label} — ${meta.description}`;
    }),
  });

  if (!value || !isCyberModeId(value)) return { action: "cancel" };
  return { action: "mode", mode: value };
}

export {
  CyberFormOverlay,
  showCyberForm,
  type CyberFormField,
  type CyberFormResult,
  type ShowCyberFormOptions,
} from "./cyber-form.ts";
