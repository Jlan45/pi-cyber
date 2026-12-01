import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
} from "@earendil-works/pi-tui";
import {
  renderMaskedInputLine,
  showCyberConfirm,
  showCyberInput,
  showSearchSelect,
  wrapModalBox,
} from "./cyber-selector.ts";

export type CyberFormField =
  | {
      id: string;
      kind: "text";
      label: string;
      initialValue?: string;
      placeholder?: string;
      mask?: boolean;
      hint?: string;
      visibleWhen?: (values: Record<string, string>) => boolean;
      validate?: (value: string, values: Record<string, string>) => string | null;
    }
  | {
      id: string;
      kind: "choice";
      label: string;
      options: Array<{ value: string; label: string }>;
      initialValue: string;
      hint?: string;
      visibleWhen?: (values: Record<string, string>) => boolean;
    };

export interface ShowCyberFormOptions {
  title: string;
  subtitle?: string;
  fields: CyberFormField[];
  submitLabel?: string;
  deleteLabel?: string;
  testAction?: {
    label: string;
    run: (values: Record<string, string>) => Promise<{ ok: boolean; message: string }>;
  };
}

export type CyberFormResult =
  | { action: "submit"; values: Record<string, string> }
  | { action: "delete" }
  | { action: "cancel" };

type TuiHandle = { requestRender: () => void };
type ButtonKind = "submit" | "test" | "delete" | "cancel";

function fg(theme: Theme | undefined, color: "accent" | "muted" | "dim" | "text" | "success" | "error" | "warning", text: string): string {
  if (!theme) return text;
  try {
    return theme.fg(color, text);
  } catch {
    return text;
  }
}

function bold(theme: Theme | undefined, color: "accent" | "success" | "error" | "warning", text: string): string {
  if (!theme) return text;
  try {
    return theme.bold(theme.fg(color, text));
  } catch {
    return fg(theme, color, text);
  }
}

/**
 * Multi-field centered modal form overlay supporting text inputs, masked secrets,
 * choice pills, inline validation, async test actions, and delete buttons.
 */
export class CyberFormOverlay implements Focusable {
  private readonly tui: TuiHandle;
  private readonly theme: Theme | undefined;
  private readonly options: ShowCyberFormOptions;
  private readonly done: (result: CyberFormResult) => void;

  private readonly values: Record<string, string> = {};
  private readonly inputs = new Map<string, Input>();

  /** 0..visibleFields.length - 1 = field index; visibleFields.length = action bar */
  private focusIndex = 0;
  private actionButtonIdx = 0;
  private errorMessage = "";
  private statusMessage: { ok: boolean; text: string } | null = null;
  private testing = false;
  private settled = false;
  private _focused = true;

  get focused(): boolean {
    return this._focused;
  }

  set focused(val: boolean) {
    this._focused = val;
    this.syncInputFocus();
  }

  constructor(
    tui: TuiHandle,
    theme: Theme | undefined,
    options: ShowCyberFormOptions,
    done: (result: CyberFormResult) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.options = options;
    this.done = done;

    for (const field of options.fields) {
      this.values[field.id] = field.initialValue ?? "";
      if (field.kind === "text") {
        const input = new Input({
          prompt: "",
          placeholder: field.placeholder ?? "",
          placeholderStyle: (s) => fg(theme, "dim", s),
        });
        if (field.initialValue) {
          input.setValue(field.initialValue);
        }
        this.inputs.set(field.id, input);
      }
    }

    this.syncInputFocus();
  }

  private getVisibleFields(): CyberFormField[] {
    return this.options.fields.filter((f) => !f.visibleWhen || f.visibleWhen(this.values));
  }

  private getActionButtons(): ButtonKind[] {
    const buttons: ButtonKind[] = ["submit"];
    if (this.options.testAction) buttons.push("test");
    if (this.options.deleteLabel) buttons.push("delete");
    buttons.push("cancel");
    return buttons;
  }

  private clampFocus(): void {
    const visible = this.getVisibleFields();
    const maxFocus = visible.length; // action bar index
    if (this.focusIndex > maxFocus) this.focusIndex = maxFocus;
    if (this.focusIndex < 0) this.focusIndex = 0;
    const buttons = this.getActionButtons();
    if (this.actionButtonIdx >= buttons.length) this.actionButtonIdx = 0;
    this.syncInputFocus();
  }

  private syncInputFocus(): void {
    const visible = this.getVisibleFields();
    const focusedField = this._focused ? visible[this.focusIndex] : undefined;
    for (const [id, input] of this.inputs.entries()) {
      input.focused = Boolean(focusedField && focusedField.kind === "text" && focusedField.id === id);
    }
  }

  private finish(result: CyberFormResult): void {
    if (this.settled) return;
    this.settled = true;
    this.done(result);
  }

  private validateAndSubmit(): void {
    const visible = this.getVisibleFields();
    for (let i = 0; i < visible.length; i += 1) {
      const f = visible[i]!;
      if (f.kind === "text" && f.validate) {
        const err = f.validate(this.values[f.id] ?? "", this.values);
        if (err) {
          this.errorMessage = `${f.label}: ${err}`;
          this.focusIndex = i;
          this.syncInputFocus();
          this.tui.requestRender();
          return;
        }
      }
    }
    this.finish({ action: "submit", values: { ...this.values } });
  }

