// Server-only worker execution RPC served on the session worker host: opens or reuses planner/worker
// conversations with persistent role markers, runs turns to settlement (with timeout abort), steers and stops.

import {
	BACKGROUND_CONTEXT,
	type Context,
	type FacetHost,
	type PiRoamPrincipal,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, type InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { LiveDoc, type SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { cyberPlugin } from "../../plugin.ts";
import { CyberWorkerExec, cyberWorkerExecAdmit } from "./contracts.ts";
import { parseGraphRoleMarker, plannerRoleMarker, workerRoleMarker } from "./rules.ts";

type ConversationIdParam = Parameters<OpenHarness["durable"]["conversation"]>[0];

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

export function serveCyberWorkerExec(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		CyberWorkerExec,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const open = async (ctx: Context): Promise<OpenHarness> => {
				const v = await until(harness, (x) => x !== undefined, ctx);
				if (!v) throw new Error("SessionHarness unavailable");
				return v;
			};

			return {
				openConversation: async (
					{ runId, nodeId, role, instructions, maxTurns, existingConversation, model },
					ctx,
				) => {
					let tagged = instructions;
					if (!parseGraphRoleMarker(tagged)) {
						const marker =
							role === "planner" ? plannerRoleMarker(runId) : workerRoleMarker(runId, nodeId ?? "unknown");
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

					if (existingConversation) {
						const conv = await openH.durable.conversation(
							conversationId(existingConversation as never) as ConversationIdParam,
							ctx,
						);
						if (conv) {
							const convAgent = await conv.agent(ctx);
							// Reuse healthy prior transcript; if the conversation predates Cyber extension activation
							// (selected extensions frozen without it), fall through to create a fresh armed one instead.
							if (hasGraphTools(convAgent.tools)) {
								await conv.configure(
									{
										instructions: tagged,
										maxTurns: maxTurns > 0 ? maxTurns : null,
										...(model ? { model } : {}),
									},
									ctx,
								);
								return { conversation: String(existingConversation) };
							}
						}
					}

					// Fall back to the session's root conversation model when no session-wide default model is set
					// (e.g. model chosen on main conversation only); ownerless conversations don't inherit main's agent.
					const conv = await openH.durable.createConversation(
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
					let createdAgent = await conv.agent(ctx);
					if (!hasGraphTools(createdAgent.tools) && Date.now() < deadline) {
						await sleep(300);
						await openH.ready(ctx);
						await conv.configure(
							{
								instructions: tagged,
								maxTurns: maxTurns > 0 ? maxTurns : null,
								...(model ? { model } : rootAgent.model ? { model: rootAgent.model } : {}),
							},
							ctx,
						);
						createdAgent = await conv.agent(ctx);
					}
					if (!hasGraphTools(createdAgent.tools)) {
						throw new Error("Cyber 图工具扩展尚未在该会话 worker 上生效，已取消创建未装备工具的蜂群会话");
					}
					return { conversation: String(conversationKey(conv.id)) };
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
					await openH.submit(
						conversation as never,
						{ text, requestId, author: pluginAuthor, whenBusy: "steer" },
						ctx,
					);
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
		},
		{ admit: cyberWorkerExecAdmit },
	);
}
