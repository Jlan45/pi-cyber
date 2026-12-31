// Data-only contracts shared by every host facet and by other plugins. Never import node:fs, pi-coding-agent or ssh2 here.

import {
	arr,
	bool,
	editor,
	type IdOf,
	int,
	method,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { GRAPH_METHOD_NAMES, graphWireMethods } from "./lib/graph/wire.ts";
import { messages } from "./messages.ts";
import { cyberPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const CYBER_MODES = ["off", "pentest", "reverse", "attribution", "remediation"] as const;
export type CyberMode = (typeof CYBER_MODES)[number];
export const CyberMode = oneOf(...CYBER_MODES);

export const CyberTargetEntry = obj({
	name: str({ max: 512 }),
	kind: opt(oneOf("file", "directory")),
	path: str({ max: 4096 }),
	sourcePath: opt(str({ max: 4096 })),
	addedAt: str({ max: 64 }),
});
export type CyberTargetEntry = Static<typeof CyberTargetEntry>;

export const CyberStateData = obj({
	mode: CyberMode,
	workspaceDir: str({ max: 4096 }),
	engagementName: str({ max: 256 }),
	runtimeName: str({ max: 256 }),
	machineId: str({ max: 200 }),
	inScope: arr(str({ max: 2048 }), { max: 2000 }),
	outOfScope: arr(str({ max: 2048 }), { max: 2000 }),
	allowAlways: arr(str({ max: 2048 }), { max: 2000 }),
	authorization: oneOf("explicit", "assumed", "unknown"),
	noiseProfile: oneOf("quiet", "balanced", "aggressive"),
	enforcement: oneOf("off", "confirm", "block", "prompt-only"),
	scopeNotes: str({ max: 20_000 }),
	targets: arr(CyberTargetEntry, { max: 500 }),
	swarmRunId: str({ max: 120 }),
	swarmStatus: oneOf("idle", "running", "completed", "failed", "cancelled"),
	swarmSummary: str({ max: 20_000 }),
});
export type CyberStateData = Static<typeof CyberStateData>;

export const DEFAULT_CYBER_STATE: CyberStateData = {
	mode: "off",
	workspaceDir: "",
	engagementName: "",
	runtimeName: "local",
	machineId: "",
	inScope: [],
	outOfScope: [],
	allowAlways: [],
	authorization: "explicit",
	noiseProfile: "balanced",
	enforcement: "off",
	scopeNotes: "",
	targets: [],
	swarmRunId: "",
	swarmStatus: "idle",
	swarmSummary: "",
};

export const CyberEnterInput = obj({
	mode: oneOf("pentest", "reverse", "attribution", "remediation"),
	workspaceDir: str({ max: 4096 }),
	engagementName: str({ max: 256 }),
	machineId: opt(str({ max: 200 })),
	runtimeName: opt(str({ max: 256 })),
});
export type CyberEnterInput = Static<typeof CyberEnterInput>;

export const CyberScopeChange = obj({
	inScope: opt(arr(str({ max: 2048 }), { max: 2000 })),
	outOfScope: opt(arr(str({ max: 2048 }), { max: 2000 })),
	allowAlways: opt(arr(str({ max: 2048 }), { max: 2000 })),
	authorization: opt(oneOf("explicit", "assumed", "unknown")),
	noiseProfile: opt(oneOf("quiet", "balanced", "aggressive")),
	enforcement: opt(oneOf("off", "confirm", "block", "prompt-only")),
	notes: opt(str({ max: 20_000 })),
});
export type CyberScopeChange = Static<typeof CyberScopeChange>;

export const CyberScopeData = obj({
	engagement: str(),
	authorization: oneOf("explicit", "assumed", "unknown"),
	in_scope: arr(str()),
	out_of_scope: arr(str()),
	notes: str(),
	noise_profile: oneOf("quiet", "balanced", "aggressive"),
	enforcement: oneOf("off", "confirm", "block", "prompt-only"),
	allow_always: arr(str()),
});

export const CyberStateMethodResult = CyberStateData;

// --- GUI v2 view-model state (stored in its own thing value `gui`; all bounded plain JSON) ---

export const McpServerView = obj({
	name: str({ max: 128 }),
	description: str({ max: 1000 }),
	namespace: str({ max: 128 }),
	status: oneOf("stopped", "starting", "running", "error", "checking"),
	toolCount: int({ min: 0 }),
	tools: arr(str({ max: 200 }), { max: 200 }),
	lastError: str({ max: 4000 }),
	checkReport: str({ max: 30_000 }),
	targetName: str({ max: 512 }),
	updatedAt: str({ max: 64 }),
});
export type McpServerView = Static<typeof McpServerView>;

export const LedgerAssetRow = obj({
	id: str({ max: 1024 }),
	kind: str({ max: 64 }),
	value: str({ max: 2048 }),
	inScope: bool(),
	scopeReason: str({ max: 2000 }),
	sourcesText: str({ max: 1000 }),
	tagsText: str({ max: 1000 }),
	notes: str({ max: 2000 }),
	lastSeenAt: str({ max: 64 }),
});
export type LedgerAssetRow = Static<typeof LedgerAssetRow>;

export const LedgerFindingRow = obj({
	id: str({ max: 64 }),
	title: str({ max: 500 }),
	severity: str({ max: 32 }),
	status: str({ max: 32 }),
	vulnClass: str({ max: 128 }),
	target: str({ max: 2048 }),
	parameter: str({ max: 512 }),
	description: str({ max: 8000 }),
	remediation: str({ max: 8000 }),
	evidencePath: str({ max: 2048 }),
	evidenceQuotesText: str({ max: 12_000 }),
	falsificationText: str({ max: 8000 }),
	proofIssuesText: str({ max: 8000 }),
	retestStatus: str({ max: 64 }),
	updatedAt: str({ max: 64 }),
});
export type LedgerFindingRow = Static<typeof LedgerFindingRow>;

export const LedgerView = obj({
	updatedAt: str({ max: 64 }),
	assets: arr(LedgerAssetRow, { max: 300 }),
	findings: arr(LedgerFindingRow, { max: 200 }),
	coverageTotal: int({ min: 0 }),
	coverageReported: int({ min: 0 }),
	coverageNoIssue: int({ min: 0 }),
	coverageRuledOut: int({ min: 0 }),
	coverageNotApplicable: int({ min: 0 }),
	coverageFollowUp: int({ min: 0 }),
	coverageGapCount: int({ min: 0 }),
	coverageGaps: arr(str({ max: 2000 }), { max: 100 }),
});
export type LedgerView = Static<typeof LedgerView>;

export const ToolPathEntry = obj({ key: str({ max: 128 }), value: str({ max: 4096 }) });
export type ToolPathEntry = Static<typeof ToolPathEntry>;

export const CustomMcpEntry = obj({
	name: str({ max: 64 }),
	startCommand: str({ max: 4096 }),
	timeoutSec: int({ min: 5, max: 3600 }),
	enabled: bool(),
});
export type CustomMcpEntry = Static<typeof CustomMcpEntry>;

export const SwarmWorkerView = obj({
	workerId: str({ max: 120 }),
	conversationId: str({ max: 120 }),
	role: str({ max: 128 }),
	title: str({ max: 500 }),
	status: str({ max: 32 }),
	report: str({ max: 4000 }),
});
export type SwarmWorkerView = Static<typeof SwarmWorkerView>;

export const SwarmFactView = obj({
	seq: int(),
	key: str({ max: 500 }),
	summary: str({ max: 4000 }),
	conflict: bool(),
	confirmations: int(),
	author: str({ max: 200 }),
});
export type SwarmFactView = Static<typeof SwarmFactView>;

export const SwarmLeadView = obj({
	seq: int(),
	priority: str({ max: 32 }),
	targetRole: str({ max: 128 }),
	summary: str({ max: 4000 }),
	nextAction: str({ max: 4000 }),
});
export type SwarmLeadView = Static<typeof SwarmLeadView>;

export const SwarmProposalView = obj({
	seq: int(),
	status: str({ max: 32 }),
	action: str({ max: 200 }),
	target: str({ max: 1000 }),
	rationale: str({ max: 4000 }),
	author: str({ max: 200 }),
});
export type SwarmProposalView = Static<typeof SwarmProposalView>;

export const SwarmBoardView = obj({
	runId: str({ max: 120 }),
	goal: str({ max: 2000 }),
	status: str({ max: 32 }),
	updatedAt: str({ max: 64 }),
	workers: arr(SwarmWorkerView, { max: 50 }),
	facts: arr(SwarmFactView, { max: 150 }),
	leads: arr(SwarmLeadView, { max: 100 }),
	proposals: arr(SwarmProposalView, { max: 100 }),
	summaryText: str({ max: 30_000 }),
});
export type SwarmBoardView = Static<typeof SwarmBoardView>;

export const GuiOp = obj({
	id: str({ max: 80 }),
	kind: str({ max: 64 }),
	payload: str({ max: 100_000 }),
	createdAt: str({ max: 64 }),
});
export type GuiOp = Static<typeof GuiOp>;

export const CyberGuiNotice = obj({
	text: str({ max: 4000 }),
	kind: oneOf("info", "error", "ok"),
	at: str({ max: 64 }),
});
export type CyberGuiNotice = Static<typeof CyberGuiNotice>;

export const CyberGuiData = obj({
	mcpServers: arr(McpServerView, { max: 60 }),
	ledger: LedgerView,
	toolPaths: arr(ToolPathEntry, { max: 60 }),
	customMcps: arr(CustomMcpEntry, { max: 30 }),
	swarmSettings: obj({ maxConcurrency: int(), defaultModel: str(), thinkingLevel: str() }),
	activeTargetPath: str({ max: 4096 }),
	pendingOps: arr(GuiOp, { max: 50 }),
	swarmBoard: SwarmBoardView,
	scopeCheck: obj({ target: str({ max: 2048 }), ok: bool(), text: str({ max: 4000 }), at: str({ max: 64 }) }),
	notice: CyberGuiNotice,
});
export type CyberGuiData = Static<typeof CyberGuiData>;

export const DEFAULT_LEDGER_VIEW: LedgerView = {
	updatedAt: "",
	assets: [],
	findings: [],
	coverageTotal: 0,
	coverageReported: 0,
	coverageNoIssue: 0,
	coverageRuledOut: 0,
	coverageNotApplicable: 0,
	coverageFollowUp: 0,
	coverageGapCount: 0,
	coverageGaps: [],
};

export const DEFAULT_SWARM_BOARD: SwarmBoardView = {
	runId: "",
	goal: "",
	status: "idle",
	updatedAt: "",
	workers: [],
	facts: [],
	leads: [],
	proposals: [],
	summaryText: "",
};

export const DEFAULT_CYBER_GUI: CyberGuiData = {
	mcpServers: [],
	ledger: DEFAULT_LEDGER_VIEW,
	toolPaths: [],
	customMcps: [],
	swarmSettings: { maxConcurrency: 3, defaultModel: "", thinkingLevel: "medium" },
	activeTargetPath: "",
	pendingOps: [],
	swarmBoard: DEFAULT_SWARM_BOARD,
	scopeCheck: { target: "", ok: false, text: "", at: "" },
	notice: { text: "", kind: "info", at: "" },
};

/** GUI state update from the worker's background operation runner (partial slices). */
export const WorkerGuiReport = obj({
	doneOpIds: opt(arr(str({ max: 80 }), { max: 50 })),
	mcpServers: opt(arr(McpServerView, { max: 60 })),
	swarmBoard: opt(SwarmBoardView),
	ledger: opt(LedgerView),
	notice: opt(CyberGuiNotice),
	toolPaths: opt(arr(ToolPathEntry, { max: 60 })),
	activeTargetPath: opt(str({ max: 4096 })),
});
export type WorkerGuiReport = Static<typeof WorkerGuiReport>;

export const GuiEngageInput = obj({
	mode: oneOf("pentest", "reverse"),
	machine: str({ max: 200 }),
	name: opt(str({ max: 200 })),
	workspaceDir: opt(str({ max: 4096 })),
	workspaceRoot: opt(str({ max: 4096 })),
	targetPath: opt(str({ max: 4096 })),
});
export type GuiEngageInput = Static<typeof GuiEngageInput>;

/** The v1 contract (kept so v2 evolves from it cleanly without changing member types). */
const CyberSessionKindV1 = cyberPlugin.thing("session", {
	version: 1,
	override: true,
	make: { atLeast: { people: editor, agents: editor } },
	state: { cyber: CyberStateData },
	methods: {
		enter: method(CyberEnterInput, CyberStateMethodResult),
		setMode: method(obj({ mode: CyberMode }), CyberStateMethodResult),
		off: method(obj({}), CyberStateMethodResult),
		setScope: method(CyberScopeChange, CyberStateMethodResult),
		setRuntime: method(
			obj({ runtimeName: str({ max: 256 }), machineId: opt(str({ max: 200 })) }),
			CyberStateMethodResult,
		),
		addTarget: method(obj({ target: CyberTargetEntry }), CyberStateMethodResult),
		reportSwarm: method(
			obj({
				runId: str({ max: 120 }),
				status: oneOf("idle", "running", "completed", "failed", "cancelled"),
				summary: str({ max: 20_000 }),
			}),
			CyberStateMethodResult,
		),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["cyber"], atLeast: viewer },
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "enter", "setMode", "off", "setScope", "setRuntime", "addTarget", "reportSwarm"],
			atLeast: { people: editor, agents: editor },
		},
	},
	input: obj({
		mode: opt(CyberMode),
		workspaceDir: opt(str({ max: 4096 })),
		engagementName: opt(str({ max: 256 })),
	}),
});

