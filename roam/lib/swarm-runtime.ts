// Per-session Swarm runtime state on a Pi Roam worker: blackboard instances, run records and worker bindings.

import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import { EnvBlackboard } from "./blackboard-env.ts";
import { ensureDirEnv, existsEnv, writeJsonEnv, writeTextEnv } from "./env-fs.ts";
import { RoamMcpPool } from "./mcp-pool.ts";
import { RefreshBus } from "./refresh-bus.ts";

export type SwarmModeRoam = "pentest" | "reverse";
export type WorkerRunState = "queued" | "starting" | "running" | "completed" | "failed" | "cancelled";

export interface SwarmWorkerBinding {
	workerId: string;
	agentName: string;
	role: string;
	mode: SwarmModeRoam;
	runId: string;
	conversationId?: string;
	subScope?: string[];
	subscribedTopics: string[];
	focusArea?: string;
	targetName?: string;
	title: string;
	prompt: string;
	maxTurns?: number;
	timeoutSec: number;
	model?: string;
	thinkingLevel?: string;
	status: WorkerRunState;
	lastReport: string;
	/** Durable submission id of the initial task for GUI-spawned conversation workers. */
	submissionId?: string;
	/** True when spawned directly by the GUI operation loop (plain Durable conversation, no subagent carrier). */
	guiOwned?: boolean;
}

export interface SwarmRunRecord {
	runId: string;
	goal: string;
	mode: SwarmModeRoam;
	workspaceDir: string;
	status: "running" | "completed" | "failed" | "cancelled";
	maxConcurrency: number;
	workers: Map<string, SwarmWorkerBinding>;
	queue: string[];
	startedAt: string;
	finishedAt?: string;
}

export class SwarmRoamRuntime {
	readonly pool: RoamMcpPool;
	readonly bus = new RefreshBus();
	readonly boards = new Map<string, EnvBlackboard>();
	readonly runs = new Map<string, SwarmRunRecord>();
	/** Run ids dispatched directly from the GUI operation runner (ownerless Durable workers). */
	readonly guiRunIds = new Set<string>();
	readonly byConversation = new Map<string, SwarmWorkerBinding>();
	/** Remembered sample name per MCP server so GUI cards can show which target it serves. */
	readonly mcpTargetNames = new Map<string, string>();
	/** Latest environment check report per MCP server (pool.check spawns a probe without mutating pool entries). */
	readonly mcpCheckReports = new Map<string, string>();
	lastWorkspaceDir = "";
	lastRunId = "";

	constructor(starter: MachineProcessStarter) {
		this.pool = new RoamMcpPool({ starter });
	}

	workerOf(conversationId: string): SwarmWorkerBinding | undefined {
		return this.byConversation.get(conversationId);
	}

	registerConversation(conversationId: string | undefined, binding: SwarmWorkerBinding): void {
		if (!conversationId) return;
		binding.conversationId = conversationId;
		this.byConversation.set(conversationId, binding);
	}

	async board(env: ExecutionEnv, workspaceDir: string, runId: string, context: Context): Promise<EnvBlackboard> {
		const key = `${workspaceDir}::${runId}`;
		const existing = this.boards.get(key);
		if (existing) return existing;
		const board = new EnvBlackboard(env, workspaceDir, runId, context);
		await ensureDirEnv(env, board.runDir, context);
		if (!(await existsEnv(env, board.eventsPath, context))) {
			await writeTextEnv(env, board.eventsPath, "", context);
		}
		this.boards.set(key, board);
		return board;
	}

	async persistRun(env: ExecutionEnv, run: SwarmRunRecord, context: Context): Promise<void> {
		const summary = {
			runId: run.runId,
			goal: run.goal,
			mode: run.mode,
			workspaceDir: run.workspaceDir,
			status: run.status,
			maxConcurrency: run.maxConcurrency,
			startedAt: run.startedAt,
			...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
			workers: [...run.workers.values()].map((w) => ({
				workerId: w.workerId,
				agentName: w.agentName,
				role: w.role,
				title: w.title,
				status: w.status,
				lastReport: w.lastReport.slice(0, 500),
			})),
		};
		await writeJsonEnv(env, posix.join(run.workspaceDir, ".cyber", "swarm", run.runId, "run.json"), summary, context);
	}
}
