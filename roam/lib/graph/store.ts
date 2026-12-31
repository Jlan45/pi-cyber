// Chord implementation of the ARTEX dual-graph store (GraphBackend + ExtraStoreApi).

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	eq,
	type FacetHost,
	type Implementation,
	inArray,
	type PiRoamPrincipal,
	query,
	type StoreSelf,
	type Tx,
} from "@earendil-works/pi-roam/v1";
import { type CyberScope, checkScope, isAllowedAlways } from "../core/scope-core.ts";
import type { CreateRunInput, ExtraStoreApi, GraphBackend } from "./backend.ts";
import { CYBER_GRAPH_STORE_METHODS, CyberGraphStore } from "./contracts.ts";
import type { AssetSeedInput } from "./rules.ts";
import {
	assetHost,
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
} from "./rules.ts";
import {
	GraphActivityTable,
	GraphAnchorsTable,
	GraphAssetsTable,
	GraphEdgesTable,
	GraphFindingsTable,
	GraphMetaTable,
	GraphNodesTable,
	GraphRunAssetsTable,
	GraphRunsTable,
	GraphTodosTable,
} from "./tables.ts";
import type {
	ActivityRow,
	AddIntentsResult,
	AssetRow,
	AssetType,
	CoverageSummary,
	EdgeRel,
	EdgeRow,
	FindingRow,
	GraphMode,
	IntentControl,
	IntentInput,
	IntentNote,
	IntentOutcome,
	IntentState,
	NodeDetailView,
	NodeKind,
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
	WroteCounts,
} from "./types.ts";

type StoreApi = GraphBackend & ExtraStoreApi;

type RunTableRow = {
	id: string;
	session: string;
	thing: string;
	goal: string;
	mode: string;
	status: string;
	paused: boolean;
	draining: boolean;
	stopMode: string;
	maxWorkers: number;
	maxTurns: number;
	intentTimeoutSeconds: number;
	maxRetries: number;
	heartbeatSeconds: number;
	workspaceDir: string;
	scope: unknown;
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
};

type NodeTableRow = {
	id: string;
	run: string;
	num: number;
	kind: string;
	state: string;
	summary: string;
	payload?: unknown;
	priority: number;
	owner: string;
	origin: string;
	assetIds: unknown;
	parentIds: unknown;
	dedupKey: string;
	blockedReason: string;
	outcome?: unknown;
	outcomeNote?: unknown;
	conversation: string;
	control: string;
	attempts: number;
	leaseUntil: number;
	steers: number;
	createdAt: number;
	updatedAt: number;
	completedAt: number;
};

type AssetTableRow = {
	id: string;
	num: number;
	type: string;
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
};

type ActivityTableRow = {
	id: string;
	run: string;
	seq: number;
	node: string;
	conversation: string;
	worker: string;
	kind: string;
	tool: string;
	toolUseId: string;
	isError: boolean;
	summary: string;
	detail: string;
	detailRef: string;
	metadata?: unknown;
	tokens: number;
	createdAt: number;
};

type TodoTableRow = {
	id: string;
	run: string;
	itemKey: string;
	position: number;
	title: string;
	status: string;
	dependsOn: unknown;
	factIds: unknown;
	updatedAt: number;
};

type FindingTableRow = {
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
	assetIds: unknown;
	evidencePaths: unknown;
	traceNodeIds: unknown;
	createdAt: number;
	updatedAt: number;
};

type EdgeTableRow = {
	id: string;
	run: string;
	src: string;
	rel: string;
	dst: string;
	createdAt: number;
};

function clone<T>(value: T): T {
	if (value === undefined) return value;
	return JSON.parse(JSON.stringify(value)) as T;
}

function strArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) if (typeof item === "string") out.push(item);
	return out;
}

function toRun(r: RunTableRow): RunRow {
	return {
		id: r.id,
		session: r.session,
		thing: r.thing,
		goal: r.goal,
		mode: r.mode as GraphMode,
		status: r.status as RunStatus,
		paused: r.paused,
		draining: r.draining,
		stopMode: r.stopMode as StopMode,
		maxWorkers: r.maxWorkers,
		maxTurns: r.maxTurns,
		intentTimeoutSeconds: r.intentTimeoutSeconds,
		maxRetries: r.maxRetries,
		heartbeatSeconds: r.heartbeatSeconds,
		workspaceDir: r.workspaceDir,
		scope: clone(r.scope) as CyberScope,
		model: clone(r.model ?? null),
		originFactId: r.originFactId,
		plannerConversation: r.plannerConversation,
		roundNo: r.roundNo,
		nodeSeq: r.nodeSeq,
		activitySeq: r.activitySeq,
		idlePlannerRounds: r.idlePlannerRounds,
		note: r.note,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		completedAt: r.completedAt,
	};
}

function runPut(r: RunRow) {
	return { ...r, model: r.model ?? null };
}

function toNode(r: NodeTableRow): NodeRow {
	return {
		id: r.id,
		run: r.run,
		num: r.num,
		kind: r.kind as NodeKind,
		state: r.state,
		summary: r.summary,
		payload: clone(r.payload ?? null),
		priority: r.priority,
		owner: r.owner,
		origin: r.origin,
		assetIds: strArray(r.assetIds),
		parentIds: strArray(r.parentIds),
		dedupKey: r.dedupKey,
		blockedReason: r.blockedReason,
		outcome: clone((r.outcome ?? null) as IntentOutcome | null),
		outcomeNote: clone((r.outcomeNote ?? null) as IntentNote | null),
		conversation: r.conversation,
		control: (r.control || "") as IntentControl,
		attempts: r.attempts,
		leaseUntil: r.leaseUntil,
		steers: r.steers,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		completedAt: r.completedAt,
	};
}

function nodePut(n: NodeRow) {
	return {
		...n,
		payload: n.payload ?? {},
		outcome: n.outcome ?? null,
		outcomeNote: n.outcomeNote ?? null,
	};
}

function toAsset(r: AssetTableRow): AssetRow {
	return {
		id: r.id,
		num: r.num,
		type: r.type as AssetType,
		label: r.label,
		domain: r.domain,
		ip: r.ip,
		url: r.url,
		port: r.port,
		method: r.method,
		parentId: r.parentId,
		data: clone(r.data ?? null),
		firstRun: r.firstRun,
		lastRun: r.lastRun,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
	};
}

function assetPut(a: AssetRow) {
	return { ...a, data: a.data ?? null };
}

function toEdge(r: EdgeTableRow): EdgeRow {
	return { id: r.id, run: r.run, src: r.src, rel: r.rel as EdgeRel, dst: r.dst, createdAt: r.createdAt };
}

function toActivity(r: ActivityTableRow): ActivityRow {
	return {
		id: r.id,
		run: r.run,
		seq: r.seq,
		node: r.node,
		conversation: r.conversation,
		worker: r.worker,
		kind: r.kind,
		tool: r.tool,
		toolUseId: r.toolUseId,
		isError: r.isError,
		summary: r.summary,
		detail: r.detail,
		detailRef: r.detailRef,
		metadata: clone(r.metadata ?? null),
		tokens: r.tokens,
		createdAt: r.createdAt,
	};
}

function toTodo(r: TodoTableRow): TodoRow {
	return {
		id: r.id,
		run: r.run,
		itemKey: r.itemKey,
		position: r.position,
		title: r.title,
		status: r.status as TodoStatus,
		dependsOn: strArray(r.dependsOn),
		factIds: strArray(r.factIds),
		updatedAt: r.updatedAt,
	};
}

function toFinding(r: FindingTableRow): FindingRow {
	return {
		id: r.id,
		run: r.run,
		node: r.node,
		name: r.name,
		severity: r.severity,
		vulnclass: r.vulnclass,
		summary: r.summary,
		evidence: r.evidence,
		report: r.report,
		worker: r.worker,
		status: r.status,
		assetIds: strArray(r.assetIds),
		evidencePaths: strArray(r.evidencePaths),
		traceNodeIds: strArray(r.traceNodeIds),
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
	};
}

function newId(prefix: string): string {
	return `${prefix}${crypto.randomUUID()}`;
}

/**
 * The most activity detail stored inline in a row (bytes). Longer text is written whole to the file `detailRef`
 * names, the same trace-spill mechanism the tool hooks use (evidence/traces/<run>/<node>/); the GUI shows at most a
 * few thousand characters inline anyway. This keeps a run's activity table from growing by up to 120KB per step.
 */
export const ACTIVITY_DETAIL_INLINE_MAX = 16_384;
/** Without a file to point at (no workspace, spill failed), this much is kept inline rather than losing the text. */
const ACTIVITY_DETAIL_FALLBACK_MAX = 60_000;

/** The longest prefix of `text` whose UTF-8 encoding fits in `maxBytes` (never splits a code point). */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let lo = 0;
	let hi = Math.min(text.length, maxBytes);
	// Invariant: byteLength(text.slice(0, lo)) <= maxBytes < byteLength(text.slice(0, hi)).
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return text.slice(0, lo);
}

async function collect<T>(rows: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const row of rows) out.push(row);
	return out;
}

function mergeData(oldData: unknown, newData: unknown): unknown {
	if (newData === undefined) return oldData ?? null;
	if (
		oldData &&
		newData &&
		typeof oldData === "object" &&
		typeof newData === "object" &&
		!Array.isArray(oldData) &&
		!Array.isArray(newData)
	) {
		return { ...(oldData as Record<string, unknown>), ...(newData as Record<string, unknown>) };
	}
	return newData ?? null;
}

interface AppendActivityArgs {
	runId: string;
	node?: string;
	conversation?: string;
	worker?: string;
	kind: string;
	tool?: string;
	toolUseId?: string;
	isError?: boolean;
	summary: string;
	detail?: string;
	detailRef?: string;
	metadata?: unknown;
	tokens?: number;
	createdAt?: number;
}

