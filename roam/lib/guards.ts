// Pi Roam Durable ToolTask hooks implementing pi-cyber's scope, noise and worker guardrails and untrusted output wrapping.

import { posix } from "node:path";
import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, HookApi, ToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import {
	hook,
	RequestSettled,
	raiseAsAgents,
	ToolTask,
	withRequestInvocation,
} from "@earendil-works/pi-roam/v1/worker";
import type { CyberStateData } from "../contract.ts";
import { CyberBashApproval } from "../contract.ts";
import {
	DEFAULT_SPILL_THRESHOLD_BYTES,
	detectNoisyCommandInQuietMode,
	wrapUntrustedDataEnvelope,
} from "./core/pentest-guard.ts";
import { evaluatePentestWorkerBashGuard, evaluateReverseWorkerBashGuard } from "./core/role-core.ts";
import { type CyberScope, checkCommandScope } from "./core/scope-core.ts";
import { readTextEnv, writeTextEnv } from "./env-fs.ts";
import { parseGraphRoleMarker } from "./graph/rules.ts";
import { isMutatingMcpToolName } from "./mcp-rules.ts";
import { scopePathOf, stateToScope } from "./scope-io.ts";
import { createRawTextCache, mergeScopeOverride } from "./scope-live.ts";
import type { SwarmRoamRuntime } from "./swarm-runtime.ts";

const GATE_MEMO = "pi-cyber:bash-gate-ask";
const GRAPH_MANAGED_MEMO = "pi-cyber:graph-managed-conv";

/**
 * Tools whose output comes from the workspace/targets or the network and is therefore wrapped in a data envelope:
 * everything the model reads from disk, every archive of remote files, and every MCP tool (reverse MCP servers read
 * the untrusted target binary; other MCP servers may reach the network).
 */
const ENVELOPE_PLAIN_TOOLS: ReadonlySet<string> = new Set(["bash", "read", "grep", "ls", "pentest_fetch"]);

/** Whether a tool's textual output is wrapped in the `[[PI_CYBER_DATA ...]]` envelope. */
export function isEnvelopeWrappedTool(toolName: string): boolean {
	return ENVELOPE_PLAIN_TOOLS.has(toolName) || toolName.startsWith("mcp__");
}

/** Zero-width and BOM characters that could split a marker stem so a plain `includes` misses it. */
const ZERO_WIDTH_CHARS = /[\u200B-\u200D\uFEFF]/g;

/**
 * Hardened marker neutralization applied before `wrapUntrustedDataEnvelope`: case-insensitive and ignoring
 * zero-width characters, so `[[end_pi_cyber_data]]` or `END_\u200BPI_CYBER_DATA` cannot forge an envelope boundary.
 * The canonical `neutralizeDataMarkers` (src/shared/pentest-guard.ts) stays as is; this pass runs first.
 */
export function neutralizeDataMarkersHardened(text: string): string {
	return text.replace(ZERO_WIDTH_CHARS, "").replace(/PI_CYBER_DATA/gi, "pi-cyber-data-marker-removed");
}

export interface EnvelopeWrapDeps {
	workspaceDir?: string;
	resolveEnv: (conversationId: string, context: Context) => Promise<ExecutionEnv | undefined>;
}

function argsRecord(args: JsonValue | Record<string, unknown> | undefined): Record<string, unknown> {
	return args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

/** Whether a `read` call targets the agent's own notes folder (`<workspace>/notes/`), which stays unwrapped. */
export function isOwnNotesRead(args: Record<string, unknown>, workspaceDir: string | undefined): boolean {
	if (!workspaceDir) return false;
	const raw = args.path;
	if (typeof raw !== "string" || !raw.trim()) return false;
	const abs = posix.isAbsolute(raw) ? posix.normalize(raw) : posix.resolve(workspaceDir, raw);
	const notesDir = posix.join(posix.resolve(workspaceDir), "notes");
	return abs === notesDir || abs.startsWith(`${notesDir}/`);
}

/** Joins the text parts of a tool result; non-text parts are kept as they are by the wrapper. */
function textPartsOf(result: ToolExecutionResult): { text: string; nonText: ToolExecutionResult["output"] } {
	const content = Array.isArray(result.output) ? result.output : [];
	const texts = content.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []));
	const nonText = content.filter((part) => part?.type !== "text");
	return { text: texts.join("\n"), nonText };
}

