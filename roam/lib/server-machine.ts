// Resolves an ExecutionEnv on a machine for server-side GUI methods, enforcing the machine rule for the caller.

import { homedir } from "node:os";
import type { Context, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type ExecutionEnv, NodeExecutionEnv, Things } from "@earendil-works/pi-roam/v1/server";
import type { MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import {
	machineAnswer,
	machineAvailable,
	machineDenial,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";

/** Handle holder for MachineConnections so registries are read lazily at call time, never during activation. */
export type MachineKeepGetter = () => MachineKeep | undefined;

export function createMachineKeepGetter(registryHandle: { value: MachineKeep }): MachineKeepGetter {
	return () => registryHandle.value;
}

/**
 * Gets an ExecutionEnv for GUI methods on server.ts:
 * - When `environments` serves MachineConnections and a real machine thing id is given, reaches it through Pi Roam's
 *   keeper and checks the calling person/agent against the machine rule (Use for people, Work for agents).
 * - Falls back to a local NodeExecutionEnv only when environments is absent (e.g. kindServer tests) or machineId is
 *   explicitly `"local"`; never silently falls back to local when a named remote machine fails to connect.
 */
export async function machineEnvForGui(
	getKeep: MachineKeepGetter | undefined,
	workspace: WorkspaceId,
	machineId: string,
	caller: { kind: "person" | "agent" | "server"; person?: unknown; session?: unknown },
	ctx: Context & { get: (type: typeof Things, params: Record<never, never>) => Promise<unknown> },
	fallbackCwd?: string,
): Promise<{ env: ExecutionEnv; localFallback: boolean }> {
	let keep: MachineKeep | undefined;
	try {
		keep = getKeep?.();
	} catch {
		keep = undefined;
	}
	if (machineId !== "local" && machineId !== "" && keep) {
		const things = (await ctx.get(Things, {})) as Parameters<typeof reachMachine>[0];
		const typedCaller = caller as Parameters<typeof machineAnswer>[3];
		const answer = await machineAnswer(things, workspace, machineId as ThingId, typedCaller, ctx);
		if (!machineAvailable(typedCaller, answer)) {
			const denial = machineDenial(machineId as ThingId, typedCaller, answer);
			const err = new Error(denial?.text ?? "此机器不可用于当前调用者") as Error & { messageText?: string };
			err.message = denial?.text ?? "此机器不可用于当前调用者";
			throw err;
		}
		const host = await reachMachine(things, keep, workspace, machineId as ThingId, ctx);
		if (!host) throw new Error(`无法连接到指定机器 ${machineId}（不在此处或没有连接器）`);
		return { env: host.env, localFallback: false };
	}
	return { env: new NodeExecutionEnv({ cwd: fallbackCwd ?? process.cwd() }), localFallback: true };
}

export { homedir };
export type ServerCaller = Parameters<typeof machineAnswer>[3];
