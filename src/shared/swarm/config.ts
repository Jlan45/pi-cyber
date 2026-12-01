import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writeTextAtomic } from "../fs-atomic.ts";
import type { SwarmModelSource, SwarmWorkerRole } from "./types.ts";

export interface SwarmRoleModelOverride {
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface SwarmConfigFile {
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  roleModels?: Partial<Record<SwarmWorkerRole, SwarmRoleModelOverride>>;
}

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

const ALL_SWARM_ROLE_IDS = new Set<string>([
  "recon-network",
  "recon-web",
  "surface-analyst",
  "vuln-verifier",
  "evidence-auditor",
  "triage-scout",
  "layer-analyst",
  "subsystem-analyst",
  "algo-verifier",
]);

export function isValidThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && VALID_THINKING_LEVELS.includes(value as ThinkingLevel);
}

export function getGlobalSwarmConfigPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "pi-cyber", "swarm.json");
}

export function getWorkspaceSwarmConfigPath(workspaceDir: string): string {
  return join(workspaceDir, ".cyber", "swarm.json");
}

function normalizeConfig(raw: unknown): SwarmConfigFile {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: SwarmConfigFile = {};

  if (typeof obj.defaultModel === "string" && obj.defaultModel.trim()) {
    out.defaultModel = obj.defaultModel.trim();
  }
  if (isValidThinkingLevel(obj.defaultThinkingLevel)) {
    out.defaultThinkingLevel = obj.defaultThinkingLevel;
  }

  if (obj.roleModels && typeof obj.roleModels === "object") {
    const cleanedRoles: Partial<Record<SwarmWorkerRole, SwarmRoleModelOverride>> = {};
    for (const [role, entry] of Object.entries(obj.roleModels as Record<string, unknown>)) {
      if (!ALL_SWARM_ROLE_IDS.has(role) || !entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const override: SwarmRoleModelOverride = {};
      if (typeof e.model === "string" && e.model.trim()) {
        override.model = e.model.trim();
      }
      if (isValidThinkingLevel(e.thinkingLevel)) {
        override.thinkingLevel = e.thinkingLevel;
      }
      if (override.model || override.thinkingLevel) {
        cleanedRoles[role as SwarmWorkerRole] = override;
      }
    }
    if (Object.keys(cleanedRoles).length > 0) {
      out.roleModels = cleanedRoles;
    }
  }

  return out;
}

export function readSwarmConfigFile(path: string): SwarmConfigFile {
  if (!existsSync(path)) return {};
  try {
    return normalizeConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

export function writeSwarmConfigFile(path: string, config: SwarmConfigFile): void {
  const normalized = normalizeConfig(config);
  writeTextAtomic(path, `${JSON.stringify(normalized, null, 2)}\n`);
}

/**
 * Loads global and workspace swarm configs, merging workspace overrides on top of global defaults.
 */
export function resolveSwarmConfig(
  workspaceDir?: string | null,
  options?: { agentDir?: string },
): { config: SwarmConfigFile; globalPath: string; workspacePath?: string } {
  const globalPath = getGlobalSwarmConfigPath(options?.agentDir);
  const globalCfg = readSwarmConfigFile(globalPath);
  const workspacePath = workspaceDir ? getWorkspaceSwarmConfigPath(workspaceDir) : undefined;
  const wsCfg = workspacePath ? readSwarmConfigFile(workspacePath) : {};

  const mergedRoles: Partial<Record<SwarmWorkerRole, SwarmRoleModelOverride>> = {};
  const roleKeys = new Set<string>([
    ...Object.keys(globalCfg.roleModels ?? {}),
    ...Object.keys(wsCfg.roleModels ?? {}),
  ]);
  for (const role of roleKeys) {
    const gEntry = globalCfg.roleModels?.[role as SwarmWorkerRole];
    const wEntry = wsCfg.roleModels?.[role as SwarmWorkerRole];
    const model = wEntry?.model ?? gEntry?.model;
    const thinkingLevel = wEntry?.thinkingLevel ?? gEntry?.thinkingLevel;
    if (model || thinkingLevel) {
      mergedRoles[role as SwarmWorkerRole] = {
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
    }
  }

  const merged: SwarmConfigFile = {
    ...(wsCfg.defaultModel ?? globalCfg.defaultModel
      ? { defaultModel: wsCfg.defaultModel ?? globalCfg.defaultModel }
      : {}),
    ...(wsCfg.defaultThinkingLevel ?? globalCfg.defaultThinkingLevel
      ? { defaultThinkingLevel: wsCfg.defaultThinkingLevel ?? globalCfg.defaultThinkingLevel }
      : {}),
    ...(Object.keys(mergedRoles).length > 0 ? { roleModels: mergedRoles } : {}),
  };

  return { config: merged, globalPath, workspacePath };
}

/**
 * Resolves effective model & thinking level for a task with 5-tier precedence:
 * 1. taskModel / taskThinkingLevel
 * 2. dispatchDefaultModel / dispatchDefaultThinkingLevel
 * 3. config.roleModels[role]
 * 4. config.defaultModel / config.defaultThinkingLevel
 * 5. session default (thinkingLevel: "low")
 */
export function resolveEffectiveTaskModelSpec(input: {
  role: SwarmWorkerRole;
  taskModel?: string;
  taskThinkingLevel?: ThinkingLevel;
  dispatchDefaultModel?: string;
  dispatchDefaultThinkingLevel?: ThinkingLevel;
  config: SwarmConfigFile;
}): {
  requestedModel?: string;
  modelSource: SwarmModelSource;
  thinkingLevel: ThinkingLevel;
} {
  const roleEntry = input.config.roleModels?.[input.role];
  const taskModel = input.taskModel?.trim() || undefined;
  const dispatchModel = input.dispatchDefaultModel?.trim() || undefined;
  const roleModel = roleEntry?.model?.trim() || undefined;
  const defaultModel = input.config.defaultModel?.trim() || undefined;

  let requestedModel: string | undefined;
  let modelSource: SwarmModelSource = "session";

  if (taskModel) {
    requestedModel = taskModel;
    modelSource = "task";
  } else if (dispatchModel) {
    requestedModel = dispatchModel;
    modelSource = "dispatch";
  } else if (roleModel) {
    requestedModel = roleModel;
    modelSource = "role-config";
  } else if (defaultModel) {
    requestedModel = defaultModel;
    modelSource = "default-config";
  }

  const thinkingLevel: ThinkingLevel =
    input.taskThinkingLevel ??
    input.dispatchDefaultThinkingLevel ??
    roleEntry?.thinkingLevel ??
    input.config.defaultThinkingLevel ??
    "low";

  return {
    ...(requestedModel ? { requestedModel } : {}),
    modelSource,
    thinkingLevel,
  };
}

export function formatSwarmConfigSummary(config: SwarmConfigFile): string {
  const parts: string[] = [];
  if (config.defaultModel) {
    parts.push(`默认模型: ${config.defaultModel}`);
  }
  if (config.defaultThinkingLevel) {
    parts.push(`默认思考: ${config.defaultThinkingLevel}`);
  }
  const roleEntries = Object.entries(config.roleModels ?? {});
  if (roleEntries.length > 0) {
    parts.push(
      `角色覆盖: ${roleEntries
        .map(([role, v]) => `${role}=${v?.model ?? "(inherit)"}${v?.thinkingLevel ? `(${v.thinkingLevel})` : ""}`)
        .join(", ")}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : "沿用主会话当前模型 (low)";
}
