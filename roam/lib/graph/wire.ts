// Wire schemas for GUI-driven ARTEX graph/swarm methods on CyberSessionKind (v3 additive evolve).
// Results use unknown() on the wire and typed casts on callers: values are plain JSON views from GraphBackend.

import { arr, bool, int, method, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-roam/v1";

const out = unknown();

export const graphWireMethods = {
	graphStartRun: method(
		obj({
			session: opt(str({ max: 200 })),
			goal: str({ max: 20_000 }),
			goals: opt(arr(str({ max: 4000 }), { max: 20 })),
			mode: opt(oneOf("pentest", "reverse")),
			stopMode: opt(oneOf("goal_met", "exhaust_frontier")),
			maxWorkers: opt(int({ min: 1 })),
			maxTurns: opt(int({ min: 0, max: 500 })),
			intentTimeoutSeconds: opt(int({ min: 15, max: 3600 })),
			maxRetries: opt(int({ min: 0, max: 10 })),
			heartbeatSeconds: opt(int({ min: 10, max: 3600 })),
			seedIntents: opt(
				arr(
					obj({ summary: str({ max: 4000 }), assetIds: opt(arr(str())), priority: opt(int({ min: 0, max: 10 })) }),
					{ max: 30 },
				),
			),
		}),
		out,
	),
	graphRunControl: method(
		obj({
			runId: str({ max: 200 }),
			action: oneOf("pause", "resume", "drain", "stop", "setWorkers"),
			maxWorkers: opt(int({ min: 1 })),
		}),
		out,
	),
	graphListRuns: method(obj({ session: opt(str({ max: 200 })), limit: opt(int({ min: 1, max: 100 })) }), out),
	graphRunSnapshot: method(
		obj({
			runId: str({ max: 200 }),
			kind: opt(str({ max: 40 })),
			state: opt(str({ max: 40 })),
			nodeLimit: opt(int({ min: 1, max: 2000 })),
			activityLimit: opt(int({ min: 1, max: 500 })),
		}),
		out,
	),
	graphCoverageAssets: method(obj({ runId: str({ max: 200 }), limit: opt(int({ min: 1, max: 2000 })) }), out),
	graphIntentControl: method(
		obj({
			runId: str({ max: 200 }),
			intentId: str({ max: 200 }),
			action: oneOf("pause", "resume", "stop", "retry", "steer"),
			message: opt(str({ max: 20_000 })),
			freshConversation: opt(bool()),
		}),
		out,
	),
	graphAddIntent: method(
		obj({
			runId: str({ max: 200 }),
			summary: str({ max: 8000 }),
			assetIds: opt(arr(str(), { max: 100 })),
			priority: opt(int({ min: 0, max: 10 })),
		}),
		out,
	),
	graphAddHint: method(obj({ runId: str({ max: 200 }), text: str({ max: 20_000 }) }), out),
	graphGoalControl: method(
		obj({ runId: str({ max: 200 }), goalId: str({ max: 200 }), action: oneOf("met", "reopen", "abandon") }),
		out,
	),
	graphTodoControl: method(
		obj({ runId: str({ max: 200 }), id: str({ max: 200 }), status: oneOf("pending", "in_progress", "completed") }),
		out,
	),
	graphTraceSearch: method(
		obj({ runId: str({ max: 200 }), query: str({ max: 4000 }), limit: opt(int({ min: 1, max: 200 })) }),
		out,
	),
	graphNodeDetail: method(obj({ runId: str({ max: 200 }), nodeId: str({ max: 200 }) }), out),
	graphGetTrace: method(
		obj({
			runId: str({ max: 200 }),
			node: opt(str({ max: 200 })),
			stepIds: opt(arr(int(), { max: 200 })),
			limit: opt(int({ min: 1, max: 500 })),
			offset: opt(int({ min: 0 })),
			// Take the newest `limit` steps instead of the first `offset`..`offset+limit` ones.
			tail: opt(bool()),
		}),
		out,
	),
	graphExportMarkdown: method(obj({ runId: str({ max: 200 }) }), out),
} as const;

export const GRAPH_METHOD_NAMES = [
	"graphStartRun",
	"graphRunControl",
	"graphListRuns",
	"graphRunSnapshot",
	"graphCoverageAssets",
	"graphIntentControl",
	"graphAddIntent",
	"graphAddHint",
	"graphGoalControl",
	"graphTodoControl",
	"graphTraceSearch",
	"graphNodeDetail",
	"graphGetTrace",
	"graphExportMarkdown",
] as const;
