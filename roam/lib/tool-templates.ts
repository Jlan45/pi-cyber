import { join } from "node:path";

export type CyberToolStatus = "stopped" | "starting" | "running" | "error";
export type CyberToolAction = "status" | "start" | "stop" | "reload" | "check";

export interface CyberToolConfig {
	name: string;
	description: string;
	startCommand?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	autoStart?: boolean;
	mcp?: {
		exposure?: "direct" | "codemode" | "deferred" | "hidden";
		toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden">;
		/** Per-request timeout in SECONDS. */
		timeout?: number;
		/** How long a start may take before it counts as failed, in seconds. Default 180. */
		startupTimeoutSec?: number;
	};
}

export interface CyberToolsFile {
	tools?: CyberToolConfig[];
}

export interface CyberToolRuntimeContext {
	cwd: string;
	workspaceDir: string;
	sessionId: string;
	targetPath?: string;
	targetName?: string;
}

export interface CyberToolStatusInfo {
	name: string;
	description: string;
	startCommand: string;
	status: CyberToolStatus;
	autoStart: boolean;
	mcpRegistered: boolean;
	toolDir?: string;
	lastError?: string;
}

export const DEFAULT_STARTUP_TIMEOUT_SEC = 180;
export const DEFAULT_MCP_TIMEOUT_SEC = 120;

