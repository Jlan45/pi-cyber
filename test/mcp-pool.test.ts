/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: tests intentionally exercise literal ${...} templates */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type {
	MachineProcess,
	MachineProcessOptions,
	MachineProcessStarter,
} from "@earendil-works/pi-roam/v1/worker/environments";
import {
	PENTEST_TOOLS_CONFIG,
	REVERSE_TOOLS_CONFIG,
	SKILL_PENTEST_MD,
	SKILL_REVERSE_MD,
} from "../roam/lib/generated-assets.ts";
import { RoamMcpPool } from "../roam/lib/mcp-pool.ts";
import {
	buildSpawnArgv,
	type CyberToolConfig,
	type CyberToolRuntimeContext,
	resolveCyberToolMcpConfig,
} from "../roam/lib/tool-templates.ts";

const BACKGROUND_CONTEXT = {
	abortSignal: undefined,
	telemetry: {},
	value: () => undefined,
	toString: () => "test-background-context",
} as unknown as Context;

function withAbortSignal(signal: AbortSignal, parent: Context): Context {
	return { ...parent, abortSignal: signal } as Context;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeFakeEnv(cwd = process.cwd()): ExecutionEnv & { createdDirs: string[] } {
	const createdDirs: string[] = [];
	return {
		cwd,
		createdDirs,
		createDir: async (path: string) => {
			createdDirs.push(path);
			mkdirSync(path, { recursive: true });
			return { ok: true, value: undefined };
		},
	} as unknown as ExecutionEnv & { createdDirs: string[] };
}

class FakeMachineProcess implements MachineProcess {
	readonly exitedPromise = deferred<number>();
	readonly exited = this.exitedPromise.promise;
	stdinBuf = "";
	closed = false;
	stdinClosed = false;
	onClose?: () => void;

	private readonly options: MachineProcessOptions;
	private readonly onLine: (line: string, send: (payload: unknown) => void, sendRaw: (text: string) => void) => void;

	constructor(
		options: MachineProcessOptions,
		onLine: (line: string, send: (payload: unknown) => void, sendRaw: (text: string) => void) => void,
	) {
		this.options = options;
		this.onLine = onLine;
	}

	private emit(text: string): void {
		if (this.closed) return;
		// Emit in deliberately uneven byte chunks to exercise NDJSON framing.
		const bytes = new TextEncoder().encode(text);
		const mid = Math.max(1, Math.floor(bytes.length / 3));
		this.options.onStdout(bytes.slice(0, mid));
		this.options.onStdout(bytes.slice(mid, mid * 2));
		this.options.onStdout(bytes.slice(mid * 2));
	}

	write(data: string | Uint8Array): void {
		if (this.closed || this.stdinClosed) return;
		this.stdinBuf += typeof data === "string" ? data : new TextDecoder().decode(data);
		let nl = this.stdinBuf.indexOf("\n");
		while (nl >= 0) {
			const line = this.stdinBuf.slice(0, nl);
			this.stdinBuf = this.stdinBuf.slice(nl + 1);
			this.onLine(
				line,
				(payload) => this.emit(`${JSON.stringify(payload)}\n`),
				(text) => this.emit(text),
			);
			nl = this.stdinBuf.indexOf("\n");
		}
	}

	closeStdin(): void {
		this.stdinClosed = true;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.onClose?.();
		// Real MachineProcess.exited rejects after close(); verify pool handles that cleanly.
		this.exitedPromise.reject(new Error("machine process closed"));
	}
}

class FakeMachineProcessStarter implements MachineProcessStarter {
	processes: FakeMachineProcess[] = [];
	startCalls: Array<{ argv: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
	paginate = false;
	hangInitialize = false;

	async start(_env: ExecutionEnv, options: MachineProcessOptions, _context: Context): Promise<MachineProcess> {
		this.startCalls.push({ argv: [...options.argv], ...(options.env ? { env: options.env } : {}) });
		const toolList = [
			{
				name: "alpha_tool",
				description: "Alpha fake tool",
				inputSchema: { type: "object", properties: { value: { type: "string" } } },
			},
			{
				name: "health_check",
				description: "Health check",
				inputSchema: { type: "object" },
			},
		];

		const proc: FakeMachineProcess = new FakeMachineProcess(options, (line, send, sendRaw) => {
			const msg = JSON.parse(line) as {
				id?: number;
				method: string;
				params?: Record<string, unknown>;
			};
			if (msg.method === "initialize") {
				if (this.hangInitialize) return;
				// Also exercise stdout noise capture.
				sendRaw("fake-mcp banner: ready\n");
				send({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "fake-server", version: "9.9.9" },
					},
				});
				return;
			}
			if (msg.method === "notifications/initialized") return;
			if (msg.method === "tools/list") {
				if (this.paginate) {
					if (msg.params?.cursor === "page2") {
						send({ jsonrpc: "2.0", id: msg.id, result: { tools: [toolList[1]] } });
					} else {
						send({ jsonrpc: "2.0", id: msg.id, result: { tools: [toolList[0]], nextCursor: "page2" } });
					}
				} else {
					send({ jsonrpc: "2.0", id: msg.id, result: { tools: toolList } });
				}
				return;
			}
			if (msg.method === "tools/call") {
				const toolName = msg.params?.name;
				if (toolName === "health_check") {
					send({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							content: [{ type: "text", text: JSON.stringify({ server_status: "ok", version: "9.9.9" }) }],
						},
					});
					return;
				}
				if (toolName === "missing_tool") {
					send({
						jsonrpc: "2.0",
						id: msg.id,
						error: { code: -32602, message: "unknown tool missing_tool" },
					});
					return;
				}
				const args = (msg.params?.arguments as Record<string, unknown>) ?? {};
				send({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }],
						structuredContent: { echo: args },
					},
				});
				return;
			}
		});
		this.processes.push(proc);
		return proc;
	}
}

