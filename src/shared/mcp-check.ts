import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getToolPathsFile, resolveToolPaths } from "./tool-paths.ts";
import {
  loadCyberToolsConfig,
  resolveCyberToolMcpConfig,
  type CyberToolConfig,
  type CyberToolRuntimeContext,
} from "./tools.ts";

export type McpCheckStage =
  | "config"
  | "spawn"
  | "initialize"
  | "tools/list"
  | "health_check"
  | "timeout"
  | "aborted"
  | "ok";

export interface McpCheckResult {
  name: string;
  description: string;
  ok: boolean;
  stage: McpCheckStage;
  durationMs: number;
  resolvedCommand?: string;
  serverInfo?: { name: string; version: string };
  protocolVersion?: string;
  toolNames: string[];
  warnings: string[];
  error?: string;
  stderrTail?: string;
  stdoutNoise?: string[];
  healthCheck?: Record<string, unknown>;
}

export interface ProbeStdioMcpOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface CheckCyberToolsOptions {
  configPath: string;
  names?: string[];
  targetPath?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
  paths?: Record<string, string>;
  onProgress?: (event: {
    index: number;
    total: number;
    name: string;
    phase: "start" | "done";
    result?: McpCheckResult;
  }) => void;
}

export interface CheckCyberToolsReport {
  results: McpCheckResult[];
  toolPathsFile: string;
  resolvedPaths: Record<string, string>;
}

const DEFAULT_CHECK_TIMEOUT_SEC = 60;
const MAX_DEFAULT_CHECK_TIMEOUT_SEC = 90;
const STDERR_TAIL_LIMIT = 4096;
const MAX_STDOUT_NOISE_LINES = 10;
const MAX_TOOL_PAGES = 10;
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";

/**
 * Writes a valid 128-byte little-endian ELF64 x86-64 executable (`xor eax, eax; ret`)
 * so target-requiring tools (ghidra, rizin, ida-pro) can be probed without a user sample.
 */
export function writeMinimalElf64(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(128, 0);

  // ELF64 header (64 bytes)
  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = 2; // EI_CLASS = ELFCLASS64
  buf[5] = 1; // EI_DATA = ELFDATA2LSB
  buf[6] = 1; // EI_VERSION = EV_CURRENT
  buf.writeUInt16LE(2, 16); // e_type = ET_EXEC
  buf.writeUInt16LE(62, 18); // e_machine = EM_X86_64
  buf.writeUInt32LE(1, 20); // e_version = EV_CURRENT
  buf.writeBigUInt64LE(0x400078n, 24); // e_entry
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(64, 52); // e_ehsize
  buf.writeUInt16LE(56, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum

  // Program header PT_LOAD (56 bytes at offset 64)
  buf.writeUInt32LE(1, 64); // p_type = PT_LOAD
  buf.writeUInt32LE(5, 68); // p_flags = PF_R | PF_X
  buf.writeBigUInt64LE(0n, 72); // p_offset
  buf.writeBigUInt64LE(0x400000n, 80); // p_vaddr
  buf.writeBigUInt64LE(0x400000n, 88); // p_paddr
  buf.writeBigUInt64LE(128n, 96); // p_filesz
  buf.writeBigUInt64LE(128n, 104); // p_memsz
  buf.writeBigUInt64LE(0x1000n, 112); // p_align

  // Code at 0x78 (8 bytes): xor eax, eax; ret; 5x nop
  buf[120] = 0x31;
  buf[121] = 0xc0;
  buf[122] = 0xc3;
  buf.fill(0x90, 123, 128);

  writeFileSync(filePath, buf, { mode: 0o755 });
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function appendTail(prev: string, chunk: string, limit: number): string {
  const combined = prev + chunk;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill when group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

async function cleanupChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    killProcessGroup(child, "SIGTERM");
    return;
  }

  try {
    child.stdin?.end();
  } catch {
    // ignore
  }

  const closedNormally = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("close", onClose);
      resolve(false);
    }, 400);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("close", onClose);
  });

  if (closedNormally) {
    killProcessGroup(child, "SIGTERM");
    return;
  }

  killProcessGroup(child, "SIGTERM");
  const closedAfterTerm = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("close", onClose);
      resolve(false);
    }, 1200);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("close", onClose);
  });

  if (!closedAfterTerm) {
    killProcessGroup(child, "SIGKILL");
  }
}

/**
 * Spawns an MCP stdio server and verifies real JSON-RPC handshake (`initialize`, `tools/list`,
 * and optional `health_check`), always cleaning up the spawned process group afterward.
 */
