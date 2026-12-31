// Code-mode blackboard tools under the mcp__cyber_board namespace for swarm worker scripts.

import type { Context, Static } from "@earendil-works/pi-roam/v1";
import { defineTool, type HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { Type } from "typebox";
import type { EnvBlackboard } from "./blackboard-env.ts";
import type { SwarmRoamRuntime } from "./swarm-runtime.ts";
import { requireEnv, type ToolApiSurface } from "./tool-kit.ts";

export const BOARD_NAMESPACE = "mcp__cyber_board";

const BOARD_NS_DESC =
	"Cyber Swarm 共享黑板工具（fact 去重与冲突检测、TTL claim 互斥锁、lead 线索、proposal 修改提案、directive 指令与增量游标）。";

function boardTool<P extends object>(
	spec: {
		verb: string;
		description: string;
		parameters: P;
		run: (
			args: Static<P>,
			board: EnvBlackboard,
			meta: { workerId: string; role: string },
		) => Promise<{ text: string; structured?: Record<string, unknown> }>;
	},
	_runtime: SwarmRoamRuntime,
	resolveBoard: (
		api: ToolApiSurface,
		context: Context,
	) => Promise<{ board: EnvBlackboard; meta: { workerId: string; role: string } }>,
): HarnessTool {
	const reg = {
		name: `${BOARD_NAMESPACE}__${spec.verb}`,
		namespace: {
			name: BOARD_NAMESPACE,
			description: BOARD_NS_DESC,
			instructions:
				"Worker 脚本中调用：board_post 发布协作信息、board_claim 抢占资源、board_release 释放、board_query 检索事实/线索/冲突、board_delta 增量读取其他 worker 的新发现。",
		},
		description: spec.description,
		parameters: spec.parameters,
		structuredOutputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, text: { type: "string" } },
			required: ["ok", "text"],
		},
		execute: async (args: Static<P>, api: ToolApiSurface, context: Context) => {
			const { board, meta } = await resolveBoard(api, context);
			const out = await spec.run(args, board, meta);
			return {
				output: [{ type: "text", text: out.text }],
				structuredOutput: { ok: true, text: out.text, ...(out.structured ?? {}) },
			};
		},
	};
	return defineTool(reg as never) as unknown as HarnessTool;
}

