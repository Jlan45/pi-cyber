// Pure MCP gateway helpers: per-server fair FIFO concurrency gate and worker read-only whitelist.
// No Node or host imports so worker guard hooks, mcp-pool and pure Node tests can all share it.

import { isMutatingMcpToolName } from "../mcp-rules.ts";

interface GateQueueEntry {
	limit: number;
	start: () => void;
}

interface GateServerState {
	active: number;
	queue: GateQueueEntry[];
}

function positiveIntOr(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Per-server fair FIFO semaphore (default concurrency 1 protects shared IDA/Ghidra databases). */
export class McpConcurrencyGate {
	readonly defaultLimit: number;
	private readonly states = new Map<string, GateServerState>();

	constructor(defaultLimit = 1) {
		this.defaultLimit = positiveIntOr(defaultLimit, 1);
	}

	withPermit<T>(server: string, fn: () => Promise<T>, limit?: number): Promise<T> {
		const max = positiveIntOr(limit, this.defaultLimit);
		let state = this.states.get(server);
		if (!state) {
			state = { active: 0, queue: [] };
			this.states.set(server, state);
		}
		const st = state;
		return new Promise<T>((resolve, reject) => {
			const entry: GateQueueEntry = {
				limit: max,
				start: () => {
					st.active += 1;
					Promise.resolve()
						.then(fn)
						.then(
							(value) => resolve(value),
							(err) => reject(err),
						)
						.finally(() => {
							st.active -= 1;
							if (st.active === 0 && st.queue.length === 0) {
								this.states.delete(server);
							} else {
								this.pump(server, st);
							}
						});
				},
			};
			st.queue.push(entry);
			this.pump(server, st);
		});
	}

	runningCount(server: string): number {
		return this.states.get(server)?.active ?? 0;
	}

	pendingCount(server: string): number {
		return this.states.get(server)?.queue.length ?? 0;
	}

	private pump(server: string, st: GateServerState): void {
		while (st.queue.length > 0 && st.active < st.queue[0]!.limit) {
			const next = st.queue.shift()!;
			next.start();
		}
		if (st.active === 0 && st.queue.length === 0) this.states.delete(server);
	}
}

/** Shared process-wide MCP call gate used by the real MCP pool. */
export const defaultMcpGate = new McpConcurrencyGate(1);

/** IDA/Ghidra share single IDB/database state (limit 1); other reverse servers get 2. */
export function mcpServerConcurrencyLimit(server: string): number {
	const s = server.toLowerCase();
	return s.includes("ida") || s.includes("ghidra") ? 1 : 2;
}

const READ_ONLY_PREFIXES: readonly string[] = [
	"get_",
	"list_",
	"read_",
	"search",
	"find_",
	"lookup",
	"decompile",
	"disassemble",
	"xrefs",
	"xref_",
	"strings",
	"imports",
	"list_exports",
	"list_functions",
	"list_strings",
	"list_imports",
	"metadata",
	"info_",
	"status_",
	"describe_",
	"summary",
	"query_",
	"calc_",
	"cfg",
	"basic_blocks",
	"pseudocode",
	"convert_",
	"check_",
	"smali",
	"manifest",
	"class_source",
];

const READ_ONLY_EXACT: ReadonlySet<string> = new Set([
	"ping",
	"help",
	"version",
	"status",
	"overview",
	"summary",
	"health",
	"check",
	"read_memory",
	"get_bytes",
]);

/** Strict worker MCP gate: explicit read-only whitelist minus mutating blacklist (default deny). */
export function isWorkerMcpReadAllowed(fullToolName: string): {
	allowed: boolean;
	reason?: string;
	server?: string;
	method?: string;
} {
	if (!fullToolName.startsWith("mcp__")) return { allowed: false, reason: "非 MCP 工具" };
	const rest = fullToolName.slice(5);
	const sep = rest.indexOf("__");
	if (sep <= 0 || sep + 2 >= rest.length) {
		return { allowed: false, reason: "无效的 MCP 工具名称" };
	}
	const server = rest.slice(0, sep);
	const method = rest.slice(sep + 2);
	const mutating = isMutatingMcpToolName(fullToolName);
	if (!mutating.allowed) {
		return {
			allowed: false,
			reason: mutating.reason ?? `禁止调用修改型 MCP 方法 "${server}.${method}"`,
			server,
			method,
		};
	}
	const lower = method.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
	const whitelisted = READ_ONLY_EXACT.has(lower) || READ_ONLY_PREFIXES.some((p) => lower.startsWith(p));
	if (!whitelisted) {
		return {
			allowed: false,
			reason: `方法 "${server}.${method}" 不在 Worker 只读白名单内，默认拒绝修改/副作用类操作`,
			server,
			method,
		};
	}
	return { allowed: true, server, method };
}
