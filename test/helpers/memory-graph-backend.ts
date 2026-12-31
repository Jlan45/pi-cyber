// In-memory GraphBackend for pure Node engine tests. Mirrors the Chord store's state transitions
// and CAS semantics (single-threaded synchronous claim/settle critical sections).

import type { CreateRunInput, GraphBackend } from "../../roam/lib/graph/backend.ts";
import {
	canonicalAsset,
	computeCoverage,
	countsFromNodes,
	deriveIntentOutcome,
	edgeId,
	intentDedupKey,
	outOfScopeAnchorHosts,
	renderOverviewText,
	sortFrontier,
	validateIntentParents,
} from "../../roam/lib/graph/rules.ts";
import type {
	ActivityRow,
	AddIntentsResult,
	AnchorRow,
	AssetRow,
	CoverageSummary,
	EdgeRel,
	EdgeRow,
	FindingRow,
	IntentInput,
	IntentOutcome,
	NodeKind,
	NodeRow,
	OutcomeStatus,
	PlannerOverview,
	RunAssetRow,
	RunRow,
	RunSnapshotInput,
	RunSnapshotView,
	RunStatus,
	TodoRow,
	TodoStatus,
	TraceHit,
} from "../../roam/lib/graph/types.ts";

type Param<M extends keyof GraphBackend> = Parameters<GraphBackend[M]>[0];

function copy<T>(value: T): T {
	return structuredClone(value);
}

function nowMs(): number {
	return Date.now();
}

export class MemoryGraphBackend implements GraphBackend {
	readonly events: string[] = [];
	/**
	 * Test instrumentation: activity rows a read had to look at one by one (a linear scan of the run's activity).
	 * Reads that go through the per-node index (`nodeDetail`, `activitySeqRange`, settle/recover) leave it at 0, so
	 * a test can assert they do not scan the whole run.
	 */
	activityRowsScanned = 0;
	private readonly runs = new Map<string, RunRow>();
	private readonly nodes = new Map<string, NodeRow>();
	private readonly edges = new Map<string, EdgeRow>();
	private readonly assets = new Map<string, AssetRow>();
	private readonly runAssets: RunAssetRow[] = [];
	private readonly anchors: AnchorRow[] = [];
	private readonly activity: ActivityRow[] = [];
	/** Mirrors the Chord table's by_node index: a node's rows in seq order. */
	private readonly activityByNode = new Map<string, ActivityRow[]>();
	private readonly todos = new Map<string, TodoRow>();
	private readonly findings = new Map<string, FindingRow>();
	private assetSeq = 0;
	private rowSeq = 0;

	/** Test-only helper to simulate crash residue (e.g. running node with a future lease). */
	patchNodeForTest(nodeId: string, patch: Partial<NodeRow>): NodeRow {
		const node = this.nodes.get(nodeId);
		if (!node) throw new Error(`node not found: ${nodeId}`);
		Object.assign(node, patch, { updatedAt: nowMs() });
		return copy(node);
	}

	private nextNodeId(run: RunRow): { id: string; num: number } {
		run.nodeSeq += 1;
		return { id: `${run.id}-n${run.nodeSeq}`, num: run.nodeSeq };
	}

	private makeNode(
		run: RunRow,
		kind: NodeKind,
		state: string,
		summary: string,
		extra: Partial<NodeRow> = {},
	): NodeRow {
		const { id, num } = this.nextNodeId(run);
		const now = nowMs();
		const node: NodeRow = {
			id,
			run: run.id,
			num,
			kind,
			state,
			summary,
			priority: 5,
			owner: "",
			origin: "system",
			assetIds: [],
			parentIds: [],
			dedupKey: "",
			blockedReason: "",
			outcome: null,
			outcomeNote: null,
			conversation: "",
			control: "",
			attempts: 0,
			leaseUntil: 0,
			steers: 0,
			createdAt: now,
			updatedAt: now,
			completedAt: 0,
			...extra,
		};
		this.nodes.set(id, node);
		run.updatedAt = now;
		return node;
	}

	private addEdge(runId: string, src: string, rel: EdgeRel, dst: string): EdgeRow {
		const id = edgeId(src, rel, dst);
		const existing = this.edges.get(id);
		if (existing) return existing;
		const edge: EdgeRow = { id, run: runId, src, rel, dst, createdAt: nowMs() };
		this.edges.set(id, edge);
		return edge;
	}

	private runIntents(runId: string): NodeRow[] {
		return [...this.nodes.values()].filter((n) => n.run === runId && n.kind === "intent");
	}

	private intentByConversation(conversation: string | undefined, runId?: string): NodeRow | undefined {
		if (!conversation) return undefined;
		for (const node of this.nodes.values()) {
			if (node.conversation === conversation && (!runId || node.run === runId)) return node;
		}
		return undefined;
	}

	private computeWrote(runId: string, nodeId: string): { facts: number; findings: number; assets: number } {
		const factIds = new Set<string>();
		const findingNodeIds = new Set<string>();
		for (const edge of this.edges.values()) {
			if (edge.run !== runId || edge.src !== nodeId || edge.rel !== "yields") continue;
			const target = this.nodes.get(edge.dst);
			if (target?.kind === "fact") factIds.add(target.id);
			if (target?.kind === "finding") findingNodeIds.add(target.id);
		}
		for (const f of this.findings.values()) {
			if (f.run === runId && f.node === nodeId) findingNodeIds.add(f.id);
		}
		const assetIds = new Set<string>();
		for (const ra of this.runAssets) {
			if (ra.run === runId && ra.nodeId === nodeId) assetIds.add(ra.asset);
		}
		return { facts: factIds.size, findings: findingNodeIds.size, assets: assetIds.size };
	}

