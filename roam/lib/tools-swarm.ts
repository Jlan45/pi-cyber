// Main-session LLM coordinator tools: thin wrappers over the SAME Server-side dual-graph swarm engine
// as the GUI (CyberEngineRpc). Never spawns subagents or conversations directly here.

import type { Context, Ctx, JsonValue, SessionId } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { Type } from "typebox";
import type { CyberStateData } from "../contract.ts";
import { CyberEngineRpc } from "./graph/contracts.ts";
import { stateToScope } from "./scope-io.ts";
import { cyberDirectTool } from "./tool-kit.ts";

function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

async function rpcCall<T>(
	sessionId: string,
	methodName: string,
	args: Record<string, unknown>,
	context: Context,
): Promise<T> {
	return chord(async (c: Ctx) => {
		const effectiveSession = sessionId || (c.principal?.kind === "worker" ? String(c.principal.session) : "");
		const rpc = await c.get(CyberEngineRpc, { session: effectiveSession as SessionId });
		const fn = (rpc as unknown as Record<string, (a: unknown, ctx: Ctx) => Promise<unknown>>)[methodName];
		if (!fn) throw new Error(`CyberEngineRpc method missing: ${methodName}`);
		return (await fn(stripUndefined(args), c)) as T;
	}, context);
}

function textOut(value: unknown, summary?: string) {
	const text = summary ? `${summary}\n\n${JSON.stringify(value, null, 2)}` : JSON.stringify(value, null, 2);
	return { text, details: JSON.parse(JSON.stringify(value)) as JsonValue };
}

async function resolveRunId(sessionId: string, runId: string | undefined, context: Context): Promise<string> {
	if (runId?.trim()) return runId.trim();
	const status = await rpcCall<{ runId?: string } | Array<{ runId: string; status: string }> | { runs?: never }>(
		sessionId,
		"status",
		{},
		context,
	);
	const list = Array.isArray(status) ? status : [];
	const active = list.find((r) => r.status === "running") ?? list[0];
	if (!active) throw new Error("当前没有正在运行或最近创建的蜂群任务，请先调用 swarm_start 启动。");
	return active.runId;
}

