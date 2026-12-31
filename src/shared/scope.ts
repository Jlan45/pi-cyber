import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeTextAtomic } from "./fs-atomic.ts";
import {
  defaultScope,
  isNoiseProfile,
  isScopeEnforcement,
  type CyberScope,
} from "./scope-core.ts";

export * from "./scope-core.ts";

export function getScopePath(workspaceDir: string): string {
  return join(workspaceDir, "scope.json");
}

/**
 * Loads scope.json from a cyber workspace; returns a default empty scope if missing/invalid.
 */
export function readScope(workspaceDir: string): CyberScope {
  const path = getScopePath(workspaceDir);
  if (!existsSync(path)) {
    return defaultScope();
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CyberScope>;
    return {
      engagement: typeof parsed.engagement === "string" ? parsed.engagement : "",
      authorization:
        parsed.authorization === "assumed" || parsed.authorization === "unknown"
          ? parsed.authorization
          : "explicit",
      in_scope: Array.isArray(parsed.in_scope)
        ? parsed.in_scope.filter((x): x is string => typeof x === "string")
        : [],
      out_of_scope: Array.isArray(parsed.out_of_scope)
        ? parsed.out_of_scope.filter((x): x is string => typeof x === "string")
        : [],
      notes: typeof parsed.notes === "string" ? parsed.notes : "",
      ...(isNoiseProfile(parsed.noise_profile) ? { noise_profile: parsed.noise_profile } : {}),
      enforcement: isScopeEnforcement(parsed.enforcement) ? parsed.enforcement : (defaultScope().enforcement ?? "off"),
      ...(Array.isArray(parsed.allow_always)
        ? {
            allow_always: parsed.allow_always.filter((x): x is string => typeof x === "string"),
          }
        : {}),
    };
  } catch {
    return defaultScope();
  }
}

export function writeScope(workspaceDir: string, scope: CyberScope): void {
  writeTextAtomic(getScopePath(workspaceDir), `${JSON.stringify(scope, null, 2)}\n`);
}
