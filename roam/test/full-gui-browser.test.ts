// Full-page browser E2E: drives the real Cyber GUI in Chromium via openPage clicks/types (no slash commands).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { Browser } from "@earendil-works/pi-roam/v1/testing";
import { DESKTOP, type OpenedPage, openPage, owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { stageRoamPlugin } from "../../test/stage-roam.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

let page: OpenedPage | undefined;
let tempRoot = "";
let stageRoot = "";

afterEach(async () => {
	try {
		await page?.close(context);
	} finally {
		if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
		if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
		page = undefined;
	}
});

function clickInExpr(selectorExpr: string): string {
	return `(() => { const el = ${selectorExpr}; if (!el) return false; el.click(); return true; })()`;
}

async function typeIntoField(browser: Browser, selector: string, value: string): Promise<void> {
	await browser.evaluate(`(() => {
		const el = document.querySelector(${JSON.stringify(selector)});
		if (!el) return false;
		const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(proto, "value").set.call(el, "");
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.focus();
		return true;
	})()`);
	await new Promise((r) => setTimeout(r, 80));
	await browser.type(selector, value);
	await new Promise((r) => setTimeout(r, 120));
}

async function waitUntil(browser: Browser, predicateJs: string, label: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const ok = await browser.evaluate<boolean>(`Boolean(${predicateJs})`);
		if (ok) return;
		await new Promise((r) => setTimeout(r, 300));
	}
	const bodyText = await browser.evaluate<string>("document.body.innerText.slice(0, 1500)");
	throw new Error(`GUI wait timed out for [${label}] after ${timeoutMs}ms. Page text: ${bodyText}`);
}