/**
 * Wraps a tool result's text output in a fresh untrusted-data envelope (spilling oversized output to
 * `evidence/raw/` first). Returns `result` untouched for tools that are not wrapped, error results, or empty text.
 */
export async function wrapToolResultOutput(
	call: { name: string; arguments?: JsonValue | Record<string, unknown> },
	result: ToolExecutionResult,
	deps: EnvelopeWrapDeps,
	conversationId: string,
	context: Context,
): Promise<ToolExecutionResult> {
	if (!isEnvelopeWrappedTool(call.name) || result.isError === true) return result;
	if (call.name === "read" && isOwnNotesRead(argsRecord(call.arguments), deps.workspaceDir)) return result;
	const { text: joined, nonText } = textPartsOf(result);
	if (!joined) return result;

	let body = neutralizeDataMarkersHardened(joined);
	if (Buffer.byteLength(body, "utf8") > DEFAULT_SPILL_THRESHOLD_BYTES) {
		try {
			const env = await deps.resolveEnv(conversationId, context);
			if (env && deps.workspaceDir) {
				const toolTag = call.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "tool";
				const fileName = `${toolTag}-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 7)}.log`;
				const absPath = posix.join(deps.workspaceDir, "evidence", "raw", fileName);
				await writeTextEnv(env, absPath, joined, context);
				const previewChars = 6_000;
				body = `${body.slice(0, previewChars)}\n... [输出过长已截断预览，共 ${Buffer.byteLength(body, "utf8")} 字节] ...`;
				body += `\n\n[完整原始输出已归档到 evidence/raw: ${posix.relative(deps.workspaceDir, absPath)}（可用 read 查看）]`;
			}
		} catch {
			// Spill is best-effort; envelope still protects the output.
		}
	}
	const { wrapped } = wrapUntrustedDataEnvelope(call.name, body);
	return { ...result, output: [{ type: "text", text: wrapped }, ...(nonText ?? [])] };
}

type GraphManagedMemo = { instructions: string; managed: boolean };

async function isGraphManagedConversation(api: HookApi, context: Context): Promise<boolean> {
	try {
		const agent = await api.agent(context);
		const instructions = agent.instructions ?? "";
		const cached = (await api.memo(GRAPH_MANAGED_MEMO, context)) as GraphManagedMemo | undefined;
		if (cached && cached.instructions === instructions) return cached.managed;
		const managed = parseGraphRoleMarker(instructions) !== null;
		await api.memo(GRAPH_MANAGED_MEMO, { instructions, managed } satisfies GraphManagedMemo, context);
		return managed;
	} catch {
		return false;
	}
}

interface GateAsked {
	request: string;
	signature: string;
}

function isAllowedResult(settled: unknown): boolean | undefined {
	if (!settled || typeof settled !== "object") return undefined;
	const s = settled as { kind?: string; value?: { status?: string; result?: unknown } };
	if (s.kind !== "value" || !s.value) return undefined;
	const r = s.value.result;
	const allow = r !== null && typeof r === "object" && (r as { allow?: unknown }).allow === true;
	return s.value.status === "resolved" && allow;
}

export interface GuardDeps {
	runtime: SwarmRoamRuntime;
	currentState: () => CyberStateData | null;
	resolveEnv: (conversationId: string, context: Context) => Promise<ExecutionEnv | undefined>;
}