	private scopeAssetsForRun(run: RunRow): AssetRow[] {
		const runAssetIds = new Set(this.runAssets.filter((r) => r.run === run.id).map((r) => r.asset));
		return [...this.assets.values()].filter(
			(a) =>
				(runAssetIds.has(a.id) || a.firstRun === run.id || a.lastRun === run.id) &&
				outOfScopeAnchorHosts(run.scope, [a]).length === 0,
		);
	}

	private coverageForRun(run: RunRow): { coverage: CoverageSummary; testedSet: Set<string> } {
		const testedSet = new Set<string>();
		for (const anchor of this.anchors) {
			if (anchor.run !== run.id) continue;
			const node = this.nodes.get(anchor.node);
			if (node?.kind === "fact" && node.state === "confirmed") testedSet.add(anchor.asset);
		}
		const coverage = computeCoverage(this.scopeAssetsForRun(run), testedSet);
		return { coverage, testedSet };
	}

	async createRun(input: CreateRunInput) {
		const now = nowMs();
		const run: RunRow = {
			id: input.id,
			session: input.session,
			thing: input.thing ?? "",
			goal: input.goal,
			mode: input.mode,
			status: "running",
			paused: false,
			draining: false,
			stopMode: input.stopMode,
			maxWorkers: input.maxWorkers,
			maxTurns: input.maxTurns,
			intentTimeoutSeconds: input.intentTimeoutSeconds,
			maxRetries: input.maxRetries,
			heartbeatSeconds: input.heartbeatSeconds,
			workspaceDir: input.workspaceDir,
			scope: copy(input.scope),
			...(input.model !== undefined ? { model: input.model } : {}),
			originFactId: "",
			plannerConversation: "",
			roundNo: 0,
			nodeSeq: 0,
			activitySeq: 0,
			idlePlannerRounds: 0,
			note: "",
			createdAt: now,
			updatedAt: now,
			completedAt: 0,
		};
		this.runs.set(run.id, run);
		const origin = this.makeNode(run, "fact", "origin", input.goal ? `任务起点：${input.goal}` : "任务起点", {
			origin: "system",
			payload: { kind: "origin" },
		});
		run.originFactId = origin.id;

		const goalTexts = input.goals && input.goals.length > 0 ? input.goals : input.goal ? [input.goal] : [];
		const goalIds: string[] = [];
		for (const text of goalTexts) {
			const goal = this.makeNode(run, "goal", "open", text, { priority: 10, parentIds: [origin.id] });
			goalIds.push(goal.id);
			this.addEdge(run.id, origin.id, "derived_from", goal.id);
		}

		let seedIntentIds: string[] = [];
		if (input.seedIntents && input.seedIntents.length > 0) {
			const added = await this.addIntents({ runId: run.id, origin: "seed", items: input.seedIntents });
			seedIntentIds = added.ids;
		}
		this.events.push(`createRun:${run.id}`);
		return { runId: run.id, originFactId: origin.id, goalIds, seedIntentIds };
	}

	async getRun(input: { runId: string }): Promise<RunRow | null> {
		const run = this.runs.get(input.runId);
		return run ? copy(run) : null;
	}

	async updateRun(input: Param<"updateRun">): Promise<RunRow | null> {
		const run = this.runs.get(input.runId);
		if (!run) return null;
		Object.assign(run, input.patch, { updatedAt: nowMs() });
		return copy(run);
	}

