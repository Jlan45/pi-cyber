import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CYBER_CONTROL_START,
	CYBER_SWARM_START,
	cyberControlRoute,
	cyberControlTitle,
	cyberSwarmRoute,
	cyberSwarmTitle,
} from "../roam/lib/web/cyber-pane-route.ts";

describe("cyber side pane routes (settings apart from the swarm display, a tab per piece)", () => {
	it("reads the control pane's pages from its piece, refusing the swarm page and anything else", () => {
		assert.deepEqual(cyberControlRoute.parse([]), { value: CYBER_CONTROL_START, inner: [] });
		assert.deepEqual(cyberControlRoute.parse(["scope"]), { value: { tab: "scope" }, inner: [] });
		assert.equal(cyberControlRoute.parse(["swarm"]), undefined);
		assert.equal(cyberControlRoute.parse(["graph"]), undefined);
		assert.equal(cyberControlRoute.parse(["scope", "extra"]), undefined);
	});

	it("reads the swarm pane's views from its piece, refusing a control page and anything else", () => {
		assert.deepEqual(cyberSwarmRoute.parse([]), { value: CYBER_SWARM_START, inner: [] });
		assert.deepEqual(cyberSwarmRoute.parse(["steps"]), { value: { view: "steps" }, inner: [] });
		assert.equal(cyberSwarmRoute.parse(["ledger"]), undefined);
		assert.equal(cyberSwarmRoute.parse(["graph", "x"]), undefined);
	});

	it("writes back what it read, the start spelled like any page", () => {
		assert.deepEqual(cyberControlRoute.format(undefined), ["overview"]);
		assert.deepEqual(cyberControlRoute.format({ tab: "ledger" }), ["ledger"]);
		assert.deepEqual(cyberSwarmRoute.format(undefined), ["graph"]);
		assert.deepEqual(cyberSwarmRoute.format({ view: "tree" }), ["tree"]);
	});

	it("titles a tab by its page or view", () => {
		assert.equal(cyberControlTitle({ tab: "ledger" }), "证据");
		assert.equal(cyberControlTitle(undefined), "概览");
		assert.equal(cyberSwarmTitle({ view: "steps" }), "工作步骤");
		assert.equal(cyberSwarmTitle(undefined), "图谱画板");
	});
});
