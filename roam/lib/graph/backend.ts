// Typed backend and session-executor interfaces shared by the server engine, Chord store and worker RPC.
// Pure TypeScript: no Chord runtime imports, so the engine and its unit tests run without a host.

import type { CyberScope } from "../core/scope-core.ts";
import type { AssetSeedInput } from "./rules.ts";
import type {
	ActivityRow,
	AddIntentsResult,
	AssetRow,
	CoverageSummary,
	EdgeRow,
	FindingRow,
	GraphMode,
	IntentInput,
	NodeDetailView,
	NodeRow,
	OutcomeStatus,
	PlannerOverview,
	RunRow,
	RunSnapshotInput,
	RunSnapshotView,
	RunStatus,
	StopMode,
	TodoRow,
	TodoStatus,
	TraceHit,
} from "./types.ts";

export interface CreateRunInput {
	id: string;
	session: string;
	thing?: string;
	goal: string;
	goals?: string[];
	mode: GraphMode;
	scope: CyberScope;
	workspaceDir: string;
	maxWorkers: number;
	maxTurns: number;
	intentTimeoutSeconds: number;
	maxRetries: number;
	heartbeatSeconds: number;
	stopMode: StopMode;
	model?: unknown;
	seedIntents?: IntentInput[];
}

export interface GraphBackend {
	createRun(
		input: CreateRunInput,
	): Promise<{ runId: string; originFactId: string; goalIds: string[]; seedIntentIds: string[] }>;
	getRun(input: { runId: string }): Promise<RunRow | null>;
	updateRun(input: {
		runId: string;
		patch: Partial<
			Pick<
				RunRow,
				| "status"
				| "paused"
				| "draining"
				| "note"
				| "plannerConversation"
				| "idlePlannerRounds"
				| "roundNo"
				| "completedAt"
				| "maxWorkers"
				| "heartbeatSeconds"
				| "maxTurns"
				| "intentTimeoutSeconds"
				| "maxRetries"
				| "stopMode"
			>
		>;
	}): Promise<RunRow | null>;
	listRuns(input: { session?: string; limit?: number }): Promise<RunRow[]>;
	listActiveRuns(): Promise<RunRow[]>;

	addIntents(input: {
		runId: string;
		origin?: string;
		sourceNodeId?: string;
		items: IntentInput[];
	}): Promise<AddIntentsResult>;
	claimNext(input: { runId: string; owner: string; leaseMs: number; maxAttempts?: number }): Promise<NodeRow | null>;
	touchLease(input: { runId: string; nodeId: string; leaseUntil: number; owner?: string }): Promise<void>;
	settleIntent(input: {
		runId: string;
		nodeId: string;
		owner: string;
		expectedAttempts?: number;
		outcomeState: "done" | "exhausted" | "blocked" | "stopped" | "open";
		lastText?: string;
		reason?: string;
		traceStartSeq?: number;
		traceEndSeq?: number;
	}): Promise<{ changed: boolean; node: NodeRow | null }>;
	recoverExpiredLeases(input: {
		runId: string;
		now: number;
		maxAttempts: number;
		excludeIds?: string[];
	}): Promise<{ recovered: string[]; blocked: string[] }>;
	intentControl(input: {
		runId: string;
		nodeId: string;
		action: "pause" | "resume" | "stop" | "retry" | "steer";
		message?: string;
		freshConversation?: boolean;
	}): Promise<{ ok: boolean; state: string; needAbort: boolean; conversation: string; message: string }>;
	setNodeConversation(input: { runId: string; nodeId: string; conversation: string }): Promise<void>;
	listNodes(input: { runId: string; kind?: string; states?: string[]; limit?: number }): Promise<NodeRow[]>;
	/**
	 * Per-state node counts of a run (all kinds, or one `kind`), without materialising node rows: `{ open: 3, done: 7 }`.
	 * Replaces `listNodes` + a manual tally when only counts are needed (e.g. the drain / goal-met checks).
	 */
	countNodesByState(input: { runId: string; kind?: string }): Promise<Record<string, number>>;
	/**
	 * `listNodes` restricted to `states`, filtered in the index before `limit` is applied (so a small limit never
	 * returns only the oldest nodes while matching newer ones exist). Ordered by `num` ascending; when more than
	 * `limit` match, the NEWEST (`num` highest) are kept.
	 */
	listNodesByState(input: { runId: string; states: string[]; kind?: string; limit?: number }): Promise<NodeRow[]>;
	listEdges(input: { runId: string }): Promise<EdgeRow[]>;

	recordFact(input: {
		runId: string;
		summary: string;
		detail?: string;
		assetIds?: string[];
		confidence?: number;
		callerConversation?: string;
		fromNodeId?: string;
		worker?: string;
	}): Promise<{ id: string; num: number }>;
	insertAssets(input: {
		runId: string;
		items: AssetSeedInput[];
		source?: string;
		callerConversation?: string;
		fromNodeId?: string;
	}): Promise<{ ids: string[]; nums: number[]; created: number; updated: number }>;
	addFinding(input: {
		runId: string;
		name?: string;
		severity: string;
		vulnclass?: string;
		summary: string;
		evidence: string;
		report?: string;
		assetIds?: string[];
		evidencePaths?: string[];
		worker?: string;
		callerConversation?: string;
		fromNodeId?: string;
	}): Promise<{ id: string; nodeId: string }>;
	submitOutcomeNote(input: {
		runId?: string;
		conversation?: string;
		nodeId?: string;
		status: OutcomeStatus;
		reason: string;
		evidencePaths?: string[];
		stepIds?: number[];
	}): Promise<{ ok: boolean }>;

