import type { SessionObjects } from "@earendil-works/pi-roam/v1/worker/harness";
import { Type } from "typebox";
import type { CyberHeld } from "./cyber-access.ts";
import { ensureCyberThing, nearestCyber, readCyberState, withCyberEdit } from "./cyber-access.ts";
import { CYBER_MODES_LABEL, formatWorkspaceSummary, type SessionLocationOutcome } from "./prompt-text.ts";
import { cyberDirectTool, requireEnv, textReply } from "./tool-kit.ts";
import { deployModeSkill, ensureEngagementWorkspace } from "./workspace-env.ts";

/** The part of the session configure tool's reply (`pi__sessions__session__configure`) that cyber_enter reads. */
export interface SessionConfigureReply {
	isError?: boolean;
	output?: Array<{ text?: string }>;
	structuredOutput?: { location?: { folder?: string } | null } | null;
}

/**
 * Turns the configure reply into what the enter reply says about the session's working folder: `moved` with the folder
 * the tool reports (not the folder asked for, which the host may place elsewhere), `failed` with the tool's refusal, or
 * `unconfirmed` when it answered without a location.
 */
export function sessionLocationOutcome(reply: unknown): SessionLocationOutcome {
	const loc = (reply ?? {}) as SessionConfigureReply;
	if (loc.isError) {
		return { status: "failed", reason: loc.output?.[0]?.text ?? "权限或位置限制" };
	}
	let folder = loc.structuredOutput?.location?.folder;
	if (!folder) {
		// Older hosts answer with the settings as JSON text only.
		try {
			const parsed = JSON.parse(loc.output?.[0]?.text ?? "") as { location?: { folder?: string } | null } | null;
			folder = parsed?.location?.folder;
		} catch {
			folder = undefined;
		}
	}
	return folder ? { status: "moved", folder } : { status: "unconfirmed" };
}

export function makeCyberEnterTool(objects: SessionObjects, things: readonly CyberHeld[]) {
	return cyberDirectTool({
		name: "cyber_enter",
		description:
			"在当前会话创建或绑定一个 Cyber 安全测试工作区并进入渗透（pentest）或逆向（reverse）模式。仅当用户明确要求渗透测试、安全评估、漏洞验证、CTF 授权靶场或二进制/APK/IPA 逆向分析时调用；普通编码、调试或问答切勿调用。也可处理用户输入的 /cyber 指令。",
		parameters: Type.Object({
			mode: Type.Union([Type.Literal("pentest"), Type.Literal("reverse")], {
				description: "工作模式：pentest 渗透测试，reverse 逆向工程",
			}),
			project_name: Type.Optional(Type.String({ description: "任务/项目名称（新建工作区时作为目录名前缀）" })),
			target_path: Type.Optional(
				Type.String({ description: "要登记的目标样本或文件路径（复制到工作区 targets/）" }),
			),
			workspace_dir: Type.Optional(Type.String({ description: "绑定既有 Cyber 工作区目录的绝对路径" })),
			workspace_root: Type.Optional(
				Type.String({
					description:
						"新建工作区的父目录。留空时依次取会话机器上的 PI_CYBER_ROOT、~/.pi/agent/pi-cyber/settings.json 的 workspaceRoot、~/cyber-workspaces",
				}),
			),
		}),
		run: async (args, api, context) => {
			const env = requireEnv(api);
			const existingHeld = nearestCyber(things);
			const existingState = existingHeld ? await readCyberState(existingHeld.thing, context) : null;
			const ensured = await ensureEngagementWorkspace(
				env,
				{
					...(args.workspace_dir
						? { workspaceDir: args.workspace_dir }
						: existingState?.workspaceDir && !args.project_name
							? { workspaceDir: existingState.workspaceDir }
							: {}),
					...(args.project_name === undefined ? {} : { name: args.project_name }),
					...(args.target_path === undefined ? {} : { targetPath: args.target_path }),
					...(args.workspace_root === undefined ? {} : { workspaceRoot: args.workspace_root }),
					mode: args.mode,
				},
				context,
			);
			const ensuredCyber = await ensureCyberThing(
				objects,
				things,
				{
					mode: args.mode,
					workspaceDir: ensured.workspaceDir,
					engagementName: ensured.engagementName,
				},
				context,
			);
			for (const t of ensured.manifest.targets) {
				await withCyberEdit(ensuredCyber.id, context, (ref, ctx) =>
					ref.addTarget(
						{
							target: {
								name: t.name,
								kind: t.kind,
								path: t.path,
								...(t.sourcePath ? { sourcePath: t.sourcePath } : {}),
								addedAt: t.addedAt,
							},
						},
						ctx,
					),
				);
			}
			// Move the session's working folder to the engagement directory on the same machine so relative
			// commands, files and project skills (.pi/skills) resolve inside the workspace. The reply says whether that
			// took effect, and the summary names the same workspace path the prompt section names either way.
			const loc = await api.executeTool(
				"pi__sessions__session__configure",
				{ location: { folder: ensured.workspaceDir } },
				context,
				{ key: "cyber-enter-location", progress: false },
			);
			const location = sessionLocationOutcome(loc);

			const label = CYBER_MODES_LABEL[args.mode];
			const summary = formatWorkspaceSummary(ensured, label, location);
			return textReply(summary, {
				mode: args.mode,
				workspaceDir: ensured.workspaceDir,
				engagementName: ensured.engagementName,
				created: ensured.created,
				target: ensured.target ? { name: ensured.target.name, path: ensured.target.path } : null,
				sessionLocation: location,
			});
		},
	});
}

export function makeCyberOffTool(things: readonly CyberHeld[]) {
	return cyberDirectTool({
		name: "cyber_off",
		description:
			"退出当前会话的 Cyber 工作模式（mode 置为 off），保留 Cyber 工作区目录和记录，不再注入渗透/逆向专属 prompt 和工具。用户输入 /cyber off 或明确要求退出 Cyber 模式时调用。",
		parameters: Type.Object({}),
		run: async (_args, api, context) => {
			const held = nearestCyber(things);
			if (!held) return textReply("当前会话未开启 Cyber 模式。", { mode: "off" });
			const before = await readCyberState(held.thing, context);
			await withCyberEdit(held.thing, context, (ref, ctx) => ref.off({}, ctx));
			// The mode's skill file under the workspace's .pi/skills goes with the mode (as the classic extension's
			// cyber_off does); without this the host kept injecting the pentest or reverse skill after leaving it.
			if (before?.workspaceDir) {
				try {
					await deployModeSkill(requireEnv(api), before.workspaceDir, "off", context);
				} catch (error) {
					return textReply(
						`已退出 Cyber 工作模式，但撤下工作区技能文件失败：${error instanceof Error ? error.message : String(error)}（可手动删除 ${before.workspaceDir}/.pi/skills 下的模式技能）。`,
						{ mode: "off" },
					);
				}
			}
			return textReply(
				"已退出 Cyber 工作模式（工作区目录与已有文件保留）。重新进入可说 /cyber pentest 或 /cyber reverse。",
				{ mode: "off" },
			);
		},
	});
}
