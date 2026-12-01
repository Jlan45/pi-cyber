import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  CYBER_CONSOLE_HEIGHT,
  CYBER_CONSOLE_WIDTH,
  CyberConsoleOverlay,
  loadCyberProjectPreview,
  type CyberConsoleResult,
} from "../src/shared/cyber-console.ts";
import { writeScope } from "../src/shared/scope.ts";
import {
  addTargetToWorkspace,
  createCyberWorkspace,
  updateManifestActiveMode,
} from "../src/shared/workspace.ts";

test("loadCyberProjectPreview collects targets, scope, execution summary, and artifact counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-preview-"));
  try {
    const ws = createCyberWorkspace(root, "acme-app", new Date("2026-11-27T00:00:00Z"), root);
    updateManifestActiveMode(ws.workspaceDir, "reverse");
    const sample = join(root, "sample.apk");
    writeFileSync(sample, "apk-bytes");
    await addTargetToWorkspace(ws, sample);
    writeScope(ws.workspaceDir, {
      engagement: "acme-app",
      authorization: "explicit",
      in_scope: ["*.acme.test", "10.10.0.0/24"],
      out_of_scope: ["prod.acme.test"],
      notes: "",
    });
    writeFileSync(join(ws.workspaceDir, "notes", "triage.md"), "# triage\n");
    writeFileSync(join(ws.workspaceDir, "reports", "final.md"), "# report\n");

    const preview = loadCyberProjectPreview({
      workspaceDir: ws.workspaceDir,
      name: ws.engagementName,
      activeMode: "reverse",
      createdAt: ws.createdAt,
      mtimeMs: Date.now(),
    });

    assert.equal(preview.name, "acme-app");
    assert.equal(preview.activeMode, "reverse");
    assert.deepEqual(preview.targets, ["sample.apk"]);
    assert.deepEqual(preview.inScope, ["*.acme.test", "10.10.0.0/24"]);
    assert.deepEqual(preview.outOfScope, ["prod.acme.test"]);
    assert.equal(preview.counts.notes, 1);
    assert.equal(preview.counts.reports, 1);
    assert.equal(preview.counts.evidence, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CyberConsoleOverlay keeps fixed 20-row frame across intro, browse preview, and create phases", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-console-"));
  try {
    const ws = createCyberWorkspace(root, "demo-sec", new Date("2026-11-27T00:00:00Z"), root);
    updateManifestActiveMode(ws.workspaceDir, "pentest");
    writeScope(ws.workspaceDir, {
      engagement: "demo-sec",
      authorization: "explicit",
      in_scope: ["api.demo.local"],
      out_of_scope: [],
      notes: "",
    });

    let resolved: CyberConsoleResult | null = null;
    const fakeTui = { requestRender: () => {} };
    const projects = [
      {
        workspaceDir: ws.workspaceDir,
        name: ws.engagementName,
        activeMode: "pentest" as const,
        createdAt: ws.createdAt,
        mtimeMs: Date.now(),
      },
    ];

    const overlay = new CyberConsoleOverlay(
      fakeTui,
      undefined,
      {
        projects,
        currentWorkspaceDir: ws.workspaceDir,
        currentMode: "pentest",
        playIntro: true,
        initialView: "browse",
      },
      (res) => {
        resolved = res;
      },
    );

    try {
      // 1. Intro phase: exact fixed dimensions
      for (const w of [CYBER_CONSOLE_WIDTH, 60]) {
        const lines = overlay.render(w);
        assert.equal(lines.length, CYBER_CONSOLE_HEIGHT);
        for (const l of lines) {
          assert.equal(visibleWidth(l), w);
        }
      }

      // Skip intro with space -> transitions in-place to browse phase
      overlay.handleInput(" ");

      for (const w of [CYBER_CONSOLE_WIDTH, 60]) {
        const browseLines = overlay.render(w);
        assert.equal(browseLines.length, CYBER_CONSOLE_HEIGHT);
        for (const l of browseLines) {
          assert.equal(visibleWidth(l), w);
        }
      }

      const splitView = overlay.render(CYBER_CONSOLE_WIDTH).join("\n");
      assert.match(splitView, /项目预览/);
      assert.match(splitView, /api\.demo\.local/);

      // Switch to create phase via 'n', type name, toggle mode via Tab, and return via Esc
      overlay.handleInput("n");
      const createLines = overlay.render(CYBER_CONSOLE_WIDTH);
      assert.equal(createLines.length, CYBER_CONSOLE_HEIGHT);
      for (const l of createLines) {
        assert.equal(visibleWidth(l), CYBER_CONSOLE_WIDTH);
      }
      assert.match(createLines[0]!, /新建项目/);

      for (const ch of "newproj") overlay.handleInput(ch);
      overlay.handleInput("\t"); // switch pentest -> reverse
      overlay.handleInput("\r"); // submit create

      assert.deepEqual(resolved, { action: "create", name: "newproj", mode: "reverse" });
    } finally {
      overlay.dispose();
    }

    // Also test browse -> toggle mode -> open existing project directly
    let opened: CyberConsoleResult | null = null;
    const overlay2 = new CyberConsoleOverlay(
      fakeTui,
      undefined,
      {
        projects,
        currentWorkspaceDir: ws.workspaceDir,
        currentMode: "pentest",
        playIntro: false,
      },
      (res) => {
        opened = res;
      },
    );
    try {
      overlay2.handleInput("\x1b[C"); // right arrow toggles pentest -> reverse
      overlay2.handleInput("\r");
      assert.deepEqual(opened, {
        action: "open",
        workspaceDir: ws.workspaceDir,
        name: "demo-sec",
        mode: "reverse",
      });
    } finally {
      overlay2.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
