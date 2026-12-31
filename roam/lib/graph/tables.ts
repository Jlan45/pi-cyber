// Chord tables for the ARTEX-style dual graph, intent frontier and full process recording.
// Declared at version 1; all changes must evolve via evolveTable with a migration.

import { bool, evolveTable, int, json, str, unknown } from "@earendil-works/pi-roam/v1";
import { cyberPlugin } from "../../plugin.ts";

function unknownColumn() {
	return json(unknown(), { version: 1 });
}

export const GraphRunsTable = cyberPlugin.table("graph-runs", {
	version: 1,
	columns: {
		id: str(),
		session: str(),
		thing: str({ default: "" }),
		goal: str(),
		mode: str({ default: "pentest" }),
		status: str({ default: "running" }),
		paused: bool({ default: false }),
		draining: bool({ default: false }),
		stopMode: str({ default: "exhaust_frontier" }),
		maxWorkers: int({ default: 3 }),
		maxTurns: int({ default: 0 }),
		intentTimeoutSeconds: int({ default: 180 }),
		maxRetries: int({ default: 2 }),
		heartbeatSeconds: int({ default: 120 }),
		workspaceDir: str({ default: "" }),
		scope: json(unknown(), { version: 1 }),
		model: unknownColumn(),
		originFactId: str({ default: "" }),
		plannerConversation: str({ default: "" }),
		roundNo: int({ default: 0 }),
		nodeSeq: int({ default: 0 }),
		activitySeq: int({ default: 0 }),
		idlePlannerRounds: int({ default: 0 }),
		note: str({ default: "" }),
		createdAt: int(),
		updatedAt: int(),
		completedAt: int({ default: 0 }),
	},
	key: ["id"],
	indexes: { by_session: ["session", "id"], by_planner_conv: ["plannerConversation", "id"] },
});

export const GraphNodesTableV1 = cyberPlugin.table("graph-nodes", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		num: int(),
		kind: str(),
		state: str(),
		summary: str({ default: "" }),
		payload: unknownColumn(),
		priority: int({ default: 5 }),
		owner: str({ default: "" }),
		origin: str({ default: "planner" }),
		assetIds: unknownColumn(),
		parentIds: unknownColumn(),
		dedupKey: str({ default: "" }),
		blockedReason: str({ default: "" }),
		outcome: unknownColumn(),
		outcomeNote: unknownColumn(),
		conversation: str({ default: "" }),
		control: str({ default: "" }),
		attempts: int({ default: 0 }),
		leaseUntil: int({ default: 0 }),
		steers: int({ default: 0 }),
		createdAt: int(),
		updatedAt: int(),
		completedAt: int({ default: 0 }),
	},
	key: ["id"],
	indexes: {
		by_run_state: ["run", "state", "id"],
		by_run_kind: ["run", "kind", "id"],
		by_conv: ["conversation", "id"],
	},
});

/**
 * v2: `num`-ordered secondary indexes so a run's nodes can be read newest-first with a LIMIT straight from the
 * index, instead of SQLite sorting every matching row (payload included) before the store slices.
 */
export const GraphNodesTable = evolveTable(GraphNodesTableV1, (t) =>
	t.index("by_run_kind_num", ["run", "kind", "num"]).index("by_run_state_num", ["run", "state", "num"]),
);

export const GraphEdgesTable = cyberPlugin.table("graph-edges", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		src: str(),
		rel: str(),
		dst: str(),
		createdAt: int(),
	},
	key: ["id"],
	indexes: { by_src: ["src", "id"], by_dst: ["dst", "id"], by_run: ["run", "id"] },
});

export const GraphAssetsTable = cyberPlugin.table("graph-assets", {
	version: 1,
	columns: {
		id: str(),
		num: int({ default: 0 }),
		type: str(),
		label: str(),
		domain: str({ default: "" }),
		ip: str({ default: "" }),
		url: str({ default: "" }),
		port: int({ default: 0 }),
		method: str({ default: "" }),
		parentId: str({ default: "" }),
		data: unknownColumn(),
		firstRun: str({ default: "" }),
		lastRun: str({ default: "" }),
		createdAt: int(),
		updatedAt: int(),
	},
	key: ["id"],
	indexes: { by_type: ["type", "id"], by_num: ["num", "id"], by_domain: ["domain", "id"] },
});

export const GraphRunAssetsTable = cyberPlugin.table("graph-run-assets", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		asset: str(),
		source: str({ default: "agent" }),
		nodeId: str({ default: "" }),
		createdAt: int(),
	},
	key: ["id"],
	indexes: { by_run: ["run", "id"], by_asset: ["asset", "id"] },
});

export const GraphAnchorsTable = cyberPlugin.table("graph-anchors", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		node: str(),
		asset: str(),
		createdAt: int(),
	},
	key: ["id"],
	indexes: { by_node: ["node", "id"], by_asset: ["asset", "id"], by_run: ["run", "id"] },
});

export const GraphActivityTable = cyberPlugin.table("graph-activity", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		seq: int(),
		node: str({ default: "" }),
		conversation: str({ default: "" }),
		worker: str({ default: "" }),
		kind: str(),
		tool: str({ default: "" }),
		toolUseId: str({ default: "" }),
		isError: bool({ default: false }),
		summary: str({ default: "" }),
		detail: str({ default: "" }),
		detailRef: str({ default: "" }),
		metadata: unknownColumn(),
		tokens: int({ default: 0 }),
		createdAt: int(),
	},
	key: ["id"],
	indexes: { by_run_seq: ["run", "seq", "id"], by_node: ["node", "id"] },
});

export const GraphTodosTable = cyberPlugin.table("graph-todos", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		itemKey: str(),
		position: int({ default: 0 }),
		title: str(),
		status: str({ default: "pending" }),
		dependsOn: unknownColumn(),
		factIds: unknownColumn(),
		updatedAt: int(),
	},
	key: ["id"],
	indexes: { by_run: ["run", "id"] },
});

export const GraphFindingsTable = cyberPlugin.table("graph-findings", {
	version: 1,
	columns: {
		id: str(),
		run: str(),
		node: str(),
		name: str(),
		severity: str(),
		vulnclass: str({ default: "" }),
		summary: str({ default: "" }),
		evidence: str({ default: "" }),
		report: str({ default: "" }),
		worker: str({ default: "" }),
		status: str({ default: "confirmed" }),
		assetIds: unknownColumn(),
		evidencePaths: unknownColumn(),
		traceNodeIds: unknownColumn(),
		createdAt: int(),
		updatedAt: int(),
	},
	key: ["id"],
	indexes: { by_run: ["run", "id"], by_node: ["node", "id"] },
});

export const GraphMetaTable = cyberPlugin.table("graph-meta", {
	version: 1,
	columns: { id: str(), nextAssetNum: int({ default: 1 }) },
	key: ["id"],
});

export const ALL_GRAPH_TABLES = [
	GraphRunsTable,
	GraphNodesTable,
	GraphEdgesTable,
	GraphAssetsTable,
	GraphRunAssetsTable,
	GraphAnchorsTable,
	GraphActivityTable,
	GraphTodosTable,
	GraphFindingsTable,
	GraphMetaTable,
] as const;
