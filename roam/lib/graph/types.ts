// ARTEX-inspired dual-graph model (asset graph + per-run exploration graph linked by anchors).
// Plain TypeScript types only: safe for server, worker, web and pure Node tests.

import type { CyberScope } from "../core/scope-core.ts";

/**
 * `review` is the neutral mode: a general exploration/verification task with no Cyber scope guard and no
 * pentest/reverse role prompt. It is what swarm_start falls back to when the session has not entered a Cyber mode.
 */
export type GraphMode = "pentest" | "reverse" | "review";

export type RunStatus = "created" | "running" | "paused" | "done" | "failed" | "timeout" | "stopped";
export type StopMode = "goal_met" | "exhaust_frontier";

export type NodeKind = "goal" | "intent" | "fact" | "finding" | "hint";
export type GoalState = "open" | "met" | "abandoned";
export type IntentState = "open" | "running" | "paused" | "done" | "blocked" | "exhausted" | "stopped" | "deleted";
export type FactState = "confirmed" | "dismissed" | "origin";
export type FindingState = "confirmed" | "dismissed";
export type HintState = "active" | "consumed";
export type NodeState = GoalState | IntentState | FactState | FindingState | HintState;

export type EdgeRel = "derived_from" | "yields" | "proves" | "spawns";

export type IntentControl = "" | "pause" | "cancel";

export type OutcomeStatus =
	| "verified"
	| "explored"
	| "ruled_out"
	| "blocked"
	| "exhausted"
	| "deferred_budget"
	| "interrupted"
	| "failed"
	| "cancelled";

export interface WroteCounts {
	facts: number;
	findings: number;
	assets: number;
}

export interface IntentOutcome {
	status: OutcomeStatus;
	summary: string;
	reason?: string;
	evidencePaths: string[];
	stepIds: number[];
	wrote: WroteCounts;
	reportedBy?: "worker" | "engine";
	closedAt: number;
	traceStartSeq?: number;
	traceEndSeq?: number;
}

export interface IntentNote {
	status: OutcomeStatus;
	reason: string;
	evidencePaths: string[];
	stepIds: number[];
	reportedAt: number;
}

export interface RunRow {
	id: string;
	session: string;
	thing: string;
	goal: string;
	mode: GraphMode;
	status: RunStatus;
	paused: boolean;
	draining: boolean;
	stopMode: StopMode;
	maxWorkers: number;
	maxTurns: number;
	intentTimeoutSeconds: number;
	maxRetries: number;
	heartbeatSeconds: number;
	workspaceDir: string;
	scope: CyberScope;
	model?: unknown;
	originFactId: string;
	plannerConversation: string;
	roundNo: number;
	nodeSeq: number;
	activitySeq: number;
	idlePlannerRounds: number;
	note: string;
	createdAt: number;
	updatedAt: number;
	completedAt: number;
}

export interface NodeRow {
	id: string;
	run: string;
	num: number;
	kind: NodeKind;
	state: string;
	summary: string;
	payload?: unknown;
	priority: number;
	owner: string;
	origin: string;
	assetIds: string[];
	parentIds: string[];
	dedupKey: string;
	blockedReason: string;
	outcome?: IntentOutcome | null;
	outcomeNote?: IntentNote | null;
	conversation: string;
	control: IntentControl;
	attempts: number;
	leaseUntil: number;
	steers: number;
	createdAt: number;
	updatedAt: number;
	completedAt: number;
}

export interface EdgeRow {
	id: string;
	run: string;
	src: string;
	rel: EdgeRel;
	dst: string;
	createdAt: number;
}

export type AssetType =
	| "root_domain"
	| "subdomain"
	| "ip"
	| "service"
	| "app"
	| "endpoint"
	| "binary"
	| "module"
	| "function";

export interface AssetRow {
	id: string;
	num: number;
	type: AssetType;
	label: string;
	domain: string;
	ip: string;
	url: string;
	port: number;
	method: string;
	parentId: string;
	data?: unknown;
	firstRun: string;
	lastRun: string;
	createdAt: number;
	updatedAt: number;
}