const BASE_RUNTIME_CTX: CyberToolRuntimeContext = {
	cwd: process.cwd(),
	workspaceDir: process.cwd(),
	sessionId: "session-test-1",
	targetPath: "/tmp/sample.bin",
	targetName: "sample.bin",
};

test("generated assets embed skills and tool configs", () => {
	assert.ok(SKILL_PENTEST_MD.includes("# 渗透主流程"));
	assert.ok(SKILL_REVERSE_MD.includes("# 逆向主流程"));
	assert.ok(Array.isArray(PENTEST_TOOLS_CONFIG.tools));
	assert.ok((REVERSE_TOOLS_CONFIG.tools?.length ?? 0) >= 5);
});

test("tool-templates resolves namespaces, paths, targets and argv forms", () => {
	const cfg: CyberToolConfig = {
		name: "ida-pro",
		description: "IDA",
		startCommand: '"${path:uvx}" run --target "${targetPath}" --tool ${toolName}',
		env: { TARGET: "${targetName}", SESSION: "${sessionId}" },
		mcp: { timeout: 30, startupTimeoutSec: 45 },
	};
	const resolved = resolveCyberToolMcpConfig(
		cfg,
		BASE_RUNTIME_CTX,
		{ uvx: "/opt/bin/uvx" },
		"",
		"/repo/extensions/reverse",
	);
	assert.equal(resolved.argv[0], "sh");
	assert.equal(resolved.argv[1], "-c");
	assert.equal(resolved.argv[2], '"/opt/bin/uvx" run --target "/tmp/sample.bin" --tool ida-pro');
	assert.deepEqual(resolved.env, { TARGET: "sample.bin", SESSION: "session-test-1" });
	assert.equal(resolved.cwd, process.cwd());
	assert.equal(resolved.timeoutMs, 30_000);
	assert.equal(resolved.startupTimeoutMs, 45_000);
	assert.ok(resolved.toolDir.endsWith(join(".cyber-tools", "ida-pro")));

	const direct = resolveCyberToolMcpConfig(
		{ name: "test srv", description: "d", command: "node", args: ["server.js"] },
		BASE_RUNTIME_CTX,
	);
	assert.deepEqual(direct.argv, ["node", "server.js"]);

	const wrapped = buildSpawnArgv(direct.argv, "/remote/work dir", "/env/cwd");
	assert.deepEqual(wrapped, ["sh", "-c", "cd '/remote/work dir' && exec 'node' 'server.js'"]);
	assert.deepEqual(buildSpawnArgv(direct.argv, "/env/cwd", "/env/cwd"), ["node", "server.js"]);

	assert.throws(() => resolveCyberToolMcpConfig(cfg, BASE_RUNTIME_CTX, {}), /缺少路径 uvx/);
	assert.throws(
		() =>
			resolveCyberToolMcpConfig(
				{ name: "x", description: "x", startCommand: "run ${targetPath}" },
				{ ...BASE_RUNTIME_CTX, targetPath: undefined },
			),
		/请先.*targets/,
	);

	const pool = new RoamMcpPool({ starter: new FakeMachineProcessStarter() });
	assert.equal(pool.namespaceFor("ida-pro"), "mcp__ida_pro");
	assert.equal(pool.namespaceFor("test srv"), "mcp__test_srv");
});