const V2_NEW_METHODS = [
	"engageGui",
	"setModeGui",
	"setMachineGui",
	"saveScopeGui",
	"addTargetGui",
	"removeTargetGui",
	"setActiveTargetGui",
	"checkTargetGui",
	"refreshLedgerGui",
	"findingActionGui",
	"renderReportGui",
	"setToolPathsGui",
	"setCustomMcpsGui",
	"setSwarmDefaultsGui",
	"enqueueOp",
	"applyWorkerReport",
	"dismissNotice",
] as const;

/** v2 adds the GUI state projection and direct GUI operations (additive over v1, so old things need no accepts). */
const CyberSessionKindV2 = CyberSessionKindV1.evolve((e) =>
	e
		.addState("gui", CyberGuiData)
		.addMethod("engageGui", GuiEngageInput, CyberStateMethodResult)
		.addMethod("setModeGui", obj({ mode: CyberMode, machine: opt(str({ max: 200 })) }), CyberStateMethodResult)
		.addMethod(
			"setMachineGui",
			obj({ machine: str({ max: 200 }), workspaceDir: opt(str({ max: 4096 })) }),
			CyberStateMethodResult,
		)
		.addMethod("saveScopeGui", CyberScopeChange, CyberStateMethodResult)
		.addMethod(
			"addTargetGui",
			obj({ targetPath: str({ max: 4096 }), machine: opt(str({ max: 200 })) }),
			CyberStateMethodResult,
		)
		.addMethod("removeTargetGui", obj({ path: str({ max: 4096 }) }), CyberStateMethodResult)
		.addMethod("setActiveTargetGui", obj({ path: str({ max: 4096 }) }), CyberStateMethodResult)
		.addMethod("checkTargetGui", obj({ target: str({ max: 2048 }) }), CyberStateMethodResult)
		.addMethod("refreshLedgerGui", obj({ machine: opt(str({ max: 200 })) }), CyberStateMethodResult)
		.addMethod(
			"findingActionGui",
			obj({
				findingId: str({ max: 40 }),
				action: oneOf("false_positive", "fixed", "candidate", "reverify"),
				machine: opt(str({ max: 200 })),
			}),
			CyberStateMethodResult,
		)
		.addMethod(
			"renderReportGui",
			obj({
				machine: opt(str({ max: 200 })),
				outputPath: opt(str({ max: 1024 })),
				author: opt(str({ max: 200 })),
			}),
			CyberStateMethodResult,
		)
		.addMethod("setToolPathsGui", obj({ entries: arr(ToolPathEntry, { max: 60 }) }), CyberStateMethodResult)
		.addMethod("setCustomMcpsGui", obj({ entries: arr(CustomMcpEntry, { max: 30 }) }), CyberStateMethodResult)
		.addMethod(
			"setSwarmDefaultsGui",
			obj({
				maxConcurrency: int({ min: 1, max: 5 }),
				defaultModel: str({ max: 200 }),
				thinkingLevel: str({ max: 20 }),
			}),
			CyberStateMethodResult,
		)
		.addMethod("enqueueOp", obj({ kind: str({ max: 64 }), payload: str({ max: 100_000 }) }), CyberStateMethodResult)
		.addMethod("applyWorkerReport", WorkerGuiReport, CyberStateMethodResult)
		.addMethod("dismissNotice", obj({}), CyberStateMethodResult)
		.changeTick("read", { label: messages.message("tickRead"), gives: ["cyber", "gui"] })
		.changeTick("edit", {
			label: messages.message("tickEdit"),
			gives: [
				"read",
				"enter",
				"setMode",
				"off",
				"setScope",
				"setRuntime",
				"addTarget",
				"reportSwarm",
				...V2_NEW_METHODS,
			],
		}),
);