export function makeBlackboardHarnessTools(runtime: SwarmRoamRuntime): HarnessTool[] {
	const resolve = async (api: ToolApiSurface, context: Context) => {
		const env = requireEnv(api);
		const worker = runtime.workerOf(String(api.conversationId));
		const wsDir = (worker && runtime.runs.get(worker.runId)?.workspaceDir) || runtime.lastWorkspaceDir || env.cwd;
		const runId = worker?.runId || runtime.lastRunId || wsDir.split("/").pop() || "default";
		runtime.lastWorkspaceDir = wsDir;
		runtime.lastRunId = runId;
		const board = await runtime.board(env, wsDir, runId, context);
		return {
			board,
			meta: worker
				? { workerId: worker.workerId, role: worker.role }
				: { workerId: "coordinator", role: "coordinator" },
		};
	};

	return [
		boardTool(
			{
				verb: "board_post",
				description:
					"向蜂群黑板发布 fact（验证事实，按 key 去重并检测冲突）、lead（交接线索给指定角色）或 proposal（如逆向重命名/注释等修改建议，由 Coordinator 审核）。",
				parameters: Type.Object({
					kind: Type.Union([Type.Literal("fact"), Type.Literal("lead"), Type.Literal("proposal")]),
					topic: Type.String({ description: "主题标签，如 network / web / vuln / triage / crypto / protocol" }),
					summary: Type.Optional(Type.String()),
					key: Type.Optional(
						Type.String({ description: "fact 必填：标准化去重键，如 port:443/https 或 func:0x401000" }),
					),
					data: Type.Optional(Type.Unknown({ description: "可选结构化数据（>2KB 自动转存 raw/）" })),
					confidence: Type.Optional(
						Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
					),
					evidence_ref: Type.Optional(Type.String()),
					priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("normal")])),
					target_role: Type.Optional(Type.String()),
					next_action: Type.Optional(Type.String()),
					action: Type.Optional(Type.String()),
					target: Type.Optional(Type.String()),
					rationale: Type.Optional(Type.String()),
					payload: Type.Optional(Type.Unknown()),
				}),
				run: async (p, board, meta) => {
					if (p.kind === "fact") {
						if (!p.key?.trim() || !p.summary?.trim()) throw new Error("board_post kind=fact 需要 key 和 summary");
						const r = await board.postFact({
							author: meta.workerId,
							role: meta.role,
							topic: p.topic,
							key: p.key,
							summary: p.summary,
							data: p.data,
							confidence: p.confidence,
							evidenceRef: p.evidence_ref,
						});
						return {
							text: r.deduplicated
								? `已确认既有事实 #${r.fact.seq} (confirmations=${r.fact.confirmations})`
								: r.conflict
									? `已写入冲突事实 #${r.fact.seq} (与 #${r.fact.conflictWithSeq} 冲突，Coordinator 将仲裁)`
									: `已发布事实 #${r.fact.seq} (${r.fact.key})`,
						};
					}
					if (p.kind === "lead") {
						if (!p.summary?.trim() || !p.next_action?.trim())
							throw new Error("board_post kind=lead 需要 summary 与 next_action");
						const r = await board.postLead({
							author: meta.workerId,
							role: meta.role,
							topic: p.topic,
							summary: p.summary,
							nextAction: p.next_action,
							...(p.target_role ? { targetRole: p.target_role } : {}),
							...(p.priority ? { priority: p.priority } : {}),
							...(p.evidence_ref ? { evidenceRef: p.evidence_ref } : {}),
						});
						return {
							text: `已发布线索 #${r.lead.seq} [${r.lead.priority}] -> ${r.lead.targetRole ?? "all"}: ${r.lead.summary}`,
						};
					}
					if (!p.action?.trim() || !p.target?.trim() || !p.rationale?.trim())
						throw new Error("board_post kind=proposal 需要 action、target 与 rationale");
					const r = await board.postProposal({
						author: meta.workerId,
						role: meta.role,
						topic: p.topic,
						action: p.action,
						target: p.target,
						rationale: p.rationale,
						payload: p.payload ?? p.data,
					});
					return {
						text: `已提交提案 #${r.proposal.seq} (${r.proposal.action} ${r.proposal.target})，等待 Coordinator 审核`,
					};
				},
			},
			runtime,
			resolve,
		),
		boardTool(
			{
				verb: "board_claim",
				description:
					"高开销探测前抢占带 TTL 的互斥锁（如子网、端口扫描范围、函数地址），避免多个 worker 重复扫描同一目标。",
				parameters: Type.Object({
					resource_key: Type.String({ description: "资源键，如 net:10.0.0.0/24 或 addr:0x401000" }),
					ttl_sec: Type.Optional(Type.Number({ description: "锁定时长秒数（10-600，默认 180）" })),
					note: Type.Optional(Type.String()),
				}),
				run: async (p, board, meta) => {
					const r = await board.claim({
						author: meta.workerId,
						role: meta.role,
						resourceKey: p.resource_key,
						...(p.ttl_sec ? { ttlMs: p.ttl_sec * 1000 } : {}),
						...(p.note ? { note: p.note } : {}),
					});
					return {
						text: r.acquired
							? `${r.renewed ? "续期" : "已获取"}锁 ${p.resource_key}，过期时间 ${r.expiresAt}`
							: `锁 ${p.resource_key} 当前由 ${r.owner} 持有（至 ${r.expiresAt}），请先分析其他目标`,
						structured: { acquired: r.acquired },
					};
				},
			},
			runtime,
			resolve,
		),
		boardTool(
			{
				verb: "board_release",
				description: "释放自己持有的黑板资源锁（任务完成或放弃探测时调用）。",
				parameters: Type.Object({
					resource_key: Type.String(),
					outcome: Type.Optional(Type.String({ description: "完成结果摘要" })),
				}),
				run: async (p, board, meta) => {
					const r = await board.release({
						author: meta.workerId,
						role: meta.role,
						resourceKey: p.resource_key,
						...(p.outcome ? { outcome: p.outcome } : {}),
					});
					return { text: r.released ? `已释放锁 ${p.resource_key}` : `未释放 ${p.resource_key}: ${r.reason}` };
				},
			},
			runtime,
			resolve,
		),
		boardTool(
			{
				verb: "board_query",
				description: "按 topic / key / type / since_seq 检索黑板事件与统计快照（事实、冲突、线索、提案、指令）。",
				parameters: Type.Object({
					types: Type.Optional(
						Type.Array(
							Type.Union([
								Type.Literal("fact"),
								Type.Literal("claim"),
								Type.Literal("release"),
								Type.Literal("lead"),
								Type.Literal("proposal"),
								Type.Literal("directive"),
							]),
						),
					),
					topic: Type.Optional(Type.String()),
					key: Type.Optional(Type.String()),
					since_seq: Type.Optional(Type.Number()),
					limit: Type.Optional(Type.Number()),
				}),
				run: async (p, board) => {
					const r = board.query({
						...(p.types ? { types: p.types } : {}),
						...(p.topic ? { topic: p.topic } : {}),
						...(p.key ? { key: p.key } : {}),
						...(p.since_seq !== undefined ? { sinceSeq: p.since_seq } : {}),
						...(p.limit ? { limit: p.limit } : {}),
					});
					const s = r.snapshot;
					const text = [
						`快照: seq=${board.index.currentSeq} facts=${s.facts.length} conflicts=${s.conflicts.length} leads=${s.leads.length} proposals=${s.proposals.length}`,
						...r.events.map((e) => {
							const r = e as unknown as Record<string, unknown>;
							return `#${e.seq} [${e.type}] ${e.author} topic=${e.topic}: ${r.summary ?? r.message ?? r.action ?? r.resourceKey ?? ""}`;
						}),
					].join("\n");
					return { text };
				},
			},
			runtime,
			resolve,
		),
		boardTool(
			{
				verb: "board_delta",
				description:
					"增量读取自本 worker 上次查看以来其他 worker 发布的高价值事实、冲突、线索和 Coordinator 指令（无新内容返回空增量，0 冗余 token）。",
				parameters: Type.Object({
					topics: Type.Optional(Type.Array(Type.String(), { description: "订阅主题列表，默认全部" })),
				}),
				run: async (p, board, meta) => {
					const r = board.getDeltaForWorker(meta.workerId, meta.role, p.topics ?? ["*"]);
					return { text: r ? r.text : "自上次游标以来暂无新的相关黑板事件。" };
				},
			},
			runtime,
			resolve,
		),
	];
}