export async function probeStdioMcpServer(
  options: ProbeStdioMcpOptions,
): Promise<Omit<McpCheckResult, "name" | "description" | "resolvedCommand">> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  const stdoutNoise: string[] = [];
  let stderrTail = "";
  let stage: McpCheckStage = "spawn";

  if (options.signal?.aborted) {
    return {
      ok: false,
      stage: "aborted",
      durationMs: 0,
      toolNames: [],
      warnings,
      error: "检查已被取消",
    };
  }

  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  const pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  let nextId = 1;
  let stdoutBuf = "";
  let fatalError: Error | null = null;
  let closed = false;

  const failAllPending = (err: Error) => {
    if (!fatalError) fatalError = err;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  child.stdin?.on("error", () => {});

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = appendTail(stderrTail, chunk.toString("utf8"), STDERR_TAIL_LIMIT);
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    while (true) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(nl + 1);
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        if (stdoutNoise.length < MAX_STDOUT_NOISE_LINES) {
          stdoutNoise.push(trimmed.slice(0, 240));
        }
        continue;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const msg = parsed as JsonRpcResponse;
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  child.on("error", (err) => {
    failAllPending(new Error(`无法拉起进程: ${err.message}`));
  });

  child.once("close", (code, sig) => {
    closed = true;
    const reason = sig ? `signal ${sig}` : `exit code ${code ?? "unknown"}`;
    failAllPending(new Error(`MCP 进程在握手完成前退出 (${reason})`));
  });

  const onAbort = () => {
    stage = "aborted";
    failAllPending(new Error("检查已被取消"));
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const overallDeadline = startedAt + options.timeoutMs;

  const sendNotification = (method: string, params?: Record<string, unknown>) => {
    if (closed || !child.stdin?.writable) return;
    const payload = params ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const sendRequest = (
    method: string,
    params: Record<string, unknown> | undefined,
    capMs?: number,
  ): Promise<Record<string, unknown>> => {
    if (fatalError) return Promise.reject(fatalError);
    if (closed || !child.stdin?.writable) {
      return Promise.reject(new Error("MCP stdin 不可写或进程已退出"));
    }

    const remaining = overallDeadline - Date.now();
    if (remaining <= 0) {
      stage = "timeout";
      return Promise.reject(new Error(`检查超时（>${Math.round(options.timeoutMs / 1000)}s）`));
    }
    const waitMs = capMs !== undefined ? Math.min(remaining, capMs) : remaining;
    const id = nextId++;

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        if (capMs === undefined || remaining <= capMs) {
          stage = "timeout";
          rejectPromise(new Error(`检查超时（>${Math.round(options.timeoutMs / 1000)}s）`));
        } else {
          rejectPromise(new Error(`${method} 响应超时（>${Math.round(waitMs / 1000)}s）`));
        }
      }, waitMs);

      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          if (msg.error) {
            rejectPromise(
              new Error(
                `${method} 返回 JSON-RPC 错误 (${msg.error.code ?? "?"}): ${msg.error.message ?? "unknown"}`,
              ),
            );
            return;
          }
          resolvePromise(msg.result ?? {});
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });

      const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
      child.stdin!.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(new Error(`写入 ${method} 失败: ${err.message}`));
        }
      });
    });
  };

  try {
    stage = "spawn";
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const onSpawn = () => {
        child.off("error", onSpawnError);
        resolveSpawn();
      };
      const onSpawnError = (err: Error) => {
        child.off("spawn", onSpawn);
        rejectSpawn(new Error(`无法拉起进程: ${err.message}`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onSpawnError);
    });

    stage = "initialize";
    const initResult = await sendRequest("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "pi-cyber-check", version: "0.1.0" },
    });

    const protocolVersion =
      typeof initResult.protocolVersion === "string" ? initResult.protocolVersion : undefined;
    const rawInfo = initResult.serverInfo as { name?: unknown; version?: unknown } | undefined;
    const serverInfo =
      rawInfo && typeof rawInfo.name === "string"
        ? {
            name: rawInfo.name,
            version: typeof rawInfo.version === "string" ? rawInfo.version : "",
          }
        : undefined;

    if (!protocolVersion || !serverInfo) {
      throw new Error("initialize 响应缺少 protocolVersion 或 serverInfo");
    }

    sendNotification("notifications/initialized");

    stage = "tools/list";
    const toolNames: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listResult = await sendRequest("tools/list", cursor ? { cursor } : {});
      const tools = Array.isArray(listResult.tools) ? listResult.tools : null;
      if (!tools) {
        throw new Error("tools/list 响应缺少 tools 数组");
      }
      for (const item of tools) {
        if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
          toolNames.push((item as { name: string }).name);
        }
      }
      const next = listResult.nextCursor;
      if (typeof next === "string" && next.length > 0) {
        cursor = next;
      } else {
        break;
      }
    }

    if (stdoutNoise.length > 0) {
      warnings.push(
        `stdout 输出了 ${stdoutNoise.length} 行非 JSON-RPC 内容（Pi 的 stdio 协议解析器会将其视为协议错误）`,
      );
    }

    let healthCheck: Record<string, unknown> | undefined;
    if (toolNames.includes("health_check")) {
      stage = "health_check";
      try {
        const callRes = await sendRequest(
          "tools/call",
          { name: "health_check", arguments: {} },
          HEALTH_CHECK_TIMEOUT_MS,
        );
        const content = Array.isArray(callRes.content) ? callRes.content : [];
        const text = content
          .filter(
            (part): part is { type: string; text: string } =>
              Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"),
          )
          .map((part) => part.text)
          .join("\n")
          .trim();

        if (text) {
          try {
            const parsed = JSON.parse(text) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              healthCheck = parsed as Record<string, unknown>;
            }
          } catch {
            // non-JSON health_check text
          }
        }

        if (callRes.isError === true) {
          warnings.push(`health_check 返回错误: ${text || "unknown"}`);
        } else if (healthCheck) {
          if (healthCheck.server_status === "error") {
            throw new Error(`health_check 报错: ${String(healthCheck.error ?? "unknown")}`);
          }
          if (healthCheck.apktool_available === false) {
            warnings.push(
              `MCP 可拉起，但 apktool 不可用: ${String(healthCheck.apktool_error ?? "apktool not found in PATH")}`,
            );
          }
        }
      } catch (hcErr) {
        const msg = hcErr instanceof Error ? hcErr.message : String(hcErr);
        if (msg.startsWith("health_check 报错:")) {
          throw hcErr;
        }
        warnings.push(`health_check 调用未完成: ${msg}`);
      }
    }

    return {
      ok: true,
      stage: "ok",
      durationMs: Date.now() - startedAt,
      serverInfo,
      protocolVersion,
      toolNames,
      warnings,
      ...(stdoutNoise.length > 0 ? { stdoutNoise } : {}),
      ...(stderrTail.trim() ? { stderrTail: stderrTail.trim() } : {}),
      ...(healthCheck ? { healthCheck } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const trimmedStderr = stderrTail.trim();
    return {
      ok: false,
      stage,
      durationMs: Date.now() - startedAt,
      toolNames: [],
      warnings,
      error: message,
      ...(stdoutNoise.length > 0 ? { stdoutNoise } : {}),
      ...(trimmedStderr ? { stderrTail: trimmedStderr } : {}),
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await cleanupChildProcess(child);
  }
}

function resolveExplicitExecutable(command: string): boolean {
  if (!command.includes("/") && !command.includes("\\")) return true;
  return existsSync(command);
}

/**
 * Checks all (or named) reverse MCP servers from `configPath` by resolving their config and
 * performing a real stdio MCP handshake.
 */
export async function checkCyberTools(
  options: CheckCyberToolsOptions,
): Promise<CheckCyberToolsReport> {
  const configs = loadCyberToolsConfig(options.configPath);
  const resolvedPaths = options.paths ?? resolveToolPaths();
  const toolPathsFile = getToolPathsFile();

  let selected: CyberToolConfig[] = configs;
  if (options.names && options.names.length > 0) {
    const byName = new Map(configs.map((c) => [c.name, c]));
    selected = [];
    for (const rawName of options.names) {
      const name = rawName.trim();
      if (!name) continue;
      const cfg = byName.get(name);
      if (!cfg) {
        const known = configs.map((c) => c.name).join("、") || "（无）";
        throw new Error(`未找到名为 "${name}" 的工具配置。已配置: ${known}`);
      }
      selected.push(cfg);
    }
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-mcp-check-"));
  const results: McpCheckResult[] = [];

  try {
    let targetPath = options.targetPath;
    let targetName = targetPath ? dirname(targetPath) : "probe.elf";
    if (targetPath) {
      const parts = targetPath.split(/[\\/]/).filter(Boolean);
      targetName = parts.at(-1) ?? "target";
    } else {
      targetPath = join(tempRoot, "probe.elf");
      writeMinimalElf64(targetPath);
      targetName = "probe.elf";
    }

    const runtimeCtx: CyberToolRuntimeContext = {
      cwd: tempRoot,
      workspaceDir: tempRoot,
      sessionId: "pi-cyber-check",
      targetPath,
      targetName,
    };

    for (let i = 0; i < selected.length; i += 1) {
      const cfg = selected[i]!;
      options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "start" });

      if (options.signal?.aborted) {
        const aborted: McpCheckResult = {
          name: cfg.name,
          description: cfg.description,
          ok: false,
          stage: "aborted",
          durationMs: 0,
          toolNames: [],
          warnings: [],
          error: "检查已被取消",
        };
        results.push(aborted);
        options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "done", result: aborted });
        continue;
      }

      let built: ReturnType<typeof resolveCyberToolMcpConfig>;
      try {
        built = resolveCyberToolMcpConfig(cfg, dirname(options.configPath), runtimeCtx, {
          paths: resolvedPaths,
          createToolDir: true,
        });
      } catch (err) {
        const res: McpCheckResult = {
          name: cfg.name,
          description: cfg.description,
          ok: false,
          stage: "config",
          durationMs: 0,
          toolNames: [],
          warnings: [],
          error: err instanceof Error ? err.message : String(err),
        };
        results.push(res);
        options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "done", result: res });
        continue;
      }

      if (!("command" in built.mcpConfig)) {
        const res: McpCheckResult = {
          name: cfg.name,
          description: cfg.description,
          ok: false,
          stage: "config",
          durationMs: 0,
          toolNames: [],
          warnings: [],
          error: "当前仅支持检查 stdio 类型的 MCP 配置",
        };
        results.push(res);
        options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "done", result: res });
        continue;
      }

      if (!resolveExplicitExecutable(built.mcpConfig.command)) {
        const res: McpCheckResult = {
          name: cfg.name,
          description: cfg.description,
          ok: false,
          stage: "spawn",
          durationMs: 0,
          resolvedCommand: built.resolvedCommand,
          toolNames: [],
          warnings: [],
          error: `可执行文件不存在: ${built.mcpConfig.command}`,
        };
        results.push(res);
        options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "done", result: res });
        continue;
      }

      const timeoutSec =
        options.timeoutSec ??
        Math.min(cfg.mcp?.startupTimeoutSec ?? DEFAULT_CHECK_TIMEOUT_SEC, MAX_DEFAULT_CHECK_TIMEOUT_SEC);

      const probe = await probeStdioMcpServer({
        command: built.mcpConfig.command,
        args: built.mcpConfig.args ?? [],
        cwd: built.mcpConfig.cwd ?? tempRoot,
        env: built.mcpConfig.env,
        timeoutMs: Math.max(timeoutSec, 1) * 1000,
        signal: options.signal,
      });

      const res: McpCheckResult = {
        name: cfg.name,
        description: cfg.description,
        resolvedCommand: built.resolvedCommand,
        ...probe,
      };
      results.push(res);
      options.onProgress?.({ index: i + 1, total: selected.length, name: cfg.name, phase: "done", result: res });
    }
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }

  return { results, toolPathsFile, resolvedPaths };
}