	resolveAssetRefs(input: {
		runId?: string;
		refs: Array<string | number>;
	}): Promise<{ ids: string[]; assets: AssetRow[]; missing: string[] }>;
	listAssets(input: { runId?: string; type?: string; query?: string; limit?: number }): Promise<AssetRow[]>;
	coverageAssets(input: { runId: string; limit?: number }): Promise<{
		coverage: CoverageSummary;
		untested: AssetRow[];
		assets: Array<{ asset: AssetRow; tested: boolean; factCount: number; intentCount: number }>;
	}>;
	untestedAssets(input: { runId: string; limit?: number }): Promise<AssetRow[]>;

	replaceTodos(input: {
		runId: string;
		items: Array<{ itemKey?: string; title: string; status?: TodoStatus; dependsOn?: string[]; factIds?: string[] }>;
	}): Promise<TodoRow[]>;
	setTodoStatus(input: { runId: string; id: string; status: TodoStatus }): Promise<TodoRow | null>;
	addHint(input: { runId: string; text: string; origin?: string }): Promise<{ id: string }>;
	consumeHints(input: { runId: string; ids: string[] }): Promise<void>;
	proveGoal(input: {
		runId: string;
		goalId?: string;
	}): Promise<{ metIds: string[]; allMet: boolean; openGoals: number }>;
	controlGoal(input: {
		runId: string;
		goalId: string;
		action: "met" | "reopen" | "abandon";
	}): Promise<{ ok: boolean }>;

	appendActivity(input: {
		runId: string;
		node?: string;
		conversation?: string;
		worker?: string;
		kind: string;
		tool?: string;
		toolUseId?: string;
		isError?: boolean;
		summary: string;
		/** Inline detail; the store keeps at most ACTIVITY_DETAIL_INLINE_MAX and spills longer text to `detailRef`. */
		detail?: string;
		detailRef?: string;
		metadata?: unknown;
		tokens?: number;
		createdAt?: number;
	}): Promise<{ id: string; seq: number }>;
	searchTraces(input: { runId: string; query: string; excludeNode?: string; limit?: number }): Promise<TraceHit[]>;
	getTrace(input: {
		runId: string;
		node?: string;
		conversation?: string;
		stepIds?: number[];
		query?: string;
		limit?: number;
		offset?: number;
		tail?: boolean;
	}): Promise<{ steps: ActivityRow[]; total: number }>;
	activitySeqRange(input: {
		runId: string;
		node: string;
	}): Promise<{ startSeq?: number; endSeq?: number; stepIds: number[] }>;

	nodeDetail(input: { runId: string; nodeId: string }): Promise<NodeDetailView>;
	snapshot(input: RunSnapshotInput): Promise<RunSnapshotView>;
	overview(input: { runId: string; triggerIds?: string[] }): Promise<PlannerOverview>;
	exportRun(input: { runId: string }): Promise<{
		run: RunRow | null;
		nodes: NodeRow[];
		edges: EdgeRow[];
		findings: FindingRow[];
		todos: TodoRow[];
		assets: AssetRow[];
		anchors: Array<{ node: string; asset: string }>;
		activityTotal: number;
		coverage: CoverageSummary;
	}>;
	getNodeByConversation(input: { runId: string; conversation: string }): Promise<NodeRow | null>;
	wroteByIntent(input: {
		runId: string;
		nodeId: string;
	}): Promise<{ facts: number; findings: number; assets: number }>;
	// Used by GUI/engine without reopening wire types:
	runStatusOf(input: { runId: string }): Promise<RunStatus | null>;
	listFindings(input: { runId: string; limit?: number }): Promise<FindingRow[]>;
}

export interface SessionTurnResult {
	status: "done" | "unanswered";
	reason: string;
	detail: string;
	text: string;
}

export interface SessionExecutor {
	openConversation(input: {
		session: string;
		runId: string;
		nodeId?: string;
		role: "worker" | "planner";
		instructions: string;
		maxTurns: number;
		existingConversation?: string;
		/** The worker intent's number, for its subagent row's name (`swarm <run> #<n>`). */
		intentNum?: number;
		model?: { provider: string; modelId: string };
	}): Promise<{ conversation: string }>;
	runTurn(input: {
		session: string;
		conversation: string;
		text: string;
		requestId: string;
		timeoutMs?: number;
	}): Promise<SessionTurnResult>;
	steer(input: {
		session: string;
		conversation: string;
		text: string;
		requestId: string;
	}): Promise<{ ok: boolean } | undefined>;
	stopConversation(input: { session: string; conversation: string }): Promise<{ stopped: boolean } | undefined>;
	/** Archives the session's subagent rows of a run (its planner and workers), once the run is over. */
	archiveRun(input: { session: string; runId: string }): Promise<void>;
	/** Archives one worker's subagent row (an intent stopped for good). */
	archiveIntent(input: { session: string; runId: string; conversation: string }): Promise<void>;
}

export interface ExtraStoreApi {
	resolveCaller(input: {
		conversation: string;
	}): Promise<{ role: "worker" | "planner" | null; runId: string; nodeId?: string }>;
	runGoalMetState(input: { runId: string }): Promise<{ allMet: boolean; openGoals: number }>;
	sessionGraphLedger(input: { session: string }): Promise<{ findings: FindingRow[]; assets: AssetRow[] }>;
	setGraphFindingStatus(input: {
		findingId: string;
		action: "false_positive" | "fixed" | "candidate" | "reverify";
	}): Promise<{ ok: boolean; text: string }>;
}
