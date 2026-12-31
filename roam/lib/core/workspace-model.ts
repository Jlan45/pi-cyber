// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

type CyberModeId = "pentest" | "reverse" | "attribution" | "remediation";

/**
 * Pure workspace data model and manifest validator — no host package or fs imports.
 */

export const CYBER_WORKSPACE_SUBDIRS = [
  "targets",
  "notes",
  "evidence",
  "reports",
  "pentest",
  "reverse",
  "attribution",
  "remediation",
] as const;

export interface CyberTargetSummary {
  name: string;
  path: string;
  kind: "file" | "directory";
  sourcePath?: string;
  addedAt: string;
}

export interface CyberManifest {
  id: string;
  name: string;
  createdAt: string;
  activeMode: CyberModeId | null;
  targets: CyberTargetSummary[];
}

export interface CyberWorkspaceState {
  rootCwd: string;
  workspaceDir: string;
  engagementName: string;
  createdAt: string;
}

const CYBER_MODE_IDS = new Set<string>([
  "pentest",
  "reverse",
  "attribution",
  "remediation",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCyberTargetSummary(value: unknown): value is CyberTargetSummary {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.name !== "string" ||
    typeof value.path !== "string" ||
    (value.kind !== "file" && value.kind !== "directory") ||
    typeof value.addedAt !== "string"
  ) {
    return false;
  }
  if (value.sourcePath !== undefined && typeof value.sourcePath !== "string") {
    return false;
  }
  return true;
}

/**
 * Validates an unknown JSON value as a `CyberManifest` and returns a normalized shallow copy,
 * or `null` when the shape is invalid. Pure (no fs).
 */
export function parseCyberManifest(json: unknown): CyberManifest | null {
  if (!isPlainObject(json)) return null;
  if (
    typeof json.id !== "string" ||
    typeof json.name !== "string" ||
    typeof json.createdAt !== "string"
  ) {
    return null;
  }
  if (
    json.activeMode !== null &&
    (typeof json.activeMode !== "string" || !CYBER_MODE_IDS.has(json.activeMode))
  ) {
    return null;
  }
  if (!Array.isArray(json.targets) || !json.targets.every(isCyberTargetSummary)) {
    return null;
  }

  return {
    id: json.id,
    name: json.name,
    createdAt: json.createdAt,
    activeMode: json.activeMode as CyberModeId | null,
    targets: json.targets.map((t) => ({
      name: t.name,
      path: t.path,
      kind: t.kind,
      ...(t.sourcePath !== undefined ? { sourcePath: t.sourcePath } : {}),
      addedAt: t.addedAt,
    })),
  };
}
