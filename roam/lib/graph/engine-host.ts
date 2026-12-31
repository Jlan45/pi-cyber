// Server-side hosting of per-session CyberGraphEngine instances and the worker-facing graph/engine RPCs.
//
// Lifecycle rules followed strictly:
// - Store/worker-exec references are acquired with Self.get inside the factory (live for the object's life),
//   never via ctx.get for background loops (ctx.get references are released when the handler settles).
// - Each per-session engine is opened via Self.open and disposed via close, so host close/reload never leaks timers.
// - All values crossing Chord wire are plain JSON, with undefined optional keys stripped via clean().

import { readFile } from "node:fs/promises";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	type FacetHost,
	forbidden,
	method,
	type PiRoamPrincipal,
	type SessionId,
	unknown,
} from "@earendil-works/pi-roam/v1";
import type { CyberScope } from "../core/scope-core.ts";
import { mergeScopeOverride } from "../scope-live.ts";
import type { CreateRunInput, GraphBackend, SessionExecutor, SessionTurnResult } from "./backend.ts";
import {
	CyberEngineRpc,
	CyberGraphRpc,
	CyberGraphStore,
	CyberWorkerExec,
	cyberEngineRpcAdmit,
	cyberGraphRpcAdmit,
	STORE_INPUT,
} from "./contracts.ts";
import { CyberGraphEngine } from "./engine.ts";
import { formatRunMarkdown } from "./export.ts";
import type { AssetSeedInput } from "./rules.ts";
import { graphBackendFromStore } from "./store-adapter.ts";
import type { GraphMode, RunRow, RunStatus, TodoStatus } from "./types.ts";

export function clean<T extends Record<string, unknown>>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export const CYBER_ENGINE_CONTROL_METHODS = [
	"startRun",
	"runControl",
	"controlIntent",
	"addManualIntent",
	"addHint",
	"goalControl",
	"todoControl",
	"listRuns",
	"snapshot",
	"coverageAssets",
	"searchTraces",
	"nodeDetail",
	"getTrace",
	"exportMarkdown",
	"getRun",
	"sessionGraphLedger",
	"setGraphFindingStatus",
] as const;

const controlMembers: Record<string, ReturnType<typeof method>> = {};
for (const name of CYBER_ENGINE_CONTROL_METHODS) controlMembers[name] = method(STORE_INPUT, unknown());

/** One Server-host singleton controlling all sessions' swarm runs (loops live on Server across page opens). */
export const CyberEngineControl = cyberPlugin.local("engine-control", {
	version: 1,
	params: {},
	members: controlMembers,
});

import { CyberSessionKind, type CyberStateData } from "../../contract.ts";
import { cyberPlugin } from "../../plugin.ts";
import { stateToScope } from "../scope-io.ts";

type EngineRefType = ReturnType<typeof workerExecRefShape>;
function workerExecRefShape() {
	return {} as {
		openConversation: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
		runTurn: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
		steer: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
		stopConversation: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
		archiveRun: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
		archiveIntent: (args: Record<string, unknown>, c: Context) => Promise<unknown>;
	};
}

function makeSessionExecutor(getRef: (session: string) => Promise<EngineRefType>, callCtx: Context): SessionExecutor {
	return {
		openConversation: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			return (await ref.openConversation(clean(rest), callCtx)) as { conversation: string };
		},
		runTurn: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			return (await ref.runTurn(clean(rest), callCtx)) as SessionTurnResult;
		},
		steer: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			await ref.steer(clean(rest), callCtx);
		},
		stopConversation: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			await ref.stopConversation(clean(rest), callCtx);
		},
		archiveRun: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			await ref.archiveRun(clean(rest), callCtx);
		},
		archiveIntent: async (input) => {
			const ref = await getRef(input.session);
			const { session: _s, ...rest } = input;
			await ref.archiveIntent(clean(rest), callCtx);
		},
	};
}