  private runTestAction(): void {
    if (!this.options.testAction || this.testing) return;
    this.testing = true;
    this.errorMessage = "";
    this.statusMessage = { ok: true, text: "正在测试连接…" };
    this.tui.requestRender();
    const snapshotValues = { ...this.values };
    void this.options.testAction
      .run(snapshotValues)
      .then((res) => {
        if (this.settled) return;
        this.testing = false;
        this.statusMessage = { ok: res.ok, text: res.message };
        this.tui.requestRender();
      })
      .catch((err) => {
        if (this.settled) return;
        this.testing = false;
        this.statusMessage = {
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        };
        this.tui.requestRender();
      });
  }

  handleInput(data: string): void {
    if (this.settled) return;
    if (data === "\x03" || matchesKey(data, "escape")) {
      this.finish({ action: "cancel" });
      return;
    }

    // Ctrl+S submits from any field
    if (data === "\x13") {
      this.validateAndSubmit();
      return;
    }

    // Ctrl+T runs test action from any field
    if (data === "\x14" && this.options.testAction) {
      this.runTestAction();
      return;
    }

    const visible = this.getVisibleFields();
    const totalStops = visible.length + 1;

    if (matchesKey(data, "tab") || matchesKey(data, "down")) {
      this.focusIndex = (this.focusIndex + 1) % totalStops;
      this.clampFocus();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "up")) {
      this.focusIndex = (this.focusIndex - 1 + totalStops) % totalStops;
      this.clampFocus();
      this.tui.requestRender();
      return;
    }

