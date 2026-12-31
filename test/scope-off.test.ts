import assert from "node:assert/strict";
import { it } from "node:test";
import { defaultScope } from "../roam/lib/core/scope-core.ts";
import { evaluatePentestWorkerBashGuard } from "../roam/lib/core/role-core.ts";
import { outOfScopeAnchorHosts } from "../roam/lib/graph/rules.ts";
import { mergeScopeOverride } from "../roam/lib/scope-live.ts";

it("scope off switch disables host/anchor blocking; allow_always no longer exempts anchor targets under block", () => {
	const scope = defaultScope("eng");
	scope.in_scope = ["victim.example.com"];
	scope.allow_always = ["github.com"];

	const curlCmd = "curl https://raw.githubusercontent.com/a/b/c.py";
	const ghAsset = { domain: "github.com", ip: "", url: "https://github.com" };
	const otherAsset = { domain: "evil.example.org", ip: "", url: "https://evil.example.org" };

	// off: neither bash nor anchors are blocked by scope
	assert.equal(evaluatePentestWorkerBashGuard({ command: curlCmd, scope }).allowed, true);
	assert.deepEqual(outOfScopeAnchorHosts(scope, [ghAsset, otherAsset]), []);

	// block: bash enforces scope, anchors enforce in_scope even if host is in allow_always (github is infra, not target)
	const blockScope = { ...scope, enforcement: "block" as const };
	assert.equal(evaluatePentestWorkerBashGuard({ command: curlCmd, scope: blockScope }).allowed, false);
	assert.deepEqual(outOfScopeAnchorHosts(blockScope, [ghAsset]), ["github.com"]);
	assert.deepEqual(outOfScopeAnchorHosts(blockScope, [{ domain: "victim.example.com", ip: "", url: "" }]), []);
});

it("mergeScopeOverride picks up manual scope.json enforcement edits and ignores invalid JSON", () => {
	const base = defaultScope("x");
	base.in_scope = ["in.example.com"];
	base.enforcement = "confirm";
	const merged = mergeScopeOverride(base, JSON.stringify({ in_scope: ["in.example.com"], enforcement: "off" }));
	assert.equal(merged.enforcement, "off");
	assert.deepEqual(merged.in_scope, ["in.example.com"]);
	assert.equal(mergeScopeOverride(base, "not json").enforcement, "confirm");
	assert.equal(mergeScopeOverride(base, null).enforcement, "confirm");
	// A legacy scope.json without an enforcement field must NOT clobber memory state back to off
	assert.equal(mergeScopeOverride(base, JSON.stringify({ in_scope: ["in.example.com"] })).enforcement, "confirm");
	// allow_always in memory survives when the file doesn't mention it
	const withAllow = { ...base, allow_always: ["github.com"] };
	assert.deepEqual(mergeScopeOverride(withAllow, JSON.stringify({ in_scope: ["a.com"] })).allow_always, ["github.com"]);
});
