// Worker-side helpers for reading and updating the session's CyberSessionKind through chord scopes.

import type { Context, Ctx, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
	getThingWith,
	type HeldThing,
	makeAsAgents,
	type SessionObjects,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { type CyberEnterInput, CyberSessionKind, type CyberSessionThingId, type CyberStateData } from "../contract.ts";

export type CyberHeld = HeldThing<typeof CyberSessionKind>;
type EditRef = Awaited<ReturnType<typeof getThingWith<typeof CyberSessionKind, "edit">>>;

export function nearestCyber(things: readonly CyberHeld[]): CyberHeld | undefined {
	return things.at(-1);
}

export async function withCyberEdit<T>(
	thing: CyberSessionThingId,
	context: Context,
	fn: (ref: EditRef, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return chord(async (ctx) => {
		const ref = await getThingWith(CyberSessionKind, thing, "edit", ctx);
		return fn(ref, ctx);
	}, context);
}

export async function readCyberState(thing: CyberSessionThingId, context: Context): Promise<CyberStateData> {
	return withCyberEdit(thing, context, async (ref) => JSON.parse(JSON.stringify(ref.cyber.value)) as CyberStateData);
}

export async function ensureCyberThing(
	objects: SessionObjects,
	things: readonly CyberHeld[],
	enter: CyberEnterInput,
	context: Context,
): Promise<{ id: CyberSessionThingId; data: CyberStateData; created: boolean }> {
	const existing = nearestCyber(things);
	if (existing !== undefined) {
		const data = await withCyberEdit(existing.thing, context, (ref, ctx) => ref.enter(enter, ctx));
		return { id: existing.thing, data, created: false };
	}
	return chord(async (ctx) => {
		const id = await makeAsAgents(
			objects.here,
			undefined,
			CyberSessionKind,
			{
				name: enter.engagementName || "Cyber session",
				input: { mode: enter.mode, workspaceDir: enter.workspaceDir, engagementName: enter.engagementName },
			},
			ctx,
		);
		const ref = await getThingWith(CyberSessionKind, id, "edit", ctx);
		const data = await ref.enter(enter, ctx);
		return { id, data, created: true };
	}, context);
}