	async listRuns(input: { session?: string; limit?: number }): Promise<RunRow[]> {
		const limit = input.limit ?? 100;
		return [...this.runs.values()]
			.filter((r) => !input.session || r.session === input.session)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, limit)
			.map(copy);
	}

	async listActiveRuns(): Promise<RunRow[]> {
		return [...this.runs.values()]
			.filter((r) => r.status === "running")
			.sort((a, b) => a.createdAt - b.createdAt)
			.map(copy);
	}

	async addIntents(input: Param<"addIntents">): Promise<AddIntentsResult> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const ids: string[] = [];
		const duplicates: string[] = [];
		const errors: Array<{ index: number; message: string }> = [];
		const existingIntents = this.runIntents(run.id).filter((n) => n.state !== "deleted");

		for (let index = 0; index < input.items.length; index++) {
			const item: IntentInput = input.items[index]!;
			const summary = item.summary.trim();
			if (!summary) {
				errors.push({ index, message: "summary 不能为空" });
				continue;
			}
			const assetIds = [...new Set(item.assetIds ?? [])];
			const dedupKey = intentDedupKey(summary, assetIds);
			const dup = existingIntents.find((n) => n.dedupKey === dedupKey);
			if (dup && !item.allowRepeat) {
				duplicates.push(dup.id);
				continue;
			}
			const requestedParents = item.parentIds && item.parentIds.length > 0 ? item.parentIds : [run.originFactId];
			const runNodes = new Map<string, NodeRow>();
			for (const n of this.nodes.values()) if (n.run === run.id) runNodes.set(n.id, n);
			const check = validateIntentParents(runNodes, requestedParents);
			if (!check.ok) {
				errors.push({ index, message: check.error });
				continue;
			}
			const node = this.makeNode(run, "intent", "open", summary, {
				origin: input.origin ?? "planner",
				priority: item.priority ?? 5,
				assetIds,
				parentIds: check.resolved,
				dedupKey,
			});
			if (input.sourceNodeId) {
				node.parentIds = [...new Set([...node.parentIds, input.sourceNodeId])];
			}
			for (const p of node.parentIds) this.addEdge(run.id, p, "derived_from", node.id);
			if (input.sourceNodeId) this.addEdge(run.id, input.sourceNodeId, "spawns", node.id);
			existingIntents.push(node);
			ids.push(node.id);
		}
		this.events.push(`addIntents:${run.id}:${ids.length}`);
		return { ids, created: ids.length, duplicates, errors };
	}

	/** Atomic synchronous claim (no await before state mutation). */
	async claimNext(input: Param<"claimNext">): Promise<NodeRow | null> {
		const run = this.runs.get(input.runId);
		if (!run || run.status !== "running" || run.paused || run.draining) return null;
		const candidates = this.runIntents(run.id).filter(
			(n) => n.state === "open" && (input.maxAttempts === undefined || n.attempts < input.maxAttempts),
		);
		const next = sortFrontier(candidates)[0];
		if (!next) return null;
		const now = nowMs();
		next.state = "running";
		next.owner = input.owner;
		next.attempts += 1;
		next.leaseUntil = now + input.leaseMs;
		next.updatedAt = now;
		this.events.push(`claim:${next.id}:${input.owner}`);
		return copy(next);
	}

	async touchLease(input: { runId: string; nodeId: string; leaseUntil: number; owner?: string }): Promise<void> {
		const node = this.nodes.get(input.nodeId);
		if (node && node.run === input.runId && node.state === "running" && (!input.owner || node.owner === input.owner)) {
			node.leaseUntil = input.leaseUntil;
			node.updatedAt = nowMs();
		}
	}

	async settleIntent(input: Param<"settleIntent">): Promise<{ changed: boolean; node: NodeRow | null }> {
		const run = this.runs.get(input.runId);
		const node = this.nodes.get(input.nodeId);
		if (
			!run ||
			!node ||
			node.run !== run.id ||
			node.kind !== "intent" ||
			node.state !== "running" ||
			(input.expectedAttempts !== undefined && node.attempts !== input.expectedAttempts)
		) {
			return { changed: false, node: node ? copy(node) : null };
		}

		let nextState: string;
		if (node.control === "cancel" || run.status === "stopped") {
			nextState = "stopped";
		} else if (node.control === "pause") {
			nextState = "paused";
		} else if (run.paused || run.status === "paused") {
			nextState = "open";
		} else {
			nextState = input.outcomeState;
		}

		const now = nowMs();
		node.state = nextState;
		node.leaseUntil = 0;
		node.updatedAt = now;
		if (nextState === "open" || nextState === "paused") {
			node.owner = "";
			node.completedAt = 0;
		} else {
			const range = this.activitySeqRangeSync(run.id, node.id);
			const stepIds = range.stepIds;
			const outcome = deriveIntentOutcome({
				state: nextState,
				...(input.lastText !== undefined ? { lastText: input.lastText } : {}),
				note: node.outcomeNote ?? null,
				wrote: this.computeWrote(run.id, node.id),
				...(input.reason !== undefined ? { reason: input.reason } : {}),
				...(input.traceStartSeq !== undefined ? { traceStartSeq: input.traceStartSeq } : {}),
				...(input.traceEndSeq !== undefined ? { traceEndSeq: input.traceEndSeq } : {}),
				stepIds,
				now,
			}) satisfies IntentOutcome;
			node.outcome = outcome;
			node.blockedReason = nextState === "blocked" ? input.reason || outcome.summary : "";
			node.completedAt = now;
			node.control = "";
		}
		this.events.push(`settle:${node.id}:${nextState}`);
		return { changed: true, node: copy(node) };
	}

	async recoverExpiredLeases(input: {
		runId: string;
		now: number;
		maxAttempts: number;
		excludeIds?: string[];
	}): Promise<{ recovered: string[]; blocked: string[] }> {
		const run = this.runs.get(input.runId);
		const recovered: string[] = [];
		const blocked: string[] = [];
		if (!run) return { recovered, blocked };
		const excluded = new Set(input.excludeIds ?? []);
		for (const node of this.runIntents(run.id)) {
			if (node.state !== "running" || excluded.has(node.id)) continue;
			if (node.leaseUntil > input.now) continue;
			node.leaseUntil = 0;
			node.owner = "";
			node.updatedAt = input.now;
			if (node.attempts >= input.maxAttempts) {
				node.state = "blocked";
				node.blockedReason = `超过最大尝试次数 (${node.attempts}/${input.maxAttempts})`;
				node.completedAt = input.now;
				node.outcome = deriveIntentOutcome({
					state: "blocked",
					reason: node.blockedReason,
					wrote: this.computeWrote(run.id, node.id),
					now: input.now,
				});
				blocked.push(node.id);
			} else {
				node.state = "open";
				recovered.push(node.id);
			}
		}
		if (recovered.length || blocked.length) {
			this.events.push(`recover:${run.id}:${recovered.length}:${blocked.length}`);
		}
		return { recovered, blocked };
	}

	async intentControl(input: Param<"intentControl">): Promise<{
		ok: boolean;
		state: string;
		needAbort: boolean;
		conversation: string;
		message: string;
	}> {
		const node = this.nodes.get(input.nodeId);
		if (!node || node.run !== input.runId || node.kind !== "intent") {
			return { ok: false, state: "", needAbort: false, conversation: "", message: "intent 不存在" };
		}
		const now = nowMs();
		node.updatedAt = now;

		if (input.action === "pause") {
			if (node.state === "running") {
				node.control = "pause";
				this.events.push(`intentPause:${node.id}`);
				return {
					ok: true,
					state: node.state,
					needAbort: true,
					conversation: node.conversation,
					message: "已请求暂停运行中的意图",
				};
			}
			if (node.state === "open" || node.state === "paused") {
				node.state = "paused";
				node.control = "pause";
				node.owner = "";
				node.leaseUntil = 0;
				return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已暂停" };
			}
			return { ok: false, state: node.state, needAbort: false, conversation: node.conversation, message: "当前状态不可暂停" };
		}

		if (input.action === "resume") {
			if (node.state === "paused" || (node.state === "open" && node.control === "pause")) {
				node.state = "open";
				node.control = "";
				node.leaseUntil = 0;
				node.owner = "";
				return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已恢复排队" };
			}
			return { ok: false, state: node.state, needAbort: false, conversation: node.conversation, message: "当前状态无需恢复" };
		}

		if (input.action === "stop") {
			if (node.state === "running") {
				node.control = "cancel";
				this.events.push(`intentStop:${node.id}`);
				return {
					ok: true,
					state: node.state,
					needAbort: true,
					conversation: node.conversation,
					message: input.message ?? "已请求停止",
				};
			}
			if (node.state === "open" || node.state === "paused") {
				node.state = "stopped";
				node.control = "";
				node.owner = "";
				node.leaseUntil = 0;
				node.completedAt = now;
				node.outcome = deriveIntentOutcome({
					state: "stopped",
					reason: input.message ?? "手动停止",
					wrote: this.computeWrote(node.run, node.id),
					now,
				});
				return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已停止" };
			}
			return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已是终态" };
		}

		if (input.action === "retry") {
			if (node.state === "running") {
				return { ok: false, state: node.state, needAbort: false, conversation: node.conversation, message: "运行中请用 steer 或先暂停" };
			}
			node.state = "open";
			node.attempts = 0;
			node.control = "";
			node.owner = "";
			node.leaseUntil = 0;
			node.completedAt = 0;
			node.blockedReason = "";
			node.outcome = null;
			node.outcomeNote = null;
			if (input.freshConversation) node.conversation = "";
			this.events.push(`intentRetry:${node.id}`);
			return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已重新排队" };
		}

		node.steers += 1;
		if (input.message) {
			node.payload = { ...(typeof node.payload === "object" && node.payload !== null ? node.payload : {}), lastSteer: input.message };
		}
		return { ok: true, state: node.state, needAbort: false, conversation: node.conversation, message: "已发送 steer" };
	}

	async setNodeConversation(input: { runId: string; nodeId: string; conversation: string }): Promise<void> {
		const node = this.nodes.get(input.nodeId);
		if (node && node.run === input.runId) {
			node.conversation = input.conversation;
			node.updatedAt = nowMs();
		}
	}

	/** The Chord store's inline cap, applied here too so engine tests see the same detail the GUI would. */
	private static readonly DETAIL_INLINE_MAX = 16_384;

	private nodeActivity(runId: string, nodeId: string): ActivityRow[] {
		return (this.activityByNode.get(nodeId) ?? []).filter((a) => a.run === runId);
	}

	/** The run's activity rows a filter read walks: counts the scan, like the Chord store's full-table read would. */
	private scanActivity(): ActivityRow[] {
		this.activityRowsScanned += this.activity.length;
		return this.activity;
	}

	async listNodes(input: { runId: string; kind?: string; states?: string[]; limit?: number }): Promise<NodeRow[]> {
		return this.listNodesFiltered({ ...input, limit: input.limit ?? 1000 });
	}

	async countNodesByState(input: { runId: string; kind?: string }): Promise<Record<string, number>> {
		const counts: Record<string, number> = {};
		for (const n of this.nodes.values()) {
			if (n.run !== input.runId || (input.kind && n.kind !== input.kind)) continue;
			counts[n.state] = (counts[n.state] ?? 0) + 1;
		}
		return counts;
	}

	async listNodesByState(input: { runId: string; states: string[]; kind?: string; limit?: number }): Promise<NodeRow[]> {
		return this.listNodesFiltered({ runId: input.runId, kind: input.kind, states: input.states, limit: input.limit });
	}

	/** Filters apply before the limit; when truncating, the newest (highest num) are kept, presented oldest-first. */
	private listNodesFiltered(input: { runId: string; kind?: string; states?: string[]; limit?: number }): NodeRow[] {
		let list = [...this.nodes.values()].filter(
			(n) =>
				n.run === input.runId &&
				(!input.kind || n.kind === input.kind) &&
				(!input.states || input.states.includes(n.state)),
		);
		list.sort((a, b) => a.num - b.num);
		if (input.limit !== undefined) list = input.limit > 0 ? list.slice(-input.limit) : [];
		return list.map(copy);
	}

	async listEdges(input: { runId: string }): Promise<EdgeRow[]> {
		return [...this.edges.values()].filter((e) => e.run === input.runId).map(copy);
	}

	async recordFact(input: Param<"recordFact">): Promise<{ id: string; num: number }> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const sourceNode =
			this.nodes.get(input.fromNodeId ?? "") ?? this.intentByConversation(input.callerConversation, input.runId);
		const assetIds = input.assetIds ? [...new Set(input.assetIds)] : [...(sourceNode?.assetIds ?? [])];
		const fact = this.makeNode(run, "fact", "confirmed", input.summary, {
			origin: "worker",
			assetIds,
			payload: { detail: input.detail ?? "", confidence: input.confidence ?? 80 },
			...(sourceNode ? { parentIds: [sourceNode.id] } : {}),
		});
		if (sourceNode) {
			this.addEdge(run.id, sourceNode.id, "yields", fact.id);
			this.addEdge(run.id, fact.id, "derived_from", sourceNode.id);
		}
		for (const assetId of assetIds) {
			if (!this.anchors.some((a) => a.run === run.id && a.node === fact.id && a.asset === assetId)) {
				this.rowSeq += 1;
				this.anchors.push({
					id: `${run.id}-anchor-${this.rowSeq}`,
					run: run.id,
					node: fact.id,
					asset: assetId,
					createdAt: nowMs(),
				});
			}
		}
		return { id: fact.id, num: fact.num };
	}

	async insertAssets(input: Param<"insertAssets">): Promise<{
		ids: string[];
		nums: number[];
		created: number;
		updated: number;
	}> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const sourceNode =
			this.nodes.get(input.fromNodeId ?? "") ?? this.intentByConversation(input.callerConversation, input.runId);
		const ids: string[] = [];
		const nums: number[] = [];
		let created = 0;
		let updated = 0;
		const now = nowMs();
		for (const item of input.items) {
			const seed = canonicalAsset(item);
			const existing = this.assets.get(seed.id);
			if (existing) {
				existing.label = seed.label;
				existing.lastRun = run.id;
				existing.updatedAt = now;
				if (seed.data !== undefined) existing.data = copy(seed.data);
				updated++;
				nums.push(existing.num);
			} else {
				this.assetSeq += 1;
				const asset: AssetRow = {
					id: seed.id,
					num: this.assetSeq,
					type: seed.type,
					label: seed.label,
					domain: seed.domain,
					ip: seed.ip,
					url: seed.url,
					port: seed.port,
					method: seed.method,
					parentId: seed.parentId,
					...(seed.data !== undefined ? { data: copy(seed.data) } : {}),
					firstRun: run.id,
					lastRun: run.id,
					createdAt: now,
					updatedAt: now,
				};
				this.assets.set(asset.id, asset);
				created++;
				nums.push(asset.num);
			}
			ids.push(seed.id);
			this.runAssets.push({
				id: `${run.id}-ra-${++this.rowSeq}`,
				run: run.id,
				asset: seed.id,
				source: input.source ?? "agent",
				nodeId: sourceNode?.id ?? "",
				createdAt: now,
			});
		}
		return { ids, nums, created, updated };
	}

	async addFinding(input: Param<"addFinding">): Promise<{ id: string; nodeId: string }> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const sourceNode =
			this.nodes.get(input.fromNodeId ?? "") ?? this.intentByConversation(input.callerConversation, input.runId);
		const node = this.makeNode(run, "finding", "confirmed", input.summary, {
			origin: "worker",
			assetIds: [...(input.assetIds ?? [])],
			payload: { severity: input.severity, vulnclass: input.vulnclass ?? "" },
			...(sourceNode ? { parentIds: [sourceNode.id] } : {}),
		});
		if (sourceNode) this.addEdge(run.id, sourceNode.id, "yields", node.id);
		const now = nowMs();
		const finding: FindingRow = {
			id: node.id,
			run: run.id,
			node: node.id,
			name: input.name ?? "",
			severity: input.severity,
			vulnclass: input.vulnclass ?? "",
			summary: input.summary,
			evidence: input.evidence,
			report: input.report ?? "",
			worker: input.worker ?? "",
			status: "confirmed",
			assetIds: [...(input.assetIds ?? [])],
			evidencePaths: [...(input.evidencePaths ?? [])],
			traceNodeIds: sourceNode ? [sourceNode.id] : [],
			createdAt: now,
			updatedAt: now,
		};
		this.findings.set(finding.id, finding);
		for (const assetId of finding.assetIds) {
			this.rowSeq += 1;
			this.anchors.push({
				id: `${run.id}-anchor-${this.rowSeq}`,
				run: run.id,
				node: node.id,
				asset: assetId,
				createdAt: now,
			});
		}
		return { id: finding.id, nodeId: node.id };
	}

	async submitOutcomeNote(input: Param<"submitOutcomeNote">): Promise<{ ok: boolean }> {
		const node =
			(input.nodeId ? this.nodes.get(input.nodeId) : undefined) ??
			this.intentByConversation(input.conversation, input.runId);
		if (!node || node.kind !== "intent") return { ok: false };
		if (input.runId && node.run !== input.runId) return { ok: false };
		node.outcomeNote = {
			status: input.status as OutcomeStatus,
			reason: input.reason,
			evidencePaths: [...(input.evidencePaths ?? [])],
			stepIds: [...(input.stepIds ?? [])],
			reportedAt: nowMs(),
		};
		node.updatedAt = nowMs();
		return { ok: true };
	}

	async resolveAssetRefs(input: Param<"resolveAssetRefs">): Promise<{
		ids: string[];
		assets: AssetRow[];
		missing: string[];
	}> {
		const ids: string[] = [];
		const assets: AssetRow[] = [];
		const missing: string[] = [];
		for (const ref of input.refs) {
			let found: AssetRow | undefined;
			if (typeof ref === "number") found = [...this.assets.values()].find((a) => a.num === ref);
			else found = this.assets.get(ref);
			if (found) {
				ids.push(found.id);
				assets.push(copy(found));
			} else {
				missing.push(String(ref));
			}
		}
		return { ids, assets, missing };
	}

	async listAssets(input: Param<"listAssets">): Promise<AssetRow[]> {
		const q = input.query?.toLowerCase();
		return [...this.assets.values()]
			.filter((a) => {
				if (input.type && a.type !== input.type) return false;
				if (q && ![a.id, a.label, a.domain, a.url, a.ip].some((v) => v.toLowerCase().includes(q))) return false;
				if (input.runId) {
					const run = this.runs.get(input.runId);
					if (!run) return false;
				}
				return true;
			})
			.sort((a, b) => a.num - b.num)
			.slice(0, input.limit ?? 500)
			.map(copy);
	}

	async coverageAssets(input: { runId: string; limit?: number }): Promise<{
		coverage: CoverageSummary;
		untested: AssetRow[];
		assets: Array<{ asset: AssetRow; tested: boolean; factCount: number; intentCount: number }>;
	}> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const { coverage, testedSet } = this.coverageForRun(run);
		const scopeAssets = this.scopeAssetsForRun(run);
		const untested = scopeAssets.filter((a) => !testedSet.has(a.id)).slice(0, input.limit ?? 500).map(copy);
		const limit = input.limit ?? 500;
		const rows = scopeAssets.slice(0, limit).map((asset) => {
			let factCount = 0;
			for (const anchor of this.anchors) {
				if (anchor.run !== input.runId || anchor.asset !== asset.id) continue;
				const n = this.nodes.get(anchor.node);
				if (n?.kind === "fact" && n.state === "confirmed") factCount++;
			}
			const intentCount = this.runIntents(run.id).filter((n) => n.assetIds.includes(asset.id)).length;
			return { asset: copy(asset), tested: testedSet.has(asset.id), factCount, intentCount };
		});
		return { coverage: copy(coverage), untested, assets: rows };
	}

	async untestedAssets(input: { runId: string; limit?: number }): Promise<AssetRow[]> {
		return (await this.coverageAssets({ runId: input.runId, limit: input.limit })).untested;
	}

	async replaceTodos(input: Param<"replaceTodos">): Promise<TodoRow[]> {
		for (const [key, todo] of this.todos) {
			if (todo.run === input.runId) this.todos.delete(key);
		}
		const out: TodoRow[] = [];
		const now = nowMs();
		input.items.forEach((item, index) => {
			const itemKey = item.itemKey || `todo-${index + 1}`;
			const row: TodoRow = {
				id: `${input.runId}-todo-${itemKey}`,
				run: input.runId,
				itemKey,
				position: index,
				title: item.title,
				status: item.status ?? "pending",
				dependsOn: [...(item.dependsOn ?? [])],
				factIds: [...(item.factIds ?? [])],
				updatedAt: now,
			};
			this.todos.set(row.id, row);
			out.push(copy(row));
		});
		return out;
	}

	async setTodoStatus(input: { runId: string; id: string; status: TodoStatus }): Promise<TodoRow | null> {
		const todo =
			this.todos.get(input.id) ??
			[...this.todos.values()].find((t) => t.run === input.runId && t.itemKey === input.id);
		if (!todo || todo.run !== input.runId) return null;
		todo.status = input.status;
		todo.updatedAt = nowMs();
		return copy(todo);
	}

	async addHint(input: { runId: string; text: string; origin?: string }): Promise<{ id: string }> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const hint = this.makeNode(run, "hint", "active", input.text, { origin: input.origin ?? "human" });
		return { id: hint.id };
	}

	async consumeHints(input: { runId: string; ids: string[] }): Promise<void> {
		for (const id of input.ids) {
			const node = this.nodes.get(id);
			if (node && node.run === input.runId && node.kind === "hint") {
				node.state = "consumed";
				node.updatedAt = nowMs();
			}
		}
	}

	async proveGoal(input: { runId: string; goalId?: string }): Promise<{
		metIds: string[];
		allMet: boolean;
		openGoals: number;
	}> {
		const goals = [...this.nodes.values()].filter((n) => n.run === input.runId && n.kind === "goal");
		const firstOpenId = input.goalId ? undefined : goals.filter((g) => g.state === "open").sort((a, b) => a.num - b.num)[0]?.id;
		for (const goal of goals) {
			if (input.goalId ? goal.id === input.goalId : goal.id === firstOpenId && goal.state === "open") {
				goal.state = "met";
				goal.updatedAt = nowMs();
			}
		}
		const openGoals = goals.filter((g) => g.state === "open").length;
		const metIds = goals.filter((g) => g.state === "met").map((g) => g.id);
		this.events.push(`proveGoal:${input.runId}:${metIds.join(",")}`);
		return { metIds, allMet: goals.length > 0 && openGoals === 0, openGoals };
	}

	async controlGoal(input: {
		runId: string;
		goalId: string;
		action: "met" | "reopen" | "abandon";
	}): Promise<{ ok: boolean }> {
		const goal = this.nodes.get(input.goalId);
		if (!goal || goal.run !== input.runId || goal.kind !== "goal") return { ok: false };
		goal.state = input.action === "met" ? "met" : input.action === "reopen" ? "open" : "abandoned";
		goal.updatedAt = nowMs();
		this.events.push(`goal:${goal.id}:${goal.state}`);
		return { ok: true };
	}

	async appendActivity(input: Param<"appendActivity">): Promise<{ id: string; seq: number }> {
		const run = this.runs.get(input.runId);
		const seq = run ? ++run.activitySeq : 1;
		const row: ActivityRow = {
			id: `${input.runId}-a${seq}`,
			run: input.runId,
			seq,
			node: input.node ?? "",
			conversation: input.conversation ?? "",
			worker: input.worker ?? "",
			kind: input.kind,
			tool: input.tool ?? "",
			toolUseId: input.toolUseId ?? "",
			isError: input.isError ?? false,
			summary: input.summary,
			// The Chord store spills longer text to a file (detailRef); this helper has no filesystem, so it truncates.
			detail: (input.detail ?? "").slice(0, MemoryGraphBackend.DETAIL_INLINE_MAX),
			detailRef: input.detailRef ?? "",
			...(input.metadata !== undefined ? { metadata: copy(input.metadata) } : {}),
			tokens: input.tokens ?? 0,
			createdAt: input.createdAt ?? nowMs(),
		};
		this.activity.push(row);
		if (row.node) {
			const list = this.activityByNode.get(row.node);
			if (list) list.push(row);
			else this.activityByNode.set(row.node, [row]);
		}
		return { id: row.id, seq };
	}

	async searchTraces(input: { runId: string; query: string; excludeNode?: string; limit?: number }): Promise<TraceHit[]> {
		const q = input.query.toLowerCase();
		return this.scanActivity()
			.filter(
				(a) =>
					a.run === input.runId &&
					a.node !== (input.excludeNode ?? "") &&
					(!q || a.summary.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q)),
			)
			.slice(-(input.limit ?? 50))
			.reverse()
			.map((a) => ({
				id: a.id,
				seq: a.seq,
				node: a.node,
				nodeSummary: a.summary.slice(0, 120),
				worker: a.worker,
				kind: a.kind,
				tool: a.tool,
				isError: a.isError,
				snippet: (a.detail || a.summary).slice(0, 400),
				createdAt: a.createdAt,
			}));
	}

	async getTrace(input: Param<"getTrace">): Promise<{ steps: ActivityRow[]; total: number }> {
		const steps = this.scanActivity().filter(
			(a) =>
				a.run === input.runId &&
				(input.node === undefined || a.node === input.node) &&
				(input.conversation === undefined || a.conversation === input.conversation) &&
				(!input.stepIds || input.stepIds.includes(a.seq)),
		);
		const offset = input.offset ?? 0;
		const limit = input.limit ?? 200;
		if (input.tail === true) {
			const start = Math.max(0, steps.length - limit);
			return { steps: steps.slice(start).map(copy), total: steps.length };
		}
		return { steps: steps.slice(offset, offset + limit).map(copy), total: steps.length };
	}

	private activitySeqRangeSync(runId: string, nodeId: string): { startSeq?: number; endSeq?: number; stepIds: number[] } {
		const rows = this.nodeActivity(runId, nodeId);
		if (rows.length === 0) return { stepIds: [] };
		const seqs = rows.map((a) => a.seq);
		return { startSeq: Math.min(...seqs), endSeq: Math.max(...seqs), stepIds: seqs };
	}

	async activitySeqRange(input: { runId: string; node: string }) {
		return this.activitySeqRangeSync(input.runId, input.node);
	}

	async nodeDetail(input: { runId: string; nodeId: string }) {
		const node = this.nodes.get(input.nodeId);
		if (!node || node.run !== input.runId) {
			return {
				node: null,
				parents: [],
				children: [],
				edges: [],
				assets: [],
				activity: [],
				activityTotal: 0,
			};
		}
		const nodeEdges = [...this.edges.values()].filter((e) => e.run === input.runId && (e.src === node.id || e.dst === node.id));
		const parentIds = new Set(node.parentIds);
		for (const e of nodeEdges) if (e.dst === node.id && e.rel === "derived_from") parentIds.add(e.src);
		const childIds = new Set<string>();
		for (const e of nodeEdges) if (e.src === node.id && e.dst !== node.id) childIds.add(e.dst);
		const parents = [...parentIds].map((id) => this.nodes.get(id)).filter((n): n is NodeRow => !!n).map(copy);
		const children = [...childIds].map((id) => this.nodes.get(id)).filter((n): n is NodeRow => !!n).map(copy);
		const assets = (await this.resolveAssetRefs({ runId: input.runId, refs: node.assetIds })).assets;
		const activity = this.nodeActivity(input.runId, node.id);
		const seqs = activity.map((a) => a.seq);
		return {
			node: copy(node),
			parents,
			children,
			edges: nodeEdges.map(copy),
			assets,
			activity: activity.slice(-200).map(copy),
			activityTotal: activity.length,
			...(seqs.length ? { traceRange: { startSeq: Math.min(...seqs), endSeq: Math.max(...seqs), count: seqs.length } } : {}),
		};
	}

	async snapshot(input: RunSnapshotInput): Promise<RunSnapshotView> {
		const run = this.runs.get(input.runId) ?? null;
		const allNodes = [...this.nodes.values()].filter((n) => n.run === input.runId);
		const coverage = run ? this.coverageForRun(run).coverage : computeCoverage([], new Set());
		const findings = [...this.findings.values()].filter((f) => f.run === input.runId);
		const nodeLimit = input.nodeLimit ?? 1000;
		const activities = this.scanActivity()
			.filter((a) => a.run === input.runId)
			.sort((a, b) => b.seq - a.seq)
			.slice(0, input.activityLimit ?? 100);
		return {
			run: run ? copy(run) : null,
			counts: countsFromNodes(allNodes),
			coverage: copy(coverage),
			goals: allNodes.filter((n) => n.kind === "goal").map(copy),
			todos: [...this.todos.values()].filter((t) => t.run === input.runId).map(copy),
			hints: allNodes.filter((n) => n.kind === "hint").map(copy),
			nodes: allNodes
				.filter((n) => (!input.kind || n.kind === input.kind) && (!input.state || n.state === input.state))
				.sort((a, b) => a.num - b.num)
				// Same rule as listNodes with a limit: when more match than nodeLimit, keep the newest.
				.slice(nodeLimit > 0 ? -nodeLimit : 0)
				.map(copy),
			edges: [...this.edges.values()].filter((e) => e.run === input.runId).map(copy),
			findings: findings.map(copy),
			recentActivity: activities.map(copy),
		};
	}

	async overview(input: { runId: string; triggerIds?: string[] }): Promise<PlannerOverview> {
		const run = this.runs.get(input.runId);
		if (!run) throw new Error(`run not found: ${input.runId}`);
		const nodes = [...this.nodes.values()].filter((n) => n.run === input.runId);
		const intents = nodes.filter((n) => n.kind === "intent");
		const goals = nodes.filter((n) => n.kind === "goal");
		const counts = countsFromNodes(nodes);
		const { coverage } = this.coverageForRun(run);
		const scopeAssets = this.scopeAssetsForRun(run).filter((a) => coverage.untestedAssetIds.includes(a.id));
		const descCompleted = (a: NodeRow, b: NodeRow) => b.completedAt - a.completedAt || b.num - a.num;
		const triggerNodes = [...new Set(input.triggerIds ?? [])]
			.map((id) => this.nodes.get(id))
			.filter((n): n is NodeRow => !!n && n.run === run.id);

		const base: Omit<PlannerOverview, "text"> = {
			runId: run.id,
			status: run.status,
			stopMode: run.stopMode,
			roundNo: run.roundNo,
			goal: run.goal,
			goals: goals.map((g) => ({ id: g.id, num: g.num, summary: g.summary, state: g.state })),
			counts,
			coverage: copy(coverage),
			openIntents: sortFrontier(intents.filter((n) => n.state === "open")).map(copy),
			runningIntents: intents.filter((n) => n.state === "running").map(copy),
			recentDoneIntents: intents.filter((n) => n.state === "done").sort(descCompleted).slice(0, 30).map(copy),
			recentExhaustedIntents: intents.filter((n) => n.state === "exhausted").sort(descCompleted).slice(0, 20).map(copy),
			recentBlockedIntents: intents.filter((n) => n.state === "blocked").sort(descCompleted).slice(0, 20).map(copy),
			recentFacts: nodes.filter((n) => n.kind === "fact" && n.state !== "origin").sort((a, b) => b.num - a.num).slice(0, 30).map(copy),
			findings: [...this.findings.values()].filter((f) => f.run === run.id).map(copy),
			activeHints: nodes.filter((n) => n.kind === "hint" && n.state === "active").map(copy),
			todos: [...this.todos.values()].filter((t) => t.run === run.id).sort((a, b) => a.position - b.position).map(copy),
			untestedAssets: scopeAssets.slice(0, 50).map(copy),
			recentTriggers: triggerNodes.map((n) => ({ nodeId: n.id, kind: n.kind, state: n.state, summary: n.summary })),
		};
		return { ...base, text: renderOverviewText(base) };
	}

	async exportRun(input: { runId: string }) {
		const run = this.runs.get(input.runId) ?? null;
		const nodes = await this.listNodes({ runId: input.runId, limit: 10000 });
		const edges = await this.listEdges({ runId: input.runId });
		const findings = await this.listFindings({ runId: input.runId });
		const todos = [...this.todos.values()].filter((t) => t.run === input.runId).map(copy);
		const assets = run ? this.scopeAssetsForRun(run).map(copy) : [];
		const coverage = run ? this.coverageForRun(run).coverage : computeCoverage([], new Set());
		return {
			run: run ? copy(run) : null,
			nodes,
			edges,
			findings,
			todos,
			assets,
			anchors: this.anchors.filter((a) => a.run === input.runId).map((a) => ({ node: a.node, asset: a.asset })),
			activityTotal: this.scanActivity().filter((a) => a.run === input.runId).length,
			coverage: copy(coverage),
		};
	}

	async getNodeByConversation(input: { runId: string; conversation: string }): Promise<NodeRow | null> {
		const node = this.intentByConversation(input.conversation, input.runId);
		return node ? copy(node) : null;
	}

	async wroteByIntent(input: { runId: string; nodeId: string }) {
		return this.computeWrote(input.runId, input.nodeId);
	}

	async runStatusOf(input: { runId: string }): Promise<RunStatus | null> {
		return this.runs.get(input.runId)?.status ?? null;
	}

	async listFindings(input: { runId: string; limit?: number }): Promise<FindingRow[]> {
		return [...this.findings.values()]
			.filter((f) => f.run === input.runId)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, input.limit ?? 200)
			.map(copy);
	}
}
