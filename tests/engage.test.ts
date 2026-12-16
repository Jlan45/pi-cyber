import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { wrapModalBox } from "../src/shared/cyber-selector.ts";
import { renderCyberStatusWidgetLines } from "../src/shared/cyber-widget.ts";
import { engageInPlace } from "../src/shared/engage.ts";
import {
  CYBER_MODE_EVENT,
  CYBER_UI_REFRESH_EVENT,
  CYBER_WORKSPACE_EVENT,
  getActiveCyberMode,
  getReverseMcpStatusSummary,
  setReverseMcpSnapshot,
  setReverseMcpStatusSummary,
  switchCyberMode,
} from "../src/shared/mode.ts";
import {
  CYBER_WORKSPACE_ENTRY_TYPE,
  createCyberWorkspace,
  getActiveCyberWorkspace,
  migrateSessionToWorkspace,
  readManifest,
  setActiveCyberWorkspace,
} from "../src/shared/workspace.ts";

test("engageInPlace binds workspace, registers target, updates manifest, and switches mode without switchSession", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-root-"));
  const srcDir = mkdtempSync(join(tmpdir(), "pi-cyber-src-"));
  const prevRoot = process.env.PI_CYBER_ROOT;
  process.env.PI_CYBER_ROOT = root;

  try {
    const sample = join(srcDir, "target.apk");
    writeFileSync(sample, "fake-apk-bytes");

    const appended: Array<{ type: string; data: unknown }> = [];
    const emitted: string[] = [];
    const statuses: Array<{ key: string; value: string | undefined }> = [];
    let activeTools = ["read", "bash", "cyber_enter"];

    const fakePi = {
      events: {
        emit: (name: string) => emitted.push(name),
        on: () => () => {},
      },
      appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: string[]) => {
        activeTools = [...next];
      },
    };

    const fakeCtx = {
      cwd: srcDir,
      mode: "print" as const,
      hasUI: false,
      sessionManager: {
        getBranch: () => [],
      },
      ui: {
        setStatus: (key: string, value: string | undefined) => statuses.push({ key, value }),
        notify: () => {},
      },
    };

    const first = await engageInPlace(fakePi as never, fakeCtx as never, {
      mode: "reverse",
      projectName: "demo-app",
      targetPath: sample,
      skipAnimation: true,
    });

    assert.equal(first.createdNew, true);
    assert.ok(first.workspace.workspaceDir.startsWith(root));
    assert.ok(first.target);
    assert.equal(existsSync(first.target.path), true);
    assert.equal(getActiveCyberMode(), "reverse");
    assert.equal(getActiveCyberWorkspace()?.workspaceDir, first.workspace.workspaceDir);
    assert.equal(readManifest(first.workspace.workspaceDir)?.activeMode, "reverse");
    assert.equal(readManifest(first.workspace.workspaceDir)?.targets.length, 1);
    assert.equal(appended[0]?.type, CYBER_WORKSPACE_ENTRY_TYPE);
    assert.ok(emitted.includes(CYBER_WORKSPACE_EVENT));
    assert.ok(emitted.includes(CYBER_MODE_EVENT));
    assert.ok(emitted.includes(CYBER_UI_REFRESH_EVENT));
    assert.ok(activeTools.includes("reverse_tool"));
    assert.ok(activeTools.includes("cyber_enter"));
    assert.ok(statuses.some((s) => s.value?.includes("逆向")));

    // Re-entering in-place reuses the already-bound workspace and switches mode cleanly.
    const second = await engageInPlace(fakePi as never, fakeCtx as never, {
      mode: "pentest",
      skipAnimation: true,
    });
    assert.equal(second.createdNew, false);
    assert.equal(second.workspace.workspaceDir, first.workspace.workspaceDir);
    assert.equal(getActiveCyberMode(), "pentest");
    assert.ok(activeTools.includes("pentest_set_scope"));
    assert.ok(!activeTools.includes("reverse_tool"));

    await switchCyberMode(fakePi as never, fakeCtx as never, null, { silent: true });
    setActiveCyberWorkspace(null);
  } finally {
    if (prevRoot === undefined) {
      delete process.env.PI_CYBER_ROOT;
    } else {
      process.env.PI_CYBER_ROOT = prevRoot;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  }
});

test("reverse MCP summary shares across globalThis", () => {
  setReverseMcpStatusSummary(undefined);
  assert.equal(getReverseMcpStatusSummary(), undefined);
  setReverseMcpStatusSummary("MCP: ● ghidra");
  assert.equal(getReverseMcpStatusSummary(), "MCP: ● ghidra");
  setReverseMcpStatusSummary(undefined);
  assert.equal(getReverseMcpStatusSummary(), undefined);
});

