// Pi Roam worker facet: Cyber tools, prompt sections and guardrail hooks shaped by the session's CyberSessionKind.

import { type Context, contribute, defineFacet, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { defineExtension, section } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, type MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import type { SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	againAll,
	againWhen,
	HarnessPlugins,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { CyberSessionKind, type CyberStateData } from "./contract.ts";
import { BOARD_NAMESPACE, makeBlackboardHarnessTools } from "./lib/blackboard-tools.ts";
import type { CyberHeld } from "./lib/cyber-access.ts";
import { makeCyberHooks } from "./lib/guards.ts";
import { buildCyberPromptSection } from "./lib/prompt-text.ts";
import { stateToScope } from "./lib/scope-io.ts";
import { SwarmRoamRuntime } from "./lib/swarm-runtime.ts";
import { makeCyberEnterTool, makeCyberOffTool } from "./lib/tools-enter.ts";
import { makePentestTools } from "./lib/tools-pentest.ts";
import { makeReverseTools, mcpNamespacesForPart, mcpPoolToolsFromPool } from "./lib/tools-reverse.ts";
import { makeSwarmCoordinatorTools } from "./lib/tools-swarm.ts";
import { startWorkerGuiOpsLoop } from "./lib/worker-ops.ts";
import { cyberPlugin } from "./plugin.ts";

const CYBER_SLASH_HELP = [
	"Pi Cyber slash-style commands: when a user's message starts with `/cyber` (for example `/cyber pentest`, `/cyber reverse ./app.apk`, `/cyber off`, `/cyber status`), treat it as a Cyber workflow command (it is not a built-in slash command).",
	"- `/cyber pentest` or `/cyber reverse [path]`: call the `cyber_enter` tool with mode `pentest` or `reverse` and optional `target_path` (for a sample path after `reverse`).",
	"- `/cyber off`: call `cyber_off`.",
	"- `/cyber status`: read the current Cyber state (or call a status tool) and summarize workspace, mode, scope and targets concisely.",
	"Ordinary non-security messages must not trigger cyber_enter.",
].join("\n");

export default defineFacet((host, self) => {
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: cyberPlugin.id("cyber-slash-help"),
			sections: [section("cyber_slash_help", () => CYBER_SLASH_HELP)],
		}),
	]);
	// Host-lifetime object reads registries and owns the per-session MCP pool and swarm runtime.
	contribute(host, cyberPlugin.id("harness-runtime"), (self) => {
		const processes = self.registry(MachineProcesses);
		const starter: MachineProcessStarter = {
			start: (env, options, context) => processes.value.start(env, options, context),
		};
		const runtime = new SwarmRoamRuntime(starter);
		const sessionHarness = self.registry(SessionHarness);
		let currentNearest: CyberHeld | undefined;
		let effectGeneration = 0;

		const part = (things: readonly CyberHeld[], objects: SessionObjects) => {
			const nearest = things.at(-1);
			currentNearest = nearest;
			const readRef = nearest ? withTicks(nearest.ref, "read") : undefined;
			const mode = readRef?.cyber.value.mode ?? "off";
			const cyberWatch = readRef?.cyber;

			const currentState = (): CyberStateData | null => {
				const live = nearest ? withTicks(nearest.ref, "read")?.cyber.value : undefined;
				return live ?? null;
			};
			const resolveEnv = async (convId: string, context: Context): Promise<ExecutionEnv | undefined> => {
				const open = sessionHarness.value;
				if (!open) return undefined;
				const loc = await open.location(conversationKey(convId as never), context);
				if (!loc) return undefined;
				return open.env(loc, context);
			};

			const tools = [makeCyberEnterTool(objects, things as CyberHeld[]), makeCyberOffTool(things as CyberHeld[])];
			const namespaces: Array<{ name: string; description: string }> = [];
			let prompt: Array<{ key: string; render: () => string | undefined }> = [];
			let hooks: ReturnType<typeof makeCyberHooks> = [];

			if (nearest && (mode === "pentest" || mode === "reverse")) {
				if (mode === "pentest") tools.push(...makePentestTools({ objects, things: things as CyberHeld[] }));
				if (mode === "reverse") {
					tools.push(...makeReverseTools(runtime.pool, runtime.bus, things as CyberHeld[]));
					tools.push(...mcpPoolToolsFromPool(runtime.pool));
					namespaces.push(...mcpNamespacesForPart(runtime.pool));
				}
				tools.push(...makeSwarmCoordinatorTools(runtime, { objects, things: things as CyberHeld[] }));
				tools.push(...makeBlackboardHarnessTools(runtime));
				namespaces.push({ name: BOARD_NAMESPACE, description: "Cyber swarm shared blackboard tools" });
				prompt = [
					{
						key: "cyber-workspace",
						render: () => {
							const live = currentState();
							if (!live || live.mode === "off") return undefined;
							return buildCyberPromptSection(live, stateToScope(live));
						},
					},
				];
				hooks = makeCyberHooks({ runtime, currentState, resolveEnv });
			}

			return {
				tools,
				...(namespaces.length ? { namespaces } : {}),
				...(prompt.length ? { prompt } : {}),
				...(hooks.length ? { hooks } : {}),
				...(cyberWatch
					? {
							again: againAll(
								againWhen([cyberWatch], (c) => c),
								runtime.bus.subscribe,
							),
						}
					: { again: runtime.bus.subscribe }),
				effect: async (_h: unknown, context: Context) => {
					const generation = ++effectGeneration;
					startWorkerGuiOpsLoop({
						runtime,
						sessionHarnessReg: sessionHarness,
						effectContext: context,
						getHeld: () => currentNearest,
						isDisposed: () => context.abortSignal?.aborted === true || effectGeneration !== generation,
					});
					context.abortSignal?.addEventListener(
						"abort",
						() => {
							if (effectGeneration === generation) void runtime.pool.dispose();
						},
						{ once: true },
					);
				},
			};
		};

		thingHarness(self, CyberSessionKind, part);
	});
});