export interface RunAssetRow {
	id: string;
	run: string;
	asset: string;
	source: string;
	nodeId: string;
	createdAt: number;
}

export interface AnchorRow {
	id: string;
	run: string;
	node: string;
	asset: string;
	createdAt: number;
}

export type ActivityKind = "tool_use" | "tool_result" | "text" | "round" | "user" | "state";

export interface ActivityRow {
	id: string;
	run: string;
	seq: number;
	node: string;
	conversation: string;
	worker: string;
	kind: ActivityKind | string;
	tool: string;
	toolUseId: string;
	isError: boolean;
	summary: string;
	detail: string;
	detailRef: string;
	metadata?: unknown;
	tokens: number;
	createdAt: number;
}

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoRow {
	id: string;
	run: string;
	itemKey: string;
	position: number;
	title: string;
	status: TodoStatus;
	dependsOn: string[];
	factIds: string[];
	updatedAt: number;
}

export interface FindingRow {
	id: string;
	run: string;
	node: string;
	name: string;
	severity: string;
	vulnclass: string;
	summary: string;
	evidence: string;
	report: string;
	worker: string;
	status: string;
	assetIds: string[];
	evidencePaths: string[];
	traceNodeIds: string[];
	createdAt: number;
	updatedAt: number;
}

export interface RunCounts {
	open: number;
	running: number;
	paused: number;
	done: number;
	exhausted: number;
	blocked: number;
	stopped: number;
	deleted: number;
	goalOpen: number;
	goalMet: number;
	facts: number;
	findings: number;
	hintsActive: number;
}

export interface CoverageSummary {
	enabled: boolean;
	totalScopedAssets: number;
	testedAssets: number;
	percent: number;
	untestedAssetIds: string[];
}

export interface RunSummaryView {
	run: RunRow;
	counts: RunCounts;
	coverage: CoverageSummary;
	assetsCount: number;
	findingsCount: number;
}

export interface RunSnapshotInput {
	runId: string;
	kind?: string;
	state?: string;
	nodeLimit?: number;
	activityLimit?: number;
}

export interface RunSnapshotView {
	run: RunRow | null;
	counts: RunCounts;
	coverage: CoverageSummary;
	goals: NodeRow[];
	todos: TodoRow[];
	hints: NodeRow[];
	nodes: NodeRow[];
	edges: EdgeRow[];
	findings: FindingRow[];
	recentActivity: ActivityRow[];
}

export interface NodeDetailView {
	node: NodeRow | null;
	parents: NodeRow[];
	children: NodeRow[];
	edges: EdgeRow[];
	assets: AssetRow[];
	activity: ActivityRow[];
	activityTotal: number;
	traceRange?: { startSeq: number; endSeq: number; count: number };
}

export interface TraceHit {
	id: string;
	seq: number;
	node: string;
	nodeSummary: string;
	worker: string;
	kind: string;
	tool: string;
	isError: boolean;
	snippet: string;
	createdAt: number;
}

export interface IntentInput {
	summary: string;
	assetIds?: string[];
	parentIds?: string[];
	priority?: number;
	allowRepeat?: boolean;
}

export interface AddIntentsResult {
	ids: string[];
	created: number;
	duplicates: string[];
	errors: Array<{ index: number; message: string }>;
}

export interface PlannerOverview {
	runId: string;
	status: RunStatus;
	stopMode: StopMode;
	roundNo: number;
	goal: string;
	goals: Array<{ id: string; num: number; summary: string; state: string }>;
	counts: RunCounts;
	coverage: CoverageSummary;
	openIntents: NodeRow[];
	runningIntents: NodeRow[];
	recentDoneIntents: NodeRow[];
	recentExhaustedIntents: NodeRow[];
	recentBlockedIntents: NodeRow[];
	recentFacts: NodeRow[];
	findings: FindingRow[];
	activeHints: NodeRow[];
	todos: TodoRow[];
	untestedAssets: AssetRow[];
	recentTriggers: Array<{ nodeId: string; kind: string; state: string; summary: string }>;
	text: string;
}
