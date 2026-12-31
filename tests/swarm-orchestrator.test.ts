import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, it } from "node:test";
import { renderCyberStatusWidgetLines } from "../src/shared/cyber-widget.ts";
import { setSwarmHudSnapshot, SWARM_COORDINATOR_TOOLS } from "../src/shared/mode.ts";
import { writeScope } from "../src/shared/scope.ts";
import { BlackboardStore } from "../src/shared/swarm/blackboard.ts";
import {
  buildReverseMcpProxyTools,
  classifyMcpToolAccess,
  createMcpServerSemaphores,
} from "../src/shared/swarm/mcp-proxy.ts";
import {
  formatBlackboardQueryResult,
  SwarmManager,
} from "../src/shared/swarm/orchestrator.ts";
import {
  evaluatePentestWorkerBashGuard,
  evaluateReverseWorkerBashGuard,
} from "../src/shared/swarm/profiles.ts";
import { AsyncSemaphore } from "../src/shared/swarm/semaphore.ts";
import { createCyberWorkspace } from "../src/shared/workspace.ts";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-orch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setSwarmHudSnapshot(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AsyncSemaphore", () => {
  it("bounds concurrency strictly and rejects aborted waiters cleanly", async () => {
    const sem = new AsyncSemaphore(2);
    let current = 0;
    let maxSeen = 0;

    await Promise.all(
      Array.from({ length: 6 }, async () =>
        sem.run(async () => {
          current += 1;
          maxSeen = Math.max(maxSeen, current);
          await new Promise((r) => setTimeout(r, 15));
          current -= 1;
        }),
      ),
    );
    assert.equal(maxSeen, 2);
    assert.equal(sem.inFlight, 0);

    await sem.acquire();
    await sem.acquire();
    const ctrl = new AbortController();
    const waitPromise = sem.acquire(ctrl.signal);
    ctrl.abort();
    await assert.rejects(waitPromise, /aborted/);
    sem.release();
    sem.release();
    assert.equal(sem.inFlight, 0);
  });
});

