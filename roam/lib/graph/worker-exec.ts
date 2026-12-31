// Server-only worker execution RPC served on the session worker host: opens or reuses planner/worker
// conversations with persistent role markers (each registered as a session subagent, archived when its run or intent
// ends), runs turns to settlement (with timeout abort), steers and stops.

import {
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	type FacetHost,
	type Implementation,
	type PiRoamPrincipal,
	type RegistryValue,
	reportError,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, type InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { LiveDoc, type SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import {
	type KnownSettings,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { cyberPlugin } from "../../plugin.ts";
import { CyberWorkerExec, cyberWorkerExecAdmit } from "./contracts.ts";
import { parseGraphRoleMarker, plannerRoleMarker, workerRoleMarker } from "./rules.ts";

type ConversationIdParam = Parameters<OpenHarness["durable"]["conversation"]>[0];
/** A conversation's model as Durable resolves it (`Agent.model`). */
type ResolvedModel = { provider: string; modelId: string } | undefined;
/** The subagent registry as the harness follows it: which conversations are subagents, their names, whether archived. */
type SubagentRegistry = Pick<KnownSettings, "conversations">;
/** The model a subagent row stores (`addAgent`'s `model`, the sessions contract's `ModelChoice`). */
type RowModel = NonNullable<NonNullable<ReturnType<SubagentRegistry["conversations"]["get"]>>["model"]>;

export const SWARM_AGENT_NAME_PREFIX = "swarm ";
const RUN_ID_TAIL = 8;

/**
 * The subagent name of a swarm conversation. Names are unique among a session's unarchived subagents: the run id's
 * tail tells runs apart, then the role (the planner) or the intent's number (a worker; its node id's tail when the
 * engine did not pass the number).
 */
export function swarmAgentName(
	role: "planner" | "worker",
	runId: string,
	intent?: { num?: number; nodeId?: string },
): string {
	const run = tail(runId, RUN_ID_TAIL);
	if (role === "planner") return `${SWARM_AGENT_NAME_PREFIX}${run} planner`;
	const label = intent?.num !== undefined ? String(intent.num) : tail(intent?.nodeId ?? "unknown", RUN_ID_TAIL);
	return `${SWARM_AGENT_NAME_PREFIX}${run} #${label}`;
}

function tail(id: string, length: number): string {
	return id.length > length ? id.slice(-length) : id;
}

/** The name prefix every swarm subagent of `runId` shares (`swarm <run tail> `). */
function runNamePrefix(runId: string): string {
	return `${SWARM_AGENT_NAME_PREFIX}${tail(runId, RUN_ID_TAIL)} `;
}

/** The model choice a subagent row stores (`addAgent`'s): the conversation's resolved model and thinking level. */
function rowModel(model: ResolvedModel, thinkingLevel: string | undefined): RowModel | undefined {
	if (!model) return undefined;
	return { provider: model.provider, model: model.modelId, thinking: thinkingLevel ?? "off" } as RowModel;
}

const pluginAuthor: InputAuthor = {
	kind: "plugin",
	plugin: cyberPlugin.name as Extract<InputAuthor, { kind: "plugin" }>["plugin"],
	name: "cyber-worker-exec",
};

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function lastAssistantText(messages: unknown, skipAssistants = 0): string {
	if (!Array.isArray(messages)) return "";
	let seen = 0;
	let last = "";
	for (const item of messages) {
		const m = item as { role?: unknown; content?: unknown } | null;
		if (!m || m.role !== "assistant") continue;
		seen += 1;
		if (seen <= skipAssistants) continue;
		if (typeof m.content === "string" && m.content.trim()) {
			last = m.content.trim();
			continue;
		}
		if (Array.isArray(m.content)) {
			const joined = m.content
				.map((part) =>
					part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
						? (part as { text: string }).text
						: "",
				)
				.filter(Boolean)
				.join("\n")
				.trim();
			if (joined) last = joined;
		}
	}
	return last;
}

function detailString(detail: unknown): string {
	if (typeof detail === "string") return detail;
	if (detail === undefined || detail === null) return "";
	try {
		return JSON.stringify(detail) ?? String(detail);
	} catch {
		return String(detail);
	}
}

/** What the worker-exec handlers read of the session worker: its open harness and the subagent registry it follows. */
export type WorkerExecDeps = {
	harness: RegistryValue<OpenHarness | undefined>;
	settings: RegistryValue<SessionSettings | null | undefined>;
};

/** The session's subagent registry once the harness follows it (`undefined` before that, or with no session). */
function subagentsOf(settings: RegistryValue<SessionSettings | null | undefined>): SubagentRegistry | undefined {
	const value = settings.value;
	return value?.known ? value : undefined;
}

/**
 * Makes sure `key` is a registered, unarchived subagent named `name`: `addAgent` for a conversation never
 * registered (its row gets `model`, the conversation's resolved model), `archiveAgent` restoring an archived one; a
 * conversation registered under another name is left as it is. A failure is reported, never raised: the conversation
 * works without its row.
 */
async function registerSwarmAgent(
	openH: OpenHarness,
	settings: RegistryValue<SessionSettings | null | undefined>,
	key: ReturnType<typeof conversationKey>,
	name: string,
	model: RowModel | undefined,
	ctx: Context,
): Promise<void> {
	try {
		const agent = openH.objects?.agent;
		const entry = subagentsOf(settings)?.conversations.get(key);
		if (entry?.archived) {
			await withTicks(agent, "archive")?.archiveAgent({ conversation: key, archived: false }, ctx);
		} else if (entry?.name === undefined) {
			await withTicks(agent, "spawn")?.addAgent({ conversation: key, name, ...(model ? { model } : {}) }, ctx);
		}
	} catch (err) {
		reportError("cyber worker-exec: registering a swarm subagent", err, ctx);
	}
}

/** Archives every registered, unarchived subagent of the session whose name `takes`; answers how many. */
async function archiveSwarmAgents(
	openH: OpenHarness,
	settings: RegistryValue<SessionSettings | null | undefined>,
	takes: (name: string) => boolean,
	ctx: Context,
): Promise<number> {
	const archive = withTicks(openH.objects?.agent, "archive");
	const registry = subagentsOf(settings);
	if (!archive || !registry) return 0;
	let archived = 0;
	for (const [key, entry] of registry.conversations) {
		if (typeof entry?.name !== "string" || entry.archived || !takes(entry.name)) continue;
		try {
			await archive.archiveAgent({ conversation: key, archived: true }, ctx);
			archived += 1;
		} catch (err) {
			reportError("cyber worker-exec: archiving a swarm subagent", err, ctx);
		}
	}
	return archived;
}

/** The CyberWorkerExec handlers, over the session worker's `deps` (see `serveCyberWorkerExec`). */
export function makeWorkerExecHandlers(
	deps: WorkerExecDeps,
): Implementation<typeof CyberWorkerExec, Ctx<PiRoamPrincipal>> {
	const { harness, settings } = deps;
	const open = async (ctx: Context): Promise<OpenHarness> => {
		const v = await until(harness, (x) => x !== undefined, ctx);
		if (!v) throw new Error("SessionHarness unavailable");
		return v;
	};

	return {
		openConversation: async (
			{ runId, nodeId, intentNum, role, instructions, maxTurns, existingConversation, model },
			ctx,
		) => {
			let tagged = instructions;
			if (!parseGraphRoleMarker(tagged)) {
				const marker = role === "planner" ? plannerRoleMarker(runId) : workerRoleMarker(runId, nodeId ?? "unknown");
				tagged = `${marker}
${tagged}`;
			}
			const openH = await open(ctx);
			await openH.ready(ctx);

			const hasGraphTools = (tools: readonly { name: string }[]) =>
				tools.some((t) => t.name === "cyber_graph_overview");
			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

			// Wait until the Cyber harness extension is installed and active on this worker before creating
			// a conversation: a new top-level conversation snapshots its selected extensions at creation time.
			// Without this wait, a task launched immediately after workspace creation can create conversations
			// that permanently lack cyber_graph_* tools and the guard/trace hooks.
			let root = await openH.durable.root(ctx);
			let rootAgent = await root.agent(ctx);
			const deadline = Date.now() + 15_000;
			while (!hasGraphTools(rootAgent.tools) && Date.now() < deadline) {
				await sleep(150);
				await openH.ready(ctx);
				root = await openH.durable.root(ctx);
				rootAgent = await root.agent(ctx);
			}

			// The conversation the turn runs in, and its resolved agent (model, thinking level) for the subagent row.
			let conv: Awaited<ReturnType<OpenHarness["durable"]["createConversation"]>> | undefined;
			let convAgent: typeof rootAgent | undefined;

			if (existingConversation) {
				const existing = await openH.durable.conversation(
					conversationId(existingConversation as never) as ConversationIdParam,
					ctx,
				);
				if (existing) {
					const existingAgent = await existing.agent(ctx);
					// Reuse healthy prior transcript; if the conversation predates Cyber extension activation
					// (selected extensions frozen without it), fall through to create a fresh armed one instead.
					if (hasGraphTools(existingAgent.tools)) {
						await existing.configure(
							{
								instructions: tagged,
								maxTurns: maxTurns > 0 ? maxTurns : null,
								...(model ? { model } : {}),
							},
							ctx,
						);
						conv = existing;
						convAgent = await existing.agent(ctx);
					}
				}
			}

			if (!conv) {
				// Fall back to the session's root conversation model when no session-wide default model is set
				// (e.g. model chosen on main conversation only); ownerless conversations don't inherit main's agent.
				const created = await openH.durable.createConversation(
					{
						ownership: { kind: "ownerless" },
						agent: {
							...(model ? { model } : rootAgent.model ? { model: rootAgent.model } : {}),
							...(maxTurns > 0 ? { maxTurns } : {}),
							instructions: tagged,
						},
					},
					ctx,
				);
				// Verify the created conversation actually selected Cyber extension tools; retry create once after
				// a short readiness wait if a concurrent part recompute had not yet published into default selection.
				let createdAgent = await created.agent(ctx);
				if (!hasGraphTools(createdAgent.tools) && Date.now() < deadline) {
					await sleep(300);
					await openH.ready(ctx);
					await created.configure(
						{
							instructions: tagged,
							maxTurns: maxTurns > 0 ? maxTurns : null,
							...(model ? { model } : rootAgent.model ? { model: rootAgent.model } : {}),
						},
						ctx,
					);
					createdAgent = await created.agent(ctx);
				}
				if (!hasGraphTools(createdAgent.tools)) {
					throw new Error("Cyber 图工具扩展尚未在该会话 worker 上生效，已取消创建未装备工具的蜂群会话");
				}
				conv = created;
				convAgent = createdAgent;
			}

			// The planner and every worker are official subagents of the session, so the SubagentsBar, the agent list
			// and the SubagentPane (live transcript, composer) show them; a reused conversation keeps or regains its row.
			if (!conv || !convAgent) throw new Error("cyber worker-exec: no swarm conversation to register");
			const key = conversationKey(conv.id);
			const name = swarmAgentName(role, runId, role === "worker" ? { num: intentNum, nodeId } : undefined);
			await registerSwarmAgent(openH, settings, key, name, rowModel(convAgent.model, convAgent.thinkingLevel), ctx);
			return { conversation: String(key) };
		},
		archiveRun: async ({ runId }, ctx) => {
			const openH = await open(ctx);
			const prefix = runNamePrefix(runId);
			return {
				archived: await archiveSwarmAgents(openH, settings, (name) => name.startsWith(prefix), ctx),
			};
		},
		archiveIntent: async ({ runId, conversation }, ctx) => {
			const openH = await open(ctx);
			const key = conversationKey(conversationId(conversation as never));
			const name = subagentsOf(settings)?.conversations.get(key)?.name;
			const prefix = runNamePrefix(runId);
			const archived =
				typeof name === "string" && name.startsWith(prefix)
					? await archiveSwarmAgents(openH, settings, (candidate) => candidate === name, ctx)
					: 0;
			return { archived };
		},
		runTurn: async ({ conversation, text, requestId, timeoutMs }, ctx) => {
			const openH = await open(ctx);
			await openH.ready(ctx);
			const conv = await openH.durable.conversation(
				conversationId(conversation as never) as ConversationIdParam,
				ctx,
			);
			if (!conv) {
				return { status: "unanswered", reason: "no_conversation", detail: "会话不存在", text: "" };
			}

			let beforeAssistants = 0;
			try {
				const beforeView = (await conv.context(ctx)) as unknown as { messages?: readonly unknown[] };
				beforeAssistants = Array.isArray(beforeView.messages)
					? beforeView.messages.filter((m) => (m as { role?: unknown } | null)?.role === "assistant").length
					: 0;
			} catch {
				beforeAssistants = 0;
			}
			const abortRun = () => {
				void conv.abort(BACKGROUND_CONTEXT).catch(() => {});
			};
			ctx.abortSignal?.addEventListener("abort", abortRun, { once: true });
			let subId: SubmissionId;
			try {
				subId = await openH.submit(conversation as never, { text, requestId, author: pluginAuthor }, ctx);
			} catch (err) {
				ctx.abortSignal?.removeEventListener("abort", abortRun);
				throw err;
			}
			const sub = await openH.durable.submission(subId, ctx);
			if (!sub) {
				return { status: "unanswered", reason: "no_submission", detail: "提交记录不存在", text: "" };
			}

			let timedOut = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs !== undefined && timeoutMs > 0) {
				timer = setTimeout(() => {
					timedOut = true;
					void conv.abort(BACKGROUND_CONTEXT).catch(() => {});
				}, timeoutMs);
				timer.unref?.();
			}

			let status: "done" | "unanswered" = "unanswered";
			let reason = "";
			let detail = "";
			try {
				const rec = await sub.wait(ctx);
				status = rec.status === "done" ? "done" : "unanswered";
				const raw = rec as { reason?: unknown; detail?: unknown };
				reason = typeof raw.reason === "string" ? raw.reason : "";
				detail = detailString(raw.detail);
			} catch (err) {
				status = "unanswered";
				reason = timedOut ? "timeout" : "aborted";
				detail = errorText(err);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				ctx.abortSignal?.removeEventListener("abort", abortRun);
			}

			let lastText = "";
			try {
				const view = await conv.context(ctx);
				lastText = lastAssistantText((view as { messages?: unknown }).messages, beforeAssistants);
			} catch {
				// Keep empty text if transcript read fails after settlement.
			}

			if (timedOut) {
				status = "unanswered";
				reason = "timeout";
			}
			return {
				status,
				reason: reason || (status === "done" ? "done" : "unknown"),
				detail,
				text: lastText,
			};
		},

		steer: async ({ conversation, text, requestId }, ctx) => {
			const openH = await open(ctx);
			await openH.ready(ctx);
			const conv = await openH.durable.conversation(
				conversationId(conversation as never) as ConversationIdParam,
				ctx,
			);
			if (!conv) return { ok: false };
			const live = await openH.durable.snapshot(LiveDoc, conv.id, ctx);
			// Only steer an actively running turn: an idle worker would start an untracked run that nobody awaits.
			if (live?.run === undefined) return { ok: false };
			await openH.submit(conversation as never, { text, requestId, author: pluginAuthor, whenBusy: "steer" }, ctx);
			return { ok: true };
		},

		stopConversation: async ({ conversation }, ctx) => {
			const openH = await open(ctx);
			await openH.ready(ctx);
			const conv = await openH.durable.conversation(
				conversationId(conversation as never) as ConversationIdParam,
				ctx,
			);
			if (!conv) return { stopped: false };
			const live = await openH.durable.snapshot(LiveDoc, conv.id, ctx);
			if (live?.run !== undefined) {
				try {
					await conv.abort(ctx);
					return { stopped: true };
				} catch {
					return { stopped: false };
				}
			}
			return { stopped: false };
		},
	};
}

/** Serves the worker-exec RPC on the session worker, over its open harness and the subagent registry it follows. */
export function serveCyberWorkerExec(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		CyberWorkerExec,
		(_params, _principal, _admitted, self) =>
			makeWorkerExecHandlers({
				harness: self.registry(SessionHarness),
				settings: self.registry(SessionSettings),
			}),
		{ admit: cyberWorkerExecAdmit },
	);
}