/** Replaces the legacy dual-path swarm tools with thin wrappers over the Server graph engine. */
export function makeSwarmCoordinatorTools(
	sessionId: string,
	extra?: { thingId?: string; currentState?: () => CyberStateData | null },
) {
	const scopeFields = () => {
		const st = extra?.currentState?.();
		return st
			? {
					scope: stateToScope(st),
					workspaceDir: st.workspaceDir,
					...(extra?.thingId ? { thing: extra.thingId } : {}),
				}
			: extra?.thingId
				? { thing: extra.thingId }
				: {};
	};
	return [
		cyberDirectTool({
			name: "swarm_start",
			description:
				"启动服务端双图多 Agent 蜂群任务（1 个 Planner + N 个 Worker 槽循环，原子认领意图，双图血缘 + 全量 trace 落库，与 GUI 完全同源）。默认穷尽路径模式：目标证实后继续遍历到 frontier 抽干。",
			parameters: Type.Object({
				goal: Type.String({ description: "总目标（探索/测试/逆向目标描述）" }),
				mode: Type.Optional(Type.Union([Type.Literal("pentest"), Type.Literal("reverse")])),
				stop_mode: Type.Optional(
					Type.Union([Type.Literal("exhaust_frontier"), Type.Literal("goal_met")], {
						description: "exhaust_frontier 遍历到路径清空（默认）/ goal_met 目标达成就停",
					}),
				),
				max_workers: Type.Optional(Type.Number({ minimum: 1, maximum: 16 })),
				max_turns_per_intent: Type.Optional(Type.Number({ minimum: 0, maximum: 500 })),
				intent_timeout_seconds: Type.Optional(Type.Number({ minimum: 15, maximum: 3600 })),
				seed_intents: Type.Optional(Type.Array(Type.String({ description: "初始探索方向（每条一句话）" }))),
			}),
			run: async (args, _api, context) => {
				const res = (await rpcCall<{ runId: string }>(
					sessionId,
					"startRun",
					{
						input: stripUndefined({
							goal: args.goal,
							mode: args.mode,
							stopMode: args.stop_mode,
							maxWorkers: args.max_workers === undefined ? undefined : Math.round(args.max_workers),
							maxTurns:
								args.max_turns_per_intent === undefined ? undefined : Math.round(args.max_turns_per_intent),
							intentTimeoutSeconds:
								args.intent_timeout_seconds === undefined ? undefined : Math.round(args.intent_timeout_seconds),
							seedIntents: args.seed_intents?.map((s) => ({ summary: s })),
							...scopeFields(),
						}),
					},
					context,
				)) as { runId: string };
				return textOut(res, `已启动蜂群引擎任务 runId=${res.runId}（Server 侧持久队列与双图）。`);
			},
		}),
		cyberDirectTool({
			name: "swarm_status",
			description: "查看蜂群任务实时状态、各状态意图计数、覆盖度与 frontier 队列（来自 Server 持久双图）。",
			parameters: Type.Object({ run_id: Type.Optional(Type.String()) }),
			run: async (args, _api, context) => {
				const res = await rpcCall(sessionId, "status", { runId: args.run_id }, context);
				return textOut(res);
			},
		}),
		cyberDirectTool({
			name: "swarm_add_intent",
			description:
				"向指定蜂群任务的 frontier 人工直投一条探索方向（立即由空闲 Worker 认领；已完成抽干的任务会被拉回运行）。",
			parameters: Type.Object({
				run_id: Type.Optional(Type.String()),
				summary: Type.String({ description: "一条具体探索/验证方向" }),
				priority: Type.Optional(Type.Number({ minimum: 0, maximum: 10 })),
				asset_ids: Type.Optional(Type.Array(Type.String())),
			}),
			run: async (args, _api, context) => {
				const runId = await resolveRunId(sessionId, args.run_id, context);
				const res = await rpcCall(
					sessionId,
					"addIntent",
					{
						runId,
						summary: args.summary,
						priority: args.priority === undefined ? undefined : Math.round(args.priority),
						assetIds: args.asset_ids,
					},
					context,
				);
				return textOut(res, `已向 run ${runId} 投递意图。`);
			},
		}),
		cyberDirectTool({
			name: "swarm_dispatch",
			description:
				"兼容入口（统一走服务端双图引擎，不再直接 spawn 子代理）：给已有/新建蜂群任务投递一批探索方向到 frontier 队列。新建任务优先用 swarm_start。",
			parameters: Type.Object({
				goal: Type.Optional(Type.String({ description: "新任务总目标（未指定 run_id 且无活跃任务时用）" })),
				run_id: Type.Optional(Type.String()),
				tasks: Type.Optional(
					Type.Array(
						Type.Object({
							title: Type.Optional(Type.String()),
							summary: Type.Optional(Type.String()),
							prompt: Type.Optional(Type.String()),
							role: Type.Optional(Type.String()),
						}),
					),
				),
				summary: Type.Optional(Type.String()),
			}),
			run: async (args, _api, context) => {
				const directions = (args.tasks ?? [])
					.map((t) => (t.summary || t.prompt || t.title || "").trim())
					.filter(Boolean);
				if (args.summary?.trim()) directions.push(args.summary.trim());
				const explicitRunId = args.run_id?.trim();
				if (explicitRunId && directions.length > 0) {
					const results = [];
					for (const d of directions) {
						results.push(await rpcCall(sessionId, "addIntent", { runId: explicitRunId, summary: d }, context));
					}
					return textOut(results, `已将 ${directions.length} 个方向投递到统一引擎任务 ${explicitRunId}。`);
				}
				if (!explicitRunId && args.goal?.trim()) {
					const started = (await rpcCall<{ runId: string }>(
						sessionId,
						"startRun",
						{
							input: {
								goal: args.goal,
								seedIntents: directions.map((s) => ({ summary: s })),
							},
						},
						context,
					)) as { runId: string };
					return textOut(started, `已启动统一引擎蜂群 runId=${started.runId} 并投递初始方向。`);
				}
				// Neither explicit run_id nor new goal: only attach to a currently running run, never a stale done one.
				const list = await rpcCall<Array<{ runId: string; status: string }>>(sessionId, "status", {}, context);
				const active = Array.isArray(list) ? list.find((r) => r.status === "running") : undefined;
				if (!active || directions.length === 0) {
					throw new Error("swarm_dispatch 需要 goal（新建任务）或指定正在运行的 run_id + 方向列表。");
				}
				const results = [];
				for (const d of directions) {
					results.push(await rpcCall(sessionId, "addIntent", { runId: active.runId, summary: d }, context));
				}
				return textOut(results, `已将 ${directions.length} 个方向投递到正在运行的引擎任务 ${active.runId}。`);
			},
		}),
		cyberDirectTool({
			name: "swarm_directive",
			description:
				"给蜂群注入人工/Coordinator 提示：默认作为 hint 节点唤醒 Planner 评估新方向；若同时给 intent_id 与 run_id 则对该运行中意图实时 steer 纠偏。",
			parameters: Type.Object({
				message: Type.String(),
				run_id: Type.Optional(Type.String()),
				intent_id: Type.Optional(Type.String()),
			}),
			run: async (args, _api, context) => {
				const runId = await resolveRunId(sessionId, args.run_id, context);
				if (args.intent_id?.trim()) {
					const res = await rpcCall(
						sessionId,
						"intentControl",
						{ runId, intentId: args.intent_id, action: "steer", message: args.message },
						context,
					);
					return textOut(res, "已发送单意图纠偏 steer。");
				}
				const res = await rpcCall(sessionId, "addHint", { runId, text: args.message }, context);
				return textOut(res, "已写入 hint 节点并唤醒 Planner。");
			},
		}),
		cyberDirectTool({
			name: "swarm_control",
			description:
				"暂停 / 继续 / 排空停止（未派排队方向归档为已停止可重跑、在跑跑完后收尾）/ 立即终止 蜂群任务（不给 intent_id 时作用于整个 run）。",
			parameters: Type.Object({
				run_id: Type.Optional(Type.String()),
				action: Type.Union([
					Type.Literal("pause"),
					Type.Literal("resume"),
					Type.Literal("drain"),
					Type.Literal("stop"),
				]),
				intent_id: Type.Optional(Type.String()),
			}),
			run: async (args, _api, context) => {
				const runId = await resolveRunId(sessionId, args.run_id, context);
				if (args.intent_id) {
					const mapped = args.action === "drain" ? "pause" : args.action;
					const res = await rpcCall(
						sessionId,
						"intentControl",
						{ runId, intentId: args.intent_id, action: mapped },
						context,
					);
					return textOut(res, "已执行单意图控制。");
				}
				const res = await rpcCall(sessionId, "runControl", { runId, action: args.action }, context);
				return textOut(res, `已执行 ${args.action}。`);
			},
		}),
		cyberDirectTool({
			name: "swarm_cancel",
			description: "终止蜂群任务或指定意图（兼容别名，等价于 swarm_control action=stop，统一落服务端终态记录）。",
			parameters: Type.Object({
				run_id: Type.Optional(Type.String()),
				intent_id: Type.Optional(Type.String()),
			}),
			run: async (args, _api, context) => {
				const runId = await resolveRunId(sessionId, args.run_id, context);
				const res = args.intent_id
					? await rpcCall(sessionId, "intentControl", { runId, intentId: args.intent_id, action: "stop" }, context)
					: await rpcCall(sessionId, "runControl", { runId, action: "stop" }, context);
				return textOut(res, "已执行停止。");
			},
		}),
	];
}
