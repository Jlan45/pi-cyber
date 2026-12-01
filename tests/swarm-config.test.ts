import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeScope } from "../src/shared/scope.ts";
import {
  formatSwarmConfigSummary,
  getGlobalSwarmConfigPath,
  getWorkspaceSwarmConfigPath,
  resolveEffectiveTaskModelSpec,
  resolveSwarmConfig,
  writeSwarmConfigFile,
} from "../src/shared/swarm/config.ts";
import { SwarmManager } from "../src/shared/swarm/orchestrator.ts";
import { resolveWorkerModelDetailed } from "../src/shared/swarm/worker-runtime.ts";
import { createCyberWorkspace } from "../src/shared/workspace.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Swarm persistent model configuration & precedence", () => {
  it("merges global and workspace swarm.json with workspace precedence", () => {
    const agentDir = makeTempDir();
    const wsDir = makeTempDir();

    writeSwarmConfigFile(getGlobalSwarmConfigPath(agentDir), {
      defaultModel: "google/gemini-2.5-flash",
      defaultThinkingLevel: "minimal",
      roleModels: {
        "recon-web": { model: "openai/gpt-5-mini", thinkingLevel: "low" },
        "vuln-verifier": { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" },
      },
    });

    writeSwarmConfigFile(getWorkspaceSwarmConfigPath(wsDir), {
      defaultModel: "anthropic/claude-haiku-4-5",
      roleModels: {
        "recon-web": { model: "google/gemini-2.5-pro", thinkingLevel: "medium" },
      },
    });

    const { config } = resolveSwarmConfig(wsDir, { agentDir });
    assert.equal(config.defaultModel, "anthropic/claude-haiku-4-5");
    assert.equal(config.defaultThinkingLevel, "minimal");
    assert.equal(config.roleModels?.["recon-web"]?.model, "google/gemini-2.5-pro");
    assert.equal(config.roleModels?.["recon-web"]?.thinkingLevel, "medium");
    assert.equal(config.roleModels?.["vuln-verifier"]?.model, "anthropic/claude-sonnet-4-5");
    assert.equal(config.roleModels?.["vuln-verifier"]?.thinkingLevel, "high");
    assert.match(formatSwarmConfigSummary(config), /默认模型: anthropic\/claude-haiku-4-5/);
  });

  it("applies exact 5-tier model precedence (task > dispatch > role-config > default-config > session)", () => {
    const cfg = {
      defaultModel: "default-cfg-model",
      defaultThinkingLevel: "minimal" as const,
      roleModels: {
        "vuln-verifier": { model: "role-cfg-model", thinkingLevel: "medium" as const },
      },
    };

    // 1. Task override wins over everything
    const t1 = resolveEffectiveTaskModelSpec({
      role: "vuln-verifier",
      taskModel: "task-model",
      taskThinkingLevel: "high",
      dispatchDefaultModel: "dispatch-model",
      dispatchDefaultThinkingLevel: "low",
      config: cfg,
    });
    assert.equal(t1.requestedModel, "task-model");
    assert.equal(t1.modelSource, "task");
    assert.equal(t1.thinkingLevel, "high");

    // 2. Dispatch default wins over role-config and default-config
    const t2 = resolveEffectiveTaskModelSpec({
      role: "vuln-verifier",
      dispatchDefaultModel: "dispatch-model",
      dispatchDefaultThinkingLevel: "low",
      config: cfg,
    });
    assert.equal(t2.requestedModel, "dispatch-model");
    assert.equal(t2.modelSource, "dispatch");
    assert.equal(t2.thinkingLevel, "low");

    // 3. Role-config wins over default-config when dispatch & task unset
    const t3 = resolveEffectiveTaskModelSpec({
      role: "vuln-verifier",
      config: cfg,
    });
    assert.equal(t3.requestedModel, "role-cfg-model");
    assert.equal(t3.modelSource, "role-config");
    assert.equal(t3.thinkingLevel, "medium");

    // 4. Default-config used for role without explicit override
    const t4 = resolveEffectiveTaskModelSpec({
      role: "recon-web",
      config: cfg,
    });
    assert.equal(t4.requestedModel, "default-cfg-model");
    assert.equal(t4.modelSource, "default-config");
    assert.equal(t4.thinkingLevel, "minimal");

    // 5. Session fallback when nothing configured
    const t5 = resolveEffectiveTaskModelSpec({
      role: "recon-web",
      config: {},
    });
    assert.equal(t5.requestedModel, undefined);
    assert.equal(t5.modelSource, "session");
    assert.equal(t5.thinkingLevel, "low");
  });

  it("resolves models from available first and surfaces clear fallback warnings on mismatch or missing auth", () => {
    const mainModel = { provider: "anthropic", id: "claude-sonnet-4-5" } as any;
    const flashModel = { provider: "google", id: "gemini-2.5-flash" } as any;
    const unauthedModel = { provider: "openai", id: "gpt-5" } as any;

    const parentCtx = {
      cwd: "/tmp",
      model: mainModel,
      modelRegistry: {
        getAvailable: () => [mainModel, flashModel],
        getAll: () => [mainModel, flashModel, unauthedModel],
      } as any,
    };

    const exact = resolveWorkerModelDetailed("google/gemini-2.5-flash", parentCtx);
    assert.equal(exact.resolvedLabel, "google/gemini-2.5-flash");
    assert.equal(exact.fallbackWarning, undefined);

    const fuzzy = resolveWorkerModelDetailed("flash", parentCtx);
    assert.equal(fuzzy.resolvedLabel, "google/gemini-2.5-flash");
    assert.equal(fuzzy.fallbackWarning, undefined);

    const unauthed = resolveWorkerModelDetailed("openai/gpt-5", parentCtx);
    assert.equal(unauthed.resolvedLabel, "openai/gpt-5");
    assert.match(unauthed.fallbackWarning!, /未在已认证可用列表中/);

    const missing = resolveWorkerModelDetailed("nonexistent-model-xyz", parentCtx);
    assert.equal(missing.resolvedLabel, "anthropic/claude-sonnet-4-5");
    assert.match(missing.fallbackWarning!, /已回退至主会话模型/);
  });

  it("propagates workspace swarm.json, dispatch defaultModel, and per-task overrides with digest echo", async () => {
    const root = makeTempDir();
    const ws = createCyberWorkspace(root, "model-test");
    writeScope(ws.workspaceDir, {
      engagement: "model-test",
      authorization: "explicit",
      in_scope: ["example.test"],
      out_of_scope: [],
      notes: "",
    });

    writeSwarmConfigFile(getWorkspaceSwarmConfigPath(ws.workspaceDir), {
      defaultModel: "google/gemini-2.5-flash",
      defaultThinkingLevel: "minimal",
      roleModels: {
        "vuln-verifier": { model: "anthropic/claude-opus-4-5", thinkingLevel: "high" },
      },
    });

    const mFlash = { provider: "google", id: "gemini-2.5-flash" } as any;
    const mOpus = { provider: "anthropic", id: "claude-opus-4-5" } as any;
    const mSonnet = { provider: "anthropic", id: "claude-sonnet-4-5" } as any;

    const manager = new SwarmManager();
    const res = await manager.dispatch(
      {
        mode: "pentest",
        workspaceDir: ws.workspaceDir,
        goal: "Verify per-worker model routing",
        tasks: [
          {
            id: "w-default",
            role: "recon-web",
            title: "Use workspace default",
            prompt: "p1",
          },
          {
            id: "w-role",
            role: "vuln-verifier",
            title: "Use role config",
            prompt: "p2",
          },
          {
            id: "w-bad",
            role: "surface-analyst",
            title: "Missing model fallback",
            prompt: "p3",
            model: "missing-model-abc",
          },
        ],
      },
      {
        cwd: ws.workspaceDir,
        model: mSonnet,
        modelRegistry: {
          getAvailable: () => [mSonnet, mFlash, mOpus],
          getAll: () => [mSonnet, mFlash, mOpus],
        } as any,
      },
      {
        executor: async (ctx) => ({
          summary: `ran with ${ctx.resolvedModel} (${ctx.thinkingLevel})`,
          turns: 1,
          toolCalls: 0,
        }),
      },
    );

    const wDefault = res.workers.find((w) => w.workerId === "w-default")!;
    const wRole = res.workers.find((w) => w.workerId === "w-role")!;
    const wBad = res.workers.find((w) => w.workerId === "w-bad")!;

    assert.equal(wDefault.resolvedModel, "google/gemini-2.5-flash");
    assert.equal(wDefault.thinkingLevel, "minimal");
    assert.equal(wDefault.modelSource, "default-config");

    assert.equal(wRole.resolvedModel, "anthropic/claude-opus-4-5");
    assert.equal(wRole.thinkingLevel, "high");
    assert.equal(wRole.modelSource, "role-config");

    assert.equal(wBad.resolvedModel, "anthropic/claude-sonnet-4-5");
    assert.match(wBad.modelWarning!, /missing-model-abc/);
    assert.match(res.digest, /google\/gemini-2\.5-flash \(minimal\)/);
    assert.match(res.digest, /anthropic\/claude-opus-4\.5 \(high\)|anthropic\/claude-opus-4-5 \(high\)/);
    assert.match(res.digest, /已回退至主会话模型/);
  });
});
