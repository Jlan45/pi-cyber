import { Button, IconButton } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	appView,
	command,
	inEffectOf,
	PolicyIcon,
	type Read,
	requestForm,
	TerminalIcon,
	type ThingViewProps,
	thingPage,
	useAction,
	useCommand,
	useHeld,
	useThings,
	workspacePage,
} from "@earendil-works/pi-roam/v1/web";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { homePart } from "@earendil-works/pi-roam/v1/web/home";
import {
	type ComposerButtonProps,
	composerPart,
	SessionParts,
	sidePart,
	type TextItem,
	type TextSourceProps,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo, useState } from "react";
import {
	CyberApp,
	CyberBashApproval,
	CyberScopeApproval,
	CyberSessionKind,
	CyberTaskHub,
	CyberView,
} from "./contract.ts";
import { CyberControlPane } from "./contract.web.ts";
import { BashApprovalForm, ScopeApprovalForm } from "./lib/web/forms.tsx";
import { CyberHomeAppView, CyberHomeTile, CyberNewTaskRailButton } from "./lib/web/home-app.tsx";
import { CyberHubConnected, CyberHubModal, CyberHubView } from "./lib/web/hub.tsx";
import { SafeBoundary } from "./lib/web/shared-ui.tsx";
import { messages } from "./messages.ts";
import { cyberPlugin } from "./plugin.ts";

const CYBER_KIND = CyberSessionKind.name;
const CYBER_READ = ["cyber"] as const;
const CYBER_READ_GUI = ["cyber", "gui"] as const;

const OpenControlCommand = {
	id: cyberPlugin.id("open-control"),
	title: messages.message("kindTitle"),
	keys: ["alt+c"],
};

const CycleModeCommand = {
	id: cyberPlugin.id("cycle-mode"),
	title: messages.message("setMode"),
	keys: ["alt+m"],
};

export { CyberHubConnected, CyberHubModal } from "./lib/web/hub.tsx";

export default defineFacet((_host, self) => {
	// Native Pi Roam entries: Home launcher tile, "Cyber tasks" app in Switch app, and Coding rail button below New.
	appView(self, {
		id: CyberApp,
		title: messages.message("homeAppTitle"),
		icon: PolicyIcon,
		component: CyberHomeAppView,
	});
	homePart(self, { slot: "tile", part: cyberPlugin.id("home-tile"), component: CyberHomeTile });
	// The place that holds Cyber task sessions (a plain folder-like workspace in the Coding rail).
	workspacePage(self, CyberTaskHub, { title: messages.message("taskHubTitle"), icon: PolicyIcon });
	self.contribute(CodingRailSections, [
		{
			part: cyberPlugin.id("rail-new-task"),
			slot: "header",
			order: 3,
			component: CyberNewTaskRailButton,
		},
	]);
	thingPage(self, CyberSessionKind, {
		title: messages.message("kindTitle"),
		icon: TerminalIcon,
		configuration: true,
		views: [
			{
				id: CyberView,
				title: messages.message("view"),
				area: "main",
				component: CyberThingView,
				read: ["cyber", "gui"] as const,
			},
		],
	});

	self.contribute(SessionParts, [
		{ slot: "header", part: cyberPlugin.id("session-chip"), component: CyberHeaderItem },
		sidePart({
			token: CyberControlPane,
			title: messages.message("sideTitle"),
			icon: TerminalIcon,
			component: CyberSidePanel,
		}),
	]);

	composerPart(self, {
		slot: "controls",
		part: cyberPlugin.id("composer-hub-controls"),
		component: CyberComposerControls,
	});
	composerPart(self, { slot: "below", part: cyberPlugin.id("composer-hud"), component: CyberHudButton });
	composerPart(self, {
		slot: "suggestions",
		part: cyberPlugin.id("cyber-slash"),
		trigger: { character: "/", position: "start" },
		completes: { kind: "text", title: messages.message("suggestionTitle"), source: CyberSlashSource },
	});

	command(self, OpenControlCommand);
	command(self, CycleModeCommand);

	requestForm(self, CyberBashApproval, BashApprovalForm);
	requestForm(self, CyberScopeApproval, ScopeApprovalForm);

	toolCard(self, "cyber_enter", {
		describe: () => ({ kind: "tool", verb: messages.message("enterPentest") }),
	});
	toolCard(self, "pentest_set_scope", {
		describe: () => ({ kind: "edit", verb: messages.message("apply") }),
	});
	toolCard(self, "cyber_off", {
		describe: () => ({ kind: "command", verb: messages.message("off") }),
	});

	self.contribute(Translations, messages.translations);
});

type FullThingProps = ThingViewProps<typeof CyberSessionKind, readonly ["cyber", "gui"]>;