    // Action bar focused
    if (this.focusIndex === visible.length) {
      const buttons = this.getActionButtons();
      if (matchesKey(data, "left") || data === "h") {
        this.actionButtonIdx = (this.actionButtonIdx - 1 + buttons.length) % buttons.length;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "right") || data === "l") {
        this.actionButtonIdx = (this.actionButtonIdx + 1) % buttons.length;
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "return") || data === " ") {
        const activeBtn = buttons[this.actionButtonIdx] ?? "submit";
        if (activeBtn === "submit") this.validateAndSubmit();
        else if (activeBtn === "test") this.runTestAction();
        else if (activeBtn === "delete") this.finish({ action: "delete" });
        else this.finish({ action: "cancel" });
      }
      return;
    }

    const currentField = visible[this.focusIndex];
    if (!currentField) return;

    if (currentField.kind === "choice") {
      const opts = currentField.options;
      if (opts.length === 0) return;
      const curIdx = Math.max(
        0,
        opts.findIndex((o) => o.value === this.values[currentField.id]),
      );
      if (matchesKey(data, "left") || data === "h") {
        const nextIdx = (curIdx - 1 + opts.length) % opts.length;
        this.values[currentField.id] = opts[nextIdx]!.value;
        this.errorMessage = "";
        this.clampFocus();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "right") || data === "l" || data === " ") {
        const nextIdx = (curIdx + 1) % opts.length;
        this.values[currentField.id] = opts[nextIdx]!.value;
        this.errorMessage = "";
        this.clampFocus();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, "return")) {
        this.focusIndex = Math.min(visible.length, this.focusIndex + 1);
        this.clampFocus();
        this.tui.requestRender();
      }
      return;
    }

    // Text field
    if (matchesKey(data, "return")) {
      if (this.focusIndex < visible.length - 1) {
        this.focusIndex += 1;
        this.clampFocus();
        this.tui.requestRender();
      } else {
        this.validateAndSubmit();
      }
      return;
    }

    const input = this.inputs.get(currentField.id);
    if (!input) return;
    this.errorMessage = "";
    input.handleInput(data);
    this.values[currentField.id] = input.getValue();
    this.tui.requestRender();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Math.max(40, width);
    const innerWidth = Math.max(20, safeWidth - 4);
    const visible = this.getVisibleFields();
    const body: string[] = [];

    if (this.options.subtitle) {
      body.push(fg(this.theme, "muted", truncateToWidth(this.options.subtitle, innerWidth, "…")), "");
    }

    const maxLabel = Math.min(
      18,
      Math.max(8, ...visible.map((f) => visibleWidth(f.label) + 2)),
    );
    const valueWidth = Math.max(14, innerWidth - maxLabel - 3);

    for (let i = 0; i < visible.length; i += 1) {
      const field = visible[i]!;
      const isFocused = this.focusIndex === i;
      const pointer = isFocused ? fg(this.theme, "accent", "▸ ") : "  ";
      const labelPad = " ".repeat(Math.max(1, maxLabel - visibleWidth(field.label)));
      const styledLabel = isFocused
        ? bold(this.theme, "accent", field.label)
        : fg(this.theme, "muted", field.label);

      if (field.kind === "choice") {
        const curVal = this.values[field.id];
        const pills = field.options
          .map((opt) => {
            const active = opt.value === curVal;
            if (active) {
              return this.theme
                ? this.theme.style(` ✓ ${opt.label} `, {
                    fg: this.theme.colors.accent,
                    bg: this.theme.colors.selectedBg,
                    bold: true,
                  })
                : `[✓ ${opt.label}]`;
            }
            return fg(this.theme, "dim", `  ${opt.label} `);
          })
          .join(" ");
        body.push(`${pointer}${styledLabel}${labelPad}${pills}`);
      } else {
        const input = this.inputs.get(field.id)!;
        const rendered = field.mask
          ? renderMaskedInputLine(input, valueWidth, "", field.placeholder ?? "", this.theme)
          : (input.render(valueWidth)[0] ?? "");
        const box = isFocused
          ? `${fg(this.theme, "accent", "[")}${rendered}${fg(this.theme, "accent", "]")}`
          : `${fg(this.theme, "dim", " ")}${rendered}${fg(this.theme, "dim", " ")}`;
        body.push(`${pointer}${styledLabel}${labelPad}${box}`);
      }

      if (isFocused && field.hint) {
        body.push(`${" ".repeat(maxLabel + 2)}${fg(this.theme, "dim", field.hint)}`);
      }
    }

    if (this.errorMessage) {
      body.push("", fg(this.theme, "error", `⚠ ${this.errorMessage}`));
    } else if (this.statusMessage) {
      body.push(
        "",
        fg(
          this.theme,
          this.statusMessage.ok ? "success" : "error",
          `${this.statusMessage.ok ? "●" : "✗"} ${this.statusMessage.text}`,
        ),
      );
    }

    body.push("");

    const buttons = this.getActionButtons();
    const actionBarFocused = this.focusIndex === visible.length;
    const btnLabels: Record<ButtonKind, string> = {
      submit: `✓ ${this.options.submitLabel ?? "保存"}`,
      test: this.testing ? "⏳ 测试中..." : `⚡ ${this.options.testAction?.label ?? "测试"}`,
      delete: `🗑 ${this.options.deleteLabel ?? "删除"}`,
      cancel: "✗ 取消",
    };
    const btnColors: Record<ButtonKind, "success" | "accent" | "error" | "warning"> = {
      submit: "success",
      test: "accent",
      delete: "error",
      cancel: "warning",
    };

    const renderedButtons = buttons
      .map((kind, idx) => {
        const active = actionBarFocused && this.actionButtonIdx === idx;
        const text = ` ${btnLabels[kind]} `;
        if (active && this.theme) {
          return this.theme.style(text, {
            fg: this.theme.colors[btnColors[kind]],
            bg: this.theme.colors.selectedBg,
            bold: true,
          });
        }
        return active ? `[${btnLabels[kind]}]` : fg(this.theme, "muted", text);
      })
      .join("  ");
    body.push(`  ${renderedButtons}`);

    const hint = this.options.testAction
      ? "↑↓/Tab 切项 · ←→ 选值 · Ctrl+T 测试 · Ctrl+S 保存 · Esc 取消"
      : "↑↓/Tab 切项 · ←→ 选值 · Ctrl+S 保存 · Esc 取消";

    return wrapModalBox(this.options.title, hint, body, safeWidth, this.theme);
  }
}

/**
 * Opens a multi-field form modal in TUI (`overlay: true`), or falls back sequentially outside TUI.
 */
export async function showCyberForm(
  ctx: ExtensionContext,
  options: ShowCyberFormOptions,
): Promise<CyberFormResult> {
  if (ctx.mode !== "tui") {
    const values: Record<string, string> = {};
    for (const f of options.fields) {
      values[f.id] = f.initialValue ?? "";
    }
    for (const f of options.fields) {
      if (f.visibleWhen && !f.visibleWhen(values)) continue;
      if (f.kind === "choice") {
        const picked = await showSearchSelect(ctx, {
          title: `${options.title} · ${f.label}`,
          items: f.options.map((o) => ({ value: o.value, label: o.label, description: "" })),
          preselect: values[f.id],
          fallbackLabels: f.options.map((o) => `${o.value} — ${o.label}`),
        });
        if (!picked) return { action: "cancel" };
        values[f.id] = picked;
      } else {
        const entered = await showCyberInput(ctx, `${options.title} · ${f.label}`, f.placeholder, {
          initialValue: values[f.id],
          subtitle: f.hint,
          mask: f.mask,
          validate: f.validate ? (v) => f.validate!(v, values) : undefined,
        });
        if (entered === undefined) return { action: "cancel" };
        values[f.id] = entered;
      }
    }
    const ok = await showCyberConfirm(ctx, options.title, `确认${options.submitLabel ?? "保存"}？`);
    return ok ? { action: "submit", values } : { action: "cancel" };
  }

  return ctx.ui.custom<CyberFormResult>(
    (tui, theme, _kb, done) => new CyberFormOverlay(tui, theme, options, done),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "76%",
        minWidth: 52,
        maxHeight: "86%",
        margin: 1,
      },
    },
  );
}
