import { existsSync, readFileSync } from "node:fs";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { parseColor, type Color } from "@earendil-works/pi-tui";
import { writeTextAtomic } from "./fs-atomic.ts";
import type { CyberModeId } from "./mode.ts";
import { getCyberSettingsPath } from "./workspace.ts";

export type CyberAnimationPreference = "first" | "always" | "off";

export interface CyberUiSettings {
  workspaceRoot?: string;
  animations: CyberAnimationPreference;
  hudCompact: boolean;
}

interface ModePalette {
  dark: Color;
  light: Color;
  accent: ThemeColor;
}

const MODE_PALETTES: Record<CyberModeId | "default", ModePalette> = {
  pentest: {
    dark: parseColor("#3a7a3a"),
    light: parseColor("#2d6a36"),
    accent: "success",
  },
  reverse: {
    dark: parseColor("#2f7d76"),
    light: parseColor("#246862"),
    accent: "accent",
  },
  attribution: {
    dark: parseColor("#8a6d2f"),
    light: parseColor("#6e541f"),
    accent: "warning",
  },
  remediation: {
    dark: parseColor("#46698c"),
    light: parseColor("#355678"),
    accent: "accent",
  },
  default: {
    dark: parseColor("#3a7a3a"),
    light: parseColor("#2d6a36"),
    accent: "accent",
  },
};

export function getCyberModeAccentColor(mode?: CyberModeId | null): ThemeColor {
  return MODE_PALETTES[mode ?? "default"].accent;
}

/**
 * Returns a border/frame painter matching the active Cyber mode and theme appearance (light/dark).
 */
export function makeCyberFramePainter(
  theme?: Theme,
  mode?: CyberModeId | null,
): (text: string) => string {
  if (!theme) return (text) => text;
  try {
    const palette = MODE_PALETTES[mode ?? "default"];
    const color = theme.appearance === "light" ? palette.light : palette.dark;
    return (text: string) => theme.style(text, { fg: color });
  } catch {
    try {
      return (text: string) => theme.fg("border", text);
    } catch {
      return (text) => text;
    }
  }
}

function readRawSettingsObject(): Record<string, unknown> {
  const path = getCyberSettingsPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readCyberSettings(): CyberUiSettings {
  const raw = readRawSettingsObject();
  const animRaw = raw.animations;
  const animations: CyberAnimationPreference =
    animRaw === "always" || animRaw === "off" || animRaw === "first" ? animRaw : "first";
  const hudCompact = raw.hudCompact === true;
  const workspaceRoot =
    typeof raw.workspaceRoot === "string" && raw.workspaceRoot.trim()
      ? raw.workspaceRoot.trim()
      : undefined;

  return {
    ...(workspaceRoot ? { workspaceRoot } : {}),
    animations,
    hudCompact,
  };
}

export function updateCyberSettings(patch: Partial<CyberUiSettings>): CyberUiSettings {
  const raw = readRawSettingsObject();
  const current = readCyberSettings();
  const next: CyberUiSettings = {
    ...current,
    ...patch,
  };
  const merged: Record<string, unknown> = {
    ...raw,
    animations: next.animations,
    hudCompact: next.hudCompact,
  };
  if (next.workspaceRoot) {
    merged.workspaceRoot = next.workspaceRoot;
  }
  writeTextAtomic(getCyberSettingsPath(), `${JSON.stringify(merged, null, 2)}\n`);
  return next;
}

const PLAYED_ANIMATIONS_KEY = "__piCyberPlayedAnimations";

function getPlayedAnimationsSet(): Set<string> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[PLAYED_ANIMATIONS_KEY] instanceof Set)) {
    g[PLAYED_ANIMATIONS_KEY] = new Set<string>();
  }
  return g[PLAYED_ANIMATIONS_KEY] as Set<string>;
}

/**
 * Evaluates whether a cyber intro/enter animation should play for `slotKey` under user settings.
 */
export function shouldPlayCyberAnimation(slotKey: string): boolean {
  const { animations } = readCyberSettings();
  if (animations === "off") return false;
  if (animations === "always") return true;
  const set = getPlayedAnimationsSet();
  if (set.has(slotKey)) return false;
  set.add(slotKey);
  return true;
}
