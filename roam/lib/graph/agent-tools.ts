// Dual-graph agent tools shared by graph workers and the planner (17 direct tools, cyber_graph_* prefix).
// Identity comes only from the calling conversation on the server side; never from model-supplied run/node ids.

import type { Context, Ctx, JsonValue, PiRoamPrincipal, Reference, SessionId } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import type { HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { Type } from "typebox";
import { cyberDirectTool } from "../tool-kit.ts";
import { CyberGraphRpc } from "./contracts.ts";
import { encodeGraphProofBlock, evaluateGraphFindingProof, type GraphProofBlock } from "./merge-evidence.ts";
import type { TraceHit } from "./types.ts";

export const GRAPH_TOOL_NAMES = [
	"cyber_graph_overview",
	"cyber_graph_list_findings",
	"cyber_graph_list_assets",
	"cyber_graph_list_untested_assets",
	"cyber_graph_node_detail",
	"cyber_graph_search_traces",
	"cyber_graph_get_trace",
	"cyber_graph_get_worker_output",
	"cyber_graph_insert_assets",
	"cyber_graph_record_fact",
	"cyber_graph_add_finding",
	"cyber_graph_submit_outcome",
	"cyber_graph_add_intent",
	"cyber_graph_prove_goal",
	"cyber_graph_kill_work",
	"cyber_graph_steer_work",
	"cyber_graph_update_todos",
] as const;

type GraphRpcRef = Reference<typeof CyberGraphRpc>;

function omitUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonText(result: unknown): string {
	return JSON.stringify(result ?? { ok: true }, null, 2);
}

function toDetails(result: unknown): JsonValue {
	return (result === undefined ? { ok: true } : result) as JsonValue;
}

export function makeGraphAgentTools(sessionId: string): HarnessTool[] {
	const session = sessionId as SessionId;

	const callRpc = <T>(context: Context, fn: (rpc: GraphRpcRef, c: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
		chord(async (c) => {
			const rpc = await c.get(CyberGraphRpc, { session });
			return fn(rpc, c);
		}, context);

	const strList = (description: string) => Type.Optional(Type.Array(Type.String(), { description }));
	const assetIdsParam = (description: string) =>
		Type.Optional(
			Type.Array(Type.String({ description: '资产 id 字符串（如 "#12" 或 asset id），不是纯数字' }), {
				description,
			}),
		);

	return [
		cyberDirectTool({
			name: "cyber_graph_overview",
			description:
				"查看当前探索图全局态势：目标、节点计数、资产覆盖率、open/running/done/exhausted 意图、最近事实、漏洞、未测资产、Todo 与提示。",
			parameters: Type.Object({}),
			run: async (_args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) => rpc.overview({ conversation }, c));
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_list_findings",
			description: "列出当前探索图已登记的漏洞发现（登记新漏洞前先查重）。",
			parameters: Type.Object({
				limit: Type.Optional(Type.Integer({ description: "返回条数上限", minimum: 1 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.listFindings(omitUndefined({ conversation, limit: args.limit }), c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_list_assets",
			description: "按类型/关键词列出资产图中的规范资产（返回真实资产 id，供 add_intent / record_fact 关联使用）。",
			parameters: Type.Object({
				type: Type.Optional(
					Type.String({
						description:
							"资产类型过滤：root_domain / subdomain / ip / service / app / endpoint / binary / module / function",
					}),
				),
				query: Type.Optional(Type.String({ description: "域名、IP、URL、名称或 id 关键词" })),
				limit: Type.Optional(Type.Integer({ description: "返回条数上限", minimum: 1 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.listAssets(
						omitUndefined({ conversation, type: args.type, query: args.query, limit: args.limit }),
						c,
					),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_list_untested_assets",
			description: "列出授权范围内尚未被确认事实覆盖（未测）的资产，用于寻找下一步探索缺口。",
			parameters: Type.Object({
				limit: Type.Optional(Type.Integer({ description: "返回条数上限", minimum: 1 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.untestedAssets(omitUndefined({ conversation, limit: args.limit }), c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_node_detail",
			description: "查看某个图节点（goal/intent/fact/finding/hint）详情、父子节点、关联资产、结局与近期 trace。",
			parameters: Type.Object({
				id: Type.String({ description: "节点 id" }),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) => rpc.nodeDetail({ conversation, id: args.id }, c));
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_search_traces",
			description:
				"全文搜索其它 worker 的执行过程 trace（自动排除你当前意图自己的步骤），用于查找报错片段、隐藏参数或别人已做过的方向。",
			parameters: Type.Object({
				query: Type.String({ description: "搜索关键词（命令片段、报错、参数名等）" }),
				limit: Type.Optional(Type.Integer({ description: "返回命中条数上限", minimum: 1 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.searchTraces(omitUndefined({ conversation, query: args.query, limit: args.limit }), c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_get_trace",
			description:
				"按意图 id、step_ids 或关键词拉取工具调用 trace 全文（含参数与结果 detail），可分页 limit/offset。",
			parameters: Type.Object({
				intent_id: Type.Optional(Type.String({ description: "意图节点 id（查该 worker 的 trace）" })),
				step_ids: Type.Optional(Type.Array(Type.Integer(), { description: "指定 step seq 列表" })),
				query: Type.Optional(Type.String({ description: "在该范围 trace 内搜索关键词" })),
				limit: Type.Optional(Type.Integer({ description: "返回步数上限", minimum: 1 })),
				offset: Type.Optional(Type.Integer({ description: "偏移量（从 0 开始）", minimum: 0 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.getTrace(
						omitUndefined({
							conversation,
							intentId: args.intent_id,
							stepIds: args.step_ids,
							query: args.query,
							limit: args.limit,
							offset: args.offset,
						}),
						c,
					),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_get_worker_output",
			description: "获取指定意图 worker 的最终产出汇报、结局状态、写入统计与证据路径。",
			parameters: Type.Object({
				intent_id: Type.String({ description: "意图节点 id" }),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.getWorkerOutput({ conversation, intentId: args.intent_id }, c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_insert_assets",
			description:
				"批量写入新发现的资产，系统按规范计算并分配资产 id（不要自编 id）。type 必填，按类型附 domain/url/port/name/bundleId 等字段。",
			parameters: Type.Object({
				assets: Type.Array(
					Type.Object({
						type: Type.String({
							description:
								"必填资产类型：root_domain / subdomain / ip / service / app / endpoint / binary / module / function",
						}),
						domain: Type.Optional(Type.String()),
						ip: Type.Optional(Type.String()),
						url: Type.Optional(Type.String()),
						port: Type.Optional(Type.Integer()),
						method: Type.Optional(Type.String()),
						serviceType: Type.Optional(Type.String()),
						serviceName: Type.Optional(Type.String()),
						bundleId: Type.Optional(Type.String()),
						appName: Type.Optional(Type.String()),
						name: Type.Optional(Type.String()),
						label: Type.Optional(Type.String()),
						binary: Type.Optional(Type.String()),
						address: Type.Optional(Type.String()),
					}),
					{ minItems: 1, description: "待入库资产列表" },
				),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result: unknown = await callRpc(context, (rpc, c) =>
					rpc.insertAssets({ conversation, items: args.assets as unknown[] }, c),
				);
				let prefix = "";
				if (isRecord(result) && Array.isArray(result.ids)) {
					prefix = `分配/关联资产 id：${result.ids.map(String).join(", ")}（新建 ${String(result.created ?? "?")}，更新 ${String(result.updated ?? "?")}）\n`;
				}
				return { text: prefix + jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_record_fact",
			description:
				'写入一条已确认事实（含负结果/排除依据），会自动锚定你当前意图；asset_ids 用字符串资产 id（如 "#12" 或 list_assets 返回的 id）。',
			parameters: Type.Object({
				summary: Type.String({ description: "精炼事实结论（含关键证据数值）" }),
				detail: Type.Optional(Type.String({ description: "详细证据、请求响应要点或排除依据" })),
				asset_ids: assetIdsParam("关联的资产 id 字符串数组"),
				confidence: Type.Optional(Type.Number({ description: "置信度 0-100", minimum: 0, maximum: 100 })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.recordFact(
						omitUndefined({
							conversation,
							summary: args.summary,
							detail: args.detail,
							assetIds: args.asset_ids,
							confidence:
								args.confidence === undefined
									? undefined
									: args.confidence > 0 && args.confidence < 1
										? Math.round(args.confidence * 100)
										: Math.round(args.confidence),
						}),
						c,
					),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_add_finding",
			description:
				"登记一个漏洞发现（必须先拿到实证；先 list_findings 查重）。severity 如 critical/high/medium/low/info。要成为已实证（verified）必须同时提供 evidence_paths、evidence_quotes（逐字请求/响应片段，至少一条逐字出现在本 run 的工具输出 trace 或 evidence/ 文件中）以及 5 轴证伪说明（reachability / preconditions / downstream_controls / scope_check / alternative_explanations，每条至少 20 字且不能只写“无”），否则按候选（candidate）记录并在返回中说明缺项。",
			parameters: Type.Object({
				name: Type.Optional(Type.String({ description: "漏洞名称" })),
				severity: Type.String({ description: "严重级别：critical / high / medium / low / info" }),
				vulnclass: Type.Optional(Type.String({ description: "漏洞类别，如 SQLi / XSS / SSRF / IDOR" })),
				summary: Type.String({ description: "漏洞摘要与影响" }),
				evidence: Type.String({ description: "实证证据（请求响应、命令输出、PoC 结果要点）" }),
				report: Type.Optional(Type.String({ description: "完整报告正文或补充说明" })),
				asset_ids: assetIdsParam("受影响资产 id 字符串数组"),
				evidence_paths: strList("证据文件路径列表（位于工作区 evidence/ 下）"),
				evidence_quotes: Type.Optional(
					Type.Array(
						Type.Object(
							{
								path: Type.String({ description: "引文所在证据文件路径（如 evidence/sqli.txt）" }),
								quote: Type.String({ description: "逐字原文引证（请求/响应片段，至少 20 字符）" }),
							},
							{ description: "一条原文引证" },
						),
						{ description: "逐字引证列表，至少一条须能在 trace 或证据文件中逐字找到" },
					),
				),
				reachability: Type.Optional(
					Type.String({ description: "5 轴证伪①可达性：如何从攻击者位置到达该点（至少 20 字）" }),
				),
				preconditions: Type.Optional(
					Type.String({ description: "5 轴证伪②前置条件：认证/配置/参数等前提，需说明如何满足（至少 20 字）" }),
				),
				downstream_controls: Type.Optional(
					Type.String({
						description: "5 轴证伪③下游控制/WAF：是否存在过滤、转义、WAF 及为何未拦截（至少 20 字）",
					}),
				),
				scope_check: Type.Optional(
					Type.String({ description: "5 轴证伪④范围核验：目标在授权范围内的依据（至少 20 字）" }),
				),
				alternative_explanations: Type.Optional(
					Type.String({ description: "5 轴证伪⑤替代解释：为什么这不是误报/正常行为（至少 20 字）" }),
				),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				// Evidence gate: the store always records a new finding as "confirmed", so the proof verdict is evaluated here and
				// travels inside `report` as a machine-readable block that merge-evidence.ts reads back to decide verified vs candidate.
				const quotes = ((args.evidence_quotes as unknown[] | undefined) ?? []).flatMap((raw) => {
					if (!isRecord(raw)) return [];
					return [{ path: String(raw.path ?? "").trim(), quote: String(raw.quote ?? "") }];
				});
				const hasProofFields =
					quotes.length > 0 ||
					Boolean(
						args.reachability ||
							args.preconditions ||
							args.downstream_controls ||
							args.scope_check ||
							args.alternative_explanations,
					);
				let proof: GraphProofBlock = {
					verified: false,
					issues: [
						"未提供 5 轴证伪与逐字引证（evidence_quotes / reachability / preconditions / downstream_controls / scope_check / alternative_explanations）",
					],
					matchedQuotes: 0,
					totalQuotes: 0,
				};
				if (hasProofFields) {
					// Anchor sources: (a) this run's trace library of recorded tool_result activity, (b) evidence files under the
					// workspace evidence/ dir readable through the session's ExecutionEnv (when the session has one).
					const traceTexts: string[] = [];
					for (const q of quotes) {
						if (!q.quote.trim()) continue;
						let hits: unknown;
						try {
							hits = await callRpc(context, (rpc, c) =>
								rpc.searchTraces({ conversation, query: q.quote.slice(0, 120), limit: 20 }, c),
							);
						} catch {
							// Trace search unavailable: the quote simply does not count as anchored.
							hits = [];
						}
						for (const h of Array.isArray(hits) ? (hits as TraceHit[]) : []) {
							if (h?.kind === "tool_result" && !h.isError) traceTexts.push(`${h.snippet ?? ""}`);
						}
						const p = q.path;
						if (p && api.env && /^evidence\//.test(p.replace(/^\.\//, "")) && !p.includes("..")) {
							const read = await api.env.readTextFile(p, context).catch(() => null);
							const text = read?.ok ? read.value : null;
							if (text !== null) traceTexts.push(text.replace(/\r\n/g, "\n"));
						}
					}
					proof = evaluateGraphFindingProof(
						{
							evidenceQuotes: quotes,
							falsification: {
								reachability: args.reachability,
								preconditions: args.preconditions,
								downstreamControls: args.downstream_controls,
								scopeCheck: args.scope_check,
								alternativeExplanations: args.alternative_explanations,
							},
						},
						{ traceTexts },
					);
				}
				const proofBlock = encodeGraphProofBlock(proof);
				const report = args.report?.trim();
				const reportWithProof = report ? `${report}\n\n${proofBlock}` : proofBlock;
				const evidencePaths = [
					...new Set([
						...(args.evidence_paths ?? []).map((p) => p.trim()).filter(Boolean),
						...quotes.map((q) => q.path).filter(Boolean),
					]),
				];
				const result = await callRpc(context, (rpc, c) =>
					rpc.addFinding(
						omitUndefined({
							conversation,
							name: args.name,
							severity: args.severity,
							vulnclass: args.vulnclass,
							summary: args.summary,
							evidence: args.evidence,
							report: reportWithProof,
							assetIds: args.asset_ids,
							evidencePaths: evidencePaths.length ? evidencePaths : undefined,
						}),
						c,
					),
				);
				const verdict = proof.verified ? "已实证 (verified)" : "候选 (candidate)";
				const missing = proof.verified ? "" : `；缺项: ${proof.issues.join("；")}`;
				return {
					text: `已登记为${verdict}${missing}\n${jsonText(result)}`,
					details: { ...(toDetails(result) as Record<string, unknown>), proof } as unknown as JsonValue,
				};
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_submit_outcome",
			description:
				"结束本条意图前必须调用：交代结局（verified 有实证 / explored 探明事实 / ruled_out 确认排除 / blocked 受阻）与理由、证据。",
			parameters: Type.Object({
				status: Type.Union(
					[Type.Literal("verified"), Type.Literal("explored"), Type.Literal("ruled_out"), Type.Literal("blocked")],
					{ description: "结局状态" },
				),
				reason: Type.String({ description: "结论理由与关键证据总结（ruled_out 必须写明排除依据）" }),
				evidence_paths: strList("证据文件路径列表"),
				step_ids: Type.Optional(Type.Array(Type.Integer(), { description: "关键 trace 步骤 seq 列表" })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.submitOutcome(
						omitUndefined({
							conversation,
							status: args.status,
							reason: args.reason,
							evidencePaths: args.evidence_paths,
							stepIds: args.step_ids,
						}),
						c,
					),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_add_intent",
			description:
				"（仅 Planner）产出新探索意图：单条传 summary/parent_ids/asset_ids/priority，或批量传 intents 数组。parent_ids 只能填 fact/finding id。系统按 dedupKey 拒重，被拒后不要换措辞重复提交。",
			parameters: Type.Object({
				summary: Type.Optional(Type.String({ description: "单条模式：意图描述（具体可执行方向）" })),
				parent_ids: strList("上游依据 fact/finding 节点 id 数组（不能填 intent/goal）"),
				asset_ids: assetIdsParam("关联锚点资产 id 字符串数组"),
				priority: Type.Optional(Type.Number({ description: "优先级（数值越大越优先，默认 5）" })),
				intents: Type.Optional(
					Type.Array(
						Type.Object({
							summary: Type.String({ description: "意图描述" }),
							parent_ids: strList("上游 fact/finding 节点 id"),
							asset_ids: assetIdsParam("锚点资产 id"),
							priority: Type.Optional(Type.Number({ description: "优先级" })),
						}),
						{ description: "批量模式：意图列表（传入后优先于顶层 summary）" },
					),
				),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const rawItems = args.intents && args.intents.length > 0 ? args.intents : args.summary ? [args] : [];
				if (rawItems.length === 0) {
					throw new Error("请提供 summary 或批量 intents 数组");
				}
				const items = rawItems.map((it) =>
					omitUndefined({
						summary: it.summary,
						parentIds: it.parent_ids,
						assetIds: it.asset_ids,
						priority: it.priority === undefined ? undefined : Math.round(it.priority),
					}),
				);
				const result: unknown = await callRpc(context, (rpc, c) =>
					rpc.addIntent({ conversation, intents: items }, c),
				);
				let prefix = "";
				if (isRecord(result)) {
					const ids = Array.isArray(result.ids) ? result.ids.map(String) : [];
					const dups = Array.isArray(result.duplicates) ? result.duplicates.map(String) : [];
					const errs = Array.isArray(result.errors) ? result.errors : [];
					prefix =
						`新建意图 ${String(result.created ?? ids.length)} 个${ids.length ? `，id：${ids.join(", ")}` : ""}。` +
						(dups.length ? `重复被拒 ${dups.length} 个（${dups.join(", ")}），请勿换措辞重复提交！` : "") +
						(errs.length ? `有 ${errs.length} 条校验失败（见 errors）。` : "") +
						"\n";
				}
				return { text: prefix + jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_prove_goal",
			description: "（仅 Planner）拿到真实目标成果/实证漏洞后证明目标达成（可指定 goal_id，缺省证明当前主目标）。",
			parameters: Type.Object({
				goal_id: Type.Optional(Type.String({ description: "目标节点 id（可选）" })),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.proveGoal(omitUndefined({ conversation, goalId: args.goal_id }), c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_kill_work",
			description: "（仅 Planner）止损终止一条方向彻底错误/无价值的在跑意图。",
			parameters: Type.Object({
				intent_id: Type.String({ description: "要终止的意图节点 id" }),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.killWork({ conversation, intentId: args.intent_id }, c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_steer_work",
			description: "（仅 Planner）向正在运行的 worker 注入纠偏提示（steer），不打断当前工具调用。",
			parameters: Type.Object({
				intent_id: Type.String({ description: "要纠偏的意图节点 id" }),
				message: Type.String({ description: "纠偏指令（指出问题与下一步调整建议）" }),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const result = await callRpc(context, (rpc, c) =>
					rpc.steerWork({ conversation, intentId: args.intent_id, message: args.message }, c),
				);
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),

		cyberDirectTool({
			name: "cyber_graph_update_todos",
			description: "（仅 Planner）更新跨唤醒共享计划 Todo 列表（记录串行攻击链步骤与依赖）。",
			parameters: Type.Object({
				items: Type.Array(
					Type.Object({
						item_key: Type.Optional(Type.String({ description: "稳定步骤 key（如 step-1）" })),
						title: Type.String({ description: "步骤标题" }),
						status: Type.Optional(
							Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")], {
								description: "步骤状态",
							}),
						),
						depends_on: Type.Optional(Type.Array(Type.String(), { description: "前置步骤 item_key 列表" })),
						fact_ids: Type.Optional(Type.Array(Type.String(), { description: "依赖的已确认 fact 节点 id 列表" })),
					}),
				),
			}),
			run: async (args, api, context) => {
				const conversation = String(api.conversationId);
				const items = args.items.map((it) =>
					omitUndefined({
						itemKey: it.item_key,
						title: it.title,
						status: it.status,
						dependsOn: it.depends_on,
						factIds: it.fact_ids,
					}),
				);
				const result = await callRpc(context, (rpc, c) => rpc.updateTodos({ conversation, items }, c));
				return { text: jsonText(result), details: toDetails(result) };
			},
		}),
	];
}
