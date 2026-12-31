import assert from "node:assert/strict";
import { it } from "node:test";
import { closePage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { CyberSessionKind, CyberView } from "../contract.ts";

it("renders CyberSession view against real server, switches mode, and follows Viewer role permissions", async () => {
	try {
		const page = await componentPage({ as: "editor" });
		const thing = await page.make(CyberSessionKind, {
			name: "UITestCyber",
			input: { mode: "pentest", workspaceDir: "/tmp/ui-cyber", engagementName: "ui-test" },
		});
		page.show(thing, CyberView);

		await page.screen.findByRole("button", { name: "逆向模式" });
		const badgeText = () => document.querySelector("[data-cyber-mode-badge]")?.textContent ?? "";
		await waitFor(() => assert.equal(badgeText(), "渗透"));

		await page.user.click(await page.screen.findByRole("button", { name: "逆向模式" }));
		await waitFor(() => assert.equal(badgeText(), "逆向"));
		// Scope editor only shows in pentest mode.
		await waitFor(() => assert.ok(page.screen.queryByRole("button", { name: "保存授权范围" }) === null));

		await page.user.click(await page.screen.findByRole("button", { name: "渗透模式" }));
		await page.screen.findByRole("button", { name: "保存授权范围" });
		await waitFor(() => assert.equal(badgeText(), "渗透"));

		// Revoking editor to viewer removes edit capability live.
		await page.setRole("viewer");
		await page.screen.findByText("当前账号在该工作区没有修改权限（需要 Edit 权限）。");
	} finally {
		await closePage();
	}
});
