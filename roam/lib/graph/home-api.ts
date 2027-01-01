// Read-only server RPC listing recent Swarm runs visible to the caller (each checked against the caller's
// own CyberSessionKind read access, so another person's private tasks are never exposed on Home).

import type { FacetHost, ThingId } from "@earendil-works/pi-roam/v1";
import {
	type Admission,
	type Admit,
	allow,
	type Context,
	constant,
	deny,
	int,
	method,
	obj,
	opt,
	type PiRoamPrincipal,
	Server,
	unknown,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { CyberSessionKind } from "../../contract.ts";
import { cyberPlugin } from "../../plugin.ts";
import { CyberGraphStore } from "./contracts.ts";
import type { RunRow } from "./types.ts";

export const CyberHomeTasks = cyberPlugin.remote("home-tasks", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		list: method(obj({ limit: opt(int({ min: 1, max: 100 })) }), unknown()),
	},
});

const ALLOWED: Admission<Record<string, never>> = allow({});
const DENIED: Admission<never> = deny("cyber home-tasks: admission not allowed");

const homeTasksAdmit: Admit<typeof CyberHomeTasks, PiRoamPrincipal> = (_params, principal) =>
	constant(
		principal.kind === "person" || principal.kind === "server" || principal.kind === "worker" ? ALLOWED : DENIED,
	);

export interface HomeTaskItem {
	runId: string;
	session: string;
	thing: string;
	goal: string;
	mode: string;
	status: string;
	note: string;
	updatedAt: number;
}

export function serveCyberHomeTasksOnServer(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		CyberHomeTasks,
		(_params, _principal, _admitted, self) => {
			const store = self.get(CyberGraphStore, {}) as unknown as {
				listRuns: (args: { input: unknown }, ctx: Context) => Promise<unknown>;
				updateRun: (
					args: { input: { runId: string; patch: Record<string, unknown> } },
					ctx: Context,
				) => Promise<unknown>;
			};
			return {
				list: async (args, ctx) => {
					const limit = args.limit ?? 30;
					const runs = (await store.listRuns({ input: { limit: Math.max(limit, 30) } }, ctx)) as RunRow[];
					const out: HomeTaskItem[] = [];
					for (const r of runs) {
						if (out.length >= limit) break;
						// Every run is read through its session's Cyber thing: a run without one (made before the thing was
						// required) is nobody's to list, and a reader who cannot hold that thing does not see the run.
						if (r.thing && ctx.principal?.kind !== "server") {
							try {
								const ref = (await ctx.get(
									CyberSessionKind.contract,
									{
										workspace: r.session as WorkspaceId,
										thing: r.thing as ThingId,
									} as never,
									{ readyTimeout: 1500 },
								)) as unknown as { cyber?: { value: unknown } };
								if (!ref.cyber?.value) continue;
							} catch (error) {
								// No access, or the session is gone: a run still marked running in a session that no longer
								// exists has no engine behind it and is stopped here, so it stops counting as live work.
								const gone = /not found|no such|unknown|does not exist|missing/i.test(String(error));
								if (r.status === "running" && gone) {
									try {
										await store.updateRun(
											{
												input: {
													runId: r.id,
													patch: {
														status: "stopped",
														paused: false,
														completedAt: Date.now(),
														note: "会话已删除，运行停止",
													},
												},
											},
											ctx,
										);
									} catch {
										// stays as it is
									}
								}
								continue;
							}
						}
						out.push({
							runId: r.id,
							session: r.session,
							thing: r.thing,
							goal: r.goal,
							mode: r.mode,
							status: r.status,
							note: r.note,
							updatedAt: r.updatedAt,
						});
					}
					return JSON.parse(JSON.stringify(out)) as HomeTaskItem[];
				},
			};
		},
		{ admit: homeTasksAdmit },
	);
}