function createStoreImpl(self: StoreSelf<PiRoamPrincipal>): StoreApi {
	const runs = self.table(GraphRunsTable);
	const nodes = self.table(GraphNodesTable);
	const edges = self.table(GraphEdgesTable);
	const assets = self.table(GraphAssetsTable);
	const runAssets = self.table(GraphRunAssetsTable);
	const anchors = self.table(GraphAnchorsTable);
	const activity = self.table(GraphActivityTable);
	const todos = self.table(GraphTodosTable);
	const findings = self.table(GraphFindingsTable);
	const meta = self.table(GraphMetaTable);

	// --- Transaction-local helpers (never open nested self.tx) ---

	const getRunTx = async (tx: Tx, runId: string): Promise<RunRow | null> => {
		const row = await tx.get(runs, { id: runId });
		return row ? toRun(row) : null;
	};

	const getNodeTx = async (tx: Tx, nodeId: string): Promise<NodeRow | null> => {
		const row = await tx.get(nodes, { id: nodeId });
		return row ? toNode(row) : null;
	};

	const listNodesTx = async (tx: Tx, runId: string): Promise<NodeRow[]> => {
		const rows = await collect(
			tx.rows(
				nodes,
				query(GraphNodesTable).where((r) => eq(r.run, runId)),
			),
		);
		return rows.map(toNode);
	};

	const listEdgesTx = async (tx: Tx, runId: string): Promise<EdgeRow[]> => {
		const rows = await collect(
			tx.rows(
				edges,
				query(GraphEdgesTable).where((r) => eq(r.run, runId)),
			),
		);
		return rows.map(toEdge);
	};

	const listActivityTx = async (tx: Tx, runId: string): Promise<ActivityRow[]> => {
		const rows = await collect(
			tx.rows(
				activity,
				query(GraphActivityTable).where((r) => eq(r.run, runId)),
			),
		);
		return rows.map(toActivity);
	};

	const listFindingsTx = async (tx: Tx, runId: string): Promise<FindingRow[]> => {
		const rows = await collect(
			tx.rows(
				findings,
				query(GraphFindingsTable).where((r) => eq(r.run, runId)),
			),
		);
		return rows.map(toFinding);
	};

	const listTodosTx = async (tx: Tx, runId: string): Promise<TodoRow[]> => {
		const rows = await collect(
			tx.rows(
				todos,
				query(GraphTodosTable).where((r) => eq(r.run, runId)),
			),
		);
		return rows.map(toTodo);
	};

	const listAllAssetsTx = async (tx: Tx): Promise<AssetRow[]> => {
		const rows = await collect(tx.rows(assets, query(GraphAssetsTable)));
		return rows.map(toAsset);
	};

	const listNodeActivityTx = async (tx: Tx, runId: string, nodeId: string): Promise<ActivityRow[]> => {
		// The activity table's by_node index reads only this node's rows (node ids are unique across runs); the
		// run filter is a formality. Ids are `<run>:a<seq>`, so the index order is not numeric: sort by seq here.
		const rows = await collect(
			tx.rows(
				activity,
				query(GraphActivityTable)
					.where((r) => eq(r.node, nodeId))
					.orderBy((r) => r.seq, "asc"),
			),
		);
		return rows.filter((r) => r.run === runId).map(toActivity);
	};

	const appendActivityTx = async (tx: Tx, input: AppendActivityArgs): Promise<{ id: string; seq: number }> => {
		const rRun = await tx.get(runs, { id: input.runId });
		const seq = (rRun?.activitySeq ?? 0) + 1;
		if (rRun) tx.update(runs, { id: input.runId }, { activitySeq: seq });
		const id = `${input.runId}:a${seq}`;

		let detail = input.detail ?? "";
		let detailRef = input.detailRef ?? "";
		if (detail && Buffer.byteLength(detail, "utf8") > ACTIVITY_DETAIL_INLINE_MAX) {
			if (!detailRef && rRun?.workspaceDir) {
				// Same location the tool hooks spill to, so a run's traces sit together.
				const filePath = join(
					rRun.workspaceDir,
					"evidence",
					"traces",
					input.runId,
					input.node || "planner",
					`activity-${seq}-${Math.random().toString(36).slice(2, 7)}.log`,
				);
				try {
					await mkdir(dirname(filePath), { recursive: true });
					await writeFile(filePath, detail, "utf8");
					detailRef = filePath;
				} catch {
					// Spill is best-effort: keep more inline rather than lose the text.
				}
			}
			detail = truncateUtf8(detail, detailRef ? ACTIVITY_DETAIL_INLINE_MAX : ACTIVITY_DETAIL_FALLBACK_MAX);
		}

		tx.put(activity, {
			id,
			run: input.runId,
			seq,
			node: input.node ?? "",
			conversation: input.conversation ?? "",
			worker: input.worker ?? "",
			kind: input.kind,
			tool: input.tool ?? "",
			toolUseId: input.toolUseId ?? "",
			isError: input.isError ?? false,
			summary: (input.summary ?? "").slice(0, 2000),
			detail,
			detailRef,
			metadata: input.metadata ?? null,
			tokens: input.tokens ?? 0,
			createdAt: input.createdAt ?? Date.now(),
		});
		return { id, seq };
	};

	const stateActivityTx = (
		tx: Tx,
		runId: string,
		node: NodeRow,
		summary: string,
		detail = "",
		worker?: string,
	): Promise<{ id: string; seq: number }> =>
		appendActivityTx(tx, {
			runId,
			node: node.id,
			conversation: node.conversation,
			worker: worker ?? node.owner ?? "",
			kind: "state",
			summary,
			detail,
		});

	const seqRangeTx = async (
		tx: Tx,
		runId: string,
		nodeId: string,
	): Promise<{ startSeq?: number; endSeq?: number; stepIds: number[] }> => {
		const rows = await listNodeActivityTx(tx, runId, nodeId);
		const stepIds = rows.slice(0, 100).map((r) => r.seq);
		if (rows.length === 0) return { stepIds: [] };
		return { startSeq: rows[0]!.seq, endSeq: rows[rows.length - 1]!.seq, stepIds };
	};

	/** The node query shared by listNodes / listNodesByState / countNodesByState: the run, then the optional filters. */
	const nodeQuery = (input: { runId: string; kind?: string; states?: string[] }) => {
		const kind = input.kind;
		const states = input.states;
		let q = query(GraphNodesTable).where((r) => eq(r.run, input.runId));
		if (kind) q = q.where((r) => eq(r.kind, kind));
		if (states && states.length > 0) q = q.where((r) => inArray(r.state, states));
		return q;
	};

	const listNodesFilteredTx = async (
		tx: Tx,
		input: { runId: string; kind?: string; states?: string[]; limit?: number },
	): Promise<NodeRow[]> => {
		const q = nodeQuery(input);
		if (input.limit === undefined) {
			return (await collect(tx.rows(nodes, q))).map(toNode).sort((a, b) => a.num - b.num);
		}
		if (input.limit <= 0) return [];
		// Filters apply in the index before the limit; the newest (highest num) are read and presented oldest-first.
		const page = await tx.page(
			nodes,
			q.orderBy((r) => r.num, "desc"),
			input.limit,
		);
		return page.items.map(toNode).reverse();
	};

	const countNodesByStateTx = async (tx: Tx, runId: string, kind?: string): Promise<Record<string, number>> => {
		const counts: Record<string, number> = {};
		for await (const row of tx.rows(nodes, nodeQuery({ runId, kind }))) {
			counts[row.state] = (counts[row.state] ?? 0) + 1;
		}
		return counts;
	};

	const wroteTx = async (tx: Tx, runId: string, nodeId: string): Promise<WroteCounts> => {
		const runEdges = (await listEdgesTx(tx, runId)).filter((e) => e.src === nodeId && e.rel === "yields");
		const dstIds = [...new Set(runEdges.map((e) => e.dst))];
		let facts = 0;
		let findingsCount = 0;
		for (const id of dstIds) {
			const n = await tx.get(nodes, { id });
			if (!n || n.run !== runId || n.state === "dismissed") continue;
			if (n.kind === "fact") facts++;
			else if (n.kind === "finding") findingsCount++;
		}
		const raRows = await collect(
			tx.rows(
				runAssets,
				query(GraphRunAssetsTable).where((r) => eq(r.run, runId)),
			),
		);
		const assetCount = raRows.filter((r) => r.run === runId && r.nodeId === nodeId).length;
		return { facts, findings: findingsCount, assets: assetCount };
	};

	const findIntentByConversationTx = async (
		tx: Tx,
		runId: string,
		conversation: string | undefined,
	): Promise<NodeRow | null> => {
		if (!conversation) return null;
		const matches = (await listNodesTx(tx, runId)).filter(
			(n) => n.kind === "intent" && n.conversation === conversation,
		);
		matches.sort((a, b) => b.num - a.num || b.updatedAt - a.updatedAt);
		return matches[0] ?? null;
	};

	const resolveSourceNodeIdTx = async (
		tx: Tx,
		runId: string,
		fromNodeId: string | undefined,
		callerConversation: string | undefined,
	): Promise<string> => {
		if (fromNodeId?.trim()) return fromNodeId.trim();
		const byConv = await findIntentByConversationTx(tx, runId, callerConversation);
		return byConv ? byConv.id : "";
	};

	const buildAssetMatcher = (allAssets: AssetRow[]) => {
		const byId = new Map<string, AssetRow>();
		const byNum = new Map<number, AssetRow>();
		const byDomain = new Map<string, AssetRow>();
		const byUrl = new Map<string, AssetRow>();
		for (const a of allAssets) {
			byId.set(a.id, a);
			if (a.num > 0) byNum.set(a.num, a);
			if (a.domain) byDomain.set(a.domain.toLowerCase(), a);
			if (a.url) byUrl.set(a.url, a);
		}
		const matchOne = (ref: string | number): AssetRow | null => {
			const s = String(ref).trim();
			if (!s) return null;
			const exact = byId.get(s);
			if (exact) return exact;
			if (typeof ref === "number" || /^#?\d+$/.test(s)) {
				const n = Number(s.replace(/^#/, ""));
				const byN = byNum.get(n);
				if (byN) return byN;
			}
			const lower = s.toLowerCase();
			const dom = byDomain.get(lower);
			if (dom) return dom;
			const u = byUrl.get(s);
			if (u) return u;
			for (const a of allAssets) {
				if (a.domain && a.domain.toLowerCase() === lower) return a;
				if (a.url && a.url.toLowerCase() === lower) return a;
			}
			return null;
		};
		const resolveMany = (refs: ReadonlyArray<string | number>) => {
			const found = new Map<string, AssetRow>();
			const missing: string[] = [];
			for (const ref of refs) {
				let matched: AssetRow | null = null;
				try {
					matched = matchOne(ref);
				} catch {
					matched = null;
				}
				if (matched) found.set(matched.id, matched);
				else missing.push(String(ref));
			}
			const list = [...found.values()];
			return { ids: list.map((a) => a.id), assets: list, missing };
		};
		return { matchOne, resolveMany };
	};

	const upsertRunAssetTx = async (
		tx: Tx,
		runId: string,
		assetId: string,
		source: string,
		nodeId: string,
		now: number,
	): Promise<void> => {
		const id = `${runId}|${assetId}`;
		const existing = await tx.get(runAssets, { id });
		tx.put(runAssets, {
			id,
			run: runId,
			asset: assetId,
			source: existing ? existing.source : source,
			nodeId: existing?.nodeId ? existing.nodeId : nodeId,
			createdAt: existing ? existing.createdAt : now,
		});
	};

	const putAnchorTx = (tx: Tx, runId: string, nodeId: string, assetId: string, now: number): void => {
		tx.put(anchors, {
			id: `${nodeId}|${assetId}`,
			run: runId,
			node: nodeId,
			asset: assetId,
			createdAt: now,
		});
	};

	const putEdgeTx = (tx: Tx, runId: string, src: string, rel: EdgeRel, dst: string, now: number): void => {
		tx.put(edges, { id: edgeId(src, rel, dst), run: runId, src, rel, dst, createdAt: now });
	};

	const resolveAssetRefsTx = async (tx: Tx, refs: Array<string | number>) =>
		buildAssetMatcher(await listAllAssetsTx(tx)).resolveMany(refs);

	const addIntentsTx = async (
		tx: Tx,
		input: { runId: string; origin?: string; sourceNodeId?: string; items: IntentInput[] },
		extraNodes: readonly NodeRow[] = [],
	): Promise<AddIntentsResult> => {
		const run = await getRunTx(tx, input.runId);
		if (!run) {
			return {
				ids: input.items.map(() => ""),
				created: 0,
				duplicates: [],
				errors: input.items.map((_, index) => ({ index, message: `run 不存在: ${input.runId}` })),
			};
		}
		const committedNodes = await listNodesTx(tx, input.runId);
		const existingNodes = [
			...committedNodes,
			...extraNodes.filter((e) => !committedNodes.some((c) => c.id === e.id)),
		];
		const nodesMap = new Map<string, NodeRow>(existingNodes.map((n) => [n.id, n]));
		const activeDedup = new Map<string, string>();
		for (const n of existingNodes) {
			if (n.kind !== "intent") continue;
			if (n.state !== "open" && n.state !== "running" && n.state !== "paused") continue;
			if (n.dedupKey && !activeDedup.has(n.dedupKey)) activeDedup.set(n.dedupKey, n.id);
		}
		const matcher = buildAssetMatcher(await listAllAssetsTx(tx));
		const ids: string[] = [];
		const duplicates: string[] = [];
		const errors: Array<{ index: number; message: string }> = [];
		let created = 0;
		let nodeSeq = run.nodeSeq;

		for (let i = 0; i < input.items.length; i++) {
			const item = input.items[i]!;
			const summary = (item.summary ?? "").trim();
			if (!summary) {
				ids.push("");
				errors.push({ index: i, message: "summary 不能为空" });
				continue;
			}

			let parentIds: string[] = [];
			if (item.parentIds && item.parentIds.length > 0) {
				const v = validateIntentParents(nodesMap, item.parentIds);
				if (!v.ok) {
					ids.push("");
					errors.push({ index: i, message: v.error });
					continue;
				}
				parentIds = v.resolved;
			}
			if (parentIds.length === 0) {
				const src = input.sourceNodeId ? nodesMap.get(input.sourceNodeId) : undefined;
				if (
					src &&
					src.run === input.runId &&
					(src.kind === "fact" || src.kind === "finding") &&
					src.state !== "dismissed" &&
					src.state !== "deleted"
				) {
					parentIds = [src.id];
				} else if (run.originFactId && nodesMap.has(run.originFactId)) {
					parentIds = [run.originFactId];
				}
			}

			const resolvedAssets = matcher.resolveMany(item.assetIds ?? []).assets;
			const assetIds = [...new Set(resolvedAssets.map((a) => a.id))];
			const badHosts = outOfScopeAnchorHosts(run.scope, resolvedAssets);
			if (badHosts.length > 0) {
				ids.push("");
				errors.push({ index: i, message: `锚点资产不在授权 scope 内: ${badHosts.join(", ")}` });
				continue;
			}

			const dedupKey = intentDedupKey(summary, assetIds);
			if (!item.allowRepeat) {
				const dupId = activeDedup.get(dedupKey);
				if (dupId) {
					ids.push(dupId);
					duplicates.push(dupId);
					continue;
				}
			}

			const now = Date.now();
			const priorityRaw = item.priority ?? 5;
			const priority = Number.isFinite(priorityRaw) ? Math.max(0, Math.min(10, Math.round(priorityRaw))) : 5;
			nodeSeq++;
			const node: NodeRow = {
				id: newId("n_"),
				run: input.runId,
				num: nodeSeq,
				kind: "intent",
				state: "open",
				summary,
				payload: {},
				priority,
				owner: "",
				origin: input.origin ?? "planner",
				assetIds,
				parentIds,
				dedupKey,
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
			};
			tx.put(nodes, nodePut(node));
			nodesMap.set(node.id, node);
			if (!activeDedup.has(dedupKey)) activeDedup.set(dedupKey, node.id);
			ids.push(node.id);
			created++;

			for (const pId of parentIds) putEdgeTx(tx, input.runId, pId, "derived_from", node.id, now);
			for (const aId of assetIds) {
				putAnchorTx(tx, input.runId, node.id, aId, now);
				await upsertRunAssetTx(tx, input.runId, aId, input.origin ?? "planner", node.id, now);
			}
		}
		tx.update(runs, { id: input.runId }, { nodeSeq, updatedAt: Date.now() });
		return { ids, created, duplicates, errors };
	};

	const coverageTx = async (
		tx: Tx,
		runId: string,
		/** The run's nodes when the caller already loaded them; loaded here otherwise. */
		runNodesIn?: readonly NodeRow[],
	): Promise<{
		coverage: CoverageSummary;
		untested: AssetRow[];
		assets: Array<{ asset: AssetRow; tested: boolean; factCount: number; intentCount: number }>;
	}> => {
		const run = await getRunTx(tx, runId);
		if (!run) {
			return { coverage: computeCoverage([], new Set()), untested: [], assets: [] };
		}
		const allAssets = await listAllAssetsTx(tx);
		const raRows = (await collect(tx.rows(runAssets, query(GraphRunAssetsTable)))).filter((r) => r.run === runId);
		const runAssetIds = new Set(raRows.map((r) => r.asset));
		const runAssetsList = allAssets.filter((a) => runAssetIds.has(a.id));

		const denomMap = new Map<string, AssetRow>();
		if (run.scope?.in_scope?.length) {
			for (const a of allAssets) {
				const host = assetHost(a);
				if (!host) continue;
				if (isAllowedAlways(run.scope, host) || checkScope(run.scope, host).ok) denomMap.set(a.id, a);
			}
			for (const a of runAssetsList) denomMap.set(a.id, a);
		} else {
			for (const a of runAssetsList) denomMap.set(a.id, a);
		}
		const denominator = [...denomMap.values()].sort((a, b) => a.num - b.num);

		const runNodes = runNodesIn ?? (await listNodesTx(tx, runId));
		const nodeMap = new Map(runNodes.map((n) => [n.id, n]));
		const anchorRows = (await collect(tx.rows(anchors, query(GraphAnchorsTable)))).filter((a) => a.run === runId);
		const testedSet = new Set<string>();
		const factCounts = new Map<string, number>();
		const intentCounts = new Map<string, number>();
		for (const an of anchorRows) {
			const n = nodeMap.get(an.node);
			if (!n) continue;
			if (n.kind === "fact" && n.state === "confirmed") {
				testedSet.add(an.asset);
				factCounts.set(an.asset, (factCounts.get(an.asset) ?? 0) + 1);
			}
			if (n.kind === "intent" && n.state !== "deleted") {
				intentCounts.set(an.asset, (intentCounts.get(an.asset) ?? 0) + 1);
			}
		}
		const coverage = computeCoverage(denominator, testedSet);
		const untested = denominator.filter((a) => !testedSet.has(a.id));
		return {
			coverage,
			untested,
			assets: denominator.map((asset) => ({
				asset,
				tested: testedSet.has(asset.id),
				factCount: factCounts.get(asset.id) ?? 0,
				intentCount: intentCounts.get(asset.id) ?? 0,
			})),
		};
	};

	// --- Public store methods ---

	const storeImpl = {
		createRun: async (input: CreateRunInput, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const now = Date.now();
				const originFactId = newId("n_");
				const goalTexts = input.goals && input.goals.length > 0 ? input.goals : [input.goal];
				const goalIds: string[] = [];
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
					scope: clone({ ...input.scope, enforcement: input.scope.enforcement ?? "off" }),
					model: input.model ?? null,
					originFactId,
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
				tx.put(runs, runPut(run));

				let nodeSeq = 0;
				const makeBaseNode = (kind: NodeKind, state: string, summary: string): NodeRow => {
					nodeSeq++;
					return {
						id: newId("n_"),
						run: input.id,
						num: nodeSeq,
						kind,
						state,
						summary,
						payload: {},
						priority: 5,
						owner: "",
						origin: kind === "fact" ? "origin" : "planner",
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
					};
				};

				const originNode = { ...makeBaseNode("fact", "origin", input.goal), id: originFactId };
				tx.put(nodes, nodePut(originNode));
				for (const text of goalTexts) {
					const gNode = makeBaseNode("goal", "open", text);
					goalIds.push(gNode.id);
					tx.put(nodes, nodePut(gNode));
				}
				tx.update(runs, { id: input.id }, { nodeSeq });

				let seedIntentIds: string[] = [];
				if (input.seedIntents && input.seedIntents.length > 0) {
					const seedRes = await addIntentsTx(
						tx,
						{
							runId: input.id,
							origin: "seed",
							items: input.seedIntents,
						},
						[originNode],
					);
					seedIntentIds = seedRes.ids.filter((id) => id !== "");
				}
				return { runId: input.id, originFactId, goalIds, seedIntentIds };
			}, ctx ?? BACKGROUND_CONTEXT),

		getRun: async (input: { runId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => getRunTx(tx, input.runId), ctx ?? BACKGROUND_CONTEXT),

		updateRun: async (
			input: {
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
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const current = await getRunTx(tx, input.runId);
				if (!current) return null;
				const p = input.patch;
				tx.update(
					runs,
					{ id: input.runId },
					{
						...(p.status !== undefined ? { status: p.status } : {}),
						...(p.paused !== undefined ? { paused: p.paused } : {}),
						...(p.draining !== undefined ? { draining: p.draining } : {}),
						...(p.note !== undefined ? { note: p.note } : {}),
						...(p.plannerConversation !== undefined ? { plannerConversation: p.plannerConversation } : {}),
						...(p.idlePlannerRounds !== undefined ? { idlePlannerRounds: p.idlePlannerRounds } : {}),
						...(p.roundNo !== undefined ? { roundNo: p.roundNo } : {}),
						...(p.completedAt !== undefined ? { completedAt: p.completedAt } : {}),
						...(p.maxWorkers !== undefined ? { maxWorkers: p.maxWorkers } : {}),
						...(p.heartbeatSeconds !== undefined ? { heartbeatSeconds: p.heartbeatSeconds } : {}),
						...(p.maxTurns !== undefined ? { maxTurns: p.maxTurns } : {}),
						...(p.intentTimeoutSeconds !== undefined ? { intentTimeoutSeconds: p.intentTimeoutSeconds } : {}),
						...(p.maxRetries !== undefined ? { maxRetries: p.maxRetries } : {}),
						...(p.stopMode !== undefined ? { stopMode: p.stopMode } : {}),
						updatedAt: Date.now(),
					},
				);
				return getRunTx(tx, input.runId);
			}, ctx ?? BACKGROUND_CONTEXT),

		listRuns: async (input: { session?: string; limit?: number }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const all = (await collect(tx.rows(runs, query(GraphRunsTable)))).map(toRun);
				const session = input.session?.trim();
				const filtered = session ? all.filter((r) => r.session === session) : all;
				filtered.sort((a, b) => b.updatedAt - a.updatedAt);
				return filtered.slice(0, input.limit ?? 50);
			}, ctx ?? BACKGROUND_CONTEXT),

		listActiveRuns: async (_input?: unknown, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const all = (await collect(tx.rows(runs, query(GraphRunsTable)))).map(toRun);
				return all.filter((r) => r.status === "running").sort((a, b) => b.updatedAt - a.updatedAt);
			}, ctx ?? BACKGROUND_CONTEXT),

		addIntents: async (
			input: { runId: string; origin?: string; sourceNodeId?: string; items: IntentInput[] },
			ctx?: Ctx<PiRoamPrincipal>,
		) => self.tx((tx) => addIntentsTx(tx, input), ctx ?? BACKGROUND_CONTEXT),

		claimNext: async (
			input: { runId: string; owner: string; leaseMs: number; maxAttempts?: number },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const run = await getRunTx(tx, input.runId);
				if (!run || run.status !== "running" || run.paused || run.draining) return null;
				const open = (await listNodesTx(tx, input.runId)).filter((n) => n.kind === "intent" && n.state === "open");
				const frontier = sortFrontier(open);
				const maxAttempts = input.maxAttempts ?? 100;
				const now = Date.now();
				// An open intent out of attempts would never be claimed again, and the run could neither converge (open
				// stays above zero) nor drain: it is blocked here, as an expired lease past the limit is.
				const spent = frontier.filter((n) => n.attempts >= maxAttempts);
				for (const node of spent) {
					const reason = "重试次数用尽";
					const wrote = await wroteTx(tx, input.runId, node.id);
					const seqRange = await seqRangeTx(tx, input.runId, node.id);
					const outcome = deriveIntentOutcome({
						state: "blocked",
						reason,
						wrote,
						stepIds: seqRange.stepIds,
						traceStartSeq: seqRange.startSeq,
						traceEndSeq: seqRange.endSeq,
						now,
					});
					tx.update(
						nodes,
						{ id: node.id },
						{
							state: "blocked",
							control: "",
							leaseUntil: 0,
							blockedReason: reason,
							completedAt: now,
							updatedAt: now,
							outcome,
						},
					);
					await stateActivityTx(tx, input.runId, node, `意图 #${node.num} 重试用尽 -> blocked`, reason, "engine");
				}
				const target = frontier.find((n) => n.attempts < maxAttempts);
				if (!target) return null;
				tx.update(
					nodes,
					{ id: target.id },
					{
						state: "running",
						owner: input.owner,
						leaseUntil: now + input.leaseMs,
						attempts: target.attempts + 1,
						control: "",
						updatedAt: now,
					},
				);
				await stateActivityTx(
					tx,
					input.runId,
					{ ...target, owner: input.owner },
					`认领意图 #${target.num}: ${target.summary.slice(0, 120)}`,
				);
				return getNodeTx(tx, target.id);
			}, ctx ?? BACKGROUND_CONTEXT),

		touchLease: async (
			input: { runId: string; nodeId: string; leaseUntil: number; owner?: string },
			ctx?: Ctx<PiRoamPrincipal>,
		) => {
			await self.tx(async (tx) => {
				const node = await getNodeTx(tx, input.nodeId);
				if (!node || node.run !== input.runId || node.state !== "running") return;
				if (input.owner && node.owner !== input.owner) return;
				tx.update(nodes, { id: node.id }, { leaseUntil: input.leaseUntil, updatedAt: Date.now() });
			}, ctx ?? BACKGROUND_CONTEXT);
		},

		settleIntent: async (
			input: {
				runId: string;
				nodeId: string;
				owner: string;
				expectedAttempts?: number;
				outcomeState: "done" | "exhausted" | "blocked" | "stopped" | "open";
				lastText?: string;
				reason?: string;
				traceStartSeq?: number;
				traceEndSeq?: number;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const nodeRow = await tx.get(nodes, { id: input.nodeId });
				if (!nodeRow || nodeRow.run !== input.runId) return { changed: false, node: null };
				const node = toNode(nodeRow);
				if (node.state !== "running") return { changed: false, node: clone(node) };
				if (input.expectedAttempts !== undefined && node.attempts !== input.expectedAttempts) {
					return { changed: false, node: clone(node) };
				}
				if (input.expectedAttempts !== undefined && input.owner && node.owner !== input.owner) {
					return { changed: false, node: clone(node) };
				}
				const run = await getRunTx(tx, input.runId);

				let target: IntentState = input.outcomeState;
				if (node.control === "cancel") target = "stopped";
				else if (node.control === "pause") target = "paused";
				else if ((run?.paused || run?.status === "paused") && input.outcomeState !== "stopped") target = "open";
				else if (run?.status === "stopped" || run?.status === "done") target = "stopped";

				const now = Date.now();
				const seqRange = await seqRangeTx(tx, input.runId, node.id);
				if (target === "open") {
					tx.update(
						nodes,
						{ id: node.id },
						{
							state: "open",
							outcome: null,
							completedAt: 0,
							owner: "",
							control: "",
							leaseUntil: 0,
							blockedReason: "",
							updatedAt: now,
						},
					);
					await stateActivityTx(
						tx,
						input.runId,
						node,
						`意图 #${node.num} 结算 -> ${target}`,
						"暂停或继续执行要求，意图退回 open 队列并保留对话",
						input.owner || node.owner,
					);
				} else {
					const wrote = await wroteTx(tx, input.runId, node.id);
					const outcome = deriveIntentOutcome({
						state: target,
						lastText: input.lastText,
						note: node.outcomeNote,
						wrote,
						reason: input.reason,
						traceStartSeq: input.traceStartSeq ?? seqRange.startSeq,
						traceEndSeq: input.traceEndSeq ?? seqRange.endSeq,
						stepIds: node.outcomeNote?.stepIds?.length ? node.outcomeNote.stepIds : seqRange.stepIds,
						now,
					});
					tx.update(
						nodes,
						{ id: node.id },
						{
							state: target,
							outcome,
							completedAt: now,
							owner: input.owner || node.owner,
							control: target === "paused" ? "pause" : "",
							leaseUntil: 0,
							updatedAt: now,
							blockedReason: target === "blocked" ? (input.reason ?? "blocked") : "",
						},
					);
					await stateActivityTx(
						tx,
						input.runId,
						node,
						`意图 #${node.num} 结算 -> ${target}`,
						outcome.summary,
						input.owner || node.owner,
					);
				}
				const updated = await getNodeTx(tx, node.id);
				return { changed: true, node: updated };
			}, ctx ?? BACKGROUND_CONTEXT),

		recoverExpiredLeases: async (
			input: { runId: string; now: number; maxAttempts: number; excludeIds?: string[] },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const wallNow = Date.now();
				const excluded = new Set(input.excludeIds ?? []);
				const run = await getRunTx(tx, input.runId);
				if (!run) return { recovered: [], blocked: [] };
				const expired = (await listNodesTx(tx, input.runId)).filter(
					(n) =>
						n.kind === "intent" &&
						n.state === "running" &&
						n.leaseUntil > 0 &&
						n.leaseUntil <= input.now &&
						!excluded.has(n.id),
				);
				const recovered: string[] = [];
				const blocked: string[] = [];
				for (const node of expired) {
					if (node.attempts >= input.maxAttempts) {
						const reason = "租约多次过期回收，超过最大重试次数";
						const wrote = await wroteTx(tx, input.runId, node.id);
						const seqRange = await seqRangeTx(tx, input.runId, node.id);
						const outcome = deriveIntentOutcome({
							state: "blocked",
							reason,
							wrote,
							stepIds: seqRange.stepIds,
							traceStartSeq: seqRange.startSeq,
							traceEndSeq: seqRange.endSeq,
							now: wallNow,
						});
						tx.update(
							nodes,
							{ id: node.id },
							{
								state: "blocked",
								control: "",
								leaseUntil: 0,
								blockedReason: reason,
								completedAt: wallNow,
								updatedAt: wallNow,
								outcome,
							},
						);
						await stateActivityTx(
							tx,
							input.runId,
							node,
							`意图 #${node.num} 租约过期超限 -> blocked`,
							reason,
							"engine",
						);
						blocked.push(node.id);
					} else {
						tx.update(
							nodes,
							{ id: node.id },
							{
								state: "open",
								owner: "",
								leaseUntil: 0,
								control: "",
								updatedAt: wallNow,
							},
						);
						await stateActivityTx(
							tx,
							input.runId,
							node,
							`意图 #${node.num} 租约过期退回队列`,
							"保留原会话以便恢复续跑",
							"engine",
						);
						recovered.push(node.id);
					}
				}
				return { recovered, blocked };
			}, ctx ?? BACKGROUND_CONTEXT),

		intentControl: async (
			input: {
				runId: string;
				nodeId: string;
				action: "pause" | "resume" | "stop" | "retry" | "steer";
				message?: string;
				freshConversation?: boolean;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const nodeRow = await tx.get(nodes, { id: input.nodeId });
				const notFound = {
					ok: false,
					state: "",
					needAbort: false,
					conversation: "",
					message: "意图不存在",
				};
				if (!nodeRow || nodeRow.run !== input.runId) return notFound;
				const node = toNode(nodeRow);
				const now = Date.now();
				const reply = (
					ok: boolean,
					state: string,
					needAbort: boolean,
					message = "ok",
					conversation = node.conversation,
				) => ({
					ok,
					state,
					needAbort,
					conversation,
					message,
				});

				if (input.action === "pause") {
					if (node.state === "open") {
						tx.update(
							nodes,
							{ id: node.id },
							{ state: "paused", owner: "", leaseUntil: 0, control: "", updatedAt: now },
						);
						await stateActivityTx(tx, input.runId, node, `暂停意图 #${node.num}`, "open -> paused", "user");
						return reply(true, "paused", false);
					}
					if (node.state === "running") {
						tx.update(nodes, { id: node.id }, { control: "pause", updatedAt: now });
						await stateActivityTx(
							tx,
							input.runId,
							node,
							`请求暂停运行中意图 #${node.num}`,
							"标记 control=pause",
							"user",
						);
						return reply(true, "running", true, "已标记暂停，等待当前执行停止后落 paused");
					}
					if (node.state === "paused") return reply(true, "paused", false);
					return reply(false, node.state, false, `当前状态 ${node.state} 不能暂停`);
				}

				if (input.action === "resume") {
					if (node.state === "paused") {
						tx.update(
							nodes,
							{ id: node.id },
							{ state: "open", control: "", owner: "", leaseUntil: 0, attempts: 0, updatedAt: now },
						);
						await stateActivityTx(tx, input.runId, node, `恢复意图入队 #${node.num}`, "paused -> open", "user");
						return reply(true, "open", false);
					}
					if (node.state === "open") return reply(true, "open", false);
					return reply(false, node.state, false, "仅暂停状态的意图需要恢复");
				}

				if (input.action === "stop") {
					if (node.state === "open" || node.state === "paused") {
						const wrote = await wroteTx(tx, input.runId, node.id);
						const outcome = deriveIntentOutcome({
							state: "stopped",
							reason: input.message ?? "手动停止",
							wrote,
							now,
						});
						tx.update(
							nodes,
							{ id: node.id },
							{
								state: "stopped",
								outcome,
								control: "",
								leaseUntil: 0,
								owner: node.state === "open" ? "" : node.owner,
								completedAt: now,
								updatedAt: now,
								blockedReason: "",
							},
						);
						await stateActivityTx(
							tx,
							input.runId,
							node,
							`手动停止意图 #${node.num} -> stopped`,
							outcome.summary,
							"user",
						);
						return reply(true, "stopped", false);
					}
					if (node.state === "running") {
						tx.update(nodes, { id: node.id }, { control: "cancel", updatedAt: now });
						await stateActivityTx(
							tx,
							input.runId,
							node,
							`请求停止运行中意图 #${node.num}`,
							"标记 control=cancel",
							"user",
						);
						return reply(true, "running", true, "已标记取消，等待 worker 会话中止后落终态");
					}
					if (node.state === "stopped") return reply(true, "stopped", false);
					return reply(false, node.state, false, `当前状态 ${node.state} 不能停止`);
				}

				if (input.action === "retry") {
					if (node.state === "running") return reply(false, "running", false, "正在运行的意图请先停止再重跑");
					const retryable = ["paused", "open", "blocked", "exhausted", "stopped", "done"];
					if (!retryable.includes(node.state)) {
						return reply(false, node.state, false, `状态 ${node.state} 不支持重跑`);
					}
					const conversation = input.freshConversation ? "" : node.conversation;
					tx.update(
						nodes,
						{ id: node.id },
						{
							state: "open",
							control: "",
							owner: "",
							leaseUntil: 0,
							attempts: 0,
							outcome: null,
							completedAt: 0,
							blockedReason: "",
							updatedAt: now,
							conversation,
						},
					);
					await stateActivityTx(
						tx,
						input.runId,
						{ ...node, conversation },
						`意图 #${node.num} 重跑入队`,
						input.freshConversation ? "新会话重跑" : "沿用原会话重跑",
						"user",
					);
					return reply(true, "open", false, "ok", conversation);
				}

				// steer
				const text = (input.message ?? "").trim();
				if (text) {
					await appendActivityTx(tx, {
						runId: input.runId,
						node: node.id,
						conversation: node.conversation,
						worker: "user",
						kind: "user",
						summary: text,
						detail: input.message ?? "",
					});
				}
				if (node.state === "open" || node.state === "running" || node.state === "paused") {
					tx.update(nodes, { id: node.id }, { steers: node.steers + 1, updatedAt: now });
				}
				return reply(true, node.state, false, "ok");
			}, ctx ?? BACKGROUND_CONTEXT),

		setNodeConversation: async (
			input: { runId: string; nodeId: string; conversation: string },
			ctx?: Ctx<PiRoamPrincipal>,
		) => {
			await self.tx(async (tx) => {
				const node = await getNodeTx(tx, input.nodeId);
				if (!node || node.run !== input.runId) return;
				tx.update(nodes, { id: node.id }, { conversation: input.conversation, updatedAt: Date.now() });
			}, ctx ?? BACKGROUND_CONTEXT);
		},

		listNodes: async (
			input: { runId: string; kind?: string; states?: string[]; limit?: number },
			ctx?: Ctx<PiRoamPrincipal>,
		) => self.tx((tx) => listNodesFilteredTx(tx, input), ctx ?? BACKGROUND_CONTEXT),

		countNodesByState: async (input: { runId: string; kind?: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => countNodesByStateTx(tx, input.runId, input.kind), ctx ?? BACKGROUND_CONTEXT),

		listNodesByState: async (
			input: { runId: string; states: string[]; kind?: string; limit?: number },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(
				(tx) =>
					listNodesFilteredTx(tx, {
						runId: input.runId,
						kind: input.kind,
						states: input.states,
						limit: input.limit,
					}),
				ctx ?? BACKGROUND_CONTEXT,
			),

		listEdges: async (input: { runId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => listEdgesTx(tx, input.runId), ctx ?? BACKGROUND_CONTEXT),

		recordFact: async (
			input: {
				runId: string;
				summary: string;
				detail?: string;
				assetIds?: string[];
				confidence?: number;
				callerConversation?: string;
				fromNodeId?: string;
				worker?: string;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const run = await getRunTx(tx, input.runId);
				if (!run) throw new Error(`recordFact: run 不存在 ${input.runId}`);
				const sourceNodeId = await resolveSourceNodeIdTx(
					tx,
					input.runId,
					input.fromNodeId,
					input.callerConversation,
				);
				const resolved = (await resolveAssetRefsTx(tx, input.assetIds ?? [])).assets;
				const assetIds = resolved.map((a) => a.id);
				const now = Date.now();
				const num = run.nodeSeq + 1;
				const nodeId = newId("n_");
				const fact: NodeRow = {
					id: nodeId,
					run: input.runId,
					num,
					kind: "fact",
					state: "confirmed",
					summary: input.summary,
					payload: {
						detail: input.detail ?? "",
						confidence: input.confidence ?? null,
						sourceIntentId: sourceNodeId,
					},
					priority: 5,
					owner: "",
					origin: input.worker ?? "worker",
					assetIds,
					parentIds: sourceNodeId ? [sourceNodeId] : [],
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
					completedAt: now,
				};
				tx.put(nodes, nodePut(fact));
				tx.update(runs, { id: input.runId }, { nodeSeq: num, updatedAt: now });

				const srcNode = sourceNodeId ? await getNodeTx(tx, sourceNodeId) : null;
				if (srcNode && srcNode.run === input.runId && srcNode.kind === "intent") {
					putEdgeTx(tx, input.runId, sourceNodeId, "yields", nodeId, now);
				}
				for (const aId of assetIds) {
					putAnchorTx(tx, input.runId, nodeId, aId, now);
					await upsertRunAssetTx(tx, input.runId, aId, "fact", sourceNodeId, now);
				}
				return { id: nodeId, num };
			}, ctx ?? BACKGROUND_CONTEXT),

		insertAssets: async (
			input: {
				runId: string;
				items: AssetSeedInput[];
				source?: string;
				callerConversation?: string;
				fromNodeId?: string;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const now = Date.now();
				const sourceNodeId = await resolveSourceNodeIdTx(
					tx,
					input.runId,
					input.fromNodeId,
					input.callerConversation,
				);
				const srcNode = sourceNodeId ? await getNodeTx(tx, sourceNodeId) : null;
				const isIntentSrc = Boolean(srcNode && srcNode.run === input.runId && srcNode.kind === "intent");
				const metaRow = await tx.get(meta, { id: "global" });
				let nextNum = metaRow?.nextAssetNum ?? 1;
				const ids: string[] = [];
				const nums: number[] = [];
				let created = 0;
				let updated = 0;
				const extraAnchorIds: string[] = [];

				for (const item of input.items) {
					let seed: ReturnType<typeof canonicalAsset>;
					try {
						seed = canonicalAsset(item);
					} catch {
						continue;
					}
					const existingRow = await tx.get(assets, { id: seed.id });
					let assetRow: AssetRow;
					if (existingRow) {
						const existing = toAsset(existingRow);
						assetRow = {
							...existing,
							label: seed.label || existing.label,
							domain: seed.domain || existing.domain,
							ip: seed.ip || existing.ip,
							url: seed.url || existing.url,
							port: seed.port || existing.port,
							method: seed.method || existing.method,
							parentId: seed.parentId || existing.parentId,
							data: mergeData(existing.data, seed.data),
							lastRun: input.runId,
							updatedAt: now,
						};
						updated++;
					} else {
						const num = nextNum++;
						assetRow = {
							id: seed.id,
							num,
							type: seed.type,
							label: seed.label,
							domain: seed.domain,
							ip: seed.ip,
							url: seed.url,
							port: seed.port,
							method: seed.method,
							parentId: seed.parentId,
							data: seed.data ?? null,
							firstRun: input.runId,
							lastRun: input.runId,
							createdAt: now,
							updatedAt: now,
						};
						created++;
					}
					tx.put(assets, assetPut(assetRow));
					ids.push(seed.id);
					nums.push(assetRow.num);

					const raId = `${input.runId}|${seed.id}`;
					const existingRa = await tx.get(runAssets, { id: raId });
					tx.put(runAssets, {
						id: raId,
						run: input.runId,
						asset: seed.id,
						source: input.source ?? "agent",
						nodeId: sourceNodeId || existingRa?.nodeId || "",
						createdAt: existingRa ? existingRa.createdAt : now,
					});

					if (isIntentSrc) {
						putAnchorTx(tx, input.runId, sourceNodeId, seed.id, now);
						extraAnchorIds.push(seed.id);
					}
				}

				if (nextNum !== (metaRow?.nextAssetNum ?? 1) || !metaRow) {
					tx.put(meta, { id: "global", nextAssetNum: nextNum });
				}
				if (isIntentSrc && srcNode && extraAnchorIds.length > 0) {
					const merged = [...new Set([...srcNode.assetIds, ...extraAnchorIds])];
					tx.update(nodes, { id: srcNode.id }, { assetIds: merged, updatedAt: now });
				}
				return { ids, nums, created, updated };
			}, ctx ?? BACKGROUND_CONTEXT),

		addFinding: async (
			input: {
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
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const run = await getRunTx(tx, input.runId);
				if (!run) throw new Error(`addFinding: run 不存在 ${input.runId}`);
				const sourceNodeId = await resolveSourceNodeIdTx(
					tx,
					input.runId,
					input.fromNodeId,
					input.callerConversation,
				);
				const assetIds = (await resolveAssetRefsTx(tx, input.assetIds ?? [])).ids;
				const now = Date.now();
				const num = run.nodeSeq + 1;
				const nodeId = newId("n_");
				const vulnclass = input.vulnclass ?? "";
				const name = input.name?.trim() || vulnclass || input.summary.slice(0, 40);
				const findingNode: NodeRow = {
					id: nodeId,
					run: input.runId,
					num,
					kind: "finding",
					state: "confirmed",
					summary: input.summary,
					payload: {
						name: input.name ?? "",
						severity: input.severity,
						vulnclass,
						evidence: input.evidence,
						report: input.report ?? "",
						sourceIntentId: sourceNodeId,
					},
					priority: 5,
					owner: "",
					origin: input.worker ?? "worker",
					assetIds,
					parentIds: sourceNodeId ? [sourceNodeId] : [],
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
					completedAt: now,
				};
				tx.put(nodes, nodePut(findingNode));
				tx.update(runs, { id: input.runId }, { nodeSeq: num, updatedAt: now });

				const id = newId("f_");
				const row: FindingRow = {
					id,
					run: input.runId,
					node: nodeId,
					name,
					severity: input.severity,
					vulnclass,
					summary: input.summary,
					evidence: input.evidence,
					report: input.report ?? "",
					worker: input.worker ?? "",
					status: "confirmed",
					assetIds,
					evidencePaths: input.evidencePaths ?? [],
					traceNodeIds: sourceNodeId ? [sourceNodeId] : [],
					createdAt: now,
					updatedAt: now,
				};
				tx.put(findings, { ...row });

				const srcNode = sourceNodeId ? await getNodeTx(tx, sourceNodeId) : null;
				if (srcNode && srcNode.run === input.runId && srcNode.kind === "intent") {
					putEdgeTx(tx, input.runId, sourceNodeId, "yields", nodeId, now);
				}
				for (const aId of assetIds) {
					putAnchorTx(tx, input.runId, nodeId, aId, now);
					await upsertRunAssetTx(tx, input.runId, aId, "finding", sourceNodeId, now);
				}
				return { id, nodeId };
			}, ctx ?? BACKGROUND_CONTEXT),

		submitOutcomeNote: async (
			input: {
				runId?: string;
				conversation?: string;
				nodeId?: string;
				status: OutcomeStatus;
				reason: string;
				evidencePaths?: string[];
				stepIds?: number[];
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				let target: NodeRow | null = null;
				if (input.nodeId) {
					const byId = await getNodeTx(tx, input.nodeId);
					if (byId && (!input.runId || byId.run === input.runId)) target = byId;
				}
				if (!target && input.conversation) {
					const rows = (await collect(tx.rows(nodes, query(GraphNodesTable)))).filter(
						(r) =>
							r.conversation === input.conversation &&
							r.kind === "intent" &&
							(!input.runId || r.run === input.runId),
					);
					rows.sort((a, b) => b.num - a.num);
					if (rows[0]) target = toNode(rows[0]);
				}
				if (!target) return { ok: false };
				const now = Date.now();
				const note: IntentNote = {
					status: input.status,
					reason: input.reason,
					evidencePaths: input.evidencePaths ?? [],
					stepIds: input.stepIds ?? [],
					reportedAt: now,
				};
				if (target.state === "done" || target.state === "exhausted" || target.state === "blocked") {
					const wrote = await wroteTx(tx, target.run, target.id);
					const seqRange = await seqRangeTx(tx, target.run, target.id);
					const outcome = deriveIntentOutcome({
						state: target.state,
						note,
						wrote,
						reason: input.reason,
						stepIds: note.stepIds.length ? note.stepIds : seqRange.stepIds,
						traceStartSeq: target.outcome?.traceStartSeq ?? seqRange.startSeq,
						traceEndSeq: target.outcome?.traceEndSeq ?? seqRange.endSeq,
						now,
					});
					tx.update(nodes, { id: target.id }, { outcomeNote: note, outcome, updatedAt: now });
				} else {
					tx.update(nodes, { id: target.id }, { outcomeNote: note, updatedAt: now });
				}
				return { ok: true };
			}, ctx ?? BACKGROUND_CONTEXT),

		resolveAssetRefs: async (input: { runId?: string; refs: Array<string | number> }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => resolveAssetRefsTx(tx, input.refs ?? []), ctx ?? BACKGROUND_CONTEXT),

		listAssets: async (
			input: { runId?: string; type?: string; query?: string; limit?: number },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				let list = await listAllAssetsTx(tx);
				if (input.type) list = list.filter((a) => a.type === input.type);
				const q = input.query?.trim().toLowerCase();
				if (q) {
					list = list.filter(
						(a) =>
							a.label.toLowerCase().includes(q) ||
							a.id.toLowerCase().includes(q) ||
							a.domain.toLowerCase().includes(q) ||
							a.url.toLowerCase().includes(q),
					);
				}
				list.sort((a, b) => b.updatedAt - a.updatedAt || a.num - b.num);
				return list.slice(0, input.limit ?? 100);
			}, ctx ?? BACKGROUND_CONTEXT),

		coverageAssets: async (input: { runId: string; limit?: number }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const res = await coverageTx(tx, input.runId);
				return { coverage: res.coverage, untested: res.untested, assets: res.assets.slice(0, input.limit ?? 500) };
			}, ctx ?? BACKGROUND_CONTEXT),

		untestedAssets: async (input: { runId: string; limit?: number }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(
				async (tx) => (await coverageTx(tx, input.runId)).untested.slice(0, input.limit ?? 50),
				ctx ?? BACKGROUND_CONTEXT,
			),

		replaceTodos: async (
			input: {
				runId: string;
				items: Array<{
					itemKey?: string;
					title: string;
					status?: TodoStatus;
					dependsOn?: string[];
					factIds?: string[];
				}>;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const old = await listTodosTx(tx, input.runId);
				for (const t of old) tx.delete(todos, { id: t.id });
				const now = Date.now();
				const out: TodoRow[] = [];
				for (let index = 0; index < input.items.length; index++) {
					const item = input.items[index]!;
					const itemKey = item.itemKey?.trim() || String(index + 1);
					const row: TodoRow = {
						id: `${input.runId}|${itemKey}`,
						run: input.runId,
						itemKey,
						position: index,
						title: item.title,
						status: item.status ?? "pending",
						dependsOn: item.dependsOn ?? [],
						factIds: item.factIds ?? [],
						updatedAt: now,
					};
					tx.put(todos, { ...row });
					out.push(row);
				}
				return out;
			}, ctx ?? BACKGROUND_CONTEXT),

		setTodoStatus: async (input: { runId: string; id: string; status: TodoStatus }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const direct = await tx.get(todos, { id: input.id });
				const row =
					direct && direct.run === input.runId
						? direct
						: await tx.get(todos, { id: `${input.runId}|${input.id}` });
				if (!row || row.run !== input.runId) return null;
				const updatedAt = Date.now();
				tx.update(todos, { id: row.id }, { status: input.status, updatedAt });
				const fresh = await tx.get(todos, { id: row.id });
				return fresh ? toTodo(fresh) : null;
			}, ctx ?? BACKGROUND_CONTEXT),

		addHint: async (input: { runId: string; text: string; origin?: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const run = await getRunTx(tx, input.runId);
				if (!run) throw new Error(`addHint: run 不存在 ${input.runId}`);
				const now = Date.now();
				const num = run.nodeSeq + 1;
				const id = newId("n_");
				const hint: NodeRow = {
					id,
					run: input.runId,
					num,
					kind: "hint",
					state: "active",
					summary: input.text,
					payload: {},
					priority: 5,
					owner: "",
					origin: input.origin ?? "user",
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
				};
				tx.put(nodes, nodePut(hint));
				tx.update(runs, { id: input.runId }, { nodeSeq: num, updatedAt: now });
				await appendActivityTx(tx, {
					runId: input.runId,
					node: id,
					worker: "user",
					kind: "user",
					summary: input.text,
					detail: "",
				});
				return { id };
			}, ctx ?? BACKGROUND_CONTEXT),

		consumeHints: async (input: { runId: string; ids: string[] }, ctx?: Ctx<PiRoamPrincipal>) => {
			await self.tx(async (tx) => {
				const now = Date.now();
				for (const id of input.ids) {
					const n = await getNodeTx(tx, id);
					if (!n || n.run !== input.runId || n.kind !== "hint" || n.state !== "active") continue;
					tx.update(nodes, { id: n.id }, { state: "consumed", updatedAt: now });
				}
			}, ctx ?? BACKGROUND_CONTEXT);
		},

		proveGoal: async (input: { runId: string; goalId?: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const goals = (await listNodesTx(tx, input.runId)).filter((n) => n.kind === "goal");
				const now = Date.now();
				const metIds: string[] = [];
				const firstOpenId = !input.goalId
					? goals.filter((g) => g.state === "open").sort((a, b) => a.num - b.num)[0]?.id
					: undefined;
				for (const g of goals) {
					if (input.goalId && g.id !== input.goalId) continue;
					if (!input.goalId && g.id !== firstOpenId) continue;
					if (!input.goalId && g.state !== "open") continue;
					if (g.state !== "met") {
						tx.update(nodes, { id: g.id }, { state: "met", completedAt: now, updatedAt: now });
					}
					g.state = "met";
					g.completedAt = now;
					metIds.push(g.id);
				}
				const openGoals = goals.filter((g) => g.state === "open").length;
				return { metIds, allMet: openGoals === 0, openGoals };
			}, ctx ?? BACKGROUND_CONTEXT),

		controlGoal: async (
			input: { runId: string; goalId: string; action: "met" | "reopen" | "abandon" },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const g = await getNodeTx(tx, input.goalId);
				if (!g || g.run !== input.runId || g.kind !== "goal") return { ok: false };
				const now = Date.now();
				const state = input.action === "met" ? "met" : input.action === "reopen" ? "open" : "abandoned";
				tx.update(
					nodes,
					{ id: g.id },
					{
						state,
						completedAt: state === "met" ? now : 0,
						updatedAt: now,
					},
				);
				return { ok: true };
			}, ctx ?? BACKGROUND_CONTEXT),

		appendActivity: async (input: AppendActivityArgs, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => appendActivityTx(tx, input), ctx ?? BACKGROUND_CONTEXT),

		searchTraces: async (
			input: { runId: string; query: string; excludeNode?: string; limit?: number },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const q = (input.query ?? "").trim().toLowerCase();
				if (!q) return [];
				const tokens = q.split(/\s+/).filter(Boolean);
				const rows = (await listActivityTx(tx, input.runId)).filter(
					(r) => !(input.excludeNode && r.node === input.excludeNode),
				);
				const matched = rows
					.filter((r) => {
						const hay = `${r.summary}\n${r.detail}\n${r.tool}`.toLowerCase();
						return tokens.every((t) => hay.includes(t));
					})
					.sort((a, b) => b.seq - a.seq)
					.slice(0, input.limit ?? 20);
				const nodeSummaries = new Map((await listNodesTx(tx, input.runId)).map((n) => [n.id, n.summary]));
				const out: TraceHit[] = matched.map((r) => {
					const hayRaw = `${r.summary}\n${r.detail}`;
					const hay = hayRaw.toLowerCase();
					let pos = -1;
					for (const t of tokens) {
						const idx = hay.indexOf(t);
						if (idx !== -1 && (pos === -1 || idx < pos)) pos = idx;
					}
					if (pos < 0) pos = 0;
					const start = Math.max(0, pos - 160);
					const end = Math.min(hayRaw.length, pos + 160);
					const snippet = `${start > 0 ? "…" : ""}${hayRaw.slice(start, end)}${end < hayRaw.length ? "…" : ""}`;
					return {
						id: r.id,
						seq: r.seq,
						node: r.node,
						nodeSummary: nodeSummaries.get(r.node) ?? "",
						worker: r.worker,
						kind: r.kind,
						tool: r.tool,
						isError: r.isError,
						snippet,
						createdAt: r.createdAt,
					};
				});
				return out;
			}, ctx ?? BACKGROUND_CONTEXT),

		getTrace: async (
			input: {
				runId: string;
				node?: string;
				conversation?: string;
				stepIds?: number[];
				query?: string;
				limit?: number;
				offset?: number;
				tail?: boolean;
			},
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				let rows = await listActivityTx(tx, input.runId);
				if (input.node) rows = rows.filter((r) => r.node === input.node);
				else if (input.conversation) rows = rows.filter((r) => r.conversation === input.conversation);
				if (input.stepIds && input.stepIds.length > 0) {
					const wanted = new Set(input.stepIds);
					rows = rows.filter((r) => wanted.has(r.seq));
				}
				const qTokens = (input.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
				if (qTokens.length > 0) {
					rows = rows.filter((r) => {
						const hay = `${r.summary}\n${r.detail}\n${r.tool}`.toLowerCase();
						return qTokens.every((tk) => hay.includes(tk));
					});
				}
				rows.sort((a, b) => a.seq - b.seq);
				const total = rows.length;
				const offset = input.offset ?? 0;
				const limit = input.limit ?? 200;
				if (input.tail === true) {
					const start = Math.max(0, total - limit);
					return { steps: rows.slice(start), total };
				}
				return { steps: rows.slice(offset, offset + limit), total };
			}, ctx ?? BACKGROUND_CONTEXT),

		activitySeqRange: async (input: { runId: string; node: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => seqRangeTx(tx, input.runId, input.node), ctx ?? BACKGROUND_CONTEXT),

		nodeDetail: async (input: { runId: string; nodeId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx): Promise<NodeDetailView> => {
				const node = await getNodeTx(tx, input.nodeId);
				if (!node || node.run !== input.runId) {
					return { node: null, parents: [], children: [], edges: [], assets: [], activity: [], activityTotal: 0 };
				}
				const runNodes = await listNodesTx(tx, input.runId);
				const nodeMap = new Map(runNodes.map((n) => [n.id, n]));
				const allEdges = await listEdgesTx(tx, input.runId);
				const edgesList = allEdges.filter((e) => e.src === node.id || e.dst === node.id);
				const parentIds = [...new Set(edgesList.filter((e) => e.dst === node.id).map((e) => e.src))];
				const childIds = [...new Set(edgesList.filter((e) => e.src === node.id).map((e) => e.dst))];
				const parents = parentIds.map((id) => nodeMap.get(id)).filter((n): n is NodeRow => Boolean(n));
				const children = childIds.map((id) => nodeMap.get(id)).filter((n): n is NodeRow => Boolean(n));

				const anchorRows = (
					await collect(
						tx.rows(
							anchors,
							query(GraphAnchorsTable).where((r) => eq(r.node, node.id)),
						),
					)
				).filter((a) => a.run === input.runId);
				const assetIds = [...new Set(anchorRows.map((a) => a.asset))];
				const assetsList: AssetRow[] = [];
				for (const aid of assetIds) {
					const ar = await tx.get(assets, { id: aid });
					if (ar) assetsList.push(toAsset(ar));
				}

				const nodeActs = await listNodeActivityTx(tx, input.runId, node.id);
				const activityTotal = nodeActs.length;
				const detail: NodeDetailView = {
					node,
					parents,
					children,
					edges: edgesList,
					assets: assetsList,
					activity: nodeActs.slice(Math.max(0, activityTotal - 200)),
					activityTotal,
					...(activityTotal > 0
						? {
								traceRange: {
									startSeq: nodeActs[0]!.seq,
									endSeq: nodeActs[activityTotal - 1]!.seq,
									count: activityTotal,
								},
							}
						: {}),
				};
				return detail;
			}, ctx ?? BACKGROUND_CONTEXT),

		snapshot: async (input: RunSnapshotInput, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx): Promise<RunSnapshotView> => {
				const run = await getRunTx(tx, input.runId);
				const allRunNodes = await listNodesTx(tx, input.runId);
				const cov = await coverageTx(tx, input.runId, allRunNodes);
				if (!run) {
					return {
						run: null,
						counts: countsFromNodes([]),
						coverage: cov.coverage,
						goals: [],
						todos: [],
						hints: [],
						nodes: [],
						edges: [],
						findings: [],
						recentActivity: [],
					};
				}
				const goals = allRunNodes.filter((n) => n.kind === "goal").sort((a, b) => a.num - b.num);
				const hints = allRunNodes
					.filter((n) => n.kind === "hint")
					.sort((a, b) => b.num - a.num)
					.slice(0, 30);
				let nodesFiltered = allRunNodes;
				if (input.kind) nodesFiltered = nodesFiltered.filter((n) => n.kind === input.kind);
				if (input.state) nodesFiltered = nodesFiltered.filter((n) => n.state === input.state);
				// Same rule as listNodes with a limit: when the filter matches more than nodeLimit, keep the newest.
				const nodeLimit = input.nodeLimit ?? 400;
				nodesFiltered = [...nodesFiltered].sort((a, b) => a.num - b.num);
				nodesFiltered = nodeLimit > 0 ? nodesFiltered.slice(-nodeLimit) : [];
				const allTodos = (await listTodosTx(tx, input.runId)).sort((a, b) => a.position - b.position);
				const allEdges = (await listEdgesTx(tx, input.runId)).slice(0, 2000);
				const findingsList = (await listFindingsTx(tx, input.runId))
					.sort((a, b) => b.createdAt - a.createdAt)
					.slice(0, 100);
				// Newest first straight from the by_run_seq index: no read of the run's whole activity on every poll.
				const activityLimit = input.activityLimit ?? 30;
				const recentActivity =
					activityLimit > 0
						? (
								await tx.page(
									activity,
									query(GraphActivityTable)
										.where((r) => eq(r.run, input.runId))
										.orderBy((r) => r.seq, "desc"),
									activityLimit,
								)
							).items.map(toActivity)
						: [];
				return {
					run,
					counts: countsFromNodes(allRunNodes),
					coverage: cov.coverage,
					goals,
					todos: allTodos,
					hints,
					nodes: nodesFiltered,
					edges: allEdges,
					findings: findingsList,
					recentActivity,
				};
			}, ctx ?? BACKGROUND_CONTEXT),

		overview: async (input: { runId: string; triggerIds?: string[] }, ctx?: Ctx<PiRoamPrincipal>) => {
			const base = await self.tx(async (tx): Promise<Omit<PlannerOverview, "text">> => {
				const run = await getRunTx(tx, input.runId);
				const allRunNodes = await listNodesTx(tx, input.runId);
				const nodeMap = new Map(allRunNodes.map((n) => [n.id, n]));
				const goals = allRunNodes
					.filter((n) => n.kind === "goal")
					.sort((a, b) => a.num - b.num)
					.map((g) => ({ id: g.id, num: g.num, summary: g.summary, state: g.state }));
				const cov = await coverageTx(tx, input.runId, allRunNodes);
				const intents = allRunNodes.filter((n) => n.kind === "intent");
				const recentExhaustedIntents = intents
					.filter((n) => n.state === "exhausted")
					.sort((a, b) => (b.completedAt || b.updatedAt) - (a.completedAt || a.updatedAt))
					.slice(0, 10);
				const recentTriggers = (input.triggerIds ?? [])
					.map((id) => nodeMap.get(id))
					.filter((n): n is NodeRow => Boolean(n))
					.map((n) => ({ nodeId: n.id, kind: n.kind, state: n.state, summary: n.summary }));
				return {
					runId: input.runId,
					status: run?.status ?? "stopped",
					stopMode: run?.stopMode ?? "exhaust_frontier",
					roundNo: run?.roundNo ?? 0,
					goal: run?.goal ?? "",
					goals,
					counts: countsFromNodes(allRunNodes),
					coverage: cov.coverage,
					openIntents: sortFrontier(intents.filter((n) => n.state === "open")),
					runningIntents: intents.filter((n) => n.state === "running").sort((a, b) => a.num - b.num),
					recentDoneIntents: intents
						.filter((n) => n.state === "done")
						.sort((a, b) => b.completedAt - a.completedAt)
						.slice(0, 15),
					recentExhaustedIntents,
					recentBlockedIntents: intents
						.filter((n) => n.state === "blocked")
						.sort((a, b) => b.updatedAt - a.updatedAt)
						.slice(0, 10),
					recentFacts: allRunNodes
						.filter((n) => n.kind === "fact" && n.state === "confirmed")
						.sort((a, b) => b.num - a.num)
						.slice(0, 25),
					findings: (await listFindingsTx(tx, input.runId)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50),
					activeHints: allRunNodes
						.filter((n) => n.kind === "hint" && n.state === "active")
						.sort((a, b) => b.num - a.num),
					todos: (await listTodosTx(tx, input.runId)).sort((a, b) => a.position - b.position),
					untestedAssets: cov.untested.slice(0, 25),
					recentTriggers,
				};
			}, ctx ?? BACKGROUND_CONTEXT);
			const text = renderOverviewText(base);
			return clone({ ...base, text });
		},

		exportRun: async (input: { runId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const run = await getRunTx(tx, input.runId);
				const nodesList = await listNodesTx(tx, input.runId);
				const edgesList = await listEdgesTx(tx, input.runId);
				const findingsList = await listFindingsTx(tx, input.runId);
				const todosList = await listTodosTx(tx, input.runId);
				const raRows = (await collect(tx.rows(runAssets, query(GraphRunAssetsTable)))).filter(
					(r) => r.run === input.runId,
				);
				const assetSet = new Set(raRows.map((r) => r.asset));
				const allAssets = await listAllAssetsTx(tx);
				const assetsList = allAssets.filter((a) => assetSet.has(a.id));
				const anchorRows = (await collect(tx.rows(anchors, query(GraphAnchorsTable)))).filter(
					(a) => a.run === input.runId,
				);
				const anchorsList = anchorRows.map((a) => ({ node: a.node, asset: a.asset }));
				const activityTotal = (await listActivityTx(tx, input.runId)).length;
				const coverage = (await coverageTx(tx, input.runId)).coverage;
				return {
					run,
					nodes: nodesList,
					edges: edgesList,
					findings: findingsList,
					todos: todosList,
					assets: assetsList,
					anchors: anchorsList,
					activityTotal,
					coverage,
				};
			}, ctx ?? BACKGROUND_CONTEXT),

		getNodeByConversation: async (input: { runId: string; conversation: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => findIntentByConversationTx(tx, input.runId, input.conversation), ctx ?? BACKGROUND_CONTEXT),

		wroteByIntent: async (input: { runId: string; nodeId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx((tx) => wroteTx(tx, input.runId, input.nodeId), ctx ?? BACKGROUND_CONTEXT),

		runStatusOf: async (input: { runId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => (await getRunTx(tx, input.runId))?.status ?? null, ctx ?? BACKGROUND_CONTEXT),

		listFindings: async (input: { runId: string; limit?: number }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(
				async (tx) =>
					(await listFindingsTx(tx, input.runId))
						.sort((a, b) => b.createdAt - a.createdAt)
						.slice(0, input.limit ?? 50),
				ctx ?? BACKGROUND_CONTEXT,
			),

		resolveCaller: async (input: { conversation: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx): Promise<{ role: "worker" | "planner" | null; runId: string; nodeId?: string }> => {
				const conv = input.conversation?.trim();
				if (!conv) return { role: null, runId: "" };
				const workerNodes = (
					await collect(
						tx.rows(
							nodes,
							query(GraphNodesTable).where((r) => eq(r.conversation, conv)),
						),
					)
				)
					.map(toNode)
					.filter((r) => r.kind === "intent");
				workerNodes.sort((a, b) => b.num - a.num || b.updatedAt - a.updatedAt);
				if (workerNodes[0]) return { role: "worker", runId: workerNodes[0].run, nodeId: workerNodes[0].id };
				const plannerRuns = (
					await collect(
						tx.rows(
							runs,
							query(GraphRunsTable).where((r) => eq(r.plannerConversation, conv)),
						),
					)
				)
					.map(toRun)
					.filter((r) => r.plannerConversation === conv)
					.sort((a, b) => b.updatedAt - a.updatedAt);
				if (plannerRuns[0]) return { role: "planner", runId: plannerRuns[0].id };
				return { role: null, runId: "" };
			}, ctx ?? BACKGROUND_CONTEXT),

		runGoalMetState: async (input: { runId: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const openGoals = (await listNodesTx(tx, input.runId)).filter(
					(n) => n.kind === "goal" && n.state === "open",
				).length;
				return { allMet: openGoals === 0, openGoals };
			}, ctx ?? BACKGROUND_CONTEXT),

		sessionGraphLedger: async (input: { session: string }, ctx?: Ctx<PiRoamPrincipal>) =>
			self.tx(async (tx) => {
				const sessRows = await collect(
					tx.rows(
						runs,
						query(GraphRunsTable).where((r) => eq(r.session, input.session)),
					),
				);
				const runIds = sessRows.map((r) => toRun(r).id);
				const findingsOut: FindingRow[] = [];
				for (const rid of runIds) {
					const rows = await collect(
						tx.rows(
							findings,
							query(GraphFindingsTable).where((r) => eq(r.run, rid)),
						),
					);
					for (const row of rows) findingsOut.push(toFinding(row));
				}
				findingsOut.sort((a, b) => b.updatedAt - a.updatedAt);
				const assetIds = new Set<string>();
				for (const rid of runIds) {
					const raRows = await collect(
						tx.rows(
							runAssets,
							query(GraphRunAssetsTable).where((r) => eq(r.run, rid)),
						),
					);
					for (const ra of raRows) assetIds.add(String((ra as unknown as { asset: unknown }).asset));
				}
				const assetsOut: AssetRow[] = [];
				for (const aid of assetIds) {
					const ar = await tx.get(assets, { id: aid });
					if (ar) assetsOut.push(toAsset(ar));
				}
				assetsOut.sort((a, b) => a.num - b.num);
				return clone({ findings: findingsOut, assets: assetsOut });
			}, ctx ?? BACKGROUND_CONTEXT),

		setGraphFindingStatus: async (
			input: { findingId: string; action: "false_positive" | "fixed" | "candidate" | "reverify" },
			ctx?: Ctx<PiRoamPrincipal>,
		) =>
			self.tx(async (tx) => {
				const row = await tx.get(findings, { id: input.findingId });
				if (!row) return { ok: false, text: "未找到该双图发现记录" };
				const mapStatus: Record<string, string> = {
					false_positive: "false_positive",
					fixed: "fixed",
					candidate: "candidate",
					reverify: "verified",
				};
				const nextStatus = mapStatus[input.action] ?? "verified";
				const now = Date.now();
				tx.update(findings, { id: input.findingId }, { status: nextStatus, updatedAt: now });
				const nodeId = String((row as unknown as { node: unknown }).node ?? "");
				if (nodeId) {
					const nr = await tx.get(nodes, { id: nodeId });
					if (nr) {
						tx.update(
							nodes,
							{ id: nodeId },
							{
								state: input.action === "false_positive" ? "dismissed" : "confirmed",
								updatedAt: now,
							},
						);
					}
				}
				return { ok: true, text: "发现状态已更新到双图证据库" };
			}, ctx ?? BACKGROUND_CONTEXT),
	};

	const typedImpl: StoreApi = storeImpl;
	return typedImpl;
}

export function serveGraphStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CyberGraphStore, (_params, self) => {
		const storeImpl = createStoreImpl(self);
		const members: Record<string, (args: { input: unknown }, ctx: Ctx<PiRoamPrincipal>) => Promise<unknown>> = {};
		for (const name of CYBER_GRAPH_STORE_METHODS) {
			members[name] = async (args, ctx) => {
				const method = storeImpl[name as keyof StoreApi] as unknown as (
					input: unknown,
					ctx?: Ctx<PiRoamPrincipal>,
				) => Promise<unknown>;
				const result = await method(args?.input, ctx ?? BACKGROUND_CONTEXT);
				return clone(result === undefined ? null : result);
			};
		}
		return members as unknown as Implementation<typeof CyberGraphStore, Ctx<PiRoamPrincipal>>;
	});
}
