// Texts people read in Pi Roam: tick labels, kind and view titles, buttons, request titles and cards.

import { cyberPlugin } from "./plugin.ts";

export const messages = cyberPlugin.messages({
	en: {
		kindTitle: "Cyber session",
		view: "Cyber workspace",
		sideTitle: "Cyber control",
		sideRouteLabel: "Cyber",
		hudLabel: "Cyber mode",
		suggestionTitle: "Cyber commands",
		tickRead: "See Cyber workspace and scope",
		tickUse: "Use Cyber tools in this session",
		tickEdit: "Change Cyber mode, workspace and scope",
		setMode: "Switch mode",
		off: "Leave Cyber mode",
		bashApprovalTitle: "Run pentest command outside normal scope rules?",
		scopeApprovalTitle: "Apply new pentest scope?",
		approvalWaiting: "Waiting for a person to answer",
		allow: "Allow",
		deny: "Deny",
		apply: "Apply scope",
		enterPentest: "Enter pentest mode",
		enterReverse: "Enter reverse mode",
		saveScope: "Save scope",
	},
});