/** v3 adds ARTEX dual-graph swarm engine methods (additive over v2, so older holders need no accepts). */
const gw = graphWireMethods;
export const CyberSessionKind = CyberSessionKindV2.evolve((e) =>
	e
		.addMethod("graphStartRun", gw.graphStartRun.args, gw.graphStartRun.result)
		.addMethod("graphRunControl", gw.graphRunControl.args, gw.graphRunControl.result)
		.addMethod("graphListRuns", gw.graphListRuns.args, gw.graphListRuns.result)
		.addMethod("graphRunSnapshot", gw.graphRunSnapshot.args, gw.graphRunSnapshot.result)
		.addMethod("graphCoverageAssets", gw.graphCoverageAssets.args, gw.graphCoverageAssets.result)
		.addMethod("graphIntentControl", gw.graphIntentControl.args, gw.graphIntentControl.result)
		.addMethod("graphAddIntent", gw.graphAddIntent.args, gw.graphAddIntent.result)
		.addMethod("graphAddHint", gw.graphAddHint.args, gw.graphAddHint.result)
		.addMethod("graphGoalControl", gw.graphGoalControl.args, gw.graphGoalControl.result)
		.addMethod("graphTodoControl", gw.graphTodoControl.args, gw.graphTodoControl.result)
		.addMethod("graphTraceSearch", gw.graphTraceSearch.args, gw.graphTraceSearch.result)
		.addMethod("graphNodeDetail", gw.graphNodeDetail.args, gw.graphNodeDetail.result)
		.addMethod("graphGetTrace", gw.graphGetTrace.args, gw.graphGetTrace.result)
		.addMethod("graphExportMarkdown", gw.graphExportMarkdown.args, gw.graphExportMarkdown.result)
		.changeTick("read", {
			label: messages.message("tickRead"),
			gives: [
				"cyber",
				"gui",
				"graphListRuns",
				"graphRunSnapshot",
				"graphCoverageAssets",
				"graphTraceSearch",
				"graphNodeDetail",
				"graphGetTrace",
				"graphExportMarkdown",
			],
		})
		.changeTick("edit", {
			label: messages.message("tickEdit"),
			gives: [
				"read",
				"enter",
				"setMode",
				"off",
				"setScope",
				"setRuntime",
				"addTarget",
				"reportSwarm",
				...V2_NEW_METHODS,
				...GRAPH_METHOD_NAMES,
			],
		}),
);

