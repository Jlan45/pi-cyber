// Data-only contracts shared by every host facet and by other plugins. Never import node:fs, pi-coding-agent or ssh2 here.

import {
	arr,
	bool,
	editor,
	type IdOf,
	method,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { cyberPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const CYBER_MODES = ["off", "pentest", "reverse", "attribution", "remediation"] as const;
export type CyberMode = (typeof CYBER_MODES)[number];
export const CyberMode = oneOf(...CYBER_MODES);

export const CyberTargetEntry = obj({
	name: str({ max: 512 }),
	kind: opt(oneOf("file", "directory")),
	path: str({ max: 4096 }),
	sourcePath: opt(str({ max: 4096 })),
	addedAt: str({ max: 64 }),
});
export type CyberTargetEntry = Static<typeof CyberTargetEntry>;

/** All live Cyber state of one session, stored as one thing value so updates are atomic. */
export const CyberStateData = obj({
	mode: CyberMode,
	workspaceDir: str({ max: 4096 }),
	engagementName: str({ max: 256 }),
	runtimeName: str({ max: 256 }),
	machineId: str({ max: 200 }),
	inScope: arr(str({ max: 2048 }), { max: 2000 }),
	outOfScope: arr(str({ max: 2048 }), { max: 2000 }),
	allowAlways: arr(str({ max: 2048 }), { max: 2000 }),
	authorization: oneOf("explicit", "assumed", "unknown"),
	noiseProfile: oneOf("quiet", "balanced", "aggressive"),
	enforcement: oneOf("confirm", "block", "prompt-only"),
	scopeNotes: str({ max: 20_000 }),
	targets: arr(CyberTargetEntry, { max: 500 }),
	swarmRunId: str({ max: 120 }),
	swarmStatus: oneOf("idle", "running", "completed", "failed", "cancelled"),
	swarmSummary: str({ max: 20_000 }),
});
export type CyberStateData = Static<typeof CyberStateData>;

export const DEFAULT_CYBER_STATE: CyberStateData = {
	mode: "off",
	workspaceDir: "",
	engagementName: "",
	runtimeName: "local",
	machineId: "",
	inScope: [],
	outOfScope: [],
	allowAlways: [],
	authorization: "explicit",
	noiseProfile: "balanced",
	enforcement: "confirm",
	scopeNotes: "",
	targets: [],
	swarmRunId: "",
	swarmStatus: "idle",
	swarmSummary: "",
};

export const CyberEnterInput = obj({
	mode: oneOf("pentest", "reverse", "attribution", "remediation"),
	workspaceDir: str({ max: 4096 }),
	engagementName: str({ max: 256 }),
	machineId: opt(str({ max: 200 })),
	runtimeName: opt(str({ max: 256 })),
});
export type CyberEnterInput = Static<typeof CyberEnterInput>;

export const CyberScopeChange = obj({
	inScope: opt(arr(str({ max: 2048 }), { max: 2000 })),
	outOfScope: opt(arr(str({ max: 2048 }), { max: 2000 })),
	allowAlways: opt(arr(str({ max: 2048 }), { max: 2000 })),
	authorization: opt(oneOf("explicit", "assumed", "unknown")),
	noiseProfile: opt(oneOf("quiet", "balanced", "aggressive")),
	enforcement: opt(oneOf("confirm", "block", "prompt-only")),
	notes: opt(str({ max: 20_000 })),
});
export type CyberScopeChange = Static<typeof CyberScopeChange>;

export const CyberScopeData = obj({
	engagement: str(),
	authorization: oneOf("explicit", "assumed", "unknown"),
	in_scope: arr(str()),
	out_of_scope: arr(str()),
	notes: str(),
	noise_profile: oneOf("quiet", "balanced", "aggressive"),
	enforcement: oneOf("confirm", "block", "prompt-only"),
	allow_always: arr(str()),
});

export const CyberStateMethodResult = CyberStateData;

export const CyberSessionKind = cyberPlugin.thing("session", {
	version: 1,
	override: true,
	make: { atLeast: { people: editor, agents: editor } },
	state: { cyber: CyberStateData },
	methods: {
		enter: method(CyberEnterInput, CyberStateMethodResult),
		setMode: method(obj({ mode: CyberMode }), CyberStateMethodResult),
		off: method(obj({}), CyberStateMethodResult),
		setScope: method(CyberScopeChange, CyberStateMethodResult),
		setRuntime: method(
			obj({ runtimeName: str({ max: 256 }), machineId: opt(str({ max: 200 })) }),
			CyberStateMethodResult,
		),
		addTarget: method(obj({ target: CyberTargetEntry }), CyberStateMethodResult),
		reportSwarm: method(
			obj({
				runId: str({ max: 120 }),
				status: oneOf("idle", "running", "completed", "failed", "cancelled"),
				summary: str({ max: 20_000 }),
			}),
			CyberStateMethodResult,
		),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["cyber"], atLeast: viewer },
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "enter", "setMode", "off", "setScope", "setRuntime", "addTarget", "reportSwarm"],
			atLeast: { people: editor, agents: editor },
		},
	},
	input: obj({
		mode: opt(CyberMode),
		workspaceDir: opt(str({ max: 4096 })),
		engagementName: opt(str({ max: 256 })),
	}),
});

export type CyberSessionThingId = IdOf<typeof CyberSessionKind>;
export const CyberSessionThingIdSchema = str<CyberSessionThingId>();

/** One Cyber session's main view and side control panel. */
export const CyberView = cyberPlugin.view("session");

/** Asked by a beforeTool gate before running an out-of-scope or noisy bash command. */
export const CyberBashApproval = cyberPlugin.request("bash-approval", {
	version: 1,
	input: obj({
		command: str({ max: 20_000 }),
		reason: str({ max: 2_000 }),
		kind: oneOf("scope", "noise"),
		targets: arr(str({ max: 500 }), { max: 100 }),
		workspaceDir: str({ max: 4096 }),
	}),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("bashApprovalTitle"),
	describe: ({ command }) => command.slice(0, 300),
	waiting: "Waiting for a person to approve or refuse the command",
});

/** Asked by pentest_set_scope (unless skip_confirm) before replacing scope.json. */
export const CyberScopeApproval = cyberPlugin.request("scope-confirm", {
	version: 1,
	input: obj({
		summary: str({ max: 4_000 }),
		inScope: arr(str(), { max: 2000 }),
		outOfScope: arr(str(), { max: 2000 }),
		notes: str({ max: 20_000 }),
	}),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("scopeApprovalTitle"),
	describe: ({ summary }) => summary.slice(0, 300),
	waiting: "Waiting for a person to confirm the scope change",
});
