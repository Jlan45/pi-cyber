import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CYBER_PANE_START, cyberPaneRoute, cyberPaneTitle } from "../roam/lib/web/cyber-pane-route.ts";

describe("cyber pane route (a tab per Cyber page)", () => {
	it("reads the overview from its start and a page from the piece, refusing what is not a page", () => {
		assert.deepEqual(cyberPaneRoute.parse([]), { value: CYBER_PANE_START, inner: [] });
		assert.deepEqual(cyberPaneRoute.parse(["swarm"]), { value: { tab: "swarm" }, inner: [] });
		assert.equal(cyberPaneRoute.parse(["nope"]), undefined);
		assert.equal(cyberPaneRoute.parse(["swarm", "extra"]), undefined);
	});

	it("writes back what it read", () => {
		assert.deepEqual(cyberPaneRoute.format(undefined), ["overview"]);
		assert.deepEqual(cyberPaneRoute.format({ tab: "ledger" }), ["ledger"]);
		assert.deepEqual(cyberPaneRoute.format(CYBER_PANE_START), ["overview"]);
	});

	it("titles a tab by its page", () => {
		assert.equal(cyberPaneTitle({ tab: "swarm" }), "蜂群协同");
		assert.equal(cyberPaneTitle(CYBER_PANE_START), "概览");
	});
});
