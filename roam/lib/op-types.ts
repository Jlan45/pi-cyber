// Shared operation kinds and payloads between the Web GUI (enqueueOp) and worker operation runner.
// Pure data + helpers only: safe for browser and worker bundles.

export const OP = {
	mcpRefresh: "mcp.refresh",
	mcpStart: "mcp.start",
	mcpStop: "mcp.stop",
	mcpReload: "mcp.reload",
	mcpCheck: "mcp.check",
	swarmDispatch: "swarm.dispatch",
	swarmRefresh: "swarm.refresh",
	swarmCancel: "swarm.cancel",
	swarmDirective: "swarm.directive",
	swarmProposal: "swarm.proposal",
} as const;

export interface McpOpPayload {
	name?: string;
	targetName?: string;
}

export interface SwarmTaskDraftPayload {
	role: string;
	title: string;
	prompt: string;
	subScopeText?: string;
	targetName?: string;
	focusArea?: string;
}

export interface SwarmDispatchPayload {
	goal: string;
	tasks: SwarmTaskDraftPayload[];
	maxConcurrency?: number;
	defaultModel?: string;
	thinkingLevel?: string;
}

export interface SwarmRefreshPayload {
	runId?: string;
}

export interface SwarmCancelPayload {
	runId?: string;
	workerId?: string;
}

export interface SwarmDirectivePayload {
	runId?: string;
	message: string;
	targetWorker?: string;
	priority?: "high" | "normal";
}

export interface SwarmProposalPayload {
	runId?: string;
	seq: number;
	decision: "applied" | "rejected";
}

export interface QueuedOpInput {
	kind: string;
	payload: string;
}

const make = (kind: string, value: unknown): QueuedOpInput => ({ kind, payload: JSON.stringify(value ?? {}) });

export const makeOp = {
	mcpRefresh: (): QueuedOpInput => make(OP.mcpRefresh, {}),
	mcpStart: (name: string, targetName?: string): QueuedOpInput =>
		make(OP.mcpStart, targetName ? { name, targetName } : { name }),
	mcpStop: (name: string): QueuedOpInput => make(OP.mcpStop, { name }),
	mcpReload: (name: string, targetName?: string): QueuedOpInput =>
		make(OP.mcpReload, targetName ? { name, targetName } : { name }),
	/** Omit name to check every configured reverse/custom MCP sequentially. */
	mcpCheck: (name?: string): QueuedOpInput => make(OP.mcpCheck, name ? { name } : {}),
	swarmDispatch: (input: SwarmDispatchPayload): QueuedOpInput => make(OP.swarmDispatch, input),
	swarmRefresh: (runId?: string): QueuedOpInput => make(OP.swarmRefresh, runId ? { runId } : {}),
	swarmCancel: (runId?: string, workerId?: string): QueuedOpInput =>
		make(OP.swarmCancel, { ...(runId ? { runId } : {}), ...(workerId ? { workerId } : {}) }),
	swarmDirective: (input: SwarmDirectivePayload): QueuedOpInput => make(OP.swarmDirective, input),
	swarmProposal: (input: SwarmProposalPayload): QueuedOpInput => make(OP.swarmProposal, input),
};