describe("Mode worker guardrails & read-only MCP proxy", () => {
  it("enforces scope, subScope, and quiet noise guardrails on pentest bash commands", () => {
    const scope = {
      engagement: "acme",
      authorization: "explicit" as const,
      in_scope: ["api.acme.test", "app.acme.test"],
      out_of_scope: ["prod-db.acme.test"],
      notes: "",
      enforcement: "confirm" as const,
      noise_profile: "quiet" as const,
    };

    assert.equal(
      evaluatePentestWorkerBashGuard({
        command: "curl -sI https://api.acme.test/health",
        scope,
        subScope: ["api.acme.test"],
      }).allowed,
      true,
    );

    const outOfScope = evaluatePentestWorkerBashGuard({
      command: "curl -s https://evil-thirdparty.org/",
      scope,
      subScope: ["api.acme.test"],
    });
    assert.equal(outOfScope.allowed, false);
    assert.match(outOfScope.reason!, /越界/);

    const outOfSubScope = evaluatePentestWorkerBashGuard({
      command: "curl -s https://app.acme.test/",
      scope,
      subScope: ["api.acme.test"],
    });
    assert.equal(outOfSubScope.allowed, false);
    assert.match(outOfSubScope.reason!, /subScope/);

    const noisyQuiet = evaluatePentestWorkerBashGuard({
      command: "ffuf -u https://api.acme.test/FUZZ -w words.txt",
      scope,
      subScope: ["api.acme.test"],
    });
    assert.equal(noisyQuiet.allowed, false);
    assert.match(noisyQuiet.reason!, /quiet/);

    const allowAlwaysCmd = evaluatePentestWorkerBashGuard({
      command: "curl -s https://github.com/wordlists/common.txt -o words.txt",
      scope: { ...scope, allow_always: ["github.com"] },
      subScope: ["api.acme.test"],
    });
    assert.equal(allowAlwaysCmd.allowed, true);
  });

  it("blocks target mutation and dynamic execution for reverse workers while allowing static tools", () => {
    const ws = "/tmp/fake-ws";
    assert.equal(
      evaluateReverseWorkerBashGuard({ command: "readelf -a targets/sample.elf", workspaceDir: ws }).allowed,
      true,
    );
    assert.equal(
      evaluateReverseWorkerBashGuard({ command: "rm -f targets/sample.elf", workspaceDir: ws }).allowed,
      false,
    );
    assert.equal(
      evaluateReverseWorkerBashGuard({ command: "./targets/sample.elf --test", workspaceDir: ws }).allowed,
      false,
    );
    assert.equal(
      evaluateReverseWorkerBashGuard({
        command: "readelf -a targets/sample.elf && ./targets/sample.elf",
        workspaceDir: ws,
      }).allowed,
      false,
    );
    assert.equal(
      evaluateReverseWorkerBashGuard({ command: "python3 targets/sample.elf", workspaceDir: ws }).allowed,
      false,
    );
    assert.equal(
      evaluateReverseWorkerBashGuard({ command: "frida -f targets/sample.elf", workspaceDir: ws }).allowed,
      false,
    );
  });

  it("blocks mutating MCP tools and serializes ida_pro / ghidra read-only proxy calls", async () => {
    assert.equal(classifyMcpToolAccess("mcp__ghidra__decompile_function").allowed, true);
    assert.equal(classifyMcpToolAccess("mcp__ghidra__rename_function").allowed, false);
    assert.equal(classifyMcpToolAccess("mcp__ida_pro__set_comment").allowed, false);
    assert.equal(classifyMcpToolAccess("mcp__ida_pro__execute_python").allowed, false);
    assert.equal(classifyMcpToolAccess("mcp__jadx__get_class_source").allowed, true);

    let inFlight = 0;
    let maxInFlight = 0;
    const parentCtx = {
      tools: [
        {
          name: "mcp__ghidra__decompile_function",
          label: "Decompile",
          description: "Decompile function",
          parameters: Type.Object({ name: Type.String() }),
          execute: async () => ({ content: [] }),
        },
        {
          name: "mcp__ghidra__rename_function",
          label: "Rename",
          description: "Rename function",
          parameters: Type.Object({ name: Type.String() }),
          execute: async () => ({ content: [] }),
        },
        {
          name: "mcp__ida_pro__execute_python",
          label: "IDA Python",
          description: "Execute IDAPython",
          parameters: Type.Object({ code: Type.String() }),
          execute: async () => ({ content: [] }),
        },
      ] as any,
      executeTool: async (name: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return {
          toolCall: { type: "toolCall" as const, id: "1", name, arguments: {} },
          result: {
            content: [{ type: "text" as const, text: `ok:${name}` }],
            details: {},
          },
          isError: false,
        };
      },
    };

    const sems = createMcpServerSemaphores();
    const proxy = buildReverseMcpProxyTools(parentCtx, sems);
    assert.deepEqual(proxy.attachedNames, [
      "mcp__ghidra__decompile_function",
      "mcp__ida_pro__readonly_query",
    ]);
    assert.deepEqual(proxy.blockedNames, [
      "mcp__ghidra__rename_function",
      "mcp__ida_pro__execute_python",
    ]);

    const decompileTool = proxy.tools[0]!;
    await Promise.all([
      decompileTool.execute("1", { name: "main" }, undefined, undefined, {} as any),
      decompileTool.execute("2", { name: "sub_401000" }, undefined, undefined, {} as any),
      decompileTool.execute("3", { name: "sub_401200" }, undefined, undefined, {} as any),
    ]);
    assert.equal(maxInFlight, 1);

    const idaReadonly = proxy.tools[1]!;
    const idaOut = await idaReadonly.execute(
      "4",
      { action: "decompile", target: "0x401000" },
      undefined,
      undefined,
      {} as any,
    );
    assert.equal((idaOut.content[0] as { text: string }).text, "ok:mcp__ida_pro__execute_python");
  });
});

