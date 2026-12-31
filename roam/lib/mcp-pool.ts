import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { MachineProcess, MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import { defaultMcpGate, mcpServerConcurrencyLimit } from "./graph/mcp-gateway.ts";
import {
	buildSpawnArgv,
	type CyberToolConfig,
	type CyberToolRuntimeContext,
	type CyberToolStatus,
	type CyberToolStatusInfo,
	formatStartOutcomeText,
	mcpNamespaceFor,
	mcpToolPrefix,
	type ResolvedCyberToolMcpConfig,
	resolveCyberToolMcpConfig,
} from "./tool-templates.ts";

export { mcpNamespaceFor, mcpToolPrefix };

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const CLIENT_INFO = { name: "pi-cyber-roam", version: "0.2.0" } as const;
const STDERR_TAIL_LIMIT = 32 * 1024;
const MAX_STDOUT_NOISE_LINES = 20;
const MAX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;
const MAX_TOOL_PAGES = 50;
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
const DEFAULT_CHECK_TIMEOUT_SEC = 60;
const MAX_DEFAULT_CHECK_TIMEOUT_SEC = 90;

export type McpCheckStage =
	| "config"
	| "spawn"
	| "initialize"
	| "tools/list"
	| "health_check"
	| "timeout"
	| "aborted"
	| "ok";

export interface McpToolInfo {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface McpServerInfo {
	name: string;
	version: string;
}

export interface McpCheckResult {
	name: string;
	description: string;
	ok: boolean;
	stage: McpCheckStage;
	durationMs: number;
	resolvedCommand?: string;
	serverInfo?: McpServerInfo;
	protocolVersion?: string;
	toolNames: string[];
	warnings: string[];
	error?: string;
	stderrTail?: string;
	stdoutNoise?: string[];
	healthCheck?: Record<string, unknown>;
	stages?: string[];
}

export interface RoamToolStatusInfo extends CyberToolStatusInfo {
	namespace: string;
	toolCount: number;
	tools: string[];
	startedAt?: number;
	cwd?: string;
	stderrTail?: string;
}

export interface RoamNamespaceTool {
	namespace: string;
	server: string;
	name: string;
	fullName: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface RoamMcpStartOptions {
	cfg: CyberToolConfig;
	runtimeCtx: CyberToolRuntimeContext;
	paths?: Record<string, string>;
	toolsRootDir?: string;
	configDir?: string;
	env: ExecutionEnv;
	startupTimeoutSec?: number;
	timeoutSec?: number;
	force?: boolean;
}

export interface RoamMcpCheckOptions {
	cfg: CyberToolConfig;
	runtimeCtx: CyberToolRuntimeContext;
	paths?: Record<string, string>;
	toolsRootDir?: string;
	configDir?: string;
	env: ExecutionEnv;
	timeoutSec?: number;
}

export interface RoamMcpStartResult {
	status: "running" | "error";
	tools: string[];
	text: string;
	error?: string;
}

interface JsonRpcErrorShape {
	code?: number;
	message?: string;
	data?: unknown;
}

interface JsonRpcMessage {
	jsonrpc?: string;
	id?: string | number | null;
	result?: Record<string, unknown>;
	error?: JsonRpcErrorShape;
	method?: string;
}

interface PendingRequest {
	resolve: (result: Record<string, unknown>) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	method: string;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface Connection {
	serverName: string;
	proc?: MachineProcess;
	closed: boolean;
	exited: boolean;
	aborted: boolean;
	stdoutBuf: string;
	stdoutDecoder: TextDecoder;
	stderrDecoder: TextDecoder;
	stderrTail: string;
	stdoutNoise: string[];
	pending: Map<number, PendingRequest>;
	nextId: number;
	tools: McpToolInfo[];
	serverInfo?: McpServerInfo;
	protocolVersion?: string;
	healthCheck?: Record<string, unknown>;
	warnings: string[];
	stage: McpCheckStage;
	stagesVisited: string[];
	onUnexpectedExit?: (conn: Connection, err: Error) => void;
}

interface ServerEntry {
	name: string;
	cfg: CyberToolConfig;
	argv: string[];
	spawnArgv: string[];
	env: Record<string, string>;
	cwd: string;
	toolDir: string;
	resolvedCommand: string;
	timeoutMs: number;
	startupTimeoutMs: number;
	signature: string;
	status: CyberToolStatus;
	lastError?: string;
	conn?: Connection;
	tools: McpToolInfo[];
	serverInfo?: McpServerInfo;
	lastStderrTail?: string;
	lastStdoutNoise?: string[];
	startedAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function appendTail(prev: string, chunk: string, limit: number): string {
	const combined = prev + chunk;
	return combined.length > limit ? combined.slice(-limit) : combined;
}

function tailLines(text: string, maxLines = 12): string[] {
	const lines = text.trim().split(/\r?\n/);
	return lines.length > maxLines ? ["...", ...lines.slice(-maxLines)] : lines;
}

function createConnection(serverName: string): Connection {
	return {
		serverName,
		closed: false,
		exited: false,
		aborted: false,
		stdoutBuf: "",
		stdoutDecoder: new TextDecoder(),
		stderrDecoder: new TextDecoder(),
		stderrTail: "",
		stdoutNoise: [],
		pending: new Map(),
		nextId: 1,
		tools: [],
		warnings: [],
		stage: "spawn",
		stagesVisited: [],
	};
}

function setStage(conn: Connection, stage: McpCheckStage): void {
	conn.stage = stage;
	if (conn.stagesVisited.at(-1) !== stage) {
		conn.stagesVisited.push(stage);
	}
}

function clearPendingRequest(conn: Connection, id: number, req: PendingRequest): void {
	conn.pending.delete(id);
	clearTimeout(req.timer);
	if (req.signal && req.onAbort) {
		req.signal.removeEventListener("abort", req.onAbort);
	}
}

function failAllPending(conn: Connection, err: Error): void {
	for (const [id, req] of [...conn.pending.entries()]) {
		clearPendingRequest(conn, id, req);
		req.reject(err);
	}
}

function handleStdoutLine(conn: Connection, line: string): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		if (conn.stdoutNoise.length >= MAX_STDOUT_NOISE_LINES) {
			conn.stdoutNoise.shift();
		}
		conn.stdoutNoise.push(trimmed.slice(0, 240));
		return;
	}
	if (!isRecord(parsed)) return;
	const msg = parsed as JsonRpcMessage;
	if (typeof msg.id !== "number") {
		// Server notification or request (e.g. logging/progress): ignored by our stdio client.
		return;
	}
	const req = conn.pending.get(msg.id);
	if (!req) return;
	clearPendingRequest(conn, msg.id, req);
	if (msg.error) {
		req.reject(
			new Error(`${req.method} 返回 JSON-RPC 错误 (${msg.error.code ?? "?"}): ${msg.error.message ?? "unknown"}`),
		);
		return;
	}
	req.resolve(msg.result ?? {});
}

function handleStdoutBytes(conn: Connection, bytes: Uint8Array): void {
	const chunk = conn.stdoutDecoder.decode(bytes, { stream: true });
	conn.stdoutBuf += chunk;
	if (conn.stdoutBuf.length > MAX_STDOUT_BUFFER_CHARS) {
		conn.stdoutBuf = "";
		if (conn.stdoutNoise.length >= MAX_STDOUT_NOISE_LINES) conn.stdoutNoise.shift();
		conn.stdoutNoise.push("(stdout 单行超过 16MB，已丢弃缓冲)");
	}
	let nl = conn.stdoutBuf.indexOf("\n");
	while (nl >= 0) {
		const line = conn.stdoutBuf.slice(0, nl).replace(/\r$/, "");
		conn.stdoutBuf = conn.stdoutBuf.slice(nl + 1);
		handleStdoutLine(conn, line);
		nl = conn.stdoutBuf.indexOf("\n");
	}
}

function handleStderrBytes(conn: Connection, bytes: Uint8Array): void {
	const chunk = conn.stderrDecoder.decode(bytes, { stream: true });
	conn.stderrTail = appendTail(conn.stderrTail, chunk, STDERR_TAIL_LIMIT);
}

function attachProcess(conn: Connection, proc: MachineProcess): void {
	conn.proc = proc;
	// `exited` rejects after close() or connection loss; always swallow via a dedicated catch.
	void proc.exited.catch(() => {});
	void proc.exited.then(
		(code) => {
			handleProcessExit(conn, `exit code ${code}`);
		},
		(err: unknown) => {
			handleProcessExit(conn, errorMessage(err));
		},
	);
}

function handleProcessExit(conn: Connection, reason: string): void {
	if (conn.exited) return;
	conn.exited = true;
	const wasClosed = conn.closed;
	const exitErr = new Error(wasClosed ? `MCP 进程已关闭 (${reason})` : `MCP 进程已退出 (${reason})`);
	failAllPending(conn, exitErr);
	conn.closed = true;
	if (!wasClosed && conn.onUnexpectedExit) {
		try {
			conn.onUnexpectedExit(conn, exitErr);
		} catch {
			// Status listener must never throw inside a promise handler.
		}
	}
}

function closeConnection(conn: Connection, reason = "MCP 连接已关闭"): void {
	conn.closed = true;
	failAllPending(conn, new Error(reason));
	if (conn.proc && !conn.exited) {
		try {
			conn.proc.close();
		} catch {
			// Process may already be gone on the machine.
		}
	}
}

async function waitForExit(conn: Connection, timeoutMs: number): Promise<void> {
	const proc = conn.proc;
	if (!proc || conn.exited) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			proc.exited.then(
				() => undefined,
				() => undefined,
			),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function sendNotification(conn: Connection, method: string, params?: Record<string, unknown>): void {
	if (conn.closed || conn.exited || !conn.proc) {
		throw new Error("MCP stdin 不可写或进程已退出");
	}
	const payload = params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
	conn.proc.write(`${JSON.stringify(payload)}\n`);
}

function sendRequest(
	conn: Connection,
	method: string,
	params: Record<string, unknown> | undefined,
	options: { timeoutMs: number; signal?: AbortSignal; timeoutMessage?: string; onTimeout?: () => void },
): Promise<Record<string, unknown>> {
	const signal = options.signal;
	if (signal?.aborted) {
		return Promise.reject(new Error("已取消"));
	}
	if (conn.closed || conn.exited || !conn.proc) {
		return Promise.reject(new Error(`MCP 服务器 "${conn.serverName}" 进程未运行或已退出`));
	}

	const waitMs = Math.max(1, Math.floor(options.timeoutMs));
	const id = conn.nextId++;

	return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => {
			const req = conn.pending.get(id);
			if (!req) return;
			clearPendingRequest(conn, id, req);
			options.onTimeout?.();
			req.reject(new Error(options.timeoutMessage ?? `${method} 响应超时（>${Math.round(waitMs / 1000)}s）`));
		}, waitMs);
		timer.unref?.();

		const onAbort = () => {
			const req = conn.pending.get(id);
			if (!req) return;
			clearPendingRequest(conn, id, req);
			conn.aborted = true;
			req.reject(new Error("已取消"));
		};

		const entry: PendingRequest = {
			resolve: resolvePromise,
			reject: rejectPromise,
			timer,
			method,
			...(signal ? { signal, onAbort } : {}),
		};
		conn.pending.set(id, entry);
		signal?.addEventListener("abort", onAbort, { once: true });

		// Re-check after listener registration in case signal aborted synchronously.
		if (signal?.aborted) {
			onAbort();
			return;
		}

		try {
			const payload = {
				jsonrpc: "2.0",
				id,
				method,
				...(params !== undefined ? { params } : {}),
			};
			conn.proc?.write(`${JSON.stringify(payload)}\n`);
		} catch (err) {
			clearPendingRequest(conn, id, entry);
			rejectPromise(new Error(`写入 ${method} 失败: ${errorMessage(err)}`));
		}
	});
}

function parseTools(listResult: Record<string, unknown>): McpToolInfo[] {
	if (!Array.isArray(listResult.tools)) {
		throw new Error("tools/list 响应缺少 tools 数组");
	}
	const tools: McpToolInfo[] = [];
	for (const item of listResult.tools) {
		if (!isRecord(item) || typeof item.name !== "string") continue;
		tools.push({
			name: item.name,
			description: typeof item.description === "string" ? item.description : "",
			inputSchema: isRecord(item.inputSchema) ? item.inputSchema : { type: "object" },
		});
	}
	return tools;
}

interface HandshakeOptions {
	startupTimeoutMs: number;
	timeoutLabel: "启动" | "检查";
	strictInit: boolean;
	runHealthCheck: boolean;
	context: Context;
}

/** Runs initialize -> initialized -> tools/list (paginated) -> optional health_check on a live process. */
async function performHandshake(conn: Connection, options: HandshakeOptions): Promise<void> {
	const deadline = Date.now() + options.startupTimeoutMs;
	const startupSec = Math.round(options.startupTimeoutMs / 1000);
	const timeoutSecText =
		options.startupTimeoutMs % 1000 === 0 ? `${startupSec}s` : `${(options.startupTimeoutMs / 1000).toFixed(1)}s`;

	const onStartupAbort = () => {
		conn.aborted = true;
		setStage(conn, "aborted");
		closeConnection(conn, "已取消");
	};
	options.context.abortSignal?.addEventListener("abort", onStartupAbort, { once: true });
	if (options.context.abortSignal?.aborted) {
		onStartupAbort();
	}

	const request = (
		method: string,
		params: Record<string, unknown>,
		capMs?: number,
	): Promise<Record<string, unknown>> => {
		const remaining = deadline - Date.now();
		if (remaining <= 0 || conn.closed) {
			if (!conn.closed) {
				setStage(conn, "timeout");
				return Promise.reject(new Error(`${options.timeoutLabel}超时（>${timeoutSecText}）`));
			}
			if (conn.aborted) return Promise.reject(new Error("已取消"));
		}
		const effectiveRemaining = Math.max(1, remaining);
		const waitMs = capMs !== undefined ? Math.min(effectiveRemaining, capMs) : effectiveRemaining;
		const isOverallTimeout = remaining <= (capMs ?? effectiveRemaining);
		return sendRequest(conn, method, params, {
			timeoutMs: waitMs,
			signal: options.context.abortSignal,
			...(isOverallTimeout
				? {
						timeoutMessage: `${options.timeoutLabel}超时（>${timeoutSecText}）`,
						onTimeout: () => setStage(conn, "timeout"),
					}
				: {}),
		});
	};

	try {
		setStage(conn, "initialize");
		const initResult = await request("initialize", {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { ...CLIENT_INFO },
		});

		const protocolVersion = typeof initResult.protocolVersion === "string" ? initResult.protocolVersion : undefined;
		const rawInfo = isRecord(initResult.serverInfo) ? initResult.serverInfo : undefined;
		const serverInfo =
			rawInfo && typeof rawInfo.name === "string"
				? {
						name: rawInfo.name,
						version: typeof rawInfo.version === "string" ? rawInfo.version : "",
					}
				: undefined;

		if (options.strictInit && (!protocolVersion || !serverInfo)) {
			throw new Error("initialize 响应缺少 protocolVersion 或 serverInfo");
		}
		conn.protocolVersion = protocolVersion;
		conn.serverInfo = serverInfo;

		sendNotification(conn, "notifications/initialized");

		setStage(conn, "tools/list");
		const tools: McpToolInfo[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
			const listResult = await request("tools/list", cursor ? { cursor } : {});
			tools.push(...parseTools(listResult));
			const next = listResult.nextCursor;
			if (typeof next === "string" && next.length > 0 && next !== cursor) {
				cursor = next;
			} else {
				break;
			}
		}
		conn.tools = tools;

		if (conn.stdoutNoise.length > 0) {
			conn.warnings.push(
				`stdout 输出了 ${conn.stdoutNoise.length} 行非 JSON-RPC 内容（Pi 的 stdio 协议解析器会将其视为协议错误）`,
			);
		}

		if (options.runHealthCheck && tools.some((t) => t.name === "health_check")) {
			setStage(conn, "health_check");
			try {
				const callRes = await request(
					"tools/call",
					{ name: "health_check", arguments: {} },
					HEALTH_CHECK_TIMEOUT_MS,
				);
				const content = Array.isArray(callRes.content) ? callRes.content : [];
				const text = content
					.filter(
						(part): part is { type: string; text: string } =>
							isRecord(part) && part.type === "text" && typeof part.text === "string",
					)
					.map((part) => part.text)
					.join("\n")
					.trim();

				let healthCheck: Record<string, unknown> | undefined;
				if (text) {
					try {
						const parsed: unknown = JSON.parse(text);
						if (isRecord(parsed)) {
							healthCheck = parsed;
							conn.healthCheck = parsed;
						}
					} catch {
						// Non-JSON health_check output is fine when isError is not set.
					}
				}

				if (callRes.isError === true) {
					conn.warnings.push(`health_check 返回错误: ${text || "unknown"}`);
				} else if (healthCheck) {
					if (healthCheck.server_status === "error") {
						throw new Error(`health_check 报错: ${String(healthCheck.error ?? "unknown")}`);
					}
					if (healthCheck.apktool_available === false) {
						conn.warnings.push(
							`MCP 可拉起，但 apktool 不可用: ${String(healthCheck.apktool_error ?? "apktool not found in PATH")}`,
						);
					}
				}
			} catch (hcErr) {
				const msg = errorMessage(hcErr);
				if (msg.startsWith("health_check 报错:") || conn.aborted || conn.closed) {
					throw hcErr;
				}
				conn.warnings.push(`health_check 调用未完成: ${msg}`);
			}
		}

		setStage(conn, "ok");
	} finally {
		options.context.abortSignal?.removeEventListener("abort", onStartupAbort);
	}
}

function normalizeToolInfos(tools: McpToolInfo[]): McpToolInfo[] {
	return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

function tailLinesIfPresent(text: string | undefined): string | undefined {
	const trimmed = (text ?? "").trim();
	return trimmed ? trimmed : undefined;
}

/** Formats MCP environment check results (ported from src/shared/mcp-check.ts). */
export function formatMcpCheckReport(
	results: McpCheckResult[],
	options?: { toolPathsFile?: string; label?: string },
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
			if (r.stages && r.stages.length > 0) {
				lines.push(`    阶段: ${r.stages.join(" → ")}`);
			}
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
	lines.push(`总计 ${passed}/${results.length} 个 ${options?.label ?? "MCP"} 可正常拉起并完成握手。`);
	if (passed < results.length && options?.toolPathsFile) {
		lines.push(`路径与依赖配置可检查: ${options.toolPathsFile}`);
	}
	return lines.join("\n");
}

export class RoamMcpPool {
	private readonly starter: MachineProcessStarter;
	private readonly entries = new Map<string, ServerEntry>();
	private readonly inflight = new Map<string, { signature: string; promise: Promise<RoamMcpStartResult> }>();
	private readonly generations = new Map<string, number>();
	private disposed = false;

	constructor(deps: { starter: MachineProcessStarter }) {
		this.starter = deps.starter;
	}

	namespaceFor(name: string): string {
		return mcpNamespaceFor(name);
	}

	private async ensureDirs(env: ExecutionEnv, cwd: string, toolDir: string, context: Context): Promise<void> {
		const cwdResult = await env.createDir(cwd, { recursive: true }, context);
		if (!cwdResult.ok) {
			throw new Error(cwdResult.error.message);
		}
		if (toolDir && toolDir !== cwd) {
			try {
				await env.createDir(toolDir, { recursive: true }, context);
			} catch {
				// Tool working subdirs are best-effort; servers usually create their own.
			}
		}
	}

	async start(name: string, opts: RoamMcpStartOptions, context: Context): Promise<RoamMcpStartResult> {
		context.abortSignal?.throwIfAborted();
		if (this.disposed) {
			return {
				status: "error",
				tools: [],
				text: `${name} 启动失败。MCP 连接池已释放 (disposed)。`,
				error: "MCP 连接池已释放",
			};
		}

		let resolved: ResolvedCyberToolMcpConfig;
		try {
			resolved = resolveCyberToolMcpConfig(
				opts.cfg,
				opts.runtimeCtx,
				opts.paths ?? {},
				opts.toolsRootDir ?? "",
				opts.configDir ?? "",
			);
		} catch (err) {
			const message = errorMessage(err);
			const prev = this.entries.get(name);
			if (!prev || prev.status !== "running") {
				this.entries.set(name, {
					name,
					cfg: opts.cfg,
					argv: [],
					spawnArgv: [],
					env: {},
					cwd: opts.runtimeCtx.workspaceDir,
					toolDir: "",
					resolvedCommand: opts.cfg.startCommand ?? opts.cfg.command ?? "",
					timeoutMs: (opts.cfg.mcp?.timeout ?? 120) * 1000,
					startupTimeoutMs: (opts.cfg.mcp?.startupTimeoutSec ?? 180) * 1000,
					signature: "",
					status: "error",
					lastError: message,
					tools: [],
				});
			}
			return {
				status: "error",
				tools: prev?.status === "running" ? prev.tools.map((t) => t.name) : [],
				text: formatStartOutcomeText(name, "error", [], message),
				error: message,
			};
		}

		const spawnArgv = buildSpawnArgv(resolved.argv, resolved.cwd, opts.env.cwd);
		const timeoutMs = opts.timeoutSec !== undefined ? Math.max(1, opts.timeoutSec) * 1000 : resolved.timeoutMs;
		const startupTimeoutMs =
			opts.startupTimeoutSec !== undefined ? Math.max(1, opts.startupTimeoutSec) * 1000 : resolved.startupTimeoutMs;
		// Per-request timeout can be retuned on a live server without restarting its process.
		const signature = JSON.stringify({
			argv: resolved.argv,
			spawnArgv,
			cwd: resolved.cwd,
			env: resolved.env,
		});

		const existing = this.entries.get(name);
		if (
			!opts.force &&
			existing?.status === "running" &&
			existing.signature === signature &&
			existing.conn &&
			!existing.conn.exited
		) {
			existing.cfg = opts.cfg;
			existing.timeoutMs = timeoutMs;
			const toolNames = existing.tools.map((t) => t.name);
			return {
				status: "running",
				tools: toolNames,
				text: formatStartOutcomeText(name, "running", toolNames),
			};
		}

		const pending = this.inflight.get(name);
		if (!opts.force && pending?.signature === signature) {
			return pending.promise;
		}

		const work = this.launchFresh(name, opts, resolved, spawnArgv, timeoutMs, startupTimeoutMs, signature, context);
		this.inflight.set(name, { signature, promise: work });
		try {
			return await work;
		} finally {
			if (this.inflight.get(name)?.promise === work) {
				this.inflight.delete(name);
			}
		}
	}

	private async launchFresh(
		name: string,
		opts: RoamMcpStartOptions,
		resolved: ResolvedCyberToolMcpConfig,
		spawnArgv: string[],
		timeoutMs: number,
		startupTimeoutMs: number,
		signature: string,
		context: Context,
	): Promise<RoamMcpStartResult> {
		await this.stop(name, context);

		const generation = (this.generations.get(name) ?? 0) + 1;
		this.generations.set(name, generation);
		const startedAt = Date.now();
		const conn = createConnection(name);

		const entry: ServerEntry = {
			name,
			cfg: opts.cfg,
			argv: [...resolved.argv],
			spawnArgv: [...spawnArgv],
			env: { ...resolved.env },
			cwd: resolved.cwd,
			toolDir: resolved.toolDir,
			resolvedCommand: resolved.resolvedCommand,
			timeoutMs,
			startupTimeoutMs,
			signature,
			status: "starting",
			conn,
			tools: [],
			startedAt,
		};
		conn.onUnexpectedExit = (_c, err) => {
			if (entry.conn !== conn || entry.status !== "running") return;
			entry.status = "error";
			entry.lastError = `${err.message}（stderr: ${conn.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ") || "无"}）`;
			entry.tools = [];
			entry.conn = undefined;
		};
		this.entries.set(name, entry);

		try {
			await this.ensureDirs(opts.env, resolved.cwd, resolved.toolDir, context);
			context.abortSignal?.throwIfAborted();

			setStage(conn, "spawn");
			const proc = await this.starter.start(
				opts.env,
				{
					argv: spawnArgv,
					env: resolved.env,
					onStdout: (bytes) => handleStdoutBytes(conn, bytes),
					onStderr: (bytes) => handleStderrBytes(conn, bytes),
				},
				context,
			);
			attachProcess(conn, proc);

			await performHandshake(conn, {
				startupTimeoutMs,
				timeoutLabel: "启动",
				strictInit: false,
				runHealthCheck: false,
				context,
			});

			if (this.generations.get(name) !== generation || this.entries.get(name) !== entry || conn.closed) {
				closeConnection(conn, "启动已被替换或取消");
				const msg = "启动已被取消或被新的启动替换";
				return { status: "error", tools: [], text: formatStartOutcomeText(name, "error", [], msg), error: msg };
			}

			entry.status = "running";
			entry.tools = normalizeToolInfos(conn.tools);
			entry.serverInfo = conn.serverInfo;
			entry.lastError = undefined;
			entry.startedAt = startedAt;
			const toolNames = entry.tools.map((t) => t.name);
			return {
				status: "running",
				tools: toolNames,
				text: formatStartOutcomeText(name, "running", toolNames),
			};
		} catch (err) {
			closeConnection(conn, "启动失败");
			await waitForExit(conn, 1500);
			entry.lastStderrTail = tailLinesIfPresent(conn.stderrTail);
			entry.lastStdoutNoise = conn.stdoutNoise.length > 0 ? [...conn.stdoutNoise] : undefined;
			entry.conn = undefined;
			entry.tools = [];

			const message = context.abortSignal?.aborted || conn.aborted ? "已取消" : errorMessage(err);
			if (this.generations.get(name) === generation && this.entries.get(name) === entry) {
				entry.status = "error";
				entry.lastError = message;
			}
			return {
				status: "error",
				tools: [],
				text: formatStartOutcomeText(name, "error", [], message),
				error: message,
			};
		}
	}

	async stop(name: string, _context?: Context): Promise<void> {
		this.generations.set(name, (this.generations.get(name) ?? 0) + 1);
		this.inflight.delete(name);
		const entry = this.entries.get(name);
		if (!entry) return;
		const conn = entry.conn;
		entry.conn = undefined;
		entry.status = "stopped";
		entry.lastError = undefined;
		entry.tools = [];
		entry.serverInfo = undefined;
		entry.startedAt = undefined;
		if (conn) {
			closeConnection(conn, "MCP 服务器已手动停止");
			await waitForExit(conn, 1500);
		}
	}

	async reload(name: string, opts: RoamMcpStartOptions, context: Context): Promise<RoamMcpStartResult> {
		await this.stop(name, context);
		return this.start(name, { ...opts, force: true }, context);
	}

	status(name?: string): RoamToolStatusInfo[] {
		const list: ServerEntry[] = [];
		for (const [key, entry] of this.entries) {
			if (name === undefined || key === name) list.push(entry);
		}
		return list.map((entry) => {
			const toolNames = entry.tools.map((t) => t.name);
			const stderrTail = tailLinesIfPresent(entry.conn?.stderrTail ?? entry.lastStderrTail);
			return {
				name: entry.name,
				description: entry.cfg.description,
				startCommand: entry.resolvedCommand || entry.cfg.startCommand || entry.cfg.command || "",
				status: entry.status,
				autoStart: Boolean(entry.cfg.autoStart),
				mcpRegistered: entry.status === "running",
				...(entry.toolDir ? { toolDir: entry.toolDir } : {}),
				...(entry.lastError ? { lastError: entry.lastError } : {}),
				namespace: mcpNamespaceFor(entry.name),
				toolCount: entry.tools.length,
				tools: toolNames,
				...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
				cwd: entry.cwd,
				...(stderrTail ? { stderrTail } : {}),
			};
		});
	}

	listNamespaceTools(): RoamNamespaceTool[] {
		const result: RoamNamespaceTool[] = [];
		for (const entry of this.entries.values()) {
			if (entry.status !== "running") continue;
			const namespace = mcpNamespaceFor(entry.name);
			for (const tool of entry.tools) {
				result.push({
					namespace,
					server: entry.name,
					name: tool.name,
					fullName: `${namespace}__${tool.name}`,
					description: tool.description,
					inputSchema: tool.inputSchema,
				});
			}
		}
		return result;
	}

	/**
	 * Calls an arbitrary MCP method on a running server (typically `"tools/call"` with
	 * `{ name, arguments }` params) and returns the raw MCP result (including `isError: true`).
	 */
	async callTool(server: string, method: string, args: Record<string, unknown>, context: Context): Promise<unknown> {
		context.abortSignal?.throwIfAborted();
		const entry = this.entries.get(server);
		if (!entry || entry.status !== "running" || !entry.conn || entry.conn.exited) {
			const current = entry?.status ?? "stopped";
			throw new Error(`MCP 工具服务器 "${server}" 未在运行（当前状态: ${current}），请先调用 start`);
		}
		const conn = entry.conn;
		const send = () =>
			sendRequest(conn, method, args, {
				timeoutMs: entry.timeoutMs,
				signal: context.abortSignal,
				timeoutMessage: `${server} 调用 ${method} 超时（>${Math.round(entry.timeoutMs / 1000)}s）`,
			});
		return method === "tools/call"
			? defaultMcpGate.withPermit(server, send, mcpServerConcurrencyLimit(server))
			: send();
	}

	async check(name: string, opts: RoamMcpCheckOptions, context: Context): Promise<string> {
		const startedAt = Date.now();
		const timeoutSec =
			opts.timeoutSec ??
			Math.min(opts.cfg.mcp?.startupTimeoutSec ?? DEFAULT_CHECK_TIMEOUT_SEC, MAX_DEFAULT_CHECK_TIMEOUT_SEC);
		const timeoutMs = Math.max(1, timeoutSec) * 1000;
		const warnings: string[] = [];
		let resolvedCommand: string | undefined;
		let conn: Connection | undefined;
		let result: McpCheckResult;

		try {
			if (context.abortSignal?.aborted) {
				result = {
					name,
					description: opts.cfg.description,
					ok: false,
					stage: "aborted",
					durationMs: Date.now() - startedAt,
					toolNames: [],
					warnings,
					error: "检查已被取消",
				};
				return formatMcpCheckReport([result]);
			}

			let resolved: ResolvedCyberToolMcpConfig;
			try {
				resolved = resolveCyberToolMcpConfig(
					opts.cfg,
					opts.runtimeCtx,
					opts.paths ?? {},
					opts.toolsRootDir ?? "",
					opts.configDir ?? "",
				);
			} catch (err) {
				result = {
					name,
					description: opts.cfg.description,
					ok: false,
					stage: "config",
					durationMs: Date.now() - startedAt,
					toolNames: [],
					warnings,
					error: errorMessage(err),
				};
				return formatMcpCheckReport([result]);
			}

			resolvedCommand = resolved.resolvedCommand;
			conn = createConnection(name);
			const probeConn = conn;

			await this.ensureDirs(opts.env, resolved.cwd, resolved.toolDir, context);
			context.abortSignal?.throwIfAborted();

			setStage(probeConn, "spawn");
			const spawnArgv = buildSpawnArgv(resolved.argv, resolved.cwd, opts.env.cwd);
			let proc: MachineProcess;
			try {
				proc = await this.starter.start(
					opts.env,
					{
						argv: spawnArgv,
						env: resolved.env,
						onStdout: (bytes) => handleStdoutBytes(probeConn, bytes),
						onStderr: (bytes) => handleStderrBytes(probeConn, bytes),
					},
					context,
				);
			} catch (spawnErr) {
				throw new Error(`无法拉起进程: ${errorMessage(spawnErr)}`);
			}
			attachProcess(probeConn, proc);
			probeConn.onUnexpectedExit = () => {
				// Pending handshake requests are already rejected by handleProcessExit.
			};

			await performHandshake(probeConn, {
				startupTimeoutMs: timeoutMs,
				timeoutLabel: "检查",
				strictInit: true,
				runHealthCheck: true,
				context,
			});

			const stderrTrimmed = tailLinesIfPresent(probeConn.stderrTail);
			result = {
				name,
				description: opts.cfg.description,
				ok: true,
				stage: "ok",
				durationMs: Date.now() - startedAt,
				resolvedCommand,
				...(probeConn.serverInfo ? { serverInfo: probeConn.serverInfo } : {}),
				...(probeConn.protocolVersion ? { protocolVersion: probeConn.protocolVersion } : {}),
				toolNames: probeConn.tools.map((t) => t.name),
				warnings: [...probeConn.warnings],
				...(probeConn.stdoutNoise.length > 0 ? { stdoutNoise: [...probeConn.stdoutNoise] } : {}),
				...(stderrTrimmed ? { stderrTail: stderrTrimmed } : {}),
				...(probeConn.healthCheck ? { healthCheck: probeConn.healthCheck } : {}),
				stages: [...probeConn.stagesVisited],
			};
			return formatMcpCheckReport([result]);
		} catch (err) {
			const aborted = context.abortSignal?.aborted || Boolean(conn?.aborted);
			const stage: McpCheckStage = aborted
				? "aborted"
				: conn?.stage === "timeout"
					? "timeout"
					: (conn?.stage ?? "spawn");
			const stderrTrimmed = conn ? tailLinesIfPresent(conn.stderrTail) : undefined;
			const stdoutNoise = conn && conn.stdoutNoise.length > 0 ? [...conn.stdoutNoise] : undefined;
			result = {
				name,
				description: opts.cfg.description,
				ok: false,
				stage,
				durationMs: Date.now() - startedAt,
				...(resolvedCommand ? { resolvedCommand } : {}),
				toolNames: [],
				warnings: conn ? [...conn.warnings] : warnings,
				error: aborted ? "检查已被取消" : errorMessage(err),
				...(stdoutNoise ? { stdoutNoise } : {}),
				...(stderrTrimmed ? { stderrTail: stderrTrimmed } : {}),
			};
			return formatMcpCheckReport([result]);
		} finally {
			if (conn) {
				closeConnection(conn, "检查完成");
				await waitForExit(conn, 1500);
			}
		}
	}

	async dispose(context?: Context): Promise<void> {
		this.disposed = true;
		const names = [...this.entries.keys()];
		await Promise.all(names.map((name) => this.stop(name, context)));
	}
}