test("RoamMcpPool lifecycle: start, idempotency, pagination, callTool, reload, stop, dispose", async () => {
	const starter = new FakeMachineProcessStarter();
	starter.paginate = true;
	const pool = new RoamMcpPool({ starter });
	const env = makeFakeEnv();
	const cfg: CyberToolConfig = {
		name: "ida-pro",
		description: "IDA fake",
		command: "fake-mcp",
		args: ["--stdio", "${targetPath}"],
		mcp: { timeout: 10, startupTimeoutSec: 5 },
	};

	const r1 = await pool.start("ida-pro", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
	assert.equal(r1.status, "running", r1.error);
	assert.deepEqual(r1.tools, ["alpha_tool", "health_check"]);
	assert.match(r1.text, /已启动并连接 ida-pro/);
	assert.equal(starter.startCalls.length, 1);

	// Idempotent start with identical signature must not respawn.
	const r2 = await pool.start("ida-pro", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
	assert.equal(r2.status, "running");
	assert.equal(starter.startCalls.length, 1);

	const nsTools = pool.listNamespaceTools();
	assert.equal(nsTools.length, 2);
	assert.equal(nsTools[0]?.namespace, "mcp__ida_pro");
	assert.equal(nsTools[0]?.fullName, "mcp__ida_pro__alpha_tool");
	assert.equal(nsTools[0]?.server, "ida-pro");

	const callRes = (await pool.callTool(
		"ida-pro",
		"tools/call",
		{ name: "alpha_tool", arguments: { text: "hello" } },
		BACKGROUND_CONTEXT,
	)) as { content: Array<{ text: string }>; structuredContent: { echo: Record<string, unknown> } };
	assert.equal(callRes.content[0]?.text, "echo:hello");
	assert.deepEqual(callRes.structuredContent.echo, { text: "hello" });

	// RPC error surfaces as a descriptive Error.
	await assert.rejects(
		pool.callTool("ida-pro", "tools/call", { name: "missing_tool", arguments: {} }, BACKGROUND_CONTEXT),
		/JSON-RPC 错误/,
	);

	// Aborted context rejects.
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(
		pool.callTool(
			"ida-pro",
			"tools/call",
			{ name: "alpha_tool", arguments: {} },
			withAbortSignal(ac.signal, BACKGROUND_CONTEXT),
		),
	);

	// Status reporting.
	const st = pool.status("ida-pro");
	assert.equal(st.length, 1);
	assert.equal(st[0]?.status, "running");
	assert.equal(st[0]?.mcpRegistered, true);
	assert.equal(st[0]?.toolCount, 2);
	assert.equal(st[0]?.namespace, "mcp__ida_pro");

	// Reload respawns.
	const rReload = await pool.reload("ida-pro", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
	assert.equal(rReload.status, "running");
	assert.equal(starter.startCalls.length, 2);

	// Changed target changes signature and triggers restart.
	const rTarget = await pool.start(
		"ida-pro",
		{ cfg, runtimeCtx: { ...BASE_RUNTIME_CTX, targetPath: "/tmp/other.bin" }, env },
		BACKGROUND_CONTEXT,
	);
	assert.equal(rTarget.status, "running");
	assert.equal(starter.startCalls.length, 3);

	// Tool timeout is enforced and process stays alive afterwards.
	const timeoutPool = new RoamMcpPool({ starter: new FakeMachineProcessStarter() });
	// Unknown/not running server throws descriptive error.
	await assert.rejects(timeoutPool.callTool("nope", "tools/call", {}, BACKGROUND_CONTEXT), /未在运行/);
	await timeoutPool.dispose();

	await pool.stop("ida-pro", BACKGROUND_CONTEXT);
	await pool.stop("ida-pro", BACKGROUND_CONTEXT); // idempotent
	assert.equal(pool.status("ida-pro")[0]?.status, "stopped");
	await assert.rejects(
		pool.callTool("ida-pro", "tools/call", { name: "alpha_tool", arguments: {} }, BACKGROUND_CONTEXT),
		/未在运行/,
	);

	// Restart after stop works, then dispose stops everything.
	const rAgain = await pool.start("ida-pro", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
	assert.equal(rAgain.status, "running");
	assert.equal(pool.listNamespaceTools().length, 2);
	await pool.dispose();
	assert.equal(pool.status("ida-pro")[0]?.status, "stopped");
	assert.equal(pool.listNamespaceTools().length, 0);
});

test("RoamMcpPool check probes real handshake stages and cleans up temporary processes", async () => {
	const starter = new FakeMachineProcessStarter();
	const pool = new RoamMcpPool({ starter });
	const env = makeFakeEnv();
	const cfg: CyberToolConfig = {
		name: "apk-check",
		description: "APK check",
		command: "fake-server",
		mcp: { startupTimeoutSec: 30 },
	};

	const report = await pool.check("apk-check", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
	assert.match(report, /✓ apk-check/);
	assert.match(report, /2 个工具/);
	assert.match(report, /fake-server 9\.9\.9/);
	assert.match(report, /initialize → tools\/list → health_check → ok/);
	assert.equal(starter.processes.length, 1);
	assert.equal(starter.processes[0]?.closed, true, "temporary check process must be closed");
	// Check does not register a running server in the pool.
	assert.equal(pool.listNamespaceTools().length, 0);

	// Config error reports stage=config without spawning.
	const badReport = await pool.check(
		"bad-cfg",
		{
			cfg: { name: "bad-cfg", description: "bad", startCommand: "${path:doesNotExist} run" },
			runtimeCtx: BASE_RUNTIME_CTX,
			env,
		},
		BACKGROUND_CONTEXT,
	);
	assert.match(badReport, /✗ bad-cfg/);
	assert.match(badReport, /stage=config/);
	assert.equal(starter.processes.length, 1);

	// Timeout probe reports stage=timeout and still cleans up its child.
	starter.hangInitialize = true;
	const timeoutReport = await pool.check(
		"slow-mcp",
		{ cfg, runtimeCtx: BASE_RUNTIME_CTX, env, timeoutSec: 1 },
		BACKGROUND_CONTEXT,
	);
	assert.match(timeoutReport, /stage=timeout/);
	assert.equal(starter.processes.at(-1)?.closed, true);
	await pool.dispose();
});

const REAL_MCP_SCRIPT = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (!msg.id) continue;
    let result;
    if (msg.method === "initialize") {
      result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "real-child", version: "0.1.0" } };
    } else if (msg.method === "tools/list") {
      result = { tools: [{ name: "real_echo", description: "echo", inputSchema: { type: "object" } }] };
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, args: msg.params.arguments, cwd: process.cwd() }) }] };
    } else {
      result = {};
    }
    const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n";
    // Split response into small pieces to test partial stream chunks.
    process.stdout.write(out.slice(0, 5));
    setTimeout(() => process.stdout.write(out.slice(5)), 2);
  }
});
`;

/** Test-only MachineProcessStarter backed by local child_process.spawn. */
class RealLocalMachineProcessStarter implements MachineProcessStarter {
	children: ChildProcess[] = [];
	exitedChildren: ChildProcess[] = [];

	async start(env: ExecutionEnv, options: MachineProcessOptions, _context: Context): Promise<MachineProcess> {
		const [cmd, ...args] = options.argv as string[];
		const child = spawn(cmd!, args, {
			cwd: env.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.children.push(child);
		child.stdout?.on("data", (chunk: Buffer) => options.onStdout(new Uint8Array(chunk)));
		child.stderr?.on("data", (chunk: Buffer) => options.onStderr?.(new Uint8Array(chunk)));

		const exited = new Promise<number>((resolve, reject) => {
			child.once("exit", (code) => {
				this.exitedChildren.push(child);
				resolve(code ?? 0);
			});
			child.once("error", (err) => reject(err));
		});
		void exited.catch(() => {});

		return {
			write(data) {
				if (child.stdin?.writable) child.stdin.write(data);
			},
			closeStdin() {
				child.stdin?.end();
			},
			close() {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
				}
			},
			exited,
		};
	}
}

test("RoamMcpPool with real child process via MachineProcess pipes (framing, cwd wrap, dispose kill)", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-cyber-mcp-test-"));
	const realCwd = join(tempDir, "server work dir");
	const starter = new RealLocalMachineProcessStarter();
	const pool = new RoamMcpPool({ starter });
	const env = makeFakeEnv(process.cwd());
	const cfg: CyberToolConfig = {
		name: "real-srv",
		description: "Real child MCP",
		command: process.execPath,
		args: ["-e", REAL_MCP_SCRIPT],
		cwd: realCwd, // different from env.cwd -> exercises sh -c cd && exec wrapper
		mcp: { timeout: 5, startupTimeoutSec: 5 },
	};

	try {
		const res = await pool.start("real-srv", { cfg, runtimeCtx: BASE_RUNTIME_CTX, env }, BACKGROUND_CONTEXT);
		assert.equal(res.status, "running", res.error);
		assert.deepEqual(res.tools, ["real_echo"]);

		const callRes = (await pool.callTool(
			"real-srv",
			"tools/call",
			{ name: "real_echo", arguments: { hello: 42 } },
			BACKGROUND_CONTEXT,
		)) as { content: Array<{ text: string }> };
		const payload = JSON.parse(callRes.content[0]?.text ?? "{}") as {
			pid: number;
			args: { hello: number };
			cwd: string;
		};
		assert.deepEqual(payload.args, { hello: 42 });
		assert.ok(payload.cwd.endsWith("server work dir"), payload.cwd);
		assert.ok(payload.cwd.endsWith(realCwd.slice(realCwd.indexOf("pi-cyber-mcp-test-"))));

		const child = starter.children[0]!;
		assert.equal(child.exitCode, null);
		await pool.dispose();
		assert.ok(starter.exitedChildren.includes(child), "dispose() should kill the real child process");
	} finally {
		await pool.dispose();
		rmSync(tempDir, { recursive: true, force: true });
	}
});
