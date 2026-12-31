// Async ExecutionEnv persistence wrapper around the pure BlackboardIndex state machine.
// All mutating operations are serialized per instance, so concurrent swarm workers never lose updates.

import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { BlackboardQueryFilter } from "../../src/shared/swarm/blackboard-core.ts";
import { BlackboardIndex, type BlackboardOpResult } from "../../src/shared/swarm/blackboard-core.ts";
import { appendLineEnv, ensureDirEnv, writeJsonEnv, writeTextEnv } from "./env-fs.ts";

type ResEvents = BlackboardOpResult<{ event?: unknown }>;

export class EnvBlackboard {
	readonly runId: string;
	readonly workspaceDir: string;
	readonly runDir: string;
	readonly index: BlackboardIndex;
	private readonly env: ExecutionEnv;
	private readonly context: Context;
	private tail: Promise<unknown> = Promise.resolve();

	constructor(env: ExecutionEnv, workspaceDir: string, runId: string, context: Context) {
		this.env = env;
		this.workspaceDir = workspaceDir;
		this.runId = runId;
		this.runDir = posix.join(workspaceDir, ".cyber", "swarm", runId);
		this.context = context;
		this.index = new BlackboardIndex({ runId, workspaceDir });
	}

	get eventsPath(): string {
		return posix.join(this.runDir, "events.jsonl");
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.tail.then(fn, fn);
		this.tail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async persist(events: ResEvents["events"], spills: ResEvents["spills"]): Promise<void> {
		await ensureDirEnv(this.env, this.runDir, this.context);
		for (const ev of events ?? []) {
			await appendLineEnv(this.env, this.eventsPath, JSON.stringify(ev), this.context);
		}
		for (const spill of spills ?? []) {
			await writeTextEnv(this.env, posix.join(this.workspaceDir, spill.relPath), spill.content, this.context);
		}
		await this.saveSnapshot();
	}

	async saveSnapshot(): Promise<void> {
		await writeJsonEnv(this.env, posix.join(this.runDir, "snapshot.json"), this.index.getSnapshot(), this.context);
	}

	private strip<T extends object>(res: T): Omit<T, "events" | "spills"> {
		const { events: _e, spills: _s, ...rest } = res as T & { events?: unknown; spills?: unknown };
		return rest as Omit<T, "events" | "spills">;
	}

	postFact(input: Parameters<BlackboardIndex["postFact"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.postFact(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	claim(input: Parameters<BlackboardIndex["claim"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.claim(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	release(input: Parameters<BlackboardIndex["release"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.release(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	releaseAllForWorker(workerId: string, reason = "worker_exit") {
		return this.serialize(async () => {
			const res = this.index.releaseAllForWorker(workerId, reason);
			await this.persist(res.events, res.spills);
			return res.released;
		});
	}

	postLead(input: Parameters<BlackboardIndex["postLead"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.postLead(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	postProposal(input: Parameters<BlackboardIndex["postProposal"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.postProposal(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	postDirective(input: Parameters<BlackboardIndex["postDirective"]>[0]) {
		return this.serialize(async () => {
			const res = this.index.postDirective(input);
			await this.persist(res.events, res.spills);
			return this.strip(res);
		});
	}

	updateProposalStatus(seq: number, status: "pending" | "applied" | "rejected") {
		return this.serialize(async () => {
			const res = this.index.updateProposalStatus(seq, status) as Record<string, unknown> | null;
			if (res && Array.isArray(res.events)) {
				await this.persist(res.events as ResEvents["events"], (res.spills ?? []) as ResEvents["spills"]);
				const { events: _e, spills: _s, ...rest } = res;
				return rest as { proposal?: unknown } & Record<string, unknown>;
			}
			await this.saveSnapshot();
			return res;
		});
	}

	query(filter?: BlackboardQueryFilter) {
		return this.index.query(filter);
	}

	getDeltaForWorker(workerId: string, role: string, subscribedTopics: readonly string[] = ["*"]) {
		return this.index.getDeltaForWorker(workerId, role, subscribedTopics);
	}

	getSnapshot() {
		return this.index.getSnapshot();
	}
}