test("renderCyberStatusWidgetLines renders framed multi-line HUD fitting exact width", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-bar-"));
  try {
    setReverseMcpSnapshot({
      running: ["ghidra", "jadx"],
      starting: [],
      error: [],
      total: 6,
      items: [
        { name: "ida-pro", status: "stopped" },
        { name: "ghidra", status: "running" },
        { name: "rizin", status: "stopped" },
        { name: "jadx", status: "running" },
        { name: "apk", status: "stopped" },
        { name: "ipa", status: "stopped" },
      ],
    });

    const reverseState = {
      mode: "reverse" as const,
      workspace: {
        rootCwd: root,
        workspaceDir: join(root, "app-20261127"),
        engagementName: "app",
        createdAt: "2026-11-27T00:00:00.000Z",
      },
    };

    const wideLines = renderCyberStatusWidgetLines(110, reverseState);
    assert.equal(wideLines.length, 4);
    for (const line of wideLines) {
      assert.equal(line.includes("\n"), false);
      assert.equal(visibleWidth(line), 110);
    }
    assert.match(wideLines[0]!, /^╭─.*CYBER · 逆向.*2\/6 MCP ─╮$/);
    assert.match(wideLines[2]!, /● ghidra/);
    assert.match(wideLines[2]!, /● jadx/);
    assert.match(wideLines[3]!, /^╰─.*Alt\+C 控制台.*Alt\+R MCP 管理.*Alt\+M 切模式.*─╯$/);

    // Narrow terminal wraps MCP chips onto multiple framed lines instead of losing them.
    const narrowLines = renderCyberStatusWidgetLines(52, reverseState);
    assert.ok(narrowLines.length >= 5);
    for (const line of narrowLines) {
      assert.equal(line.includes("\n"), false);
      assert.equal(visibleWidth(line), 52);
    }
    assert.ok(narrowLines.some((l) => l.includes("● ghidra")));
    assert.ok(narrowLines.some((l) => l.includes("○ ipa")));

    const pentestLines = renderCyberStatusWidgetLines(90, {
      mode: "pentest",
      workspace: reverseState.workspace,
    });
    assert.equal(pentestLines.length, 4);
    for (const line of pentestLines) {
      assert.equal(visibleWidth(line), 90);
    }
    assert.match(pentestLines[0]!, /CYBER · 渗透/);
    assert.match(pentestLines[1]!, /环境/);
    assert.match(pentestLines[2]!, /范围/);
  } finally {
    setReverseMcpSnapshot(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test("wrapModalBox draws rounded centered modal frames at exact width", () => {
  for (const width of [48, 84]) {
    const lines = wrapModalBox(
      "Cyber Control Hub",
      "Enter 确认 · Esc 取消",
      ["第一行中文内容与 english text", "超长文本".repeat(25)],
      width,
    );
    assert.ok(lines.length >= 5);
    assert.match(lines[0]!, /^╭─.*Cyber Control Hub.*─╮$/);
    assert.match(lines[lines.length - 1]!, /^╰─.*Enter 确认.*─╯$/);
    for (const line of lines) {
      assert.equal(line.includes("\n"), false);
      assert.equal(visibleWidth(line), width);
    }
  }
});

test("migrateSessionToWorkspace creates missing parent session directory before writing", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-migrate-root-"));
  const sessionsRoot = mkdtempSync(join(tmpdir(), "pi-cyber-sessions-"));
  const origCreate = SessionManager.create;

  try {
    const workspace = createCyberWorkspace(root, "call-buy", new Date("2026-12-16T06:14:48.016Z"), root);
    const missingDir = join(sessionsRoot, "--lazy-session-dir--");
    const targetFile = join(missingDir, "2026-12-16T06-14-48-016Z_test.jsonl");
    const header = {
      type: "session",
      version: 3,
      id: "test-session-id",
      timestamp: "2026-12-16T06:14:48.016Z",
      cwd: workspace.workspaceDir,
    };

    SessionManager.create = (() => ({
      getSessionFile: () => targetFile,
      getHeader: () => header,
    })) as unknown as typeof SessionManager.create;

    const fakeSource = {
      getSessionFile: () => undefined,
      getLeafId: () => null,
      getEntries: () => [],
    };

    assert.equal(existsSync(missingDir), false);
    const writtenPath = migrateSessionToWorkspace(fakeSource, workspace);
    assert.equal(writtenPath, targetFile);
    assert.equal(existsSync(targetFile), true);

    const parsed = readFileSync(targetFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].type, "session");
    assert.equal(parsed[0].cwd, workspace.workspaceDir);
    assert.equal(parsed[1].type, "custom");
    assert.equal(parsed[1].customType, CYBER_WORKSPACE_ENTRY_TYPE);
    assert.equal(parsed[1].data.workspaceDir, workspace.workspaceDir);
  } finally {
    SessionManager.create = origCreate;
    rmSync(root, { recursive: true, force: true });
    rmSync(sessionsRoot, { recursive: true, force: true });
  }
});
