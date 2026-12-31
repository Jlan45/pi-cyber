// Server-only worker execution RPC served on the session worker host: opens or reuses planner/worker
// conversations with persistent role markers, runs turns to settlement (with timeout abort), steers and stops.

import { type Context, type FacetHost, type PiRoamPrincipal, until } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, type InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { LiveDoc } from "@earendil-works/pi-roam/v1/worker";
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

function lastAssistantText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i] as { role?: unknown; content?: unknown } | null;
		if (!m || m.role !== "assistant") continue;
		if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
		if (Array.isArray(m.content)) {
			const texts = m.content
				.map((p) =>
					p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
						? (p as { text: string }).text
						: "",
				)
				.filter(Boolean);
			const joined = texts.join("\n").trim();
			if (joined) return joined;
		}
	}
	return "";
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
				openConversation: async ({ runId, nodeId, role, instructions, maxTurns, existingConversation }, ctx) => {
					let tagged = instructions;
					if (!parseGraphRoleMarker(tagged)) {
						const marker =
							role === "planner" ? plannerRoleMarker(runId) : workerRoleMarker(runId, nodeId ?? "unknown");
						tagged = `${marker}\n${tagged}`;
					}
					const openH = await open(ctx);
					await openH.ready(ctx);

					if (existingConversation) {
						const conv = await openH.durable.conversation(
							conversationId(existingConversation as never) as ConversationIdParam,
							ctx,
						);
						if (conv) {
							await conv.configure({ instructions: tagged, maxTurns: maxTurns > 0 ? maxTurns : null }, ctx);
							return { conversation: String(existingConversation) };
						}
					}

					const conv = await openH.durable.createConversation(
						{
							ownership: { kind: "ownerless" },
							agent: {
								...(maxTurns > 0 ? { maxTurns } : {}),
								instructions: tagged,
							},
						},
						ctx,
					);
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

					const subId = await openH.submit(conversation as never, { text, requestId, author: pluginAuthor }, ctx);
					const sub = await openH.durable.submission(subId, ctx);
					if (!sub) {
						return { status: "unanswered", reason: "no_submission", detail: "提交记录不存在", text: "" };
					}

					let timedOut = false;
					let timer: ReturnType<typeof setTimeout> | undefined;
					if (timeoutMs !== undefined && timeoutMs > 0) {
						timer = setTimeout(() => {
							timedOut = true;
							void conv.abort(ctx).catch(() => {});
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
					}

					let lastText = "";
					try {
						const view = await conv.context(ctx);
						lastText = lastAssistantText((view as { messages?: unknown }).messages);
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
