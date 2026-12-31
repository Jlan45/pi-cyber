// Server side of CyberSessionKind: one thingValue per session's Cyber thing, kept and retired by the base.

import { type Ctx, defineFacet, type PiRoamPrincipal, type Static } from "@earendil-works/pi-roam/v1";
import { serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	CyberBashApproval,
	type CyberEnterInput,
	CyberScopeApproval,
	type CyberScopeChange,
	CyberSessionKind,
	type CyberStateData,
	CyberStateData as CyberStateSchema,
	DEFAULT_CYBER_STATE,
} from "./contract.ts";
import { cyberPlugin } from "./plugin.ts";

type StateData = Static<typeof CyberStateData>;
type EnterArgs = Static<typeof CyberEnterInput>;
type ScopeArgs = Static<typeof CyberScopeChange>;

const StateValue = cyberPlugin.thingValue(CyberSessionKind, "cyber-state", {
	version: 1,
	schema: CyberStateSchema,
	empty: DEFAULT_CYBER_STATE,
});

export default defineFacet((host, self) => {
	serveRequestTypes(self, [CyberBashApproval, CyberScopeApproval]);
	thingServer(host, CyberSessionKind, {
		values: [StateValue],
		making: async ({ thing, input }, ctx) => {
			await StateValue.start(
				thing,
				{
					...DEFAULT_CYBER_STATE,
					...(input.mode === undefined ? {} : { mode: input.mode }),
					...(input.workspaceDir === undefined ? {} : { workspaceDir: input.workspaceDir }),
					...(input.engagementName === undefined ? {} : { engagementName: input.engagementName }),
				},
				ctx,
			);
		},
		implement: ({ thing, self }) => {
			const value = StateValue.at(self, thing);
			const change = async (fn: (current: StateData) => StateData, ctx: Ctx<PiRoamPrincipal>) => {
				await value.update((current) => fn(current), ctx);
				// Read committed value after the transaction and detach to plain JSON (never return draft proxies).
				return JSON.parse(JSON.stringify(value.value.value)) as StateData;
			};
			return {
				cyber: () => value.value,
				enter: (args: EnterArgs, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							mode: args.mode,
							workspaceDir: args.workspaceDir,
							engagementName: args.engagementName,
							...(args.machineId === undefined ? {} : { machineId: args.machineId }),
							...(args.runtimeName === undefined ? {} : { runtimeName: args.runtimeName }),
						}),
						ctx,
					),
				setMode: (args: { mode: StateData["mode"] }, ctx: Ctx<PiRoamPrincipal>) =>
					change((current) => ({ ...current, mode: args.mode }), ctx),
				off: (_args: Record<never, never>, ctx: Ctx<PiRoamPrincipal>) =>
					change((current) => ({ ...current, mode: "off" }), ctx),
				setScope: (args: ScopeArgs, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							...(args.inScope === undefined ? {} : { inScope: args.inScope }),
							...(args.outOfScope === undefined ? {} : { outOfScope: args.outOfScope }),
							...(args.allowAlways === undefined ? {} : { allowAlways: args.allowAlways }),
							...(args.authorization === undefined ? {} : { authorization: args.authorization }),
							...(args.noiseProfile === undefined ? {} : { noiseProfile: args.noiseProfile }),
							...(args.enforcement === undefined ? {} : { enforcement: args.enforcement }),
							...(args.notes === undefined ? {} : { scopeNotes: args.notes }),
						}),
						ctx,
					),
				setRuntime: (args: { runtimeName: string; machineId?: string }, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							runtimeName: args.runtimeName,
							...(args.machineId === undefined ? {} : { machineId: args.machineId }),
						}),
						ctx,
					),
				addTarget: (args: { target: StateData["targets"][number] }, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							targets: [...current.targets.filter((t) => t.path !== args.target.path), args.target].slice(-500),
						}),
						ctx,
					),
				reportSwarm: (
					args: { runId: string; status: StateData["swarmStatus"]; summary: string },
					ctx: Ctx<PiRoamPrincipal>,
				) =>
					change(
						(current) => ({
							...current,
							swarmRunId: args.runId,
							swarmStatus: args.status,
							swarmSummary: args.summary,
						}),
						ctx,
					),
			};
		},
	});
});