export type CyberSessionThingId = IdOf<typeof CyberSessionKind>;
export const CyberSessionThingIdSchema = str<CyberSessionThingId>();

export const CyberView = cyberPlugin.view("session");
export const CyberApp = cyberPlugin.app("app");

/**
 * The Cyber tasks hub: a place (not a session) that holds every Cyber task's session workspace, so the Coding app's
 * rail keeps only coding sessions and lists all Cyber tasks under this one place instead.
 */
export const CyberTaskHub = cyberPlugin.workspace("task-hub", {
	leaf: false,
	make: { atLeast: editor, for: "people" },
	input: obj({}),
});

export const CyberBashApproval = cyberPlugin.request("bash-approval", {
	version: 1,
	input: obj({
		command: str({ max: 20_000 }),
		reason: str({ max: 2_000 }),
		kind: oneOf("scope", "noise"),
		targets: arr(str({ max: 500 }), { max: 100 }),
		workspaceDir: str({ max: 4096 }),
	}),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("bashApprovalTitle"),
	describe: ({ command }) => command.slice(0, 300),
	waiting: "Waiting for a person to approve or refuse the command",
});

export const CyberScopeApproval = cyberPlugin.request("scope-confirm", {
	version: 1,
	input: obj({
		summary: str({ max: 4_000 }),
		inScope: arr(str(), { max: 2000 }),
		outOfScope: arr(str(), { max: 2000 }),
		notes: str({ max: 20_000 }),
	}),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("scopeApprovalTitle"),
	describe: ({ summary }) => summary.slice(0, 300),
	waiting: "Waiting for a person to confirm the scope change",
});
