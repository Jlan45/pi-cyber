import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CyberFormOverlay, type CyberFormResult } from "../src/shared/cyber-form.ts";
import {
  formatCyberStatusWidgetLines,
  loadCyberHudData,
} from "../src/shared/cyber-widget.ts";
import { resolveSecretValue } from "../src/shared/execution.ts";
import { writeScope } from "../src/shared/scope.ts";
import { SwarmManager } from "../src/shared/swarm/orchestrator.ts";
import {
  SWARM_DASHBOARD_HEIGHT,
  SWARM_DASHBOARD_WIDTH,
  SwarmDashboardOverlay,
  type SwarmDashboardAction,
} from "../src/shared/swarm/ui.ts";
import { createCyberWorkspace } from "../src/shared/workspace.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-ui2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("CyberFormOverlay masks secret password fields, enforces widths, validates, and submits", () => {
  let result: CyberFormResult | null = null;
  const fakeTui = { requestRender: () => {} };

  const form = new CyberFormOverlay(
    fakeTui,
    undefined,
    {
      title: "SSH 环境配置",
      fields: [
        {
          id: "host",
          kind: "text",
          label: "Host",
          validate: (v) => (!v.trim() ? "Host 不能为空" : null),
        },
        {
          id: "auth",
          kind: "choice",
          label: "认证",
          initialValue: "password",
          options: [
            { value: "key", label: "key" },
            { value: "password", label: "password" },
          ],
        },
        {
          id: "password",
          kind: "text",
          label: "密码",
          mask: true,
        },
      ],
    },
    (res) => {
      result = res;
    },
  );

  // Submitting empty required host triggers inline validation instead of closing
  form.handleInput("\x13"); // Ctrl+S
  assert.equal(result, null);
  const errView = form.render(76).join("\n");
  assert.match(errView, /Host 不能为空/);

  for (const ch of "10.0.0.8") form.handleInput(ch);
  form.handleInput("\t"); // to auth choice
  form.handleInput("\t"); // to password masked field
  const secret = "SuperSecret99!";
  for (const ch of secret) form.handleInput(ch);

  const lines = form.render(76);
  for (const l of lines) {
    assert.equal(visibleWidth(l), 76);
    assert.equal(l.includes(secret), false, "plaintext secret must never appear in rendered lines");
  }
  assert.match(lines.join("\n"), /•••/);

  form.handleInput("\x13"); // Ctrl+S submit
  assert.deepEqual(result, {
    action: "submit",
    values: {
      host: "10.0.0.8",
      auth: "password",
      password: secret,
    },
  });
});

test("resolveSecretValue reads $ENV:VAR_NAME and throws when missing", () => {
  const key = "PI_CYBER_TEST_SSH_PASS";
  const prev = process.env[key];
  process.env[key] = "env-pass-123";
  try {
    assert.equal(resolveSecretValue(`$ENV:${key}`), "env-pass-123");
    assert.equal(resolveSecretValue(`\${ENV:${key}}`), "env-pass-123");
    assert.equal(resolveSecretValue("literal"), "literal");
    assert.throws(() => resolveSecretValue("$ENV:PI_CYBER_MISSING_ENV_VAR_XYZ"), /未设置/);
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
});

test("HUD loadCyberHudData + formatCyberStatusWidgetLines supports compact 3-row mode", () => {
  const root = makeTempDir();
  const ws = createCyberWorkspace(root, "hud-demo");
  writeScope(ws.workspaceDir, {
    engagement: "hud-demo",
    authorization: "explicit",
    in_scope: ["api.hud.test"],
    out_of_scope: [],
    notes: "",
    noise_profile: "quiet",
  });

  const data = loadCyberHudData({ mode: "pentest", workspace: ws });
  const expanded = formatCyberStatusWidgetLines(96, data, undefined, { compact: false });
  assert.equal(expanded.length, 4);
  for (const l of expanded) assert.equal(visibleWidth(l), 96);

  const compact = formatCyberStatusWidgetLines(96, data, undefined, { compact: true });
  assert.equal(compact.length, 3);
  for (const l of compact) assert.equal(visibleWidth(l), 96);
  assert.match(compact[1]!, /1 in/);
});

test("SwarmDashboardOverlay keeps fixed frame across all 5 tabs and approves/rejects proposals", async () => {
  const root = makeTempDir();
  const ws = createCyberWorkspace(root, "swarm-dash");
  const manager = new SwarmManager();

  const res = await manager.dispatch(
    {
      mode: "reverse",
      workspaceDir: ws.workspaceDir,
      goal: "Dashboard test run",
      tasks: [
        { role: "triage-scout", title: "Triage", prompt: "triage" },
        { role: "subsystem-analyst", title: "Crypto", prompt: "crypto" },
      ],
    },
    { cwd: ws.workspaceDir },
    {
      executor: async (ctx) => {
        const postTool = ctx.blackboardTools.find((t) => t.name === "board_post")!;
        if (ctx.task.role === "triage-scout") {
          await postTool.execute(
            "f1",
            { kind: "fact", topic: "triage", key: "bin:arch", summary: "ARM64 ELF" },
            ctx.signal,
            undefined,
            {} as any,
          );
          await postTool.execute(
            "l1",
            {
              kind: "lead",
              topic: "crypto",
              priority: "high",
              summary: "Found AES loop",
              next_action: "Decompile 0x401000",
            },
            ctx.signal,
            undefined,
            {} as any,
          );
        } else {
          await postTool.execute(
            "p1",
            {
              kind: "proposal",
              topic: "crypto",
              action: "rename_function",
              target: "0x401000",
              rationale: "AES key expansion",
            },
            ctx.signal,
            undefined,
            {} as any,
          );
        }
        return { summary: `ok ${ctx.workerId}`, turns: 1, toolCalls: 1 };
      },
    },
  );

  let action: SwarmDashboardAction | null = null;
  const fakeTui = { requestRender: () => {} };
  const dash = new SwarmDashboardOverlay(fakeTui, undefined, {
    manager,
    workspaceDir: ws.workspaceDir,
    mode: "reverse",
    initialRunId: res.runId,
    onAction: (req) => {
      action = req;
    },
  });

  try {
    for (const tabKey of ["1", "2", "3", "4", "5"]) {
      dash.handleInput(tabKey);
      for (const w of [SWARM_DASHBOARD_WIDTH, 56]) {
        const lines = dash.render(w);
        assert.equal(lines.length, SWARM_DASHBOARD_HEIGHT);
        for (const l of lines) {
          assert.equal(visibleWidth(l), w);
        }
      }
    }

    // Switch to Proposals tab (4) and approve ('a'), verify persisted status
    dash.handleInput("4");
    dash.handleInput("a");
    assert.equal(manager.getRunSummary(res.runId, ws.workspaceDir)?.snapshot.proposals[0]?.status, "applied");

    // Reject ('r')
    dash.handleInput("r");
    assert.equal(manager.getRunSummary(res.runId, ws.workspaceDir)?.snapshot.proposals[0]?.status, "rejected");

    dash.handleInput("q");
    assert.deepEqual(action, { action: "close" });
  } finally {
    dash.dispose();
  }
});