it("drives Cyber GUI end-to-end in Chromium: welcome engage, scope save/check, custom MCP start/stop and report via GUI buttons", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-full-gui-"));
	const staged = stageRoamPlugin(ROOT, "pi-cyber-gui-stage-");
	stageRoot = staged.stageRoot;

	page = await openPage(
		{ plugins: [staged.stagedDir], as: (srv, ctx) => owner(srv, ctx), viewport: DESKTOP, ownServer: "cyber-gui-e2e" },
		context,
	);
	const browser = page.browser;
	await browser.call("Page.addScriptToEvaluateOnNewDocument", {
		source: `(() => {
			window.__chordErrors = [];
			const orig = console.error.bind(console);
			console.error = (...args) => {
				try {
					if (args[0] === "chord page:") {
						const seen = new WeakSet();
						const str = JSON.stringify(args[1], (k, v) => {
							if (typeof v === "object" && v !== null) {
								if (seen.has(v)) return "[circular]";
								seen.add(v);
								if (v instanceof Error) return { errorMessage: v.message, errorStack: String(v.stack).slice(0, 1500) };
							}
							return v;
						});
						window.__chordErrors.push(str);
					}
				} catch (e) { window.__chordErrors.push("serialize-fail:" + String(e)); }
				return orig(...args);
			};
		})();`,
	});

	const store = await thingsStore(page.server.host, context);
	const thisDevice = (await store.placesIn(store.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice, "This device seeded");
	const madeWs = await store.makeWorkspace(
		{
			kind: "pi.sessions.session",
			workspace: store.pi,
			name: "Cyber GUI E2E",
			input: {
				model: null,
				location: { kind: "folder", location: { machine: thisDevice.thing, folder: tempRoot } },
			},
			by: { kind: "person", person: page.as.person },
		} as never,
		context,
	);
	const sessionWs = typeof madeWs === "string" ? madeWs : (madeWs as { workspace: string }).workspace;

	await page.open(`/at/w/${sessionWs}`);
	await waitUntil(
		browser,
		`!!document.querySelector("[data-cyber-open-hub]") || !!document.querySelector("[data-cyber-composer-hub]")`,
		"hub entry button",
	);
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="rail-new-cyber-btn"]')`,
		"Coding rail New Cyber task button",
		20_000,
	);

	// 1. Open hub modal from header icon button.
	await browser.evaluate(
		clickInExpr(
			`document.querySelector("[data-cyber-open-hub]") || document.querySelector("[data-cyber-composer-hub]")`,
		),
	);
	await waitUntil(browser, `!!document.querySelector("[data-cyber-project-input]")`, "welcome project input");

	// 2. Select pentest mode on welcome card, set project name, create workspace via GUI button.
	await browser.evaluate(clickInExpr(`document.querySelector('[data-cyber-welcome-mode="pentest"]')`));
	await typeIntoField(browser, "[data-cyber-project-input]", "gui-e2e");
	await browser.click("[data-cyber-engage-create]");
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber-tab="scope"]') && !!document.querySelector("[data-cyber-hub]")`,
		"bound hub with tabs",
		45_000,
	);
	await browser.screenshot(join(tempRoot, "01-hub-bound.png"));

	const rootEntries = readdirSync(tempRoot);
	const wsDirName = rootEntries.find((n) => n.startsWith("gui-e2e"));
	assert.ok(wsDirName, `GUI engage created a workspace dir under tempRoot: ${rootEntries.join(", ")}`);
	const wsDir = join(tempRoot, wsDirName);
	assert.ok(existsSync(join(wsDir, "scope.json")), "scope.json exists from GUI engage");

	// 3. Scope tab: add in_scope, save, verify scope.json on disk, run scope checker.
	await browser.click('[data-cyber-tab="scope"]');
	await typeIntoField(browser, "[data-cyber-in-scope-input]", "*.example.com");
	await waitUntil(browser, `!document.querySelector("[data-cyber-in-scope-add]")?.disabled`, "in-scope add enabled");
	await browser.click("[data-cyber-in-scope-add]");
	await waitUntil(browser, `document.body.textContent?.includes("*.example.com")`, "in-scope item shown in list");
	await browser.click("[data-cyber-scope-save]");
	await waitUntil(browser, `document.body.textContent?.includes("授权范围已保存")`, "scope saved notice");
	await typeIntoField(browser, "[data-cyber-check-input]", "api.example.com");
	await waitUntil(browser, `!document.querySelector("[data-cyber-check-run]")?.disabled`, "check button enabled");
	await browser.click("[data-cyber-check-run]");
	await waitUntil(browser, `!!document.querySelector("[data-cyber-check-result]")`, "check result rendered", 20_000);
	const checkText = await browser.evaluate<string>(
		`document.querySelector("[data-cyber-check-result]")?.textContent || ""`,
	);
	assert.ok(checkText.includes("允许"), `scope check allowed example.com subdomain: ${checkText}`);

	// Verify scope.json on disk got updated by server method via GUI button (poll briefly for async write).
	let scopeDisk = "";
	for (let i = 0; i < 20; i++) {
		scopeDisk = (await import("node:fs")).readFileSync(join(wsDir, "scope.json"), "utf8");
		if (scopeDisk.includes("*.example.com")) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	assert.ok(scopeDisk.includes("*.example.com"), `scope.json contains saved GUI item: ${scopeDisk}`);

	// 4. Reverse/MCP tab: add a custom tiny stdio MCP through the GUI form and start it via GUI card button.
	const scriptPath = join(tempRoot, "tiny-gui-mcp.mjs");
	writeFileSync(
		scriptPath,
		`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.id === null) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tiny-test", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping_test", description: "Echo", inputSchema: { type: "object", properties: { value: { type: "string" } } } }] } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "PONG-GUI" }] } });
});
`,
	);
	await browser.click('[data-cyber-tab="mcp"]');
	await typeIntoField(browser, "[data-cyber-custom-name]", "tiny-test");
	await typeIntoField(browser, "[data-cyber-custom-command]", `"${process.execPath}" "${scriptPath}"`);
	await waitUntil(
		browser,
		`!document.querySelector("[data-cyber-custom-mcp-add]")?.disabled`,
		"custom MCP add enabled",
	);
	await browser.click("[data-cyber-custom-mcp-add]");
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber-mcp-card="tiny-test"]')`,
		"custom MCP card from GUI",
	);

	// Ensure tiny-test MCP selected tab refresh first (initial sync covers it).
	await browser.evaluate(
		clickInExpr(`document.querySelector('[data-cyber-mcp-card="tiny-test"] [data-cyber-mcp-start]')`),
	);
	await waitUntil(
		browser,
		`document.querySelector('[data-cyber-mcp-card="tiny-test"] [data-cyber-mcp-status]')?.getAttribute("data-cyber-mcp-status") === "running"`,
		"MCP status running via GUI start",
		45_000,
	);
	await browser.screenshot(join(tempRoot, "02-mcp-running.png"));

	await browser.evaluate(
		clickInExpr(`document.querySelector('[data-cyber-mcp-card="tiny-test"] [data-cyber-mcp-stop]')`),
	);
	await waitUntil(
		browser,
		`document.querySelector('[data-cyber-mcp-card="tiny-test"] [data-cyber-mcp-status]')?.getAttribute("data-cyber-mcp-status") === "stopped"`,
		"MCP status stopped via GUI stop",
		30_000,
	);

	// 5. Ledger tab: refresh and render report via GUI buttons; report markdown appears on disk.
	await browser.click('[data-cyber-tab="ledger"]');
	await browser.click("[data-cyber-ledger-refresh]");
	await waitUntil(browser, `document.body.textContent?.includes("证据已刷新")`, "ledger refresh completed");
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector("[data-cyber-ledger-report]"); return b && !b.disabled && b.getAttribute("aria-busy") !== "true"; })()`,
		"report button enabled",
	);
	await browser.click("[data-cyber-ledger-report]");
	await waitUntil(
		browser,
		`document.body.textContent?.includes("报告已生成")`,
		"report generated notice",
		30_000,
	).catch(async (e) => {
		const noticeText = await browser.evaluate<string>("document.body.textContent || ''");
		throw new Error(`${(e as Error).message}\nNotice-ish: ${noticeText.slice(-1500)}`);
	});
	const reportsDir = join(wsDir, "reports");
	assert.ok(existsSync(reportsDir), "reports/ directory exists on disk");
	const reportFiles = readdirSync(reportsDir).filter((f) => f.endsWith(".md"));
	assert.ok(reportFiles.length > 0, `report markdown written on disk: ${reportFiles.join(",")}`);

	// 6. Swarm dual-graph console via real browser clicks (pause -> manual intent in frontier -> detail -> stop -> export).
	await browser.click('[data-cyber-tab="swarm"]');
	await waitUntil(browser, `!!document.querySelector('[data-cyber="graph-goal-input"]')`, "swarm graph goal input");
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="graph-canvas-view"]')`,
		"swarm graph canvas view is the default sub-tab",
	);
	await typeIntoField(browser, '[data-cyber="graph-goal-input"]', "E2E 双图路径遍历测试");
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="graph-start-btn"]'); return b && !b.disabled; })()`,
		"swarm start enabled",
	);
	await browser.click('[data-cyber="graph-start-btn"]');
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="graph-pause-btn"]'); return b && !b.disabled && document.body.textContent?.includes("运行中"); })()`,
		"swarm started and visible",
		30_000,
	);
	await browser.click('[data-cyber="graph-pause-btn"]');
	await waitUntil(browser, `document.body.textContent?.includes("已暂停")`, "swarm paused via GUI button", 30_000);

	// The steps view is the first sub-tab; the intent list (manual intent input) lives behind "路径与意图".
	await browser.click('[data-cyber="graph-subtab-intents"]');
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="graph-manual-intent-input"]')`,
		"intents sub-tab opened",
	);
	const manualSummary = "E2E手动路径：验证鉴权与越权分支";
	await typeIntoField(browser, '[data-cyber="graph-manual-intent-input"]', manualSummary);
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="graph-manual-intent-btn"]'); return b && !b.disabled; })()`,
		"manual intent button enabled",
	);
	await browser.click('[data-cyber="graph-manual-intent-btn"]');
	await waitUntil(
		browser,
		`Array.from(document.querySelectorAll('[data-cyber="graph-intent-row"]')).some(r => r.textContent?.includes(${JSON.stringify(manualSummary)}))`,
		"manual intent appears in frontier list while paused",
		20_000,
	);
	await browser.screenshot(join(tempRoot, "03-swarm-graph-frontier.png"));

	await browser.evaluate(`(() => {
		const rows = Array.from(document.querySelectorAll('[data-cyber="graph-intent-row"]'));
		const row = rows.find(r => r.textContent?.includes(${JSON.stringify(manualSummary)}));
		const btn = row?.querySelector('[data-cyber="graph-intent-detail"]');
		if (btn) btn.click();
		return !!btn;
	})()`);
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="graph-intent-detail-panel"]')`,
		"intent detail panel opened",
	);
	await browser.click('[data-cyber="graph-detail-close"]');

	await browser.click('[data-cyber="graph-stop-btn"]');
	await waitUntil(
		browser,
		`document.body.textContent?.includes("已终止") || document.body.textContent?.includes("已停止")`,
		"swarm stopped via GUI",
		30_000,
	);

	await browser.click('[data-cyber="graph-subtab-export"]');
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="graph-export-btn"]'); return b && !b.disabled; })()`,
		"export button enabled",
		15_000,
	);
	await browser.click('[data-cyber="graph-export-btn"]');
	await waitUntil(
		browser,
		`(document.querySelector('[data-cyber="graph-export-preview"]')?.value || "").includes(${JSON.stringify(manualSummary)})`,
		"exported markdown preview contains the recorded intent",
		30_000,
	);

	// 7. Home launcher has a native Cyber tile -> opens Cyber task center -> click-only create new Cyber task.
	await page.open("/?app=pi.home.app");
	await waitUntil(
		browser,
		`!!document.querySelector('[data-app-tile="jlan45.cyber.home-tile"]')`,
		"Cyber tile on Pi Roam Home launcher",
		30_000,
	);
	await browser.click('[data-app-tile="jlan45.cyber.home-tile"]');
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="home-cyber-app"]')`,
		"Cyber home app view opened from Home tile",
		30_000,
	);
	await browser.screenshot(join(tempRoot, "04-home-cyber-app.png"));

	const homeParent = join(tempRoot, "home-entry-parent");
	mkdirSync(homeParent, { recursive: true });
	await typeIntoField(browser, '[data-cyber="home-task-name"]', "home-entry-e2e");
	await typeIntoField(browser, '[data-cyber="home-task-folder"]', homeParent);
	await typeIntoField(browser, '[data-cyber="home-task-scope"]', "*.homecyber.example, api.homecyber.example");
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="home-task-submit"]'); return b && !b.disabled; })()`,
		"home create submit enabled",
		15_000,
	);
	await browser.click('[data-cyber="home-task-submit"]');
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber-tab="scope"]') && !document.querySelector('[data-cyber="home-cyber-app"]')`,
		"landed on newly created Cyber task console",
		60_000,
	);
	await browser.screenshot(join(tempRoot, "05-home-created-cyber-task.png"));

	// Verify scope.json on disk under the chosen parent directory contains the initial in_scope from the Home form.
	let foundScopeContent = "";
	const findScopeFile = (dir: string, depth: number): string | null => {
		if (depth > 5) return null;
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, ent.name);
			if (ent.isFile() && ent.name === "scope.json") return full;
			if (ent.isDirectory()) {
				const sub = findScopeFile(full, depth + 1);
				if (sub) return sub;
			}
		}
		return null;
	};
	const scopePath = findScopeFile(homeParent, 0);
	assert.ok(scopePath, `scope.json created under ${homeParent}`);
	for (let i = 0; i < 20; i++) {
		foundScopeContent = readFileSync(scopePath, "utf8");
		if (foundScopeContent.includes("homecyber.example")) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	assert.ok(
		foundScopeContent.includes("homecyber.example"),
		`initial scope saved to scope.json: ${foundScopeContent.slice(0, 400)}`,
	);

	// Regression for the user-reported stuck banner: choosing "会话聊天页" (afterOpen=session) must also auto-open.
	await page.open("/?app=jlan45.cyber.app");
	await waitUntil(
		browser,
		`!!document.querySelector('[data-cyber="home-task-after-open"]')`,
		"Cyber home app reopened",
		30_000,
	);
	await typeIntoField(browser, '[data-cyber="home-task-name"]', "home-entry-session-e2e");
	await typeIntoField(browser, '[data-cyber="home-task-folder"]', homeParent);
	await browser.evaluate(`(() => {
		const trigger = document.querySelector('[data-cyber="home-task-after-open"]');
		if (!trigger) return false;
		trigger.click();
		return true;
	})()`);
	await new Promise((r) => setTimeout(r, 400));
	await browser.evaluate(`(() => {
		const item = document.querySelector('[data-cyber-option="session"]');
		if (!item) return false;
		item.click();
		return true;
	})()`);
	await new Promise((r) => setTimeout(r, 300));
	await waitUntil(
		browser,
		`(() => { const b = document.querySelector('[data-cyber="home-task-submit"]'); return b && !b.disabled; })()`,
		"second home create submit enabled",
		15_000,
	);
	await browser.click('[data-cyber="home-task-submit"]');
	await waitUntil(
		browser,
		`!document.querySelector('[data-cyber="home-cyber-app"]') && location.pathname.includes("/w/")`,
		"auto-navigated to session chat page (afterOpen=session)",
		45_000,
	);

	const details = await browser.evaluate<string[]>("window.__chordErrors || []");
	assert.equal(
		browser.errors.length,
		0,
		`browser reported errors:\n${details.join("\n---\n")}\nraw: ${browser.errors.join(" | ")}`,
	);
});