export function serveCyberEngineSession(host: FacetHost<PiRoamPrincipal>): void {
	// params: {} local object is hostLifetime in Chord (never retires from caller refcount); loops run until host close.
	host.serve(
		CyberEngineControl,
		(_params, self) => {
			const storeWire = self.get(CyberGraphStore, {});
			const loopBackend = graphBackendFromStore(
				() => storeWire,
				() => BACKGROUND_CONTEXT,
			);
			const reqBackend = (ctx: Context) =>
				graphBackendFromStore(
					() => storeWire,
					() => ctx,
				);

			let current: { engine: CyberGraphEngine; ready: Promise<void> } | null = null;

			self.onLive(async (ctx) => {
				let engine: CyberGraphEngine | undefined;
				let markReady!: () => void;
				let markFailed!: (err: unknown) => void;
				const started = new Promise<void>((resolve, reject) => {
					markReady = resolve;
					markFailed = reject;
				});
				void started.catch(() => {}); // handled by engineOf callers; avoid unhandled rejection on host boot
				try {
					const execRefs = new Map<string, Promise<EngineRefType>>();
					const getRef = (sess: string): Promise<EngineRefType> => {
						let p = execRefs.get(sess);
						if (!p) {
							p = ctx.get(CyberWorkerExec, { session: sess as SessionId }) as unknown as Promise<EngineRefType>;
							execRefs.set(sess, p);
							void p.catch(() => {
								if (execRefs.get(sess) === p) execRefs.delete(sess);
							});
						}
						return p;
					};
					const exec = makeSessionExecutor(getRef, ctx);
					engine = new CyberGraphEngine({
						backend: loopBackend,
						exec,
						...(process.env.CYBER_DEBUG_SWARM === "1"
							? {
									logger: (line: string) => {
										process.stderr.write(`[cyber-engine] ${line}\n`);
									},
								}
							: {}),
					});
					const entry = { engine, ready: started };
					current = entry;
					await engine.start();
					markReady();
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} catch (err) {
					markFailed(err);
					if (!ctx.abortSignal?.aborted) throw err;
				} finally {
					if (current?.engine === engine) current = null;
					if (engine) await engine.dispose();
				}
			});

			const engineOf = async (): Promise<CyberGraphEngine> => {
				for (let i = 0; i < 200; i++) {
					const c = current;
					if (c) {
						try {
							await c.ready;
							if (current?.engine === c.engine) return c.engine;
						} catch {
							// Fall through to next current attempt (onLive restarts after backoff).
						}
					}
					await new Promise((r) => setTimeout(r, 50));
				}
				throw new Error("Cyber engine 尚未就绪（初始化重试中）");
			};
			const impl: Record<string, (input: unknown, ctx: Ctx<PiRoamPrincipal>) => Promise<unknown>> = {
				startRun: async (input) => {
					const raw = input as Partial<CreateRunInput> & { goal: string; runId?: string };
					const createInput: CreateRunInput & { runId?: string } = {
						id: raw.id ?? raw.runId ?? crypto.randomUUID(),
						session: raw.session ?? "",
						thing: raw.thing ?? "",
						goal: raw.goal,
						...(raw.goals ? { goals: raw.goals } : {}),
						mode: raw.mode ?? "pentest",
						scope: raw.scope as CyberScope,
						workspaceDir: raw.workspaceDir ?? "",
						maxWorkers: raw.maxWorkers ?? 3,
						maxTurns: raw.maxTurns ?? 40,
						intentTimeoutSeconds: raw.intentTimeoutSeconds ?? 180,
						maxRetries: raw.maxRetries ?? 2,
						heartbeatSeconds: raw.heartbeatSeconds ?? 120,
						stopMode: raw.stopMode ?? "exhaust_frontier",
						...(raw.model !== undefined ? { model: raw.model } : {}),
						...(raw.seedIntents ? { seedIntents: raw.seedIntents } : {}),
					};
					return (await engineOf()).startRun(createInput);
				},
				runControl: async (input) =>
					(await engineOf()).runControl(input as Parameters<CyberGraphEngine["runControl"]>[0]),
				controlIntent: async (input) =>
					(await engineOf()).controlIntent(input as Parameters<CyberGraphEngine["controlIntent"]>[0]),
				addManualIntent: async (input) =>
					(await engineOf()).addManualIntent(input as Parameters<CyberGraphEngine["addManualIntent"]>[0]),
				addHint: async (input) => (await engineOf()).addHint(input as { runId: string; text: string }),
				goalControl: async (input) =>
					(await engineOf()).goalControl(
						input as { runId: string; goalId: string; action: "met" | "reopen" | "abandon" },
					),
				todoControl: async (input) =>
					loopBackend.setTodoStatus(input as { runId: string; id: string; status: TodoStatus }),
				listRuns: async (input, ctx) =>
					reqBackend(ctx).listRuns((input ?? {}) as { session?: string; limit?: number }),
				snapshot: async (input, ctx) => reqBackend(ctx).snapshot(input as Parameters<GraphBackend["snapshot"]>[0]),
				coverageAssets: async (input, ctx) =>
					reqBackend(ctx).coverageAssets(input as Parameters<GraphBackend["coverageAssets"]>[0]),
				searchTraces: async (input, ctx) =>
					reqBackend(ctx).searchTraces(input as Parameters<GraphBackend["searchTraces"]>[0]),
				nodeDetail: async (input, ctx) => reqBackend(ctx).nodeDetail(input as { runId: string; nodeId: string }),
				getTrace: async (input, ctx) => reqBackend(ctx).getTrace(input as Parameters<GraphBackend["getTrace"]>[0]),
				getRun: async (input, ctx) => reqBackend(ctx).getRun(input as { runId: string }),
				sessionGraphLedger: async (input, ctx) => reqBackend(ctx).sessionGraphLedger(input as { session: string }),
				setGraphFindingStatus: async (input, ctx) =>
					reqBackend(ctx).setGraphFindingStatus(
						input as { findingId: string; action: "false_positive" | "fixed" | "candidate" | "reverify" },
					),
				exportMarkdown: async (input, ctx) => {
					const data = await reqBackend(ctx).exportRun(input as { runId: string });
					const markdown = formatRunMarkdown(data);
					return { markdown, json: JSON.stringify(data, null, 2), run: data.run };
				},
			};
			const wire: Record<string, (args: { input: unknown }, ctx: Ctx<PiRoamPrincipal>) => Promise<unknown>> = {};
			for (const name of CYBER_ENGINE_CONTROL_METHODS) {
				wire[name] = (args, ctx) => impl[name]!(args.input, ctx);
			}
			return wire as never;
		},
		{},
	);
}

