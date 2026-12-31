// Server side of CyberSessionKind: one thingValue per session's Cyber thing, kept and retired by the base.

import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	type Ctx,
	contribute,
	defineFacet,
	forbidden,
	type PiRoamPrincipal,
	type Static,
} from "@earendil-works/pi-roam/v1";
import { serveRequestTypes, thingServer, workspaceServer } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import {
	CyberApp,
	CyberBashApproval,
	type CyberEnterInput,
	CyberGuiData as CyberGuiSchema,
	CyberScopeApproval,
	type CyberScopeChange,
	CyberSessionKind,
	CyberStateData as CyberStateSchema,
	CyberTaskHub,
	DEFAULT_CYBER_GUI,
	DEFAULT_CYBER_STATE,
	DEFAULT_LEDGER_VIEW,
} from "./contract.ts";
import { checkScope } from "./lib/core/scope-core.ts";
import { readJsonEnv, readTextEnv, writeJsonEnv, writeTextEnv } from "./lib/env-fs.ts";
import { CyberEngineControl, serveCyberGraphRemotesOnServer } from "./lib/graph/engine-host.ts";
import { serveCyberHomeTasksOnServer } from "./lib/graph/home-api.ts";
import { countEvidenceStats, formatGraphEvidenceSection, mergeGraphIntoLedger } from "./lib/graph/merge-evidence.ts";
import { serveGraphStore } from "./lib/graph/store.ts";
import type { AssetRow, FindingRow } from "./lib/graph/types.ts";
import { readScopeEnv, stateToScope } from "./lib/scope-io.ts";
import { createMachineKeepGetter, type MachineKeepGetter, machineEnvForGui } from "./lib/server-machine.ts";
import { isCyberWorkspaceManifest } from "./lib/workspace-env.ts";
import {
	addTargetPathEnv,
	applyFindingActionEnv,
	ensureEngagementWorkspace,
	loadLedgerViewEnv,
	removeTargetPathEnv,
	renderReportFileEnv,
	saveScopeMergedEnv,
	scopeFields,
	setWorkspaceModeEnv,
} from "./lib/workspace-ops.ts";
import { cyberPlugin } from "./plugin.ts";

type StateData = Static<typeof CyberStateSchema>;
type GuiData = Static<typeof CyberGuiSchema>;
type EnterArgs = Static<typeof CyberEnterInput>;

// Custom MCP entry validation (server-side copy: the worker's tools-reverse.ts cannot be imported by a server facet,
// and this is the only server consumer). Mirrors `isBuiltinMcpName` in tools-reverse.ts for the start confirmation gate.
const BUILTIN_MCP_NAMES: readonly string[] = ["ghidra", "ida-pro", "rizin", "jadx", "apk", "ipa"];
const BUILTIN_MCP_ALIASES: ReadonlySet<string> = new Set(["ida", "ida_pro", "idapro", "r2"]);

