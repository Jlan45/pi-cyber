import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkCyberTools,
  formatMcpCheckReport,
  probeStdioMcpServer,
  writeMinimalElf64,
} from "../src/shared/mcp-check.ts";
import { CyberToolManager, mcpToolPrefix } from "../src/shared/tools.ts";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

test("mcpToolPrefix normalizes hyphens and ignores hidden tools in CyberToolManager", async () => {
  assert.equal(mcpToolPrefix("ida-pro"), "mcp__ida_pro__");
  assert.equal(mcpToolPrefix("ghidra"), "mcp__ghidra__");

  await withTempDir((dir) => {
    const configPath = join(dir, "tools.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: [
          {
            name: "ida-pro",
            description: "IDA",
            startCommand: "echo hi",
            mcp: { exposure: "direct" },
          },
        ],
      }),
      "utf8",
    );

    const registered = new Set<string>(["ida-pro"]);
    let tools = [
      { name: "mcp__ida_pro__execute_python", exposure: "direct" },
      { name: "mcp__ida_pro__reference", exposure: "hidden" },
    ];
    const fakePi = {
      getAllTools: () => tools,
      getMcpServers: () => [...registered].map((name) => ({ name })),
      registerMcpServer: (name: string) => registered.add(name),
      unregisterMcpServer: (name: string) => registered.delete(name),
    };

    const manager = new CyberToolManager(fakePi as never, configPath);
    assert.deepEqual(manager.liveToolNames("ida-pro"), ["mcp__ida_pro__execute_python"]);
    assert.equal(manager.getStatusList("ida-pro")[0]?.status, "running");

    // Once all tools are hidden (server stopped/unregistered by Pi), liveToolNames must be empty.
    tools = [
      { name: "mcp__ida_pro__execute_python", exposure: "hidden" },
      { name: "mcp__ida_pro__reference", exposure: "hidden" },
    ];
    assert.deepEqual(manager.liveToolNames("ida-pro"), []);
  });
});

test("writeMinimalElf64 writes a valid 128-byte ELF64 header", async () => {
  await withTempDir((dir) => {
    const elfPath = join(dir, "sample.elf");
    writeMinimalElf64(elfPath);
    const buf = readFileSync(elfPath);
    assert.equal(buf.length, 128);
    assert.equal(buf.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(buf[4], 2); // ELFCLASS64
    assert.equal(buf[5], 1); // ELFDATA2LSB
    assert.equal(buf.readUInt16LE(18), 62); // EM_X86_64
  });
});

test("probeStdioMcpServer handles handshake, health_check warning, crash, missing bin, and timeout", async () => {
  await withTempDir(async (dir) => {
    // 1. Happy path + stdout noise + health_check warning
    const okScript = join(dir, "ok-server.mjs");
    writeFileSync(
      okScript,
      `
      import readline from "node:readline";
      console.log("banner noise on stdout");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-mcp", version: "1.0.0" }
            }
          }));
        } else if (req.method === "tools/list") {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: [{ name: "ping" }, { name: "health_check" }] }
          }));
        } else if (req.method === "tools/call") {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ server_status: "running", apktool_available: false, apktool_error: "missing apktool" }) }]
            }
          }));
        }
      });
      `,
      "utf8",
    );

    const okRes = await probeStdioMcpServer({
      command: process.execPath,
      args: [okScript],
      cwd: dir,
      timeoutMs: 5000,
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.toolNames, ["ping", "health_check"]);
    assert.equal(okRes.serverInfo?.name, "mock-mcp");
    assert.ok(okRes.warnings.some((w) => w.includes("非 JSON-RPC")));
    assert.ok(okRes.warnings.some((w) => w.includes("apktool 不可用")));

    // 2. Crash before handshake
    const crashScript = join(dir, "crash-server.mjs");
    writeFileSync(
      crashScript,
      `console.error("fatal boom"); process.exit(2);`,
      "utf8",
    );
    const crashRes = await probeStdioMcpServer({
      command: process.execPath,
      args: [crashScript],
      cwd: dir,
      timeoutMs: 5000,
    });
    assert.equal(crashRes.ok, false);
    assert.match(crashRes.error ?? "", /exit code 2/);
    assert.match(crashRes.stderrTail ?? "", /fatal boom/);

    // 3. Missing binary
    const missingRes = await probeStdioMcpServer({
      command: join(dir, "does-not-exist-bin"),
      args: [],
      cwd: dir,
      timeoutMs: 5000,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.stage, "spawn");

    // 4. Hang timeout
    const hangScript = join(dir, "hang-server.mjs");
    writeFileSync(hangScript, `setInterval(() => {}, 1000);`, "utf8");
    const hangRes = await probeStdioMcpServer({
      command: process.execPath,
      args: [hangScript],
      cwd: dir,
      timeoutMs: 350,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.stage, "timeout");
  });
});

test("checkCyberTools probes configured tools with temp target and reports missing paths", async () => {
  await withTempDir(async (dir) => {
    const serverScript = join(dir, "echo-target-mcp.mjs");
    writeFileSync(
      serverScript,
      `
      import fs from "node:fs";
      import readline from "node:readline";
      const target = process.argv[2];
      if (!target || !fs.existsSync(target)) {
        console.error("missing target: " + target);
        process.exit(3);
      }
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "target-mcp", version: "0.1" } }
          }));
        } else if (req.method === "tools/list") {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: [{ name: "inspect" }] }
          }));
        }
      });
      `,
      "utf8",
    );

    const configPath = join(dir, "tools.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        tools: [
          {
            name: "good-target-mcp",
            description: "Needs targetPath",
            command: process.execPath,
            args: [serverScript, "${targetPath}"],
          },
          {
            name: "broken-config-mcp",
            description: "Needs missing path key",
            startCommand: "${path:missingToolPath} --stdio",
          },
        ],
      }),
      "utf8",
    );

    const report = await checkCyberTools({
      configPath,
      paths: {},
      timeoutSec: 5,
    });

    assert.equal(report.results.length, 2);
    assert.equal(report.results[0]?.ok, true);
    assert.deepEqual(report.results[0]?.toolNames, ["inspect"]);
    assert.equal(report.results[1]?.ok, false);
    assert.equal(report.results[1]?.stage, "config");

    const formatted = formatMcpCheckReport(report.results, {
      toolPathsFile: "/tmp/tool-paths.json",
    });
    assert.match(formatted, /✓ good-target-mcp/);
    assert.match(formatted, /✗ broken-config-mcp/);
    assert.match(formatted, /总计 1\/2/);
  });
});
