// Chord local/remote contract declarations for the dual-graph store, worker RPC and engine RPC.
// Local store methods take obj({ input: unknown() }) so closed-key obj validation never drops fields;
// callers and implementers share the strongly typed GraphBackend interface (see store-adapter.ts).

import {
	type Admission,
	type Admit,
	allow,
	arr,
	bool,
	constant,
	deny,
	int,
	method,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	Server,
	Session,
	SessionId,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { cyberPlugin } from "../../plugin.ts";

export const STORE_INPUT = obj({ input: unknown() });
const okOut = unknown();

export const CYBER_GRAPH_STORE_METHODS = [
	"createRun",
	"getRun",
	"updateRun",
	"listRuns",
	"listActiveRuns",
	"addIntents",
	"claimNext",
	"touchLease",
	"settleIntent",
	"recoverExpiredLeases",
	"intentControl",
	"setNodeConversation",
	"listNodes",
	"countNodesByState",
	"listNodesByState",
	"listEdges",
	"recordFact",
	"insertAssets",
	"addFinding",
	"submitOutcomeNote",
	"resolveAssetRefs",
	"listAssets",
	"coverageAssets",
	"untestedAssets",
	"replaceTodos",
	"setTodoStatus",
	"addHint",
	"consumeHints",
	"proveGoal",
	"controlGoal",
	"appendActivity",
	"searchTraces",
	"getTrace",
	"activitySeqRange",
	"nodeDetail",
	"snapshot",
	"overview",
	"exportRun",
	"getNodeByConversation",
	"wroteByIntent",
	"runStatusOf",
	"listFindings",
	"resolveCaller",
	"runGoalMetState",
	"sessionGraphLedger",
	"setGraphFindingStatus",
] as const;

export type CyberGraphStoreMethodName = (typeof CYBER_GRAPH_STORE_METHODS)[number];

const storeMembers: Record<string, ReturnType<typeof method>> = {};
for (const name of CYBER_GRAPH_STORE_METHODS) {
	storeMembers[name] = method(STORE_INPUT, okOut);
}

/** Server-local transactional graph store (owns all Chord tables). */
export const CyberGraphStore = cyberPlugin.local("graph-store", {
	version: 1,
	params: {},
	members: storeMembers,
});

const WORKER_OR_SERVER_OK: Admission<Record<string, never>> = allow({});
const DENIED_WORKER_OR_SERVER: Admission<never> = deny(
	"cyber graph rpc: only this session's worker or server may call",
);
const SERVER_ONLY_OK: Admission<Record<string, never>> = allow({});
const DENIED_NOT_SERVER: Admission<never> = deny("cyber worker exec: only server code may call");

/** Worker tools and afterTool hooks -> Server graph store (identity always resolved from caller conversation). */
export const CyberGraphRpc = cyberPlugin.remote("graph-rpc", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		recordFact: method(
			obj({
				conversation: str(),
				summary: str(),
				detail: opt(str()),
				assetIds: opt(arr(str())),
				confidence: opt(int({ min: 0, max: 100 })),
			}),
			okOut,
		),
		addFinding: method(
			obj({
				conversation: str(),
				name: opt(str()),
				severity: str(),
				vulnclass: opt(str()),
				summary: str(),
				evidence: str(),
				report: opt(str()),
				assetIds: opt(arr(str())),
				evidencePaths: opt(arr(str())),
			}),
			okOut,
		),
		insertAssets: method(obj({ conversation: str(), items: arr(unknown()), source: opt(str()) }), okOut),
		submitOutcome: method(
			obj({
				conversation: str(),
				status: oneOf("verified", "explored", "ruled_out", "blocked"),
				reason: str(),
				evidencePaths: opt(arr(str())),
				stepIds: opt(arr(int())),
			}),
			okOut,
		),
		resolveAssetRefs: method(obj({ conversation: str(), refs: arr(unknown()) }), okOut),
		listFindings: method(obj({ conversation: str(), limit: opt(int()) }), okOut),
		listAssets: method(obj({ conversation: str(), type: opt(str()), query: opt(str()), limit: opt(int()) }), okOut),
		untestedAssets: method(obj({ conversation: str(), limit: opt(int()) }), okOut),
		searchTraces: method(obj({ conversation: str(), query: str(), limit: opt(int()) }), okOut),
		getTrace: method(
			obj({
				conversation: str(),
				intentId: opt(str()),
				stepIds: opt(arr(int())),
				query: opt(str()),
				limit: opt(int()),
				offset: opt(int()),
			}),
			okOut,
		),
		getWorkerOutput: method(obj({ conversation: str(), intentId: str() }), okOut),
		nodeDetail: method(obj({ conversation: str(), id: str() }), okOut),
		overview: method(obj({ conversation: str() }), okOut),
		addIntent: method(obj({ conversation: str(), intents: arr(unknown()) }), okOut),
		proveGoal: method(obj({ conversation: str(), goalId: opt(str()) }), okOut),
		killWork: method(obj({ conversation: str(), intentId: str() }), okOut),
		steerWork: method(obj({ conversation: str(), intentId: str(), message: str() }), okOut),
		updateTodos: method(
			obj({
				conversation: str(),
				items: arr(
					obj({
						itemKey: opt(str()),
						title: str(),
						status: opt(oneOf("pending", "in_progress", "completed")),
						dependsOn: opt(arr(str())),
						factIds: opt(arr(str())),
					}),
				),
			}),
			okOut,
		),
		appendActivity: method(
			obj({
				run: str(),
				node: opt(str()),
				conversation: opt(str()),
				worker: opt(str()),
				kind: str(),
				tool: opt(str()),
				toolUseId: opt(str()),
				isError: opt(bool()),
				summary: str(),
				detail: opt(str()),
				detailRef: opt(str()),
				metadata: opt(unknown()),
				tokens: opt(int()),
			}),
			okOut,
		),
		overviewForPlanner: method(obj({ run: str(), triggerIds: opt(arr(str())) }), okOut),
		consumeHints: method(obj({ run: str(), ids: arr(str()) }), okOut),
		runGuardInfo: method(obj({ run: str() }), okOut),
	},
});

