// The Cyber side pane's piece (a `RouteShape`, target-api.md §20/§21): which Cyber page the tab shows. A tab per piece
// (`tabs: "each"`), so "证据" and "蜂群协同" open as tabs of their own in the session's area, each draggable into a pane
// of its own; the address `~side/jlan45.cyber.control/<tab>` names one. Pure: no React, no Node.

import type { RouteShape } from "@earendil-works/pi-roam/v1/web";
/** The Cyber hub's pages, in the order its tab strip shows them. */
export type HubTabId = "overview" | "scope" | "targets" | "ledger" | "mcp" | "swarm";

export const TAB_ITEMS: readonly { readonly id: HubTabId; readonly label: string }[] = [
	{ id: "overview", label: "概览" },
	{ id: "scope", label: "范围护栏" },
	{ id: "targets", label: "目标与执行" },
	{ id: "ledger", label: "证据" },
	{ id: "mcp", label: "逆向工具" },
	{ id: "swarm", label: "蜂群协同" },
];

/** What a Cyber tab shows: one of the hub's pages. The start is the overview, spelled `overview` like any page, so the pane
 * opens, the "+" menu and a press on "概览" all name the one tab. */
export type CyberPaneSpot = { readonly tab: HubTabId };

export const CYBER_PANE_START: CyberPaneSpot = { tab: "overview" };

/** The Cyber pane's route shape: `<tab>`; no segments (an older address, the pane's start) read as the overview. */
export const cyberPaneRoute: RouteShape<CyberPaneSpot | undefined> = {
	parse: (segments) => {
		if (segments.length === 0) return { value: CYBER_PANE_START, inner: [] };
		// The pane hosts nothing below its page: a longer piece is not one of its addresses.
		if (segments.length > 1) return undefined;
		const tab = TAB_ITEMS.find((item) => item.id === segments[0])?.id;
		return tab === undefined ? undefined : { value: { tab }, inner: [] };
	},
	format: (spot) => [(spot ?? CYBER_PANE_START).tab],
};

/** The tab's title in the area's tab strip (`tabTitle`): its page's name; none where the piece is not one. */
export function cyberPaneTitle(spot: CyberPaneSpot | undefined): string | undefined {
	return TAB_ITEMS.find((item) => item.id === spot?.tab)?.label;
}