export function makeCyberHooks(deps: GuardDeps) {
	const readCachedScopeText = createRawTextCache(1500);
	// Conversations whose main-session bash result should carry the "enforcement unset, defaulting to off" note, and
	// those that already had it: the note is said once per session, in the first bash reply that is not blocked.
	const enforcementNotePending = new Set<string>();
	const enforcementNoteSaid = new Set<string>();
	const liveScopeOf = async (
		convId: string,
		base: CyberScope,
		workspaceDir: string,
		context: Context,
	): Promise<CyberScope> => {
		if (!workspaceDir || !deps.resolveEnv) return base;
		const text = await readCachedScopeText(workspaceDir, async () => {
			const env = await deps.resolveEnv?.(convId, context);
			return env ? readTextEnv(env, scopePathOf(workspaceDir), context) : null;
		});
		return mergeScopeOverride(base, text);
	};
	const before = hook(ToolTask, {
		beforeTool: async (
			call: { name: string; id: string; arguments: JsonValue | Record<string, unknown> },
			api: HookApi,
			context: Context,
		) => {
			// Graph-engine planner/worker conversations have their own role allowlists and bash guards.
			if (await isGraphManagedConversation(api, context)) return undefined;
			const state = deps.currentState();
			const convId = String(api.conversationId);
			const worker = deps.runtime.workerOf(convId);
			const args = (call.arguments ?? {}) as Record<string, unknown>;

			if (
				worker &&
				(call.name === "swarm_dispatch" ||
					call.name === "swarm_cancel" ||
					call.name === "swarm_directive" ||
					call.name === "cyber_off")
			) {
				return {
					block: "蜂群 worker 不能派发/取消/指挥同级 Swarm 任务，也不能退出会话 Cyber 模式；仅 Coordinator 主会话可执行。",
				};
			}

			// Worker MCP read-only boundary applies regardless of main mode state after dispatch.
			if (worker && call.name.startsWith("mcp__")) {
				const access = isMutatingMcpToolName(call.name);
				if (!access.allowed) return { block: access.reason ?? "该 MCP 工具对蜂群 worker 只读受限" };
			}

			if (call.name !== "bash") return undefined;
			const command = typeof args.command === "string" ? args.command : "";
			if (!command.trim()) return undefined;

			// 1) Swarm worker hard guardrails (subScope, quiet, targets/ protection, no dynamic instrumentation).
			if (worker) {
				const baseScopeRaw: CyberScope = state
					? stateToScope(state)
					: {
							engagement: "",
							authorization: "explicit",
							in_scope: [],
							out_of_scope: [],
							notes: "",
							noise_profile: "balanced",
							enforcement: "off",
						};
				const baseScope = await liveScopeOf(convId, baseScopeRaw, state?.workspaceDir || "", context);
				const guard =
					worker.mode === "pentest"
						? evaluatePentestWorkerBashGuard({
								command,
								scope: baseScope,
								...(worker.subScope ? { subScope: worker.subScope } : {}),
							})
						: evaluateReverseWorkerBashGuard({ command, workspaceDir: state?.workspaceDir || "" });
				if (!guard.allowed) return { block: guard.reason ?? "Swarm worker 护栏拦截" };
				return undefined;
			}

			// 2) Main-session pentest scope & noise guardrails.
			if (!state || state.mode !== "pentest" || !state.workspaceDir) return undefined;
			const scope = await liveScopeOf(convId, stateToScope(state), state.workspaceDir, context);
			// The main session reads the stored scope's enforcement and, when it is absent, defaults to "off" (no scope
			// interception) and says so once per session in the tool reply. The worker default ("confirm") lives in
			// role-core.ts (evaluatePentestWorkerBashGuard); this hook does not change it.
			const storedEnforcement = scope.enforcement;
			const enforcement = storedEnforcement ?? "off";
			if (storedEnforcement === undefined && !enforcementNoteSaid.has(convId)) enforcementNotePending.add(convId);
			let reason = "";
			let kind: "scope" | "noise" = "scope";
			let offending: string[] = [];

			if (enforcement !== "off" && enforcement !== "prompt-only" && scope.in_scope.length > 0) {
				// Out-of-scope hosts first, then a command whose targets cannot be verified (variables, files,
				// interpreters): under block both are denied, under confirm both ask the person.
				const decision = checkCommandScope(scope, command);
				if (!decision.ok) {
					if (decision.unverifiable) {
						if (enforcement === "block") {
							return {
								block: `Scope 强护栏拦截无法核验目标的命令: ${decision.reason}。请把目标显式写在命令里，或先通过 pentest_set_scope 调整授权范围。`,
							};
						}
						reason = `目标无法核验: ${decision.reason}`;
					} else {
						offending = decision.offending;
						if (enforcement === "block") {
							return {
								block: `Scope 强护栏拦截越界目标: ${offending.join(", ")}。请先核对 scope.json 或通过 pentest_set_scope 调整授权范围。`,
							};
						}
						reason = `目标不在 scope.json 授权范围内（或命中 out_of_scope）: ${offending.join(", ")}`;
					}
				}
			}

			if (!reason && scope.noise_profile === "quiet") {
				const noisy = detectNoisyCommandInQuietMode(command);
				if (noisy.risky) {
					kind = "noise";
					reason = `Quiet 模式高噪音命令确认: ${noisy.reason}`;
				}
			}
			if (!reason) return undefined;

			const signature = `${kind}::${command}`;
			const asked = (await api.memo(GATE_MEMO, context)) as GateAsked | undefined;
			if (asked && asked.signature !== signature) {
				return { block: "命令或护栏触发原因在人工审批期间已发生变化，本次批准不作数。" };
			}
			if (asked) {
				const settled = await api.readSignal(RequestSettled, asked.request, context);
				const allowed = isAllowedResult(settled);
				if (allowed === true) return undefined;
				if (allowed === false) return { block: "人工审批已拒绝该命令执行（或审批已关闭）。" };
			}

			const approvalArgs = {
				input: {
					command: command.slice(0, 20_000),
					reason: reason.slice(0, 2_000),
					kind,
					targets: offending.slice(0, 100),
					workspaceDir: state.workspaceDir,
				},
				why: reason.slice(0, 500),
			};
			const invocation = withRequestInvocation(
				{ conversationId: api.conversationId, callId: call.id, taskId: api.taskId },
				context,
			);
			const receipt = asked
				? { request: asked.request }
				: await raiseAsAgents(CyberBashApproval, approvalArgs, invocation);
			if (!asked) await api.memo(GATE_MEMO, { request: receipt.request, signature } satisfies GateAsked, context);
			return { sleep: { signals: [RequestSettled.key(receipt.request as never)] } };
		},
	});

	const after = hook(ToolTask, {
		afterTool: async (
			call: { name: string; arguments: JsonValue | Record<string, unknown> },
			result: ToolExecutionResult,
			api: HookApi,
			context: Context,
		) => {
			if (!isEnvelopeWrappedTool(call.name) || result.isError === true) return result;
			if (await isGraphManagedConversation(api, context)) return result;
			const state = deps.currentState();
			const convId = String(api.conversationId);
			const worker = deps.runtime.workerOf(convId);
			// Graph workers have their own hook (guard-hooks.ts); here the main session and swarm workers are wrapped
			// whenever a Cyber mode is active: pentest and reverse both read untrusted targets, evidence and network output.
			const active = (state !== null && state.mode !== "off") || worker !== undefined;
			if (!active) return result;
			const wrappedResult = await wrapToolResultOutput(
				call,
				result,
				{ workspaceDir: state?.workspaceDir || undefined, resolveEnv: deps.resolveEnv },
				convId,
				context,
			);
			if (wrappedResult === result) {
				if (enforcementNotePending.delete(convId)) enforcementNoteSaid.add(convId);
				return result;
			}
			const output = Array.isArray(wrappedResult.output) ? wrappedResult.output : [];
			if (enforcementNotePending.delete(convId)) {
				enforcementNoteSaid.add(convId);
				const note = `\n\n[护栏提示] scope.json 未设置 enforcement，主会话本次按默认 off 处理（不做 scope/噪音拦截）；蜂群 worker 的默认为 confirm（见 role-core.ts）。建议用 pentest_set_scope 显式设置 enforcement 以统一主会话与 worker 行为。`;
				return {
					...wrappedResult,
					output: output.map((p, i) =>
						i === 0 && p?.type === "text" ? { type: "text" as const, text: `${p.text}${note}` } : p,
					),
				};
			}
			return wrappedResult;
		},
	});

	return [before, after];
}