export const cyberGraphRpcAdmit: Admit<typeof CyberGraphRpc, PiRoamPrincipal> = (params, principal) =>
	constant(
		principal.kind === "server" ||
			(principal.kind === "worker" && String(principal.session) === String(params.session))
			? WORKER_OR_SERVER_OK
			: DENIED_WORKER_OR_SERVER,
	);

/** Main-session LLM coordinator tools (swarm_*) -> same Server engine as the GUI. */
export const CyberEngineRpc = cyberPlugin.remote("engine-rpc", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		startRun: method(STORE_INPUT, okOut),
		runControl: method(
			obj({
				runId: str(),
				action: oneOf("pause", "resume", "drain", "stop", "setWorkers"),
				maxWorkers: opt(int({ min: 1 })),
			}),
			okOut,
		),
		addIntent: method(obj({ runId: str(), summary: str(), assetIds: opt(arr(str())), priority: opt(int()) }), okOut),
		addHint: method(obj({ runId: str(), text: str() }), okOut),
		intentControl: method(
			obj({
				runId: str(),
				intentId: str(),
				action: oneOf("pause", "resume", "stop", "retry", "steer"),
				message: opt(str()),
				freshConversation: opt(bool()),
			}),
			okOut,
		),
		status: method(obj({ runId: opt(str()) }), okOut),
	},
});

export const cyberEngineRpcAdmit: Admit<typeof CyberEngineRpc, PiRoamPrincipal> = (params, principal) =>
	constant(
		principal.kind === "server" ||
			(principal.kind === "worker" && String(principal.session) === String(params.session))
			? WORKER_OR_SERVER_OK
			: DENIED_WORKER_OR_SERVER,
	);

/**
 * Server engine -> session worker conversation execution RPC (create/reuse per-intent or planner conversation). Each
 * conversation it opens is registered as a session subagent (so the SubagentsBar and SubagentPane show the planner and
 * every worker); `archiveRun`/`archiveIntent` archive those registrations when the run or intent ends.
 */
export const CyberWorkerExec = cyberPlugin.remote("worker-exec", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		openConversation: method(
			obj({
				runId: str(),
				nodeId: opt(str()),
				/** The intent's number (`#n`), for the worker's subagent name; left out, the node id's tail names it. */
				intentNum: opt(int()),
				role: oneOf("worker", "planner"),
				instructions: str(),
				maxTurns: int(),
				existingConversation: opt(str()),
				model: opt(obj({ provider: str(), modelId: str() })),
			}),
			okOut,
		),
		/** Archives the subagent registrations of every swarm conversation of `runId` (planner and workers). */
		archiveRun: method(obj({ runId: str() }), okOut),
		/** Archives the subagent registration of one worker conversation of `runId` (its intent archived). */
		archiveIntent: method(obj({ runId: str(), conversation: str() }), okOut),
		runTurn: method(
			obj({
				conversation: str(),
				text: str(),
				requestId: str(),
				timeoutMs: opt(int()),
			}),
			okOut,
		),
		steer: method(obj({ conversation: str(), text: str(), requestId: str() }), obj({ ok: bool() })),
		stopConversation: method(obj({ conversation: str() }), obj({ stopped: bool() })),
	},
});

export const cyberWorkerExecAdmit: Admit<typeof CyberWorkerExec, PiRoamPrincipal> = (_params, principal) =>
	constant(principal.kind === "server" ? SERVER_ONLY_OK : DENIED_NOT_SERVER);