describe("SwarmManager orchestration & HUD integration", () => {
  it("refuses pentest dispatch with empty in_scope and caps concurrency=1 in quiet noise mode", async () => {
    const root = makeTempRoot();
    const ws = createCyberWorkspace(root, "acme-pentest");
    const manager = new SwarmManager();

    await assert.rejects(
      manager.dispatch(
        {
          mode: "pentest",
          workspaceDir: ws.workspaceDir,
          goal: "empty scope check",
          tasks: [
            { role: "recon-web", title: "Web recon", prompt: "scan" },
          ],
        },
        { cwd: ws.workspaceDir },
      ),
      /in_scope 为空/,
    );

    writeScope(ws.workspaceDir, {
      engagement: "acme",
      authorization: "explicit",
      in_scope: ["example.com"],
      out_of_scope: [],
      notes: "",
      noise_profile: "quiet",
    });

    let activeCount = 0;
    let maxActive = 0;
    const res = await manager.dispatch(
      {
        mode: "pentest",
        workspaceDir: ws.workspaceDir,
        goal: "quiet recon",
        maxConcurrency: 4,
        tasks: [
          { role: "recon-network", title: "Port check", prompt: "ports" },
          { role: "recon-web", title: "HTTP headers", prompt: "headers" },
        ],
      },
      { cwd: ws.workspaceDir },
      {
        executor: async (ctx) => {
          activeCount += 1;
          maxActive = Math.max(maxActive, activeCount);
          await new Promise((r) => setTimeout(r, 15));
          const claimTool = ctx.blackboardTools.find((t) => t.name === "board_claim")!;
          const postTool = ctx.blackboardTools.find((t) => t.name === "board_post")!;
          await claimTool.execute(
            "c1",
            { action: "claim", resource_key: `target:${ctx.workerId}` },
            ctx.signal,
            undefined,
            {} as any,
          );
          await postTool.execute(
            "p1",
            {
              kind: "fact",
              topic: "web",
              key: `obs:${ctx.workerId}`,
              summary: `observed by ${ctx.workerId}`,
            },
            ctx.signal,
            undefined,
            {} as any,
          );
          activeCount -= 1;
          return { summary: `done ${ctx.workerId}`, turns: 1, toolCalls: 2 };
        },
      },
    );

    assert.equal(res.effectiveConcurrency, 1);
    assert.equal(maxActive, 1);
    assert.equal(res.status, "completed");
    assert.equal(res.snapshot.facts.length, 2);
    // All worker claims auto-released on exit
    assert.equal(res.snapshot.activeClaims.length, 0);
    assert.ok(existsSync(join(res.runDir, "events.jsonl")));
    assert.ok(existsSync(join(res.runDir, "snapshot.json")));
    assert.ok(existsSync(join(res.runDir, "digest.md")));

    const widgetLines = renderCyberStatusWidgetLines(
      84,
      { mode: "pentest", workspace: ws },
      undefined,
    ).join("\n");
    assert.match(widgetLines, /蜂群/);
    assert.match(widgetLines, /已完成 2\/2/);
  });

  it("runs reverse fan-out/fan-in with proposal surfacing and supports background directive + cancellation", async () => {
    const root = makeTempRoot();
    const ws = createCyberWorkspace(root, "sample-rev");
    const manager = new SwarmManager();

    const revRes = await manager.dispatch(
      {
        mode: "reverse",
        workspaceDir: ws.workspaceDir,
        goal: "Analyze protocol & crypto",
        maxConcurrency: 2,
        tasks: [
          { role: "triage-scout", title: "Static triage", prompt: "strings & headers" },
          {
            role: "subsystem-analyst",
            title: "Decrypt routine",
            prompt: "decompile crypto",
            focusArea: "0x401200",
          },
        ],
      },
      { cwd: ws.workspaceDir },
      {
        executor: async (ctx) => {
          const postTool = ctx.blackboardTools.find((t) => t.name === "board_post")!;
          if (ctx.task.role === "triage-scout") {
            await postTool.execute(
              "p1",
              {
                kind: "lead",
                topic: "crypto",
                priority: "high",
                target_role: "subsystem-analyst",
                summary: "AES S-Box table at 0x404000",
                next_action: "Analyze caller at 0x401200",
              },
              ctx.signal,
              undefined,
              {} as any,
            );
          } else {
            await postTool.execute(
              "p2",
              {
                kind: "proposal",
                topic: "crypto",
                action: "rename_function",
                target: "0x401200",
                rationale: "Implements AES-128 key schedule",
                payload: { newName: "aes128_expand_key" },
              },
              ctx.signal,
              undefined,
              {} as any,
            );
          }
          return { summary: `completed ${ctx.task.role}`, turns: 1, toolCalls: 1 };
        },
      },
    );

    assert.equal(revRes.status, "completed");
    assert.equal(revRes.snapshot.leads.length, 1);
    assert.equal(revRes.snapshot.proposals.length, 1);
    assert.match(revRes.digest, /rename_function/);
    assert.match(revRes.digest, /aes128_expand_key|Implements AES-128 key schedule/);

    // Disk event replay filtering & proposal status update
    const diskEvents = BlackboardStore.loadEvents(revRes.runDir, { types: ["proposal"] });
    assert.equal(diskEvents.length, 1);
    const formattedQuery = formatBlackboardQueryResult(revRes.runId, diskEvents, revRes.snapshot);
    assert.match(formattedQuery, /匹配 1 条事件/);
    assert.match(formattedQuery, /rename_function/);

    const updatedProp = manager.updateProposalStatus(
      revRes.runId,
      revRes.snapshot.proposals[0]!.seq,
      "applied",
      ws.workspaceDir,
    );
    assert.equal(updatedProp?.status, "applied");
    const persistedAfter = BlackboardStore.loadSnapshot(revRes.runDir)!;
    assert.equal(persistedAfter.proposals[0]?.status, "applied");

    // Background wait:false + directive + cancel
    const bgRes = await manager.dispatch(
      {
        mode: "reverse",
        workspaceDir: ws.workspaceDir,
        goal: "Cancellable run",
        wait: false,
        tasks: [
          {
            id: "slow-analyst",
            role: "subsystem-analyst",
            title: "Long decompile",
            prompt: "stay busy",
          },
        ],
      },
      { cwd: ws.workspaceDir },
      {
        executor: (ctx) =>
          new Promise((resolve) => {
            const onAbort = () => resolve({ summary: "aborted", turns: 1 });
            if (ctx.signal.aborted) {
              onAbort();
              return;
            }
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          }),
      },
    );

    assert.equal(bgRes.status, "running");
    const directive = manager.postDirective(bgRes.runId, "Switch focus to JNI_OnLoad", {
      targetWorker: "slow-analyst",
    });
    assert.equal(directive.directive.seq, 1);

    const cancelRes = manager.cancel(bgRes.runId);
    assert.equal(cancelRes.cancelled, true);

    // Wait a tick for worker settle and snapshot persistence
    await new Promise((r) => setTimeout(r, 40));
    const summary = manager.getRunSummary(bgRes.runId, ws.workspaceDir)!;
    assert.equal(summary.status, "cancelled");
    const persisted = BlackboardStore.loadSnapshot(bgRes.runDir)!;
    assert.equal(persisted.directives.length, 1);
    assert.equal(readFileSync(join(bgRes.runDir, "meta.json"), "utf8").includes('"cancelled"'), true);
  });

  it("supports non-blocking async dispatch with live blackboard reads, non-destructive waitForRun, and reactive onComplete push", async () => {
    assert.ok(SWARM_COORDINATOR_TOOLS.includes("swarm_wait"));

    const root = makeTempRoot();
    const ws = createCyberWorkspace(root, "async-swarm");
    const manager = new SwarmManager();

    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let markFactPosted!: () => void;
    const factPosted = new Promise<void>((resolve) => {
      markFactPosted = resolve;
    });

    let completedCount = 0;
    let pushedDigest = "";
    const completedPromise = new Promise<void>((resolve) => {
      void (async () => {
        const asyncRes = await manager.dispatch(
          {
            mode: "reverse",
            workspaceDir: ws.workspaceDir,
            goal: "Async background triage",
            wait: false,
            tasks: [
              {
                id: "scout-1",
                role: "triage-scout",
                title: "Live fact emission",
                prompt: "post fact then wait",
              },
            ],
          },
          { cwd: ws.workspaceDir },
          {
            onComplete: (done) => {
              completedCount += 1;
              pushedDigest = done.digest;
              resolve();
            },
            executor: async (ctx) => {
              const postTool = ctx.blackboardTools.find((t) => t.name === "board_post")!;
              await postTool.execute(
                "f1",
                {
                  kind: "fact",
                  topic: "strings",
                  key: "c2:url",
                  summary: "Found https://c2.invalid/api",
                },
                ctx.signal,
                undefined,
                {} as any,
              );
              markFactPosted();
              await workerGate;
              return { summary: "async scout finished", turns: 1, toolCalls: 1 };
            },
          },
        );

        assert.equal(asyncRes.status, "running");
        assert.equal(asyncRes.wait, false);
        assert.match(asyncRes.digest, /已异步派发后台蜂群/);

        await factPosted;

        // Inspect live progress and blackboard while still running
        const liveSummary = manager.getRunSummary(asyncRes.runId, ws.workspaceDir)!;
        assert.equal(liveSummary.status, "running");
        const liveBb = manager.queryBlackboard(asyncRes.runId, { topic: "strings" }, ws.workspaceDir);
        assert.equal(liveBb.events.length, 1);
        assert.equal(liveBb.snapshot.facts[0]?.key, "c2:url");

        // waitForRun timeout must NOT cancel background workers
        await assert.rejects(
          manager.waitForRun(asyncRes.runId, { workspaceDir: ws.workspaceDir, timeoutMs: 20 }),
          /等待超时/,
        );
        assert.equal(manager.getRunSummary(asyncRes.runId, ws.workspaceDir)?.status, "running");

        // waitForRun abort must NOT cancel background workers
        const waitAbort = new AbortController();
        const abortingWait = manager.waitForRun(asyncRes.runId, {
          workspaceDir: ws.workspaceDir,
          signal: waitAbort.signal,
        });
        waitAbort.abort();
        await assert.rejects(abortingWait, /等待已取消/);
        assert.equal(manager.getRunSummary(asyncRes.runId, ws.workspaceDir)?.status, "running");

        // Now let the worker finish and verify reactive onComplete + post-completion waitForRun
        releaseWorker();
      })();
    });

    await completedPromise;
    assert.equal(completedCount, 1);
    assert.match(pushedDigest, /c2:url/);
    assert.match(pushedDigest, /async scout finished/);

    const finalRes = await manager.waitForRun(undefined, { workspaceDir: ws.workspaceDir });
    assert.equal(finalRes.status, "completed");
    assert.match(finalRes.digest, /c2:url/);
  });
});
