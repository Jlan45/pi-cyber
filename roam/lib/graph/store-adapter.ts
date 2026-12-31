// Typed adapter bridging GraphBackend + ExtraStoreApi calls to the CyberGraphStore local Chord contract.

import type { Context, Ctx, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { ExtraStoreApi, GraphBackend } from "./backend.ts";
import { CYBER_GRAPH_STORE_METHODS } from "./contracts.ts";

export type GraphStoreBackend = GraphBackend & ExtraStoreApi;

export function graphBackendFromStore(
	getStore: () => unknown,
	ctx: () => Ctx<PiRoamPrincipal> | Context,
): GraphStoreBackend {
	const call = (name: string, input: unknown) => {
		const wire = getStore() as Record<string, (args: { input: unknown }, c: Context) => Promise<unknown>>;
		const fn = wire[name];
		if (typeof fn !== "function") throw new Error(`CyberGraphStore method not served: ${name}`);
		return fn({ input }, ctx() as Context);
	};
	const out: Record<string, (input: unknown) => Promise<unknown>> = {};
	for (const name of CYBER_GRAPH_STORE_METHODS) {
		out[name] = (input) => call(name, input);
	}
	return out as unknown as GraphStoreBackend;
}
