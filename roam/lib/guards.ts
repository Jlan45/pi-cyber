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
import { type CyberScope, checkScope, extractHostsFromCommand, isAllowedAlways } from "./core/scope-core.ts";
import { readTextEnv, writeTextEnv } from "./env-fs.ts";
import { parseGraphRoleMarker } from "./graph/rules.ts";
import { isMutatingMcpToolName } from "./mcp-rules.ts";
import { scopePathOf, stateToScope } from "./scope-io.ts";
import { createRawTextCache, mergeScopeOverride } from "./scope-live.ts";
import type { SwarmRoamRuntime } from "./swarm-runtime.ts";

const GATE_MEMO = "pi-cyber:bash-gate-ask";
const GRAPH_MANAGED_MEMO = "pi-cyber:graph-managed-conv";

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
			const enforcement = scope.enforcement ?? "off";
			let reason = "";
			let kind: "scope" | "noise" = "scope";
			let offending: string[] = [];

			if (enforcement !== "off" && enforcement !== "prompt-only" && scope.in_scope.length > 0) {
				const hosts = extractHostsFromCommand(command);
				offending = hosts.filter((h) => !isAllowedAlways(scope, h) && !checkScope(scope, h).ok);
				if (offending.length > 0) {
					if (enforcement === "block") {
						return {
							block: `Scope 强护栏拦截越界目标: ${offending.join(", ")}。请先核对 scope.json 或通过 pentest_set_scope 调整授权范围。`,
						};
					}
					reason = `目标不在 scope.json 授权范围内（或命中 out_of_scope）: ${offending.join(", ")}`;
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
			if (call.name !== "bash" || result.isError === true) return result;
			if (await isGraphManagedConversation(api, context)) return result;
			const state = deps.currentState();
			const worker = deps.runtime.workerOf(String(api.conversationId));
			const inPentest = state?.mode === "pentest" || worker?.mode === "pentest";
			if (!inPentest) return result;
			const content = Array.isArray(result.output) ? result.output : [];
			const textParts = content.flatMap((part) => (part.type === "text" ? [part.text] : []));
			const joined = textParts.join("\n");

			let body = joined;
			let spillNote = "";
			if (Buffer.byteLength(joined, "utf8") > DEFAULT_SPILL_THRESHOLD_BYTES) {
				try {
					const env = await deps.resolveEnv(String(api.conversationId), context);
					const wsDir = state?.workspaceDir;
					if (env && wsDir) {
						const fileName = `bash-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 7)}.log`;
						const absPath = posix.join(wsDir, "evidence", "raw", fileName);
						await writeTextEnv(env, absPath, joined, context);
						const previewChars = 6_000;
						body = `${joined.slice(0, previewChars)}\n... [输出过长已截断预览，共 ${Buffer.byteLength(joined, "utf8")} 字节] ...`;
						spillNote = `\n\n[完整原始输出已归档到 evidence/raw: ${posix.relative(wsDir, absPath)}（可用 read 查看）]`;
					}
				} catch {
					// Spill is best-effort; envelope still protects the output.
				}
			}
			const { wrapped } = wrapUntrustedDataEnvelope("bash", body + spillNote);
			const nonText = content.filter((p) => p?.type !== "text");
			return { ...result, output: [{ type: "text", text: wrapped }, ...nonText] };
		},
	});

	return [before, after];
}