function cleanUnknown(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((v) => cleanUnknown(v));
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = cleanUnknown(v);
		return out;
	}
	return value;
}

/** Default open pentest scope placeholder for LLM-driven swarm_start without an explicit scope (never used to widen GUI scope). */
function defaultScope(): CyberScope {
	return {
		engagement: "swarm",
		authorization: "explicit",
		in_scope: [],
		out_of_scope: [],
		notes: "worker swarm scope",
		noise_profile: "balanced",
		enforcement: "off",
	} as CyberScope;
}

type HubWire = {
	[K in (typeof CYBER_ENGINE_CONTROL_METHODS)[number]]: (
		args: { input: unknown },
		ctx: Ctx<PiRoamPrincipal>,
	) => Promise<unknown>;
};

/** Serves worker-facing CyberGraphRpc and main-coordinator CyberEngineRpc on the server facet host. */
export function serveCyberGraphRemotesOnServer(host: FacetHost<PiRoamPrincipal>): void {
	serveCyberEngineSession(host);

	host.serve(
		CyberGraphRpc,
		(params, _principal, _admitted, self) => {
			const storeWire = self.get(CyberGraphStore, {});
			const hubFor = async (ctx: Ctx<PiRoamPrincipal>) =>
				(await ctx.get(CyberEngineControl, {})) as unknown as HubWire;
			const sessionStr = String(params.session);
			const callStore = async <T>(ctx: Ctx<PiRoamPrincipal>, name: string, input: unknown): Promise<T> => {
				const wire = storeWire as unknown as Record<
					string,
					(a: { input: unknown }, c: Context) => Promise<unknown>
				>;
				return (await wire[name]!({ input: cleanUnknown(input) }, ctx)) as T;
			};
			const backendFor = (ctx: Ctx<PiRoamPrincipal>) =>
				graphBackendFromStore(
					() => storeWire,
					() => ctx,
				);
			const callerOf = (ctx: Ctx<PiRoamPrincipal>, conversation: string) =>
				callStore<{ role: "worker" | "planner" | null; runId: string; nodeId?: string }>(ctx, "resolveCaller", {
					conversation,
				});
			const requireCaller = async (ctx: Ctx<PiRoamPrincipal>, conversation: string, only?: "worker" | "planner") => {
				const caller = await callerOf(ctx, conversation);
				if (!caller.role || !caller.runId) throw forbidden("cyber graph: 当前会话不是蜂群 planner/worker 会话");
				if (only && caller.role !== only) throw forbidden(`cyber graph: 此操作仅限 ${only} 角色执行`);
				const run = await backendFor(ctx).getRun({ runId: caller.runId });
				if (run && run.session !== sessionStr) throw forbidden("cyber graph: run 不属于当前会话");
				return caller;
			};
			const resolveIntentId = async (
				ctx: Ctx<PiRoamPrincipal>,
				runId: string,
				ref: string,
			): Promise<string | null> => {
				const direct = await backendFor(ctx).nodeDetail({ runId, nodeId: ref });
				if (direct.node) return direct.node.id;
				const num = Number(ref.replace(/^#/, ""));
				if (Number.isFinite(num) && num > 0) {
					const list = await backendFor(ctx).listNodes({ runId, kind: "intent", limit: 5000 });
					return list.find((n) => n.num === num)?.id ?? null;
				}
				return null;
			};
			const completeGoalMetRun = async (ctx: Ctx<PiRoamPrincipal>, runId: string) => {
				const b = backendFor(ctx);
				const run = await b.getRun({ runId });
				if (!run || run.status === "done") return;
				await b.updateRun({
					runId,
					patch: { status: "done", paused: true, completedAt: Date.now(), note: "目标已达成（prove_goal）" },
				});
				const running = await b.listNodes({ runId, kind: "intent", states: ["running", "open"] });
				for (const n of running) {
					const ctl = await b.intentControl({
						runId,
						nodeId: n.id,
						action: "stop",
						message: "目标已达成（prove_goal）",
					});
					if (ctl.conversation) {
						await hubStopConversation(ctx, params.session, ctl.conversation).catch(() => {});
					}
					if (n.state === "running") {
						await b
							.settleIntent({ runId, nodeId: n.id, owner: n.owner, outcomeState: "stopped", reason: "目标达成" })
							.catch(() => {});
					}
				}
			};
			const hubStopConversation = async (ctx: Ctx<PiRoamPrincipal>, sess: SessionId, conversation: string) => {
				const execRef = await ctx.get(CyberWorkerExec, { session: sess });
				return (await execRef.stopConversation({ conversation }, ctx)) as { stopped: boolean };
			};

			return {
				recordFact: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					const b = backendFor(ctx);
					return b.recordFact({
						runId: c.runId,
						summary: args.summary,
						...(args.detail !== undefined ? { detail: args.detail } : {}),
						...(args.assetIds ? { assetIds: args.assetIds } : {}),
						...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
						callerConversation: args.conversation,
						...(c.nodeId ? { fromNodeId: c.nodeId } : {}),
					});
				},
				addFinding: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).addFinding({
						runId: c.runId,
						...(args.name !== undefined ? { name: args.name } : {}),
						severity: args.severity,
						...(args.vulnclass !== undefined ? { vulnclass: args.vulnclass } : {}),
						summary: args.summary,
						evidence: args.evidence,
						...(args.report !== undefined ? { report: args.report } : {}),
						...(args.assetIds ? { assetIds: args.assetIds } : {}),
						...(args.evidencePaths ? { evidencePaths: args.evidencePaths } : {}),
						callerConversation: args.conversation,
						...(c.nodeId ? { fromNodeId: c.nodeId } : {}),
					});
				},
				insertAssets: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).insertAssets({
						runId: c.runId,
						items: args.items as AssetSeedInput[],
						...(args.source !== undefined ? { source: args.source } : {}),
						callerConversation: args.conversation,
						...(c.nodeId ? { fromNodeId: c.nodeId } : {}),
					});
				},
				submitOutcome: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "worker");
					return backendFor(ctx).submitOutcomeNote({
						runId: c.runId,
						...(c.nodeId ? { nodeId: c.nodeId } : {}),
						conversation: args.conversation,
						status: args.status,
						reason: args.reason,
						...(args.evidencePaths ? { evidencePaths: args.evidencePaths } : {}),
						...(args.stepIds ? { stepIds: args.stepIds } : {}),
					});
				},
				resolveAssetRefs: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).resolveAssetRefs({
						runId: c.runId,
						refs: args.refs as Array<string | number>,
					});
				},
				listFindings: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).listFindings({
						runId: c.runId,
						...(args.limit !== undefined ? { limit: args.limit } : {}),
					});
				},
				listAssets: async (args, ctx) => {
					await requireCaller(ctx, args.conversation);
					return backendFor(ctx).listAssets({
						...(args.type !== undefined ? { type: args.type } : {}),
						...(args.query !== undefined ? { query: args.query } : {}),
						...(args.limit !== undefined ? { limit: args.limit } : {}),
					});
				},
				untestedAssets: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).untestedAssets({
						runId: c.runId,
						...(args.limit !== undefined ? { limit: args.limit } : {}),
					});
				},
				searchTraces: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).searchTraces({
						runId: c.runId,
						query: args.query,
						...(args.limit !== undefined ? { limit: args.limit } : {}),
						// Worker searches exclude its own intent automatically; planner searches see all intents.
						...(c.role === "worker" && c.nodeId ? { excludeNode: c.nodeId } : {}),
					});
				},
				getTrace: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					const b = backendFor(ctx);
					const nodeId = args.intentId ? await resolveIntentId(ctx, c.runId, args.intentId) : null;
					return b.getTrace({
						runId: c.runId,
						...(nodeId ? { node: nodeId } : {}),
						...(args.stepIds ? { stepIds: args.stepIds } : {}),
						...(args.query !== undefined ? { query: args.query } : {}),
						...(args.limit !== undefined ? { limit: args.limit } : {}),
						...(args.offset !== undefined ? { offset: args.offset } : {}),
					});
				},
				getWorkerOutput: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					const b = backendFor(ctx);
					const nodeId = (await resolveIntentId(ctx, c.runId, args.intentId)) ?? args.intentId;
					const detail = await b.nodeDetail({ runId: c.runId, nodeId });
					const tr = await b.getTrace({ runId: c.runId, node: nodeId, limit: 2000 });
					const lastText = [...tr.steps].reverse().find((s) => s.kind === "text" && s.detail)?.detail ?? "";
					return {
						node: detail.node,
						outcome: detail.node?.outcome ?? null,
						text: detail.node?.outcome?.summary || lastText || detail.node?.summary || "",
					};
				},
				nodeDetail: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).nodeDetail({ runId: c.runId, nodeId: args.id });
				},
				overview: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation);
					return backendFor(ctx).overview({ runId: c.runId });
				},
				addIntent: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "planner");
					const items = args.intents.map((raw) => {
						const r = (raw ?? {}) as Record<string, unknown>;
						return {
							summary: String(r.summary ?? ""),
							...(Array.isArray(r.parentIds) ? { parentIds: r.parentIds.map(String) } : {}),
							...(Array.isArray(r.assetIds) ? { assetIds: r.assetIds.map(String) } : {}),
							...(typeof r.priority === "number" ? { priority: r.priority } : {}),
						};
					});
					return backendFor(ctx).addIntents({ runId: c.runId, origin: "planner", items });
				},
				proveGoal: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "planner");
					const res = await backendFor(ctx).proveGoal({
						runId: c.runId,
						...(args.goalId ? { goalId: args.goalId } : {}),
					});
					if (res.allMet) {
						const run = await backendFor(ctx).getRun({ runId: c.runId });
						if (run?.stopMode === "goal_met") await completeGoalMetRun(ctx, c.runId);
					}
					return res;
				},
				killWork: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "planner");
					return (await (
						await hubFor(ctx)
					).controlIntent(
						{
							input: {
								runId: c.runId,
								intentId: args.intentId,
								action: "stop",
								message: "planner kill_work 终止",
							},
						},
						ctx,
					)) as unknown;
				},
				steerWork: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "planner");
					return (await (
						await hubFor(ctx)
					).controlIntent(
						{
							input: {
								runId: c.runId,
								intentId: args.intentId,
								action: "steer",
								message: args.message,
							},
						},
						ctx,
					)) as unknown;
				},
				updateTodos: async (args, ctx) => {
					const c = await requireCaller(ctx, args.conversation, "planner");
					const b = backendFor(ctx);
					// Merge by itemKey rather than blind wipe so planner partial updates never drop chain steps.
					const snap = await b.snapshot({ runId: c.runId, nodeLimit: 1, activityLimit: 1 });
					const merged = new Map<
						string,
						{ itemKey: string; title: string; status: TodoStatus; dependsOn: string[]; factIds: string[] }
					>();
					for (const t of snap.todos) {
						merged.set(t.itemKey, {
							itemKey: t.itemKey,
							title: t.title,
							status: t.status,
							dependsOn: t.dependsOn,
							factIds: t.factIds,
						});
					}
					args.items.forEach((item, index) => {
						let key = item.itemKey?.trim() || "";
						if (!key) {
							let n = snap.todos.length + index + 1;
							key = `step-${n}`;
							while (merged.has(key)) {
								n += 1;
								key = `step-${n}`;
							}
						}
						const old = merged.get(key);
						merged.set(key, {
							itemKey: key,
							title: item.title,
							status: item.status ?? old?.status ?? "pending",
							dependsOn: item.dependsOn ?? old?.dependsOn ?? [],
							factIds: item.factIds ?? old?.factIds ?? [],
						});
					});
					return b.replaceTodos({ runId: c.runId, items: [...merged.values()] });
				},
				appendActivity: async (args, ctx) => {
					const run = await backendFor(ctx).getRun({ runId: args.run });
					if (!run || run.session !== sessionStr)
						throw forbidden("cyber graph: appendActivity 的 run 不属于当前会话");
					if (args.node) {
						const nd = await backendFor(ctx).nodeDetail({ runId: args.run, nodeId: args.node });
						if (!nd.node) throw forbidden("cyber graph: trace 目标 node 不属于该 run");
						if (args.conversation && nd.node.conversation && nd.node.conversation !== args.conversation) {
							throw forbidden("cyber graph: trace 会话与 intent 绑定不一致");
						}
					} else if (
						args.conversation &&
						run.plannerConversation &&
						run.plannerConversation !== args.conversation
					) {
						throw forbidden("cyber graph: trace 会话与 planner 绑定不一致");
					}
					return backendFor(ctx).appendActivity({
						runId: args.run,
						...(args.node !== undefined ? { node: args.node } : {}),
						...(args.conversation !== undefined ? { conversation: args.conversation } : {}),
						...(args.worker !== undefined ? { worker: args.worker } : {}),
						kind: args.kind,
						...(args.tool !== undefined ? { tool: args.tool } : {}),
						...(args.toolUseId !== undefined ? { toolUseId: args.toolUseId } : {}),
						...(args.isError !== undefined ? { isError: args.isError } : {}),
						summary: args.summary,
						...(args.detail !== undefined ? { detail: args.detail } : {}),
						...(args.detailRef !== undefined ? { detailRef: args.detailRef } : {}),
						...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
						...(args.tokens !== undefined ? { tokens: args.tokens } : {}),
					});
				},
				overviewForPlanner: async (args, ctx) => {
					const run = await backendFor(ctx).getRun({ runId: args.run });
					if (!run || run.session !== sessionStr) throw forbidden("cyber graph: run 不属于当前会话");
					return backendFor(ctx).overview({
						runId: args.run,
						...(args.triggerIds ? { triggerIds: args.triggerIds } : {}),
					});
				},
				consumeHints: async (args, ctx) => {
					const run = await backendFor(ctx).getRun({ runId: args.run });
					if (!run || run.session !== sessionStr) throw forbidden("cyber graph: run 不属于当前会话");
					return backendFor(ctx).consumeHints({ runId: args.run, ids: args.ids });
				},
				runGuardInfo: async (args, ctx) => {
					const run = await backendFor(ctx).getRun({ runId: args.run });
					if (!run || run.session !== sessionStr) throw forbidden("cyber graph: run 不属于当前会话");
					let scope: CyberScope = run.scope;
					if (run.thing) {
						try {
							const tref = await ctx.get(
								CyberSessionKind.contract,
								{ workspace: sessionStr as never, thing: run.thing as never },
								{ readyTimeout: 2000 },
							);
							const live = (tref as unknown as { cyber?: { value?: CyberStateData } }).cyber?.value;
							if (live) scope = stateToScope(live);
						} catch {
							// Keep run scope fallback when session thing is not live.
						}
					}
					if (run.workspaceDir) {
						const raw = await readFile(`${run.workspaceDir.replace(/\/+$/, "")}/scope.json`, "utf8").catch(
							() => null,
						);
						scope = mergeScopeOverride(scope, raw);
					}
					return { mode: run.mode, scope, workspaceDir: run.workspaceDir };
				},
			};
		},
		{ admit: cyberGraphRpcAdmit },
	);

	host.serve(
		CyberEngineRpc,
		({ session }, _principal, _admitted, _self) => {
			const hubFor = async (ctx: Ctx<PiRoamPrincipal>) =>
				(await ctx.get(CyberEngineControl, {})) as unknown as HubWire;
			const sessionStr = String(session);
			const checkRunSession = async (ctx: Ctx<PiRoamPrincipal>, runId: string): Promise<RunRow> => {
				const run = (await (await hubFor(ctx)).getRun({ input: { runId } }, ctx)) as RunRow | null;
				if (!run || run.session !== sessionStr) throw forbidden("cyber engine rpc: run 不属于当前会话");
				return run;
			};
			return {
				startRun: async (args, ctx) => {
					const raw = (args.input ?? {}) as Record<string, unknown>;
					const goal = String(raw.goal ?? "").trim();
					if (!goal) throw forbidden("cyber engine rpc: goal 不能为空");
					let freshScope: CyberScope | undefined;
					let freshWorkspaceDir: string | undefined;
					if (raw.thing !== undefined && String(raw.thing)) {
						try {
							const tref = await ctx.get(
								CyberSessionKind.contract,
								{
									workspace: session,
									thing: String(raw.thing) as never,
								},
								{ readyTimeout: 3000 },
							);
							const live = (tref as unknown as { cyber?: { value?: CyberStateData } }).cyber?.value;
							if (live) {
								freshScope = stateToScope(live);
								freshWorkspaceDir = live.workspaceDir;
							}
						} catch {
							// Fall back to caller-provided scope if committed state cannot be read.
						}
					}
					const seedIntents = Array.isArray(raw.seedIntents)
						? (raw.seedIntents as Array<Record<string, unknown>>).map((s) => ({
								summary: String(s.summary ?? ""),
								...(s.assetIds ? { assetIds: (s.assetIds as string[]).map(String) } : {}),
							}))
						: undefined;
					const requestedMode = raw.mode;
					// pentest/reverse keep their meaning; anything else (including the neutral "review" or an absent mode) is a
					// general exploration/verification run: no scope guard, no Cyber role prompt.
					const mode: GraphMode =
						requestedMode === "pentest" || requestedMode === "reverse" ? requestedMode : "review";
					const input: Partial<CreateRunInput> = {
						session: sessionStr,
						goal,
						mode,
						...(raw.thing !== undefined ? { thing: String(raw.thing) } : {}),
						scope: freshScope ?? (raw.scope as CyberScope) ?? defaultScope(),
						workspaceDir: freshWorkspaceDir !== undefined ? freshWorkspaceDir : String(raw.workspaceDir ?? ""),
						maxWorkers: Math.round(Number(raw.maxWorkers ?? 3)) || 3,
						maxTurns: Math.round(Number(raw.maxTurns ?? 40)),
						intentTimeoutSeconds: Math.round(Number(raw.intentTimeoutSeconds ?? 180)) || 180,
						maxRetries: Math.round(Number(raw.maxRetries ?? 2)),
						heartbeatSeconds: Math.round(Number(raw.heartbeatSeconds ?? 120)) || 120,
						stopMode: raw.stopMode === "goal_met" ? "goal_met" : "exhaust_frontier",
						...(seedIntents ? { seedIntents } : {}),
					};
					return (await hubFor(ctx)).startRun({ input }, ctx);
				},
				runControl: async (args, ctx) => {
					await checkRunSession(ctx, args.runId);
					return (await hubFor(ctx)).runControl(
						{
							input: {
								runId: args.runId,
								action: args.action,
								...(args.maxWorkers !== undefined ? { maxWorkers: args.maxWorkers } : {}),
							},
						},
						ctx,
					);
				},
				addIntent: async (args, ctx) => {
					await checkRunSession(ctx, args.runId);
					return (await hubFor(ctx)).addManualIntent(
						{
							input: clean({
								runId: args.runId,
								summary: args.summary,
								assetIds: args.assetIds,
								priority: args.priority,
							}),
						},
						ctx,
					);
				},
				addHint: async (args, ctx) => {
					await checkRunSession(ctx, args.runId);
					return (await hubFor(ctx)).addHint({ input: { runId: args.runId, text: args.text } }, ctx);
				},
				intentControl: async (args, ctx) => {
					await checkRunSession(ctx, args.runId);
					return (await hubFor(ctx)).controlIntent(
						{
							input: clean({
								runId: args.runId,
								intentId: args.intentId,
								action: args.action,
								message: args.message,
								freshConversation: args.freshConversation,
							}),
						},
						ctx,
					);
				},
				status: async (args, ctx) => {
					if (args.runId) {
						await checkRunSession(ctx, args.runId);
						const snap = (await (
							await hubFor(ctx)
						).snapshot({ input: { runId: args.runId, nodeLimit: 60, activityLimit: 5 } }, ctx)) as {
							run: RunRow | null;
							counts: unknown;
							coverage: unknown;
							nodes: Array<{ id: string; num: number; state: string; summary: string }>;
						};
						return {
							run: snap.run,
							counts: snap.counts,
							coverage: snap.coverage,
							intents: snap.nodes.map((n) => ({ id: n.id, num: n.num, state: n.state, summary: n.summary })),
						};
					}
					const runs = (await (
						await hubFor(ctx)
					).listRuns({ input: { session: sessionStr, limit: 10 } }, ctx)) as RunRow[];
					return runs.map((r) => ({
						runId: r.id,
						goal: r.goal,
						status: r.status as RunStatus,
						mode: r.mode,
						updatedAt: r.updatedAt,
					}));
				},
			};
		},
		{ admit: cyberEngineRpcAdmit },
	);
}