function CyberThingView({ held, workspace }: FullThingProps) {
	// The CyberSessionKind thing lives in its session workspace, so `workspace` is that session's id:
	// pass it down so the full-page console treats it as the session (e.g. the session execution location picker).
	return (
		<SafeBoundary>
			<CyberHubView held={held} workspace={workspace} session={workspace as unknown as SessionId} />
		</SafeBoundary>
	);
}

function useSessionCyberHold<const R extends Read<typeof CyberSessionKind.contract>>(session: SessionId, read: R) {
	const workspace = session as unknown as WorkspaceId;
	const listed = useThings(workspace, { kind: CyberSessionKind });
	const row = listed.kind === "ready" ? inEffectOf(listed.rows, CYBER_KIND) : undefined;
	const params = useMemo(() => (row ? { workspace, thing: row.thing } : undefined), [row, workspace]);
	return useHeld(CyberSessionKind.contract, params, read);
}

function CyberHeaderItem({ session }: { readonly session: SessionId }) {
	const [open, setOpen] = useState(false);
	const hold = useSessionCyberHold(session, CYBER_READ_GUI);
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const readyHeld = hold.kind === "ready" ? hold.held : undefined;
	const curMode = readyHeld?.data.cyber?.mode ?? "off";
	const edit = readyHeld?.can.edit;

	useCommand(OpenControlCommand, () => setOpen(true));
	useCommand(CycleModeCommand, () => {
		if (edit) {
			const next = curMode === "pentest" ? "reverse" : "pentest";
			void action.run((ctx) => edit.setModeGui({ mode: next }, ctx));
		} else {
			setOpen(true);
		}
	});

	const text =
		curMode === "off"
			? "Cyber"
			: `Cyber · ${curMode === "pentest" ? "渗透" : curMode === "reverse" ? "逆向" : curMode}`;
	return (
		<>
			<Button
				hierarchy="tertiary"
				density="compact"
				iconStart={<TerminalIcon />}
				onClick={() => setOpen(true)}
				data-cyber-open-hub
			>
				{text}
			</Button>
			<CyberHubModal session={session} open={open} onOpenChange={setOpen} />
		</>
	);
}

function CyberSidePanel({ session }: { readonly session: SessionId }) {
	return (
		<SafeBoundary>
			<CyberHubConnected session={session} />
		</SafeBoundary>
	);
}

function CyberComposerControls({ where }: ComposerButtonProps) {
	const [open, setOpen] = useState(false);
	const session = where.session;
	if (!session) return null;
	return (
		<>
			<IconButton
				hierarchy="tertiary"
				density="compact"
				aria-label="打开 Cyber 安全工作台"
				onClick={() => setOpen(true)}
				data-cyber-composer-hub
			>
				<PolicyIcon />
			</IconButton>
			<CyberHubModal session={session} open={open} onOpenChange={setOpen} />
		</>
	);
}

function CyberHudButton({ where }: ComposerButtonProps) {
	const [open, setOpen] = useState(false);
	if (!where.session) return null;
	return (
		<>
			<CyberHudBound session={where.session} onOpen={() => setOpen(true)} />
			<CyberHubModal session={where.session} open={open} onOpenChange={setOpen} />
		</>
	);
}

function CyberHudBound({ session, onOpen }: { readonly session: SessionId; readonly onOpen: () => void }) {
	const hold = useSessionCyberHold(session, CYBER_READ);
	const mode = hold.kind === "ready" && hold.held.data.cyber ? hold.held.data.cyber.mode : "off";
	return (
		<Button hierarchy="tertiary" density="compact" onClick={onOpen} data-cyber-hud-hub>
			{mode === "pentest" ? "Cyber · 渗透中" : mode === "reverse" ? "Cyber · 逆向中" : "Cyber"}
		</Button>
	);
}

const SLASH_ITEMS: readonly TextItem[] = [
	{ key: "cyber-pentest", label: "/cyber pentest", hint: "进入渗透测试工作区", score: 100, insert: "/cyber pentest " },
	{ key: "cyber-reverse", label: "/cyber reverse", hint: "进入逆向工程工作区", score: 99, insert: "/cyber reverse " },
	{
		key: "cyber-status",
		label: "/cyber status",
		hint: "查看当前 Cyber 工作区与模式",
		score: 80,
		insert: "/cyber status",
	},
	{ key: "cyber-off", label: "/cyber off", hint: "退出 Cyber 工作模式", score: 90, insert: "/cyber off" },
];

function CyberSlashSource(props: TextSourceProps) {
	const report = props.report;
	const query = props.query.trim().toLowerCase();
	const items = useMemo(
		() => SLASH_ITEMS.filter((item) => item.label.toLowerCase().includes(query) || query === ""),
		[query],
	);
	useEffect(() => {
		report({ query: props.query, done: true, items });
	}, [report, props.query, items]);
	return null;
}