/** Pi-style MCP namespace for a server name (`ida-pro` -> `mcp__ida_pro`). */
export function mcpNamespaceFor(name: string): string {
	return `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

/** Prefix Pi assigns to MCP tools of a server (`mcp__<sanitized>__`). */
export function mcpToolPrefix(serverName: string): string {
	return `${mcpNamespaceFor(serverName)}__`;
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildTemplateVars(
	toolName: string,
	runtimeCtx: CyberToolRuntimeContext,
	toolDir: string,
	configDir: string,
): Record<string, string> {
	return {
		cwd: runtimeCtx.cwd,
		workspaceDir: runtimeCtx.workspaceDir,
		sessionId: runtimeCtx.sessionId,
		toolDir,
		configDir,
		targetPath: runtimeCtx.targetPath ?? "",
		targetName: runtimeCtx.targetName ?? "",
		toolName,
	};
}

export function expandTemplate(
	template: string,
	vars: Record<string, string>,
	paths: Record<string, string>,
	toolName: string,
	requireTarget = false,
	toolPathsFileHint = "tool-paths.json",
): string {
	const withPaths = template.replace(/\$\{path:([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
		const value = paths[key];
		if (!value) {
			throw new Error(`工具 "${toolName}" 缺少路径 ${key}。请配置工具路径（${toolPathsFileHint} 中的 "${key}"）`);
		}
		return value;
	});
	return withPaths.replace(
		/\$\{(cwd|workspaceDir|sessionId|toolDir|configDir|targetPath|targetName|toolName)\}/g,
		(_match, key: string) => {
			const val = vars[key];
			if (requireTarget && !val && (key === "targetPath" || key === "targetName")) {
				throw new Error(`工具 "${toolName}" 需要使用 \${${key}}，请先将目标登记到工作区 targets/`);
			}
			return val ?? "";
		},
	);
}

/**
 * Splits a command string into `[executable, ...args]`, respecting single and double quotes.
 * Kept for configs that combine `startCommand` with an explicit `args` override or `command`.
 */
export function parseStartCommand(entry: CyberToolConfig): {
	command: string;
	args: string[];
	displayCommand: string;
} {
	if (entry.command) {
		const args = entry.args ?? [];
		return {
			command: entry.command,
			args,
			displayCommand: [entry.command, ...args].join(" "),
		};
	}

	const raw = (entry.startCommand ?? "").trim();
	if (!raw) {
		throw new Error(`工具 "${entry.name}" 缺少 command 或 startCommand 配置`);
	}

	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i];
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}

	if (quote) {
		throw new Error(`工具 "${entry.name}" 的 startCommand 引号未闭合: ${raw}`);
	}
	if (current.length > 0) {
		tokens.push(current);
	}
	if (tokens.length === 0) {
		throw new Error(`工具 "${entry.name}" 的 startCommand 为空`);
	}

	return {
		command: tokens[0]!,
		args: entry.args ?? tokens.slice(1),
		displayCommand: raw,
	};
}

export interface ResolvedCyberToolMcpConfig {
	/** Program + arguments without a shell (unless derived from a shell `startCommand`). */
	argv: string[];
	/** Extra environment variables merged over the machine's environment. */
	env: Record<string, string>;
	/** Working directory the MCP server should run in. */
	cwd: string;
	/** Per-request timeout in milliseconds. */
	timeoutMs: number;
	/** Handshake + tools/list timeout in milliseconds. */
	startupTimeoutMs: number;
	toolDir: string;
	resolvedCommand: string;
	/** Alias of resolvedCommand for status UIs. */
	commandPreview: string;
	command: string;
	args: string[];
	requiresTarget: boolean;
}

function templateUsesTarget(template: string): boolean {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: matching literal template placeholders
	return template.includes("${targetPath}") || template.includes("${targetName}");
}

/**
 * Pure (filesystem-free) resolution of a CyberToolConfig for MachineProcesses.
 * `startCommand` shell strings run via `["sh", "-c", expanded]`; explicit `command`/`args`
 * (and `startCommand` combined with explicit `args`) run as a direct argv array.
 */
export function resolveCyberToolMcpConfig(
	cfg: CyberToolConfig,
	runtimeCtx: CyberToolRuntimeContext,
	paths: Record<string, string> = {},
	toolsRootDir = "",
	configDir = "",
): ResolvedCyberToolMcpConfig {
	const workspaceDir = runtimeCtx.workspaceDir || runtimeCtx.cwd || toolsRootDir;
	const toolDir = join(workspaceDir, ".cyber-tools", cfg.name);
	const vars = buildTemplateVars(cfg.name, runtimeCtx, toolDir, configDir);

	const rawCommand = cfg.command ?? cfg.startCommand ?? "";
	const rawArgs = cfg.args ?? [];
	const requiresTarget =
		templateUsesTarget(rawCommand) ||
		rawArgs.some(templateUsesTarget) ||
		templateUsesTarget(cfg.cwd ?? "") ||
		Object.values(cfg.env ?? {}).some(templateUsesTarget);

	let argv: string[];
	let resolvedCommand: string;
	let command: string;
	let args: string[];

	if (cfg.command || (cfg.startCommand && cfg.args)) {
		const parsed = parseStartCommand(cfg);
		command = expandTemplate(parsed.command, vars, paths, cfg.name, requiresTarget);
		args = parsed.args.map((arg) => expandTemplate(arg, vars, paths, cfg.name, requiresTarget));
		argv = [command, ...args];
		resolvedCommand = [command, ...args].join(" ");
	} else {
		const raw = (cfg.startCommand ?? "").trim();
		if (!raw) {
			throw new Error(`工具 "${cfg.name}" 缺少 command 或 startCommand 配置`);
		}
		const expandedShell = expandTemplate(raw, vars, paths, cfg.name, requiresTarget);
		argv = ["sh", "-c", expandedShell];
		resolvedCommand = expandedShell;
		command = "sh";
		args = ["-c", expandedShell];
	}

	const env: Record<string, string> = {};
	for (const [key, val] of Object.entries(cfg.env ?? {})) {
		env[key] = expandTemplate(val, vars, paths, cfg.name, requiresTarget);
	}

	const cwd = cfg.cwd ? expandTemplate(cfg.cwd, vars, paths, cfg.name, requiresTarget) : workspaceDir || toolsRootDir;

	const timeoutMs = Math.max(1, cfg.mcp?.timeout ?? DEFAULT_MCP_TIMEOUT_SEC) * 1000;
	const startupTimeoutMs = Math.max(1, cfg.mcp?.startupTimeoutSec ?? DEFAULT_STARTUP_TIMEOUT_SEC) * 1000;

	return {
		argv,
		env,
		cwd,
		timeoutMs,
		startupTimeoutMs,
		toolDir,
		resolvedCommand,
		commandPreview: resolvedCommand,
		command,
		args,
		requiresTarget,
	};
}

/** Builds the argv passed to MachineProcesses.start, honoring a desired cwd different from env.cwd. */
export function buildSpawnArgv(argv: readonly string[], desiredCwd: string, envCwd: string): string[] {
	if (!desiredCwd || desiredCwd === envCwd) {
		return [...argv];
	}
	const commandLine = argv.map(shellQuote).join(" ");
	return ["sh", "-c", `cd ${shellQuote(desiredCwd)} && exec ${commandLine}`];
}

export function formatStartOutcomeText(
	name: string,
	status: CyberToolStatus,
	toolNames: string[],
	lastError?: string,
): string {
	if (status === "running") {
		const listed = toolNames.length > 0 ? toolNames.join("、") : "（无）";
		return `已启动并连接 ${name}，可用工具 ${toolNames.length} 个: ${listed}`;
	}
	const reason = lastError ?? "MCP 没有在时限内连上";
	return `${name} 启动失败。${reason}`;
}

export function formatToolsStatusText(items: CyberToolStatusInfo[]): string {
	if (items.length === 0) {
		return "未配置任何工具。";
	}
	return items
		.map((item) => {
			const err = item.lastError ? ` (error: ${item.lastError})` : "";
			return `- ${item.name}: status=${item.status}, mcp=${item.mcpRegistered ? "injected" : "none"}, cmd="${item.startCommand}" — ${item.description}${err}`;
		})
		.join("\n");
}
