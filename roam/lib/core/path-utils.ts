// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

/**
 * Pure, host-independent path and workspace naming helpers.
 * Uses only node: builtins — safe to import from classic Pi extensions and Pi Roam facets.
 */

export function formatLocalDateTag(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

export function sanitizeWorkspaceName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "engagement";
}

export function normalizeInputPath(rawPath: string, baseCwd: string): string {
  const trimmed = rawPath.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(baseCwd, trimmed);
}

/**
 * Quotes a filesystem path safely for POSIX `sh`/`bash` commands.
 */
export function quoteShellPath(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
