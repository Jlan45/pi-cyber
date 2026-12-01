import {
  CustomEditor,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { makeCyberFramePainter } from "./cyber-theme.ts";
import type { CyberModeId } from "./mode.ts";

type CustomEditorArgs = ConstructorParameters<typeof CustomEditor>;

/**
 * Custom editor that paints a mode-aware Cyber border when idle, while respecting
 * Pi's active working-status or `!` bash-mode border overrides.
 */
class CyberEditor extends CustomEditor {
  private cyberPainter?: (text: string) => string;
  private upstreamBorderColor?: (text: string) => string;

  constructor(
    tui: CustomEditorArgs[0],
    theme: CustomEditorArgs[1],
    keybindings: CustomEditorArgs[2],
  ) {
    super(tui, theme, keybindings);
    const current = (this as { borderColor?: (text: string) => string }).borderColor;
    if (typeof current === "function") {
      this.upstreamBorderColor = current;
    }
    delete (this as { borderColor?: (text: string) => string }).borderColor;
    Object.defineProperty(this, "borderColor", {
      get: () => {
        const hasWorking = Boolean((this as unknown as { workingStatusIndicator?: unknown }).workingStatusIndicator);
        const isBashInput = this.getText().trimStart().startsWith("!");
        if ((hasWorking || isBashInput) && this.upstreamBorderColor) {
          return this.upstreamBorderColor;
        }
        return this.cyberPainter ?? this.upstreamBorderColor ?? ((text: string) => text);
      },
      set: (value: (text: string) => string) => {
        this.upstreamBorderColor = value;
      },
      configurable: true,
      enumerable: true,
    });
  }

  setCyberPainter(painter: (text: string) => string): void {
    this.cyberPainter = painter;
  }
}

/**
 * When cyber working mode is active, paint the main input border using the mode's theme palette.
 * Pass `enabled: false` to restore the default editor.
 */
export function applyCyberEditorStyle(
  ctx: ExtensionContext,
  enabled: boolean,
  mode?: CyberModeId | null,
): void {
  if (ctx.mode !== "tui") return;
  try {
    if (!enabled) {
      ctx.ui.setEditorComponent(undefined);
      return;
    }
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new CyberEditor(tui, theme, keybindings);
      editor.setCyberPainter(makeCyberFramePainter(ctx.ui.theme, mode));
      return editor;
    });
  } catch {
    // Editor chrome must never break mode switching.
  }
}
