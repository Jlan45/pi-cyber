// Browser component tests (run inside Chromium on a real Pi Roam server via componentPage).
// Proves: GUI workspace engagement, mode switching, scope list editing/save/check, MCP catalog & custom MCP cards,
// swarm dual-graph console tabs, ledger refresh & Markdown report generation, Viewer permission gating, and Welcome creation.
import assert from "node:assert/strict";
import { it } from "node:test";
import { type ComponentPage, closePage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import type { GuiEngageInput } from "../contract.ts";
import { CyberSessionKind, CyberView } from "../contract.ts";
import { WelcomeScreen } from "../lib/web/welcome.tsx";

function el<T extends HTMLElement = HTMLElement>(selector: string): T {
	const found = document.querySelector<T>(selector);
	assert.ok(found, `Expected element matching ${selector}`);
	return found;
}

async function click(page: ComponentPage, selector: string) {
	const node = el(selector);
	await page.user.click(node);
}

async function typeInto(page: ComponentPage, selector: string, text: string) {
	const input = el<HTMLInputElement>(selector);
	await page.user.clear(input);
	await page.user.type(input, text);
}

it("drives workspace engage, mode switch, scope save/check, MCP cards, swarm graph panel tabs, ledger and viewer gating", async () => {
	try {
		const page = await componentPage({ as: "editor" });
		const rootParent = `/tmp/pi-cyber-gui-test-${Date.now()}`;
		const thing = await page.make(CyberSessionKind, {
			name: "UITestCyber",
			input: { mode: "pentest", engagementName: "ui-test" },
		});
		page.show(thing, CyberView);

		await waitFor(() => el("[data-cyber-hub]"), { timeout: 15_000 });
		await typeInto(page, "[data-cyber-inline-root]", rootParent);
		await click(page, "[data-cyber-inline-engage]");
		await page.screen.findByText(/已进入「渗透测试」模式/, undefined, { timeout: 20_000 });
		await waitFor(() => assert.equal(el("[data-cyber-mode-badge]").textContent, "渗透"), { timeout: 10_000 });

		// Mode switch roundtrip.
		await click(page, '[data-cyber-mode-button="reverse"]');
		await waitFor(() => assert.equal(el("[data-cyber-mode-badge]").textContent, "逆向"), { timeout: 15_000 });
		await click(page, '[data-cyber-mode-button="pentest"]');
		await waitFor(() => assert.equal(el("[data-cyber-mode-badge]").textContent, "渗透"), { timeout: 15_000 });

		// Scope list add + save to scope.json + live scope check.
		await click(page, '[data-cyber-tab="scope"]');
		await typeInto(page, "[data-cyber-in-scope-input]", "example.com");
		await click(page, "[data-cyber-in-scope-add]");
		await click(page, "[data-cyber-scope-save]");
		await page.screen.findByText(/授权范围已保存/, undefined, { timeout: 15_000 });

		await typeInto(page, "[data-cyber-check-input]", "example.com");
		await click(page, "[data-cyber-check-run]");
		await waitFor(
			() => {
				assert.ok(el("[data-cyber-check-result]").textContent?.includes("允许"));
			},
			{ timeout: 15_000 },
		);
		await typeInto(page, "[data-cyber-check-input]", "not-in-scope.invalid");
		await click(page, "[data-cyber-check-run]");
		await waitFor(
			() => {
				assert.ok(el("[data-cyber-check-result]").textContent?.includes("拒绝"));
			},
			{ timeout: 15_000 },
		);

		// MCP catalog cards render and custom MCP can be added through the form.
		await click(page, '[data-cyber-tab="mcp"]');
		el('[data-cyber-mcp-card="ghidra"]');
		el('[data-cyber-mcp-card="ida-pro"]');
		await typeInto(page, "[data-cyber-custom-name]", "ui-custom-mcp");
		await typeInto(page, "[data-cyber-custom-command]", "echo mcp-server");
		await click(page, "[data-cyber-custom-mcp-add]");
		await waitFor(() => el('[data-cyber-mcp-card="ui-custom-mcp"]'), { timeout: 15_000 });

		// Swarm dual-graph console renders controls and click-switches sub-tabs without commands.
		await click(page, '[data-cyber-tab="swarm"]');
		await waitFor(() => el('[data-cyber="graph-goal-input"]'), { timeout: 10_000 });
		// Graph canvas (dots and links) is the first default sub-tab; tree and steps views sit next to it.
		await waitFor(() => el('[data-cyber="graph-canvas-view"]'), { timeout: 10_000 });
		el('[data-cyber="graph-subtab-tree"]');
		el('[data-cyber="graph-subtab-steps"]');
		await click(page, '[data-cyber="graph-subtab-steps"]');
		await waitFor(() => el('[data-cyber="graph-steps-view"]'), { timeout: 10_000 });
		await typeInto(page, '[data-cyber="graph-goal-input"]', "验证登录接口与会话安全");
		assert.ok(el<HTMLTextAreaElement>('[data-cyber="graph-goal-input"]').value.includes("会话安全"));
		await click(page, '[data-cyber="graph-subtab-coverage"]');
		await page.screen.findByText(/ARTEX 口径/, undefined, { timeout: 10_000 });
		await click(page, '[data-cyber="graph-subtab-chain"]');
		await click(page, '[data-cyber="graph-subtab-intents"]');
		await waitFor(() => el('[data-cyber="graph-manual-intent-input"]'), { timeout: 10_000 });

		// Ledger refresh and Markdown report rendering on the real workspace.
		await click(page, '[data-cyber-tab="ledger"]');
		await click(page, "[data-cyber-ledger-refresh]");
		await page.screen.findByText(/证据已刷新/, undefined, { timeout: 15_000 });
		await click(page, "[data-cyber-ledger-report]");
		await page.screen.findByText(/报告已生成：.*\.md/, undefined, { timeout: 20_000 });

		// Full-window Modal opens and closes cleanly.
		await click(page, "[data-cyber-expand-hub]");
		await page.screen.findByText("Cyber 安全工作台 · 放大视图", undefined, { timeout: 10_000 });
		await click(page, '[aria-label="关闭 Cyber 窗口"]');
		await waitFor(() => assert.equal(page.screen.queryByText("Cyber 安全工作台 · 放大视图"), null), {
			timeout: 10_000,
		});

		// Revoking editor to viewer hides edit capability and disables scope save.
		await page.setRole("viewer");
		await page.screen.findByText("当前账号在该工作区没有修改权限（需要 Edit 权限）。", undefined, {
			timeout: 15_000,
		});
		await click(page, '[data-cyber-tab="scope"]');
		await waitFor(() => assert.equal(el<HTMLButtonElement>("[data-cyber-scope-save]").disabled, true), {
			timeout: 15_000,
		});
	} finally {
		await closePage();
	}
});

it("WelcomeScreen picks reverse card and creates a CyberSessionKind thing via GUI only", async () => {
	try {
		const page = await componentPage({ as: "editor" });
		const calls: GuiEngageInput[] = [];
		page.render(
			<WelcomeScreen
				workspace={page.team}
				defaultMachineId="local"
				machines={[]}
				onEngageStarted={(args) => {
					calls.push(args);
				}}
			/>,
		);

		await page.loaded();
		await waitFor(() => el('[data-cyber-welcome-mode="reverse"]'), { timeout: 15_000 });
		await click(page, '[data-cyber-welcome-mode="reverse"]');
		await waitFor(
			() => assert.equal(el<HTMLInputElement>("[data-cyber-project-input]").value, "reverse-engagement"),
			{
				timeout: 10_000,
			},
		);
		await typeInto(page, "[data-cyber-target-input]", "~/app.apk");
		await click(page, "[data-cyber-engage-create]");

		await waitFor(() => assert.equal(calls.length, 1), { timeout: 20_000 });
		assert.equal(calls[0]?.mode, "reverse");
		assert.equal(calls[0]?.name, "reverse-engagement");
		assert.equal(calls[0]?.targetPath, "~/app.apk");
		assert.equal(calls[0]?.machine, "local");
	} finally {
		await closePage();
	}
});