function tailLines(text: string, maxLines = 12): string[] {
  const lines = text.trim().split(/\r?\n/);
  return lines.length > maxLines ? ["...", ...lines.slice(-maxLines)] : lines;
}

/** Formats MCP environment check results into a human-readable diagnostic report. */
export function formatMcpCheckReport(
  results: McpCheckResult[],
  options?: { toolPathsFile?: string },
): string {
  if (results.length === 0) {
    return "未配置任何可检查的 MCP 工具。";
  }

  const lines: string[] = [];
  for (const r of results) {
    const sec = (r.durationMs / 1000).toFixed(1);
    if (r.ok) {
      const sample =
        r.toolNames.length > 0
          ? `${r.toolNames.slice(0, 4).join(", ")}${r.toolNames.length > 4 ? ", …" : ""}`
          : "无工具";
      const info = r.serverInfo
        ? ` [${r.serverInfo.name}${r.serverInfo.version ? ` ${r.serverInfo.version}` : ""}]`
        : "";
      lines.push(`✓ ${r.name} (${sec}s) — ${r.toolNames.length} 个工具 (${sample})${info}`);
    } else {
      lines.push(`✗ ${r.name} (${sec}s, stage=${r.stage}) — ${r.error ?? "启动失败"}`);
      if (r.resolvedCommand) {
        lines.push(`    cmd: ${r.resolvedCommand}`);
      }
      if (r.stdoutNoise && r.stdoutNoise.length > 0) {
        lines.push(`    stdout 非 JSON-RPC 杂音: ${r.stdoutNoise[0]}`);
      }
      if (r.stderrTail) {
        lines.push("    stderr:");
        for (const l of tailLines(r.stderrTail)) {
          lines.push(`      ${l}`);
        }
      }
    }

    for (const w of r.warnings) {
      lines.push(`    ⚠ ${w}`);
    }
  }

  const passed = results.filter((r) => r.ok).length;
  lines.push("");
  lines.push(`总计 ${passed}/${results.length} 个逆向 MCP 可正常拉起并完成握手。`);
  if (passed < results.length && options?.toolPathsFile) {
    lines.push(`路径与依赖配置可检查: ${options.toolPathsFile}`);
  }
  return lines.join("\n");
}
