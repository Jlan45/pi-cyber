import { Button, Stack } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, type ThingId, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	command,
	inEffectOf,
	requestForm,
	TerminalIcon,
	type ThingViewProps,
	thingPage,
	useAction,
	useCommand,
	useHeld,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import {
	type ComposerButtonProps,
	composerPart,
	SessionParts,
	sidePart,
	type TextItem,
	type TextSourceProps,
	toolCard,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo } from "react";
import { CyberBashApproval, type CyberMode, CyberScopeApproval, CyberSessionKind, CyberView } from "./contract.ts";
import { CyberControlPane } from "./contract.web.ts";
import { CyberDashboard, type ScopeFormValues, splitList } from "./lib/web/dashboard.tsx";
import { BashApprovalForm, ScopeApprovalForm } from "./lib/web/forms.tsx";
import { messages } from "./messages.ts";
import { cyberPlugin } from "./plugin.ts";

const CYBER_KIND = CyberSessionKind.name;
const CYBER_READ = ["cyber"] as const;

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

export default defineFacet((_host, self) => {
	thingPage(self, CyberSessionKind, {
		title: messages.message("kindTitle"),
		icon: TerminalIcon,
		configuration: true,
		views: [
			{ id: CyberView, title: messages.message("view"), area: "main", component: CyberThingView, read: ["cyber"] },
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

	self.contribute(Translations, messages.translations);
});

type KindProps = ThingViewProps<typeof CyberSessionKind, readonly ["cyber"]>;

function CyberThingView({ held }: KindProps) {
	const action = useAction(held);
	const edit = held.can.edit;
	const canEdit = edit !== undefined;
	return (
		<CyberDashboard
			state={held.data.cyber}
			canEdit={canEdit}
			busy={action.pending}
			error={action.error ?? undefined}
			onMode={(mode: CyberMode) => {
				if (!edit) return;
				action.run((ctx) => (mode === "off" ? edit.off({}, ctx) : edit.setMode({ mode }, ctx)));
			}}
			onSaveScope={(v: ScopeFormValues) => {
				if (!edit) return;
				action.run((ctx) =>
					edit.setScope(
						{
							inScope: splitList(v.inScopeText),
							outOfScope: splitList(v.outOfScopeText),
							allowAlways: splitList(v.allowAlwaysText),
							authorization: v.authorization,
							noiseProfile: v.noiseProfile,
							enforcement: v.enforcement,
							notes: v.notes,
						},
						ctx,
					),
				);
			}}
			onBindWorkspace={(workspaceDir, mode) => {
				if (!edit) return;
				action.run((ctx) =>
					edit.enter(
						{
							mode,
							workspaceDir,
							engagementName: workspaceDir.split("/").filter(Boolean).pop() ?? "cyber",
						},
						ctx,
					),
				);
			}}
			onAddTarget={(targetPath) => {
				if (!edit) return;
				action.run((ctx) =>
					edit.addTarget(
						{
							target: {
								name: targetPath.split("/").filter(Boolean).pop() ?? targetPath,
								path: targetPath,
								addedAt: new Date().toISOString(),
							},
						},
						ctx,
					),
				);
			}}
		/>
	);
}

function useSessionCyberRow(session: SessionId) {
	const workspace = session as unknown as WorkspaceId;
	const listed = useThings(workspace, { kind: CyberSessionKind });
	const row = listed.kind === "ready" ? inEffectOf(listed.rows, CYBER_KIND) : undefined;
	const params = useMemo(
		() => (row ? { workspace, thing: row.thing as ThingId } : undefined),
		[row?.thing, workspace, row],
	);
	const hold = useHeld(CyberSessionKind.contract, params, CYBER_READ);
	return { row, hold };
}

function CyberHeaderItem({ session }: { readonly session: SessionId }) {
	const side = useSessionSide();
	const { row, hold } = useSessionCyberRow(session);
	useCommand(OpenControlCommand, () => {
		side?.open(CyberControlPane, undefined);
	});
	useCommand(CycleModeCommand, undefined);

	if (!row || hold.kind !== "ready") {
		return row ? (
			<Button hierarchy="tertiary" density="compact" onClick={() => side?.open(CyberControlPane, undefined)}>
				Cyber
			</Button>
		) : null;
	}
	return <CyberHeaderChipBound held={hold.held} onOpen={() => side?.open(CyberControlPane, undefined)} />;
}

function CyberHeaderChipBound({ held, onOpen }: { readonly held: KindProps["held"]; onOpen: () => void }) {
	const action = useAction(held);
	const edit = held.can.edit;
	const curMode = held.data.cyber.mode;
	const cycle = edit
		? () => {
				const next: CyberMode = curMode === "pentest" ? "reverse" : "pentest";
				action.run((ctx) => edit.setMode({ mode: next }, ctx));
			}
		: undefined;
	useCommand(CycleModeCommand, cycle);
	const text =
		curMode === "off"
			? "Cyber"
			: `Cyber · ${curMode === "pentest" ? "渗透" : curMode === "reverse" ? "逆向" : curMode}`;
	return (
		<Button hierarchy="tertiary" density="compact" iconStart={<TerminalIcon />} onClick={onOpen}>
			{text}
		</Button>
	);
}

function CyberSidePanel({ session }: { readonly session: SessionId }) {
	const { hold } = useSessionCyberRow(session);
	if (hold.kind !== "ready") {
		return (
			<Stack gap="small" style={{ padding: 12 }}>
				<p style={{ fontSize: 13, margin: 0 }}>Cyber 控制面板</p>
				<p style={{ fontSize: 12, opacity: 0.8, margin: 0 }}>
					在输入框输入 /cyber pentest 或直接描述目标，Agent 会自动创建并绑定当前会话的 Cyber 工作区；也可在会话的
					“+ New” 中添加 “Cyber session”。
				</p>
			</Stack>
		);
	}
	return <CyberThingFromHold held={hold.held} />;
}

function CyberThingFromHold({ held }: { readonly held: KindProps["held"] }) {
	const action = useAction(held);
	const edit = held.can.edit;
	const d = held.data.cyber;
	return (
		<CyberDashboard
			state={d}
			canEdit={edit !== undefined}
			busy={action.pending}
			error={action.error ?? undefined}
			onMode={(mode) => {
				if (edit) action.run((ctx) => (mode === "off" ? edit.off({}, ctx) : edit.setMode({ mode }, ctx)));
			}}
			onSaveScope={(v) => {
				if (!edit) return;
				action.run((ctx) =>
					edit.setScope(
						{
							inScope: splitList(v.inScopeText),
							outOfScope: splitList(v.outOfScopeText),
							allowAlways: splitList(v.allowAlwaysText),
							authorization: v.authorization,
							noiseProfile: v.noiseProfile,
							enforcement: v.enforcement,
							notes: v.notes,
						},
						ctx,
					),
				);
			}}
			onBindWorkspace={(workspaceDir, mode) => {
				if (edit)
					action.run((ctx) =>
						edit.enter(
							{ mode, workspaceDir, engagementName: workspaceDir.split("/").filter(Boolean).pop() ?? "cyber" },
							ctx,
						),
					);
			}}
			onAddTarget={(targetPath) => {
				if (edit)
					action.run((ctx) =>
						edit.addTarget(
							{
								target: {
									name: targetPath.split("/").filter(Boolean).pop() ?? targetPath,
									path: targetPath,
									addedAt: new Date().toISOString(),
								},
							},
							ctx,
						),
					);
			}}
		/>
	);
}

function CyberHudButton({ insert, focus, where }: ComposerButtonProps) {
	if (where.session === undefined) return null;
	return (
		<Button
			hierarchy="tertiary"
			density="compact"
			onClick={() => {
				insert("/cyber ");
				focus();
			}}
		>
			Cyber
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