function isBuiltinMcpName(name: string): boolean {
	const key = name.trim().toLowerCase();
	return BUILTIN_MCP_NAMES.includes(key) || BUILTIN_MCP_ALIASES.has(key);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters (including newlines) must be refused
const FORBIDDEN_COMMAND_CHARS = /[\x00-\x1f\x7f|&;<>()$`\\*?[\]{}!#~]/;
const BARE_PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Splits a command line into words, honouring single and double quotes; `undefined` for an unbalanced quote. */
function splitCommandWords(raw: string): string[] | undefined {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	for (const ch of raw) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) words.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote !== undefined) return undefined;
	if (current) words.push(current);
	return words;
}

/**
 * Validates a custom MCP entry as the GUI saves it: its name must not be a built-in server's (or an alias of one), and
 * its `startCommand` must be an absolute program path or a plain command: words separated by spaces, quotes allowed, no
 * other shell metacharacter, no `$`/backtick expansion. The command runs on the session machine without a shell, so
 * what is saved is exactly what starts.
 */
export function validateCustomMcpEntry(entry: {
	name: string;
	startCommand: string;
}): { ok: true; name: string; startCommand: string } | { ok: false; reason: string } {
	const name = entry.name.trim();
	const startCommand = entry.startCommand.trim();
	if (!name) return { ok: false, reason: "名称为空" };
	if (isBuiltinMcpName(name)) {
		return {
			ok: false,
			reason: `名称 "${name}" 与内置逆向 MCP 同名（内置: ${BUILTIN_MCP_NAMES.join(", ")}），请换一个名称`,
		};
	}
	if (!startCommand) return { ok: false, reason: `"${name}" 的 startCommand 为空` };
	if (FORBIDDEN_COMMAND_CHARS.test(startCommand)) {
		return {
			ok: false,
			reason: `"${name}" 的 startCommand 含有不允许的字符（仅允许空格分隔的参数与引号，不允许 | & ; < > ( ) $ 反引号 * ? 等 shell 元字符或换行）`,
		};
	}
	const words = splitCommandWords(startCommand);
	if (!words) return { ok: false, reason: `"${name}" 的 startCommand 引号未闭合` };
	const program = words[0];
	if (!program) return { ok: false, reason: `"${name}" 的 startCommand 缺少程序` };
	if (!posix.isAbsolute(program) && !BARE_PROGRAM.test(program)) {
		return {
			ok: false,
			reason: `"${name}" 的 startCommand 程序必须是绝对路径或不带路径的命令名（收到 "${program}"）；该命令会在会话所在机器上执行`,
		};
	}
	return { ok: true, name, startCommand };
}

type ScopeArgs = Static<typeof CyberScopeChange>;

// NOTE: CyberStateSchema fingerprint is persisted per thing. Any change to CyberStateSchema (even widening a
// oneOf enum) MUST bump StateValue.version and extend migrate, or Chord refuses stored v1 docs at load.
const StateValue = cyberPlugin.thingValue(CyberSessionKind, "cyber-state", {
	version: 2,
	schema: CyberStateSchema,
	empty: DEFAULT_CYBER_STATE,
	migrate: (old, _from) => {
		const rec = old !== null && typeof old === "object" ? (old as Record<string, unknown>) : {};
		const merged = { ...DEFAULT_CYBER_STATE, ...rec } as StateData;
		if (
			merged.enforcement !== "off" &&
			merged.enforcement !== "confirm" &&
			merged.enforcement !== "block" &&
			merged.enforcement !== "prompt-only"
		) {
			merged.enforcement = "off";
		}
		return merged;
	},
});

const GuiValue = cyberPlugin.thingValue(CyberSessionKind, "gui-state", {
	version: 1,
	schema: CyberGuiSchema,
	empty: DEFAULT_CYBER_GUI,
});

const nowIso = () => new Date().toISOString();
const cloneGui = (value: GuiData): GuiData => JSON.parse(JSON.stringify(value)) as GuiData;
const cloneLedger = (value: typeof DEFAULT_LEDGER_VIEW) =>
	JSON.parse(JSON.stringify(value)) as typeof DEFAULT_LEDGER_VIEW;

/** Whether `dir` on `env` is a Cyber workspace: its `.cyber/manifest.json` parses as one. */
async function isCyberWorkspaceEnv(env: ExecutionEnv, dir: string, ctx: Context): Promise<boolean> {
	try {
		const manifest = await readJsonEnv<unknown>(env, posix.join(dir, ".cyber", "manifest.json"), null, ctx);
		return isCyberWorkspaceManifest(manifest);
	} catch {
		return false;
	}
}

export default defineFacet((host, self) => {
	// Registers the "Cyber 任务" hub workspace kind (holds every Cyber task session under one place in the rail);
	// like the team recipe's hub, it opens with the plugin's app from its first commit (docs/recipes.md "I want an app").
	workspaceServer(host, CyberTaskHub, {
		making: async () => ({ opensWith: { kind: "app", app: CyberApp } }),
	});
	serveGraphStore(host);
	serveCyberGraphRemotesOnServer(host);
	serveCyberHomeTasksOnServer(host);
	serveRequestTypes(self, [CyberBashApproval, CyberScopeApproval]);

	let getKeep: MachineKeepGetter | undefined;
	contribute(host, cyberPlugin.id("server-machine-keep"), (partSelf) => {
		const handle = partSelf.registry(MachineConnections);
		getKeep = createMachineKeepGetter(handle);
	});

	thingServer(host, CyberSessionKind, {
		values: [StateValue, GuiValue],
		making: async ({ thing, input }, ctx) => {
			await StateValue.start(
				thing,
				{
					...DEFAULT_CYBER_STATE,
					...(input.mode === undefined ? {} : { mode: input.mode }),
					...(input.workspaceDir === undefined ? {} : { workspaceDir: input.workspaceDir }),
					...(input.engagementName === undefined ? {} : { engagementName: input.engagementName }),
				},
				ctx,
			);
			await GuiValue.start(thing, cloneGui(DEFAULT_CYBER_GUI), ctx);
		},
		implement: ({ thing, workspace, caller, self }) => {
			const stateVal = StateValue.at(self, thing);
			const guiVal = GuiValue.at(self, thing);
			const hubCall = async <T>(methodName: string, input: unknown, ctx: Ctx<PiRoamPrincipal>): Promise<T> => {
				const ctrl = (await ctx.get(CyberEngineControl, {})) as unknown as Record<
					string,
					(args: { input: unknown }, c: Ctx<PiRoamPrincipal>) => Promise<unknown>
				>;
				const fn = ctrl[methodName];
				if (!fn) throw new Error(`CyberEngineControl method missing: ${methodName}`);
				return (await fn(
					{ input: JSON.parse(JSON.stringify(input, (_k, v) => (v === undefined ? undefined : v))) },
					ctx,
				)) as T;
			};
			const ownedSession = String(workspace);
			const assertRunOwned = async (runId: string, c: Ctx<PiRoamPrincipal>) => {
				const run = await hubCall<{ session?: string } | null>("getRun", { runId }, c);
				if (!run || run.session !== ownedSession) throw forbidden("蜂群任务不属于当前会话工作区");
			};
			const hubOwned = async <T>(
				methodName: string,
				input: { runId: string } & Record<string, unknown>,
				c: Ctx<PiRoamPrincipal>,
			): Promise<T> => {
				await assertRunOwned(input.runId, c);
				return hubCall<T>(methodName, input, c);
			};
			const loadMergedEvidence = async (
				env: Parameters<typeof loadLedgerViewEnv>[0],
				workspaceDir: string,
				c: Ctx<PiRoamPrincipal>,
			) => {
				const base = await loadLedgerViewEnv(env, workspaceDir, c);
				const gl = await hubCall<{ findings: FindingRow[]; assets: AssetRow[] }>(
					"sessionGraphLedger",
					{ session: ownedSession },
					c,
				);
				return mergeGraphIntoLedger(base, gl);
			};
			const boardStatusOf = (status: string): "idle" | "running" | "completed" | "failed" | "cancelled" =>
				status === "done"
					? "completed"
					: status === "stopped"
						? "cancelled"
						: status === "failed" || status === "timeout"
							? "failed"
							: status === "running"
								? "running"
								: "idle";
			// Read committed values after each transaction and detach to plain JSON (never return draft proxies).
			const snapshot = () => JSON.parse(JSON.stringify(stateVal.value.value)) as StateData;
			const change = async (fn: (current: StateData) => StateData, ctx: Ctx<PiRoamPrincipal>) => {
				await stateVal.update((current) => fn(current), ctx);
				return snapshot();
			};
			const changeGui = async (fn: (current: GuiData) => GuiData, ctx: Ctx<PiRoamPrincipal>) => {
				await guiVal.update((current) => fn(current), ctx);
			};
			const envFor = async (machineId: string, ctx: Ctx<PiRoamPrincipal>) =>
				machineEnvForGui(getKeep, workspace, machineId, caller as never, ctx as never);

			return {
				cyber: () => stateVal.value,
				gui: () => guiVal.value,
				enter: (args: EnterArgs, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							mode: args.mode,
							workspaceDir: args.workspaceDir,
							engagementName: args.engagementName,
							...(args.machineId === undefined ? {} : { machineId: args.machineId }),
							...(args.runtimeName === undefined ? {} : { runtimeName: args.runtimeName }),
						}),
						ctx,
					),
				setMode: (args: { mode: StateData["mode"] }, ctx: Ctx<PiRoamPrincipal>) =>
					change((current) => ({ ...current, mode: args.mode }), ctx),
				off: (_args: Record<never, never>, ctx: Ctx<PiRoamPrincipal>) =>
					change((current) => ({ ...current, mode: "off" }), ctx),
				setScope: (args: ScopeArgs, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							...(args.inScope === undefined ? {} : { inScope: args.inScope }),
							...(args.outOfScope === undefined ? {} : { outOfScope: args.outOfScope }),
							...(args.allowAlways === undefined ? {} : { allowAlways: args.allowAlways }),
							...(args.authorization === undefined ? {} : { authorization: args.authorization }),
							...(args.noiseProfile === undefined ? {} : { noiseProfile: args.noiseProfile }),
							...(args.enforcement === undefined ? {} : { enforcement: args.enforcement }),
							...(args.notes === undefined ? {} : { scopeNotes: args.notes }),
						}),
						ctx,
					),
				setRuntime: (args: { runtimeName: string; machineId?: string }, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							runtimeName: args.runtimeName,
							...(args.machineId === undefined ? {} : { machineId: args.machineId }),
						}),
						ctx,
					),
				addTarget: (args: { target: StateData["targets"][number] }, ctx: Ctx<PiRoamPrincipal>) =>
					change(
						(current) => ({
							...current,
							targets: [...current.targets.filter((t) => t.path !== args.target.path), args.target].slice(-500),
						}),
						ctx,
					),
				reportSwarm: (
					args: {
						runId: string;
						status: StateData["swarmStatus"];
						summary: string;
					},
					ctx: Ctx<PiRoamPrincipal>,
				) =>
					change(
						(current) => ({
							...current,
							swarmRunId: args.runId,
							swarmStatus: args.status,
							swarmSummary: args.summary,
						}),
						ctx,
					),

				engageGui: async (args, ctx) => {
					const machine = args.machine || "local";
					const { env } = await envFor(machine, ctx);
					const ensured = await ensureEngagementWorkspace(
						env,
						{
							mode: args.mode,
							...(args.workspaceDir ? { workspaceDir: args.workspaceDir } : {}),
							...(args.name ? { name: args.name } : {}),
							...(args.workspaceRoot ? { workspaceRoot: args.workspaceRoot } : {}),
							...(args.targetPath ? { targetPath: args.targetPath } : {}),
						},
						ctx,
					);
					let ledger = cloneLedger(DEFAULT_LEDGER_VIEW);
					try {
						ledger = await loadLedgerViewEnv(env, ensured.workspaceDir, ctx);
					} catch {
						ledger = cloneLedger(DEFAULT_LEDGER_VIEW);
					}
					const targets: StateData["targets"] = ensured.manifest.targets.map((t) => ({
						name: t.name,
						kind: t.kind,
						path: t.path,
						...(t.sourcePath === undefined ? {} : { sourcePath: t.sourcePath }),
						addedAt: t.addedAt,
					}));
					await change(
						(current) => ({
							...current,
							mode: args.mode,
							workspaceDir: ensured.workspaceDir,
							engagementName: ensured.engagementName,
							machineId: machine,
							...scopeFields(ensured.scope),
							targets,
						}),
						ctx,
					);
					const label = args.mode === "pentest" ? "渗透测试" : "逆向分析";
					await changeGui(
						(current) => ({
							...current,
							activeTargetPath: ensured.target?.path ?? current.activeTargetPath,
							ledger,
							notice: {
								kind: "ok",
								text: `已进入「${label}」模式，工作区 ${ensured.engagementName} 就绪`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				setModeGui: async (args, ctx) => {
					const current = snapshot();
					if (
						current.workspaceDir &&
						(args.mode === "pentest" || args.mode === "reverse" || args.mode === "off")
					) {
						const { env } = await envFor(args.machine || current.machineId || "local", ctx);
						await setWorkspaceModeEnv(env, current.workspaceDir, args.mode, ctx);
					}
					return change(
						(draft) => ({
							...draft,
							mode: args.mode,
							...(args.machine === undefined ? {} : { machineId: args.machine }),
						}),
						ctx,
					);
				},

				setMachineGui: async (args, ctx) => {
					const current = snapshot();
					// Not bound yet: the machine is only remembered, for the engage that binds a workspace.
					if (!current.workspaceDir) {
						return change((draft) => ({ ...draft, machineId: args.machine }), ctx);
					}
					// Bound: the workspace moves to the new machine. A directory given must already be a Cyber workspace (its
					// manifest): nothing is written into a folder that is not one. Else a workspace of the same name is created
					// there, and only then is the scope (domains, IPs, rules) written over, as it is portable; an existing
					// workspace keeps its own scope. The targets are files on the old machine and stay listed, to be added
					// again from there.
					const { env } = await envFor(args.machine, ctx);
					if (args.workspaceDir && !(await isCyberWorkspaceEnv(env, args.workspaceDir, ctx))) {
						throw new Error(
							`${args.workspaceDir} 不是 Cyber 工作区（缺少 .cyber/manifest.json）；留空则在该机器上新建同名工作区`,
						);
					}
					const ensured = await ensureEngagementWorkspace(
						env,
						{
							mode: current.mode,
							...(args.workspaceDir ? { workspaceDir: args.workspaceDir } : {}),
							...(current.engagementName ? { name: current.engagementName } : {}),
						},
						ctx,
					);
					const scope = ensured.created
						? await saveScopeMergedEnv(
								env,
								ensured.workspaceDir,
								{
									inScope: current.inScope,
									outOfScope: current.outOfScope,
									allowAlways: current.allowAlways,
									authorization: current.authorization,
									noiseProfile: current.noiseProfile,
									enforcement: current.enforcement,
									notes: current.scopeNotes,
								},
								ctx,
							)
						: await readScopeEnv(env, ensured.workspaceDir, ctx);
					let ledger = cloneLedger(DEFAULT_LEDGER_VIEW);
					try {
						ledger = await loadLedgerViewEnv(env, ensured.workspaceDir, ctx);
					} catch {
						ledger = cloneLedger(DEFAULT_LEDGER_VIEW);
					}
					await change(
						(draft) => ({
							...draft,
							machineId: args.machine,
							workspaceDir: ensured.workspaceDir,
							engagementName: ensured.engagementName,
							...scopeFields(scope),
						}),
						ctx,
					);
					await changeGui(
						(draft) => ({
							...draft,
							ledger,
							notice: {
								kind: "ok",
								text: `执行机器已更换，工作区 ${ensured.engagementName} 已就绪；原机器上的目标文件需要重新添加`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				saveScopeGui: async (changeArgs, ctx) => {
					const current = snapshot();
					if (current.workspaceDir) {
						const { env } = await envFor(current.machineId || "local", ctx);
						const merged = await saveScopeMergedEnv(env, current.workspaceDir, changeArgs, ctx);
						await change((draft) => ({ ...draft, ...scopeFields(merged) }), ctx);
					} else {
						await change(
							(draft) => ({
								...draft,
								...(changeArgs.inScope === undefined ? {} : { inScope: changeArgs.inScope }),
								...(changeArgs.outOfScope === undefined ? {} : { outOfScope: changeArgs.outOfScope }),
								...(changeArgs.allowAlways === undefined ? {} : { allowAlways: changeArgs.allowAlways }),
								...(changeArgs.authorization === undefined ? {} : { authorization: changeArgs.authorization }),
								...(changeArgs.noiseProfile === undefined ? {} : { noiseProfile: changeArgs.noiseProfile }),
								...(changeArgs.enforcement === undefined ? {} : { enforcement: changeArgs.enforcement }),
								...(changeArgs.notes === undefined ? {} : { scopeNotes: changeArgs.notes }),
							}),
							ctx,
						);
					}
					await changeGui(
						(draft) => ({
							...draft,
							notice: {
								kind: "ok",
								text: "授权范围已保存并同步到 scope.json",
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				addTargetGui: async (args, ctx) => {
					const current = snapshot();
					if (!current.workspaceDir) throw new Error("请先进入工作区后再添加目标");
					const { env } = await envFor(args.machine || current.machineId || "local", ctx);
					const entry = await addTargetPathEnv(env, current.workspaceDir, args.targetPath, ctx);
					const target: StateData["targets"][number] = {
						name: entry.name,
						kind: entry.kind,
						path: entry.path,
						...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {}),
						addedAt: entry.addedAt,
					};
					await change(
						(draft) => ({
							...draft,
							targets: [...draft.targets.filter((t) => t.path !== entry.path), target].slice(-500),
						}),
						ctx,
					);
					await changeGui(
						(draft) => ({
							...draft,
							activeTargetPath: entry.path,
							notice: {
								kind: "ok",
								text: `已添加目标 ${entry.name}`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				removeTargetGui: async (args, ctx) => {
					const current = snapshot();
					if (current.workspaceDir) {
						try {
							const { env } = await envFor(current.machineId || "local", ctx);
							await removeTargetPathEnv(env, current.workspaceDir, args.path, ctx);
						} catch {
							// Manifest absent or not yet written: still remove from session state.
						}
					}
					await change(
						(draft) => ({
							...draft,
							targets: draft.targets.filter((t) => t.path !== args.path),
						}),
						ctx,
					);
					await changeGui(
						(draft) => ({
							...draft,
							activeTargetPath: draft.activeTargetPath === args.path ? "" : draft.activeTargetPath,
							notice: {
								kind: "info",
								text: "已从登记目标移除（磁盘文件保留）",
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				setActiveTargetGui: async (args, ctx) => {
					await changeGui((draft) => ({ ...draft, activeTargetPath: args.path }), ctx);
					return snapshot();
				},

				checkTargetGui: async (args, ctx) => {
					const current = snapshot();
					let scope = stateToScope(current);
					if (current.workspaceDir) {
						const { env } = await envFor(current.machineId || "local", ctx);
						scope = await readScopeEnv(env, current.workspaceDir, ctx);
					}
					const result = checkScope(scope, args.target);
					const text = result.ok
						? `允许: "${args.target}" 匹配 ${result.matchedBy ?? "in_scope"}`
						: `拒绝: ${result.reason}`;
					await changeGui(
						(draft) => ({
							...draft,
							scopeCheck: {
								target: args.target,
								ok: result.ok,
								text,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				refreshLedgerGui: async (args, ctx) => {
					const current = snapshot();
					if (!current.workspaceDir) throw new Error("请先进入工作区后再刷新证据");
					const { env } = await envFor(args.machine || current.machineId || "local", ctx);
					const ledger = await loadMergedEvidence(env, current.workspaceDir, ctx);
					const { verified, candidates } = countEvidenceStats(ledger);
					await changeGui(
						(draft) => ({
							...draft,
							ledger: cloneLedger(ledger),
							notice: {
								kind: "ok",
								text: `证据已刷新：资产 ${ledger.assets.length}，已实证 ${verified}，候选 ${candidates}（手工证据与蜂群双图合并）`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				findingActionGui: async (args, ctx) => {
					const current = snapshot();
					if (!current.workspaceDir) throw new Error("请先进入工作区后再操作漏洞记录");
					const { env } = await envFor(args.machine || current.machineId || "local", ctx);
					const gl = await hubCall<{ findings: FindingRow[]; assets: AssetRow[] }>(
						"sessionGraphLedger",
						{ session: ownedSession },
						ctx,
					);
					const result = gl.findings.some((f) => f.id === args.findingId)
						? await hubCall<{ ok: boolean; text: string }>(
								"setGraphFindingStatus",
								{ findingId: args.findingId, action: args.action },
								ctx,
							)
						: await applyFindingActionEnv(env, current.workspaceDir, args.findingId, args.action, ctx);
					const ledger = await loadMergedEvidence(env, current.workspaceDir, ctx);
					await changeGui(
						(draft) => ({
							...draft,
							ledger: cloneLedger(ledger),
							notice: {
								kind: result.ok ? "ok" : "error",
								text: result.text,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				renderReportGui: async (args, ctx) => {
					const current = snapshot();
					if (!current.workspaceDir) throw new Error("请先进入工作区后再生成报告");
					const { env } = await envFor(args.machine || current.machineId || "local", ctx);
					const report = await renderReportFileEnv(
						env,
						current.workspaceDir,
						{
							...(args.outputPath ? { outputPath: args.outputPath } : {}),
							...(args.author ? { author: args.author } : {}),
						},
						ctx,
					);
					const baseLedger = await loadLedgerViewEnv(env, current.workspaceDir, ctx);
					const gl = await hubCall<{ findings: FindingRow[]; assets: AssetRow[] }>(
						"sessionGraphLedger",
						{ session: ownedSession },
						ctx,
					);
					const mergedLedger = mergeGraphIntoLedger(baseLedger, gl);
					const oldText = (await readTextEnv(env, report.path, ctx)) ?? "";
					await writeTextEnv(env, report.path, oldText + formatGraphEvidenceSection(mergedLedger), ctx);
					const mergedStats = countEvidenceStats(mergedLedger);
					await changeGui(
						(draft) => ({
							...draft,
							ledger: cloneLedger(mergedLedger),
							notice: {
								kind: "ok",
								text: `报告已生成：${report.path}（合并证据共：已实证 ${mergedStats.verified}，候选 ${mergedStats.candidates}）`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				setToolPathsGui: async (args, ctx) => {
					const current = snapshot();
					const cleaned = args.entries
						.map((e) => ({ key: e.key.trim(), value: e.value.trim() }))
						.filter((e) => e.key.length > 0 && e.value.length > 0)
						.slice(0, 60);
					if (current.workspaceDir) {
						const flat: Record<string, string> = {};
						for (const e of cleaned) flat[e.key] = e.value;
						const { env } = await envFor(current.machineId || "local", ctx);
						await writeJsonEnv(env, posix.join(current.workspaceDir, ".cyber", "tool-paths.json"), flat, ctx);
					}
					await changeGui(
						(draft) => ({
							...draft,
							toolPaths: cleaned,
							notice: {
								kind: "ok",
								text: current.workspaceDir
									? `已保存 ${cleaned.length} 项工具路径并同步到 tool-paths.json`
									: `已保存 ${cleaned.length} 项工具路径`,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				setCustomMcpsGui: async (args, ctx) => {
					// A custom MCP's startCommand runs on the session machine (without a shell), so an entry is saved only
					// when its name is not a built-in server's and its command is an absolute program path or a plain
					// command: words separated by spaces, quotes allowed, no other shell metacharacter. Refused entries are
					// dropped (not saved to .cyber/tools.json) and reported in the notice.
					const current = snapshot();
					const cleaned: Array<{ name: string; startCommand: string; timeoutSec: number; enabled: boolean }> = [];
					const refused: string[] = [];
					for (const e of args.entries.slice(0, 30)) {
						const checked = validateCustomMcpEntry({ name: e.name, startCommand: e.startCommand });
						if (checked.ok) cleaned.push({ ...checked, timeoutSec: e.timeoutSec, enabled: e.enabled });
						else refused.push(checked.reason);
					}
					if (current.workspaceDir) {
						const tools = cleaned
							.filter((e) => e.enabled)
							.map((e) => ({
								name: e.name,
								description: "GUI 自定义 MCP",
								startCommand: e.startCommand,
								mcp: { timeout: e.timeoutSec, startupTimeoutSec: 60 },
							}));
						const { env } = await envFor(current.machineId || "local", ctx);
						await writeJsonEnv(env, posix.join(current.workspaceDir, ".cyber", "tools.json"), { tools }, ctx);
					}
					const savedText = current.workspaceDir
						? `已保存 ${cleaned.length} 项自定义 MCP 配置并同步到 tools.json`
						: `已保存 ${cleaned.length} 项自定义 MCP 配置`;
					await changeGui(
						(draft) => ({
							...draft,
							customMcps: cleaned,
							notice: {
								kind: refused.length > 0 ? "error" : "ok",
								text:
									refused.length > 0
										? `${savedText}；已拒绝 ${refused.length} 项（命令会在会话所在机器上执行）: ${refused.join("；")}`
										: savedText,
								at: nowIso(),
							},
						}),
						ctx,
					);
					return snapshot();
				},

				setSwarmDefaultsGui: async (args, ctx) => {
					await changeGui(
						(draft) => ({
							...draft,
							swarmSettings: {
								maxConcurrency: args.maxConcurrency,
								defaultModel: args.defaultModel,
								thinkingLevel: args.thinkingLevel,
							},
						}),
						ctx,
					);
					return snapshot();
				},

				enqueueOp: async (args, ctx) => {
					const op = {
						id: `op-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
						kind: args.kind,
						payload: args.payload,
						createdAt: nowIso(),
					};
					await changeGui(
						(draft) => ({
							...draft,
							pendingOps: [...draft.pendingOps, op].slice(-50),
						}),
						ctx,
					);
					return snapshot();
				},

				applyWorkerReport: async (report, ctx) => {
					const done = new Set(report.doneOpIds ?? []);
					await changeGui(
						(draft) => ({
							...draft,
							...(report.mcpServers === undefined ? {} : { mcpServers: report.mcpServers }),
							...(report.swarmBoard === undefined ? {} : { swarmBoard: report.swarmBoard }),
							...(report.ledger === undefined ? {} : { ledger: report.ledger }),
							...(report.notice === undefined ? {} : { notice: report.notice }),
							...(report.toolPaths === undefined ? {} : { toolPaths: report.toolPaths }),
							...(report.activeTargetPath === undefined ? {} : { activeTargetPath: report.activeTargetPath }),
							pendingOps: draft.pendingOps.filter((op) => !done.has(op.id)),
						}),
						ctx,
					);
					return snapshot();
				},

				dismissNotice: async (_args, ctx) => {
					await changeGui(
						(draft) => ({
							...draft,
							notice: { text: "", kind: "info", at: "" },
						}),
						ctx,
					);
					return snapshot();
				},
				graphStartRun: async (args, ctx) => {
					const state = snapshot();
					const guiSnap = JSON.parse(JSON.stringify(guiVal.value.value)) as GuiData;
					const mode = args.mode ?? (state.mode === "reverse" ? "reverse" : "pentest");
					const res = await hubCall<{
						runId: string;
						originFactId: string;
						goalIds: string[];
						seedIntentIds: string[];
					}>(
						"startRun",
						{
							id: crypto.randomUUID(),
							session: ownedSession,
							thing: String(thing),
							goal: args.goal,
							...(args.goals ? { goals: args.goals } : {}),
							mode,
							scope: stateToScope(state),
							workspaceDir: state.workspaceDir,
							maxWorkers: Math.max(
								1,
								Math.min(16, args.maxWorkers ?? guiSnap.swarmSettings.maxConcurrency ?? 3),
							),
							maxTurns: args.maxTurns ?? 40,
							intentTimeoutSeconds: args.intentTimeoutSeconds ?? 180,
							maxRetries: args.maxRetries ?? 2,
							heartbeatSeconds: args.heartbeatSeconds ?? 120,
							stopMode: args.stopMode ?? "exhaust_frontier",
							...(args.seedIntents ? { seedIntents: args.seedIntents } : {}),
						},
						ctx,
					);
					await change(
						(cur) => ({
							...cur,
							swarmRunId: res.runId,
							swarmStatus: "running",
							swarmSummary: `双图蜂群运行中：${args.goal.slice(0, 120)}`,
						}),
						ctx,
					);
					await changeGui(
						(draft) => ({
							...draft,
							swarmBoard: {
								...draft.swarmBoard,
								runId: res.runId,
								goal: args.goal,
								status: "running",
								workers: [],
								facts: [],
								leads: [],
								proposals: [],
							},
						}),
						ctx,
					);
					return res;
				},
				graphRunControl: async (args, ctx) => {
					await assertRunOwned(args.runId, ctx);
					const res = await hubCall<{ status: string }>(
						"runControl",
						{
							runId: args.runId,
							action: args.action,
							...(args.maxWorkers !== undefined ? { maxWorkers: args.maxWorkers } : {}),
						},
						ctx,
					);
					const status = boardStatusOf(
						args.action === "stop"
							? "stopped"
							: args.action === "pause"
								? "idle"
								: args.action === "drain"
									? "running"
									: "running",
					);
					await change(
						(cur) => ({
							...cur,
							swarmRunId: args.runId,
							swarmStatus: status,
							swarmSummary:
								args.action === "pause"
									? "蜂群已暂停（在跑意图退回队列，可继续恢复）"
									: args.action === "drain"
										? "蜂群排空中：未派排队方向已归档停止（可重跑），正在跑完当前意图"
										: args.action === "stop"
											? "蜂群已手动终止（全部路径与 trace 已留存）"
											: `蜂群运行中（${res?.status ?? "running"}）`,
						}),
						ctx,
					);
					await changeGui(
						(draft) => ({
							...draft,
							swarmBoard: { ...draft.swarmBoard, runId: args.runId, status },
						}),
						ctx,
					);
					return { ok: true, status: res?.status ?? status };
				},
				graphListRuns: async (args, ctx) =>
					hubCall(
						"listRuns",
						{
							session: ownedSession,
							limit: args.limit ?? 30,
						},
						ctx,
					),
				graphRunSnapshot: async (args, ctx) => hubOwned("snapshot", args, ctx),
				graphCoverageAssets: async (args, ctx) => hubOwned("coverageAssets", args, ctx),
				graphIntentControl: async (args, ctx) => hubOwned("controlIntent", args, ctx),
				graphAddIntent: async (args, ctx) => hubOwned("addManualIntent", args, ctx),
				graphAddHint: async (args, ctx) => hubOwned("addHint", args, ctx),
				graphGoalControl: async (args, ctx) => hubOwned("goalControl", args, ctx),
				graphTodoControl: async (args, ctx) => hubOwned("todoControl", args, ctx),
				graphTraceSearch: async (args, ctx) =>
					hubOwned(
						"searchTraces",
						{
							runId: args.runId,
							query: args.query,
							...(args.limit !== undefined ? { limit: args.limit } : {}),
						},
						ctx,
					),
				graphNodeDetail: async (args, ctx) => hubOwned("nodeDetail", args, ctx),
				graphGetTrace: async (args, ctx) =>
					hubOwned(
						"getTrace",
						{
							runId: args.runId,
							...(args.node !== undefined ? { node: args.node } : {}),
							...(args.stepIds !== undefined ? { stepIds: args.stepIds } : {}),
							...(args.limit !== undefined ? { limit: args.limit } : {}),
							...(args.offset !== undefined ? { offset: args.offset } : {}),
							...(args.tail !== undefined ? { tail: args.tail } : {}),
						},
						ctx,
					),
				graphExportMarkdown: async (args, ctx) => {
					await assertRunOwned(args.runId, ctx);
					const out = await hubCall<{ markdown: string; json: string }>(
						"exportMarkdown",
						{ runId: args.runId },
						ctx,
					);
					let reportPath = "";
					try {
						const state = snapshot();
						if (state.workspaceDir) {
							const { env } = await envFor(state.machineId || "local", ctx);
							reportPath = posix.join(state.workspaceDir, "reports", `swarm-${args.runId.slice(0, 8)}.md`);
							await writeTextEnv(env, reportPath, out.markdown, ctx);
						}
					} catch {
						// File mirror is best-effort; markdown is always returned to the page.
					}
					return { markdown: out.markdown, json: out.json, reportPath };
				},
			};
		},
	});
});
