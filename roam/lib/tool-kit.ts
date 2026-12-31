// Helpers adapting Cyber tools to Pi Roam direct harness tools while reusing TypeBox parameter schemas.

import type { Context, JsonValue, Static } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, ToolPark } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, type HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";

export interface CyberTextReply {
	text: string;
	details?: JsonValue;
	isError?: boolean;
}

export interface ToolApiSurface {
	callId: string;
	conversationId: string;
	caller: "model" | "tools";
	env?: ExecutionEnv;
	output(chunk: string): void;
	memo<T extends JsonValue>(name: string, context: Context): Promise<T | undefined>;
	memo<T extends JsonValue>(name: string, candidate: T, context: Context): Promise<T>;
	readSignal<_T>(token: unknown, key: string, context: Context): Promise<unknown>;
	executeTool(
		name: string,
		args: Record<string, unknown>,
		context: Context,
		options?: { key?: string; progress?: boolean; wait?: boolean },
	): Promise<unknown>;
}

/** Wraps a shared implementation into a direct Pi Roam tool keeping its original name and schema. */
export function cyberDirectTool<P extends object>(spec: {
	name: string;
	description: string;
	parameters: P;
	scope?: "main";
	replay?: "safe" | "unsafe";
	run: (
		args: Static<P>,
		api: ToolApiSurface,
		context: Context,
	) => Promise<CyberTextReply | ToolPark> | CyberTextReply | ToolPark;
}): HarnessTool {
	const registration = {
		name: spec.name,
		direct: true as const,
		description: spec.description,
		parameters: spec.parameters,
		...(spec.scope === undefined ? {} : { scope: spec.scope }),
		...(spec.replay === undefined ? {} : { replay: spec.replay }),
		execute: async (args: unknown, api: ToolApiSurface, context: Context) => {
			try {
				const out = await spec.run(args as Static<P>, api, context);
				if ("kind" in out && (out.kind === "sleep" || out.kind === "wait")) return out;
				return {
					output: [{ type: "text" as const, text: out.text }],
					...(out.details === undefined ? {} : { details: out.details }),
					...(out.isError ? { isError: true } : {}),
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					isError: true,
					output: [{ type: "text" as const, text: `错误: ${message}` }],
					details: { error: message } as JsonValue,
				};
			}
		},
	};
	return defineTool(registration as never) as unknown as HarnessTool;
}

export function textReply(text: string, details?: JsonValue, isError?: boolean): CyberTextReply {
	return { text, ...(details === undefined ? {} : { details }), ...(isError ? { isError: true } : {}) };
}

export function requireEnv(api: ToolApiSurface): ExecutionEnv {
	if (!api.env) throw new Error("当前会话没有可用的执行机器（请先选择 machine/location 并给会话机器 Work 权限）。");
	return api.env;
}
