// The Cyber side panes' pieces (`RouteShape`, target-api.md §20/§21). Two entries, as the official panes are each one
// thing: `control` is the Cyber settings and control pages (mode, scope, targets, tools, evidence), `swarm` the swarm
// display (its graph, tree, steps…). Each is a tab per piece (`tabs: "each"`), so the swarm graph can sit in a pane of
// its own beside the chat while the scope form stays in another; `~side/jlan45.cyber.control/<page>` and
// `~side/jlan45.cyber.swarm/<view>` name one. Pure: no React, no Node.

import type { RouteShape } from "@earendil-works/pi-roam/v1/web";

/** The settings and control pages, in the order the control pane's strip shows them. */
export type ControlTabId = "overview" | "scope" | "targets" | "ledger" | "mcp";

export const CONTROL_TABS: readonly { readonly id: ControlTabId; readonly label: string }[] = [
	{ id: "overview", label: "概览" },
	{ id: "scope", label: "范围护栏" },
	{ id: "targets", label: "目标与执行" },
	{ id: "ledger", label: "证据" },
	{ id: "mcp", label: "逆向工具" },
];

/** Every page of the hub's modal (no session area): the control pages, then the swarm display in place. */
export type HubTabId = ControlTabId | "swarm";

export const TAB_ITEMS: readonly { readonly id: HubTabId; readonly label: string }[] = [
	...CONTROL_TABS,
	{ id: "swarm", label: "蜂群协同" },
];

/** The swarm display's views, in the order its strip shows them. */
export type SwarmViewId = "graph" | "tree" | "steps" | "intents" | "coverage" | "chain" | "traces" | "export";

export const SWARM_VIEWS: readonly { readonly id: SwarmViewId; readonly label: string }[] = [
	{ id: "graph", label: "图谱画板" },
	{ id: "tree", label: "图谱树" },
	{ id: "steps", label: "工作步骤" },
	{ id: "intents", label: "路径与意图" },
	{ id: "coverage", label: "覆盖与资产" },
	{ id: "chain", label: "血缘链与计划" },
	{ id: "traces", label: "过程检索与账本" },
	{ id: "export", label: "导出记录" },
];

/** What a control tab shows; its start is the overview, spelled `overview` like any page, so every opening names one tab. */
export type CyberControlSpot = { readonly tab: ControlTabId };
export const CYBER_CONTROL_START: CyberControlSpot = { tab: "overview" };

/** What a swarm tab shows; its start is the graph board. */
export type CyberSwarmSpot = { readonly view: SwarmViewId };
export const CYBER_SWARM_START: CyberSwarmSpot = { view: "graph" };

/** The control pane's route shape: `<page>`. */
export const cyberControlRoute: RouteShape<CyberControlSpot | undefined> = {
	parse: (segments) => {
		if (segments.length === 0) return { value: CYBER_CONTROL_START, inner: [] };
		if (segments.length > 1) return undefined;
		const tab = CONTROL_TABS.find((item) => item.id === segments[0])?.id;
		return tab === undefined ? undefined : { value: { tab }, inner: [] };
	},
	format: (spot) => [(spot ?? CYBER_CONTROL_START).tab],
};

/** The swarm pane's route shape: `<view>`. */
export const cyberSwarmRoute: RouteShape<CyberSwarmSpot | undefined> = {
	parse: (segments) => {
		if (segments.length === 0) return { value: CYBER_SWARM_START, inner: [] };
		if (segments.length > 1) return undefined;
		const view = SWARM_VIEWS.find((item) => item.id === segments[0])?.id;
		return view === undefined ? undefined : { value: { view }, inner: [] };
	},
	format: (spot) => [(spot ?? CYBER_SWARM_START).view],
};

/** A tab's title in the area's tab strip (`tabTitle`): its page's or view's name; none where the piece is not one. */
export function cyberControlTitle(spot: CyberControlSpot | undefined): string | undefined {
	return CONTROL_TABS.find((item) => item.id === (spot ?? CYBER_CONTROL_START).tab)?.label;
}

export function cyberSwarmTitle(spot: CyberSwarmSpot | undefined): string | undefined {
	return SWARM_VIEWS.find((item) => item.id === (spot ?? CYBER_SWARM_START).view)?.label;
}
