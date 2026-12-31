import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  createBashToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  isToolCallEventType,
  type BashOperations,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BlackboardStore } from "./blackboard.ts";
import {
  createSshBashOperations,
  createSshFindOperations,
  createSshLsOperations,
  createSshReadOperations,
  createSshWriteOperations,
  ensureLocalPentestEvidence,
  executeRemoteGrep,
  fetchRemotePath,
  getRemoteBaseInfo,
  isSshEnvironment,
  mirrorWorkspaceFileToRemote,
  previewRemoteEnvironmentInfo,
  probeRemoteEnvironment,
  resolveRemoteToolPath,
  withRemoteCwdContext,
  type ResolvedExecution,
} from "../execution.ts";
import {
  formatDataEnvelopePromptRule,
  formatNoiseProfilePromptSection,
  spillLargeToolOutput,
  wrapUntrustedDataEnvelope,
} from "../pentest-guard.ts";
import {
  recordPentestAssets,
  recordPentestCoverage,
  recordPentestFinding,
  summarizePentestCoverage,
} from "../pentest-ledger.ts";
import {
  checkScope,
  formatScopePromptSection,
  type CyberScope,
} from "../scope.ts";
import { quoteShellPath, readManifest, sanitizeWorkspaceName } from "../workspace.ts";
import { buildReverseMcpProxyTools } from "./mcp-proxy.ts";
import type { AsyncSemaphore } from "./semaphore.ts";
import type { SwarmParentContext, SwarmTaskSpec } from "./types.ts";
import {
  evaluatePentestWorkerBashGuard,
  evaluateReverseWorkerBashGuard,
  getRoleMeta,
} from "./role-core.ts";

export {
  PENTEST_ROLE_PROFILES,
  REVERSE_ROLE_PROFILES,
  buildRoamWorkerPrompt,
  evaluatePentestWorkerBashGuard,
  evaluateReverseWorkerBashGuard,
  getRoleMeta,
  getRolesForMode,
  isValidRoleForMode,
  type RoleProfileMeta,
} from "./role-core.ts";

function isPathInsideDir(targetPath: string, allowedRoot: string): boolean {
  const absRoot = resolve(allowedRoot);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function expandLocalPath(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
        ? join(homedir(), trimmed.slice(2))
        : trimmed;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

export interface WorkerToolBundle {
  tools: ToolDefinition[];
  hooksExtension: ExtensionFactory;
  systemPrompt: string;
}

export function buildPentestWorkerToolBundle(input: {
  runId: string;
  workerId: string;
  workspaceDir: string;
  task: SwarmTaskSpec;
  scope: CyberScope;
  resolvedExecution: ResolvedExecution;
  sshSemaphore: AsyncSemaphore;
  blackboard: BlackboardStore;
}): WorkerToolBundle {
  const {
    runId,
    workerId,
    workspaceDir,
    task,
    scope,
    resolvedExecution,
    sshSemaphore,
    blackboard,
  } = input;

  if (resolvedExecution.error) {
    throw new Error(`执行环境配置无效，无法启动渗透蜂群: ${resolvedExecution.error}`);
  }

  const meta = getRoleMeta("pentest", task.role);
  const subscribedTopics =
    task.subscribedTopics && task.subscribedTopics.length > 0
      ? task.subscribedTopics
      : meta.defaultTopics;
  const workerDir = join(workspaceDir, ".cyber", "swarm", runId, "workers", workerId);
  const env = resolvedExecution.env;
  const sshEnv = isSshEnvironment(env) ? env : null;
  const workspaceSlug = basename(workspaceDir);
  const localWsDirs = [workspaceDir, workerDir];
  const allowedLocalWriteRoots = [workerDir, join(workspaceDir, "evidence", "raw"), join(workspaceDir, "evidence")];
  const previewRemote = sshEnv ? previewRemoteEnvironmentInfo(sshEnv, workspaceSlug) : null;
  const previewRemoteWorkerDir = previewRemote
    ? posix.join(previewRemote.cwd, ".swarm", runId, workerId)
    : null;

  const isPosixInsideDir = (target: string, root: string): boolean => {
    const rel = posix.relative(root, target);
    return rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel));
  };

  const resolveSafeLocalReadFallback = (rawPath: string): string | null => {
    let cleaned = rawPath.trim();
    if (cleaned.startsWith("@")) cleaned = cleaned.slice(1).trim();
    if (!cleaned || cleaned.startsWith("~")) return null;
    const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(workspaceDir, cleaned);
    if (!existsSync(candidate)) return null;
    try {
      const realRoot = realpathSync(workspaceDir);
      const realTarget = realpathSync(candidate);
      return isPathInsideDir(realTarget, realRoot) ? realTarget : null;
    } catch {
      return null;
    }
  };

  const tools: ToolDefinition[] = [];

  if (sshEnv && previewRemoteWorkerDir) {
    const resolveWorkerRemote = async () => {
      const base = await getRemoteBaseInfo(sshEnv, workspaceDir, workspaceSlug);
      return { base, remoteWorkerDir: posix.join(base.cwd, ".swarm", runId, workerId) };
    };

    const gatedSshOps: BashOperations = {
      exec: (command, _cwd, opts) =>
        sshSemaphore.run(async () => {
          const { remoteWorkerDir } = await resolveWorkerRemote();
          return createSshBashOperations(sshEnv, {
            localWorkspaceDirs: localWsDirs,
            localCwd: workspaceDir,
            workspaceSlug,
            remoteCwdOverride: remoteWorkerDir,
          }).exec(command, remoteWorkerDir, opts);
        }, opts.signal),
    };
    const baseBash = createBashToolDefinition(previewRemoteWorkerDir, { operations: gatedSshOps });
    tools.push(
      defineTool({
        ...baseBash,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const { remoteWorkerDir } = await resolveWorkerRemote();
          return createBashToolDefinition(remoteWorkerDir, { operations: gatedSshOps }).execute(
            toolCallId,
            params,
            signal,
            onUpdate,
            withRemoteCwdContext(ctx, remoteWorkerDir),
          );
        },
      }) as unknown as ToolDefinition,
    );

    const baseRead = createReadToolDefinition(previewRemoteWorkerDir);
    tools.push(
      defineTool({
        ...baseRead,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const { base, remoteWorkerDir } = await resolveWorkerRemote();
          const nextPath = resolveRemoteToolPath(
            params.path,
            { home: base.home, cwd: remoteWorkerDir },
            localWsDirs,
          );
          try {
            return await createReadToolDefinition(remoteWorkerDir, {
              operations: createSshReadOperations(sshEnv, workspaceDir),
            }).execute(
              toolCallId,
              { ...params, path: nextPath },
              signal,
              onUpdate,
              withRemoteCwdContext(ctx, remoteWorkerDir),
            );
          } catch (remoteErr) {
            const fallback = resolveSafeLocalReadFallback(params.path);
            if (fallback) {
              return createReadToolDefinition(workspaceDir).execute(
                toolCallId,
                { ...params, path: fallback },
                signal,
                onUpdate,
                withRemoteCwdContext(ctx, workspaceDir),
              );
            }
            throw remoteErr;
          }
        },
      }) as unknown as ToolDefinition,
    );

    const baseLs = createLsToolDefinition(previewRemoteWorkerDir);
    tools.push(
      defineTool({
        ...baseLs,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const { base, remoteWorkerDir } = await resolveWorkerRemote();
          const nextPath = resolveRemoteToolPath(
            params.path,
            { home: base.home, cwd: remoteWorkerDir },
            localWsDirs,
          );
          return createLsToolDefinition(remoteWorkerDir, {
            operations: createSshLsOperations(sshEnv, workspaceDir),
          }).execute(
            toolCallId,
            { ...params, path: nextPath },
            signal,
            onUpdate,
            withRemoteCwdContext(ctx, remoteWorkerDir),
          );
        },
      }) as unknown as ToolDefinition,
    );

    const baseFind = createFindToolDefinition(previewRemoteWorkerDir);
    tools.push(
      defineTool({
        ...baseFind,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const { base, remoteWorkerDir } = await resolveWorkerRemote();
          const nextPath = resolveRemoteToolPath(
            params.path,
            { home: base.home, cwd: remoteWorkerDir },
            localWsDirs,
          );
          return createFindToolDefinition(remoteWorkerDir, {
            operations: createSshFindOperations(sshEnv, workspaceDir),
          }).execute(
            toolCallId,
            { ...params, path: nextPath },
            signal,
            onUpdate,
            withRemoteCwdContext(ctx, remoteWorkerDir),
          );
        },
      }) as unknown as ToolDefinition,
    );

    const baseGrep = createGrepToolDefinition(previewRemoteWorkerDir);
    tools.push(
      defineTool({
        ...baseGrep,
        async execute(_toolCallId, params, signal) {
          const res = await sshSemaphore.run(async () => {
            const { remoteWorkerDir } = await resolveWorkerRemote();
            return executeRemoteGrep(sshEnv, params, {
              localCwd: workspaceDir,
              signal,
              workspaceSlug,
              remoteBaseCwd: remoteWorkerDir,
              localWorkspaceDirs: localWsDirs,
            });
          }, signal);
          return {
            content: [{ type: "text", text: res.output.trimEnd() || "No matches found" }],
            details: {},
          };
        },
      }) as unknown as ToolDefinition,
    );

    const baseRemoteWrite = createWriteToolDefinition(previewRemoteWorkerDir);
    tools.push(
      defineTool({
        ...baseRemoteWrite,
        description:
          "在远程 worker 工作目录或远程 workspace evidence/ 中写入证据文件（禁止写其他路径）。",
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const { base, remoteWorkerDir } = await resolveWorkerRemote();
          const targetPath = resolveRemoteToolPath(
            params.path,
            { home: base.home, cwd: remoteWorkerDir },
            localWsDirs,
          );
          const allowedRemoteRoots = [remoteWorkerDir, posix.join(base.cwd, "evidence")];
          if (!allowedRemoteRoots.some((root) => isPosixInsideDir(targetPath, root))) {
            throw new Error(
              `Swarm worker 的 write 仅限写入远程工作目录 (${remoteWorkerDir}) 或 ${posix.join(base.cwd, "evidence")}，拒绝写入: ${params.path}`,
            );
          }
          return createWriteToolDefinition(remoteWorkerDir, {
            operations: createSshWriteOperations(sshEnv, workspaceDir),
          }).execute(
            toolCallId,
            { ...params, path: targetPath },
            signal,
            onUpdate,
            withRemoteCwdContext(ctx, remoteWorkerDir),
          );
        },
      }) as unknown as ToolDefinition,
    );
  } else {
    tools.push(
      createBashToolDefinition(workspaceDir) as unknown as ToolDefinition,
      createReadToolDefinition(workspaceDir) as unknown as ToolDefinition,
      createLsToolDefinition(workspaceDir) as unknown as ToolDefinition,
      createFindToolDefinition(workspaceDir) as unknown as ToolDefinition,
      createGrepToolDefinition(workspaceDir) as unknown as ToolDefinition,
    );

    // Local workers write evidence locally into workerDir / evidence/
    const baseWrite = createWriteToolDefinition(workspaceDir);
    tools.push(
      defineTool({
        ...baseWrite,
        description:
          "在本机工作区 evidence/ 或当前 worker 工件目录中写入证据文件（禁止写其他路径）。",
      }) as unknown as ToolDefinition,
    );
  }

  // Scope + Ledger helpers for pentest workers
  tools.push(
    defineTool({
      name: "pentest_check_scope",
      defaultActive: true,
      label: "Check Pentest Scope",
      description: "检查主机/URL/IP 是否落在授权 scope.json 及当前 worker subScope 内。",
      parameters: Type.Object({ target: Type.String() }),
      async execute(_id, params) {
        const res = checkScope(scope, params.target);
        if (!res.ok) {
          return { content: [{ type: "text", text: `拒绝: ${res.reason}` }], details: res as unknown };
        }
        if (task.subScope && task.subScope.length > 0) {
          const subRes = checkScope({ ...scope, in_scope: task.subScope }, params.target);
          if (!subRes.ok) {
            return {
              content: [
                {
                  type: "text",
                  text: `超出 subScope: ${subRes.reason}（分配范围: ${task.subScope.join(", ")}）`,
                },
              ],
              details: subRes as unknown,
            };
          }
        }
        return {
          content: [{ type: "text", text: `允许: ${params.target} (${res.matchedBy ?? "in_scope"})` }],
          details: res as unknown,
        };
      },
    }) as unknown as ToolDefinition,
    defineTool({
      name: "pentest_record_assets",
      defaultActive: true,
      label: "Record Pentest Assets",
      description: "将发现的域名/子域/IP/服务/端点去重并写入工作区 pentest/assets.json。",
      parameters: Type.Object({
        assets: Type.Array(
          Type.Object({
            kind: Type.Union([
              Type.Literal("domain"),
              Type.Literal("subdomain"),
              Type.Literal("ip"),
              Type.Literal("service"),
              Type.Literal("endpoint"),
            ]),
            value: Type.String(),
            source: Type.Optional(Type.String()),
            tags: Type.Optional(Type.Array(Type.String())),
            notes: Type.Optional(Type.String()),
          }),
          { minItems: 1 },
        ),
      }),
      async execute(_id, params) {
        const res = recordPentestAssets(workspaceDir, params.assets);
        return {
          content: [
            {
              type: "text",
              text: `assets.json 已更新（新增 ${res.added.length}，更新 ${res.updated.length}，总计 ${res.total}）`,
            },
          ],
          details: res,
        };
      },
    }) as unknown as ToolDefinition,
    defineTool({
      name: "pentest_record_coverage",
      defaultActive: true,
      label: "Record Pentest Coverage",
      description: "记录 (surface, risk_area) 覆盖情况到 pentest/coverage.jsonl。",
      parameters: Type.Object({
        surface: Type.String(),
        risk_area: Type.String(),
        outcome: Type.Union([
          Type.Literal("reported"),
          Type.Literal("no_issue_found"),
          Type.Literal("ruled_out"),
          Type.Literal("not_applicable"),
          Type.Literal("needs_follow_up"),
        ]),
        asset_id: Type.Optional(Type.String()),
        evidence: Type.Optional(Type.String()),
        reason: Type.Optional(Type.String()),
      }),
      async execute(_id, params) {
        const res = recordPentestCoverage(workspaceDir, params);
        const summary = summarizePentestCoverage(workspaceDir);
        return {
          content: [
            {
              type: "text",
              text: res.gap
                ? `已记录 ${res.entry.id}（覆盖缺口: ${res.gap}）`
                : `已记录 ${res.entry.id}: ${res.entry.surface} [${res.entry.riskArea}] -> ${res.entry.outcome}`,
            },
          ],
          details: { ...res, summary },
        };
      },
    }) as unknown as ToolDefinition,
  );

  if (sshEnv) {
    tools.push(
      defineTool({
        name: "pentest_fetch",
        defaultActive: true,
        label: "Fetch Remote Artifact",
        description:
          "将远端 SSH 环境生成的文件（如响应包、nmap 输出）通过 SFTP 拉回本机工作区 evidence/ 下留档。",
        parameters: Type.Object({
          remote_path: Type.String(),
          local_name: Type.Optional(Type.String()),
        }),
        async execute(_id, params, signal) {
          const baseName = sanitizeWorkspaceName(
            basename((params.local_name ?? params.remote_path).replace(/\/+$/, "")) || "artifact",
          );
          const evidenceDir = join(workspaceDir, "evidence");
          let dest = join(evidenceDir, baseName);
          for (let n = 2; existsSync(dest); n += 1) dest = join(evidenceDir, `${baseName}-${n}`);
          const result = await sshSemaphore.run(
            async () => {
              const base = await getRemoteBaseInfo(sshEnv, workspaceDir, workspaceSlug);
              const remoteWorkerDir = posix.join(base.cwd, ".swarm", runId, workerId);
              return fetchRemotePath(sshEnv, params.remote_path, dest, {
                localCwd: workspaceDir,
                signal,
                workspaceSlug,
                remoteBaseCwd: remoteWorkerDir,
                localWorkspaceDirs: localWsDirs,
              });
            },
            signal,
          );
          return {
            content: [
              {
                type: "text",
                text: `已拉回 ${params.remote_path} -> ${relative(workspaceDir, result.localPath)} (${result.bytes} 字节)`,
              },
            ],
            details: result,
          };
        },
      }) as unknown as ToolDefinition,
    );
  }

  if (task.role === "vuln-verifier" || task.role === "evidence-auditor") {
    tools.push(
      defineTool({
        name: "pentest_record_finding",
        defaultActive: true,
        label: "Record Verified Pentest Finding",
        description:
          "将实证漏洞写入 pentest/findings.json（校验 scope、工作区内证据文件、逐字引证与 5 轴证伪）。",
        parameters: Type.Object({
          finding_id: Type.Optional(Type.String()),
          title: Type.String(),
          severity: Type.Union([
            Type.Literal("critical"),
            Type.Literal("high"),
            Type.Literal("medium"),
            Type.Literal("low"),
            Type.Literal("info"),
          ]),
          vuln_class: Type.String(),
          target: Type.String(),
          asset_id: Type.Optional(Type.String()),
          parameter: Type.Optional(Type.String()),
          description: Type.String(),
          remediation: Type.String(),
          evidence_path: Type.String(),
          evidence_quotes: Type.Array(Type.String(), { minItems: 1 }),
          falsification: Type.Object({
            reachability: Type.String(),
            preconditions: Type.String(),
            downstreamControls: Type.String(),
            scopeCheck: Type.String(),
            alternativeExplanations: Type.String(),
          }),
          retest_status: Type.Optional(
            Type.Union([
              Type.Literal("still_reproducible"),
              Type.Literal("fixed"),
              Type.Literal("cannot_confirm"),
            ]),
          ),
          retest_note: Type.Optional(Type.String()),
          mark_false_positive: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params, signal) {
          const localEvidencePath = await ensureLocalPentestEvidence({
            workspaceDir,
            evidencePath: params.evidence_path,
            sshEnv,
            remoteBaseDirs: sshEnv ? [`.swarm/${runId}/${workerId}`] : undefined,
            localCwd: workspaceDir,
            signal,
          });
          const res = recordPentestFinding(workspaceDir, {
            ...params,
            evidence_path: localEvidencePath,
          });
          return {
            content: [
              {
                type: "text",
                text: `${res.created ? "新增" : "更新"} ${res.finding.id} -> status=${res.finding.status}${res.proofIssues.length > 0 ? ` (${res.proofIssues.join("; ")})` : ""}`,
              },
            ],
            details: res,
          };
        },
      }) as unknown as ToolDefinition,
    );
  }

  const hooksExtension: ExtensionFactory = (api) => {
    if (sshEnv) {
      api.on("before_agent_start", async (event) => {
        const probed = await probeRemoteEnvironment(sshEnv, {
          localCwd: workspaceDir,
          workspaceSlug,
        });
        event.systemPromptOptions.cwd = posix.join(probed.cwd, ".swarm", runId, workerId);
      });
    }

    api.on("tool_call", async (event) => {
      if (isToolCallEventType("bash", event)) {
        const decision = evaluatePentestWorkerBashGuard({
          command: event.input.command,
          scope,
          subScope: task.subScope,
        });
        if (!decision.allowed) {
          return { block: true, reason: decision.reason };
        }
        return;
      }

      if (!sshEnv && isToolCallEventType("write", event)) {
        const resolvedTarget = expandLocalPath(event.input.path, workspaceDir);
        const ok = allowedLocalWriteRoots.some((root) => isPathInsideDir(resolvedTarget, root));
        if (!ok) {
          return {
            block: true,
            reason: `Swarm worker 的 write 仅限写入 evidence/ 或自身工作目录 (${workerDir})，拒绝写入: ${event.input.path}`,
          };
        }
        event.input.path = resolvedTarget;
      }
    });

    api.on("tool_result", async (event) => {
      let modifiedContent = event.content;
      let changed = false;

      if (event.toolName === "bash") {
        const textPart = event.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        const spilled = spillLargeToolOutput(workspaceDir, `swarm-${workerId}-bash`, textPart);
        if (sshEnv && spilled.spilled && spilled.evidencePath) {
          await mirrorWorkspaceFileToRemote({
            env: sshEnv,
            relPath: spilled.evidencePath,
            content: textPart,
            localCwd: workspaceDir,
            workspaceSlug,
          });
        }
        const { wrapped } = wrapUntrustedDataEnvelope(`swarm:${workerId}:bash`, spilled.text);
        const otherParts = event.content.filter((c) => c.type !== "text");
        modifiedContent = [{ type: "text", text: wrapped }, ...otherParts];
        changed = true;
      }

      const delta = blackboard.getDeltaForWorker(workerId, task.role, subscribedTopics);
      if (delta) {
        modifiedContent = [...modifiedContent, { type: "text", text: `\n\n${delta.text}` }];
        changed = true;
      }

      if (changed) {
        return { content: modifiedContent };
      }
    });
  };

  const noiseProfile = scope.noise_profile ?? "balanced";
  const systemPrompt = [
    `你是 pi-cyber 渗透蜂群的专项执行单元 (workerId=${workerId}, role=${task.role} / ${meta.label})。`,
    ...(sshEnv && previewRemote && previewRemoteWorkerDir
      ? [
          `远程主工作区: ${previewRemote.cwd}`,
          `远程个人工区 (CWD): ${previewRemoteWorkerDir}`,
          `执行环境: SSH 远程 (${sshEnv.target})，所有 bash/read/write/ls/find/grep 均在上述远程个人工区执行；pentest_* 台账自动写入本机控制面。`,
        ]
      : [
          `主工作区: ${workspaceDir}`,
          `个人工区: ${workerDir}`,
          "执行环境: 本机受控 bash + 工作区证据目录。",
        ]),
    "",
    "【职责指引】",
    meta.instructions,
    task.subScope && task.subScope.length > 0
      ? `【硬边界 subScope】你只被允许探测以下子范围（越界命令会被底层护栏拒绝）: ${task.subScope.join(", ")}`
      : "",
    "",
    formatScopePromptSection(scope),
    "",
    formatNoiseProfilePromptSection(noiseProfile),
    "",
    formatDataEnvelopePromptRule(),
    "",
    "【黑板协同】",
    "- 独占扫描高开销目标前先调 `board_claim`；完成后可释放或依赖自动回收。",
    "- 把重要事实/端点/漏洞线索及时写入 `board_post`；发现相互矛盾的结果也要如实记录以便 Coordinator 仲裁。",
    "- 你没有交互权，不要等待用户确认；只交付证据充分、边界严格受控的调查结果。",
  ]
    .filter(Boolean)
    .join("\n");

  return { tools, hooksExtension, systemPrompt };
}

export function buildReverseWorkerToolBundle(input: {
  runId: string;
  workerId: string;
  workspaceDir: string;
  task: SwarmTaskSpec;
  parentCtx: SwarmParentContext;
  mcpSemaphores: Map<string, AsyncSemaphore>;
  blackboard: BlackboardStore;
}): WorkerToolBundle {
  const { runId, workerId, workspaceDir, task, parentCtx, mcpSemaphores, blackboard } = input;
  const meta = getRoleMeta("reverse", task.role);
  const subscribedTopics =
    task.subscribedTopics && task.subscribedTopics.length > 0
      ? task.subscribedTopics
      : meta.defaultTopics;
  const workerDir = join(workspaceDir, ".cyber", "swarm", runId, "workers", workerId);
  const scriptsDir = join(workspaceDir, "reverse", "scripts");
  if (task.role === "algo-verifier") {
    mkdirSync(scriptsDir, { recursive: true });
  }

  const tools: ToolDefinition[] = [
    createReadToolDefinition(workspaceDir) as unknown as ToolDefinition,
    createLsToolDefinition(workspaceDir) as unknown as ToolDefinition,
    createFindToolDefinition(workspaceDir) as unknown as ToolDefinition,
    createGrepToolDefinition(workspaceDir) as unknown as ToolDefinition,
    createBashToolDefinition(workspaceDir) as unknown as ToolDefinition,
  ];

  const allowedWriteRoots =
    task.role === "algo-verifier" ? [scriptsDir, workerDir] : [workerDir];

  tools.push(
    defineTool({
      ...createWriteToolDefinition(workspaceDir),
      description:
        task.role === "algo-verifier"
          ? "写入算法还原脚本（reverse/scripts/）或当前 worker 工件。"
          : "写入当前 worker 分析工件（禁止修改 targets/ 或覆盖主报告）。",
    }) as unknown as ToolDefinition,
  );

  // Attach shared read-only MCP proxy tools (Ghidra/IDA/Rizin/jadx/apk/ipa) without launching duplicates
  const proxyBundle = buildReverseMcpProxyTools(
    parentCtx.tools && parentCtx.executeTool
      ? { tools: parentCtx.tools, executeTool: parentCtx.executeTool }
      : undefined,
    mcpSemaphores,
  );
  tools.push(...proxyBundle.tools);

  const manifest = readManifest(workspaceDir);
  const targetsSummary =
    manifest && manifest.targets.length > 0
      ? manifest.targets.map((t) => `- ${t.name} (${t.kind}): ${t.path}`).join("\n")
      : "- (当前未在 manifest 登记样本，请只检查工作区 targets/ 已有只读文件)";

  const hooksExtension: ExtensionFactory = (api) => {
    api.on("tool_call", async (event) => {
      if (isToolCallEventType("bash", event)) {
        const decision = evaluateReverseWorkerBashGuard({
          command: event.input.command,
          workspaceDir,
        });
        if (!decision.allowed) {
          return { block: true, reason: decision.reason };
        }
        return;
      }

      if (isToolCallEventType("write", event)) {
        const resolvedTarget = expandLocalPath(event.input.path, workspaceDir);
        const ok = allowedWriteRoots.some((root) => isPathInsideDir(resolvedTarget, root));
        if (!ok) {
          return {
            block: true,
            reason: `Swarm reverse worker (${task.role}) 不允许写入该路径: ${event.input.path}（仅允许 ${allowedWriteRoots.join(", ")}）`,
          };
        }
        event.input.path = resolvedTarget;
      }
    });

    api.on("tool_result", async (event) => {
      const delta = blackboard.getDeltaForWorker(workerId, task.role, subscribedTopics);
      if (delta) {
        return {
          content: [...event.content, { type: "text", text: `\n\n${delta.text}` }],
        };
      }
    });
  };

  const mcpSection =
    proxyBundle.attachedNames.length > 0
      ? [
          `已挂载只读共享 MCP 代理（共 ${proxyBundle.attachedNames.length} 个，已按工具并发队列隔离，禁止私自拉起新 MCP 实例）：`,
          proxyBundle.attachedNames.slice(0, 24).join(", ") +
            (proxyBundle.attachedNames.length > 24 ? " ..." : ""),
          proxyBundle.blockedNames.length > 0
            ? `已屏蔽写/执行类 MCP（${proxyBundle.blockedNames.length} 个，如重命名/改注释/打补丁/执行脚本）；若需要修改符号或注释，请通过 \`board_post\` 提交 \`kind="proposal"\` 由 Coordinator 审核落地。`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "当前主会话未挂载活跃逆向 MCP 工具；请优先使用只读 CLI（file / strings / readelf / otool / objdump / rizin -q）与源码/反编译产物分析。";

  const systemPrompt = [
    `你是 pi-cyber 逆向蜂群的专项执行单元 (workerId=${workerId}, role=${task.role} / ${meta.label})。`,
    `主工作区: ${workspaceDir}`,
    `个人工区: ${workerDir}`,
    "",
    "【已登记样本】",
    targetsSummary,
    "",
    "【职责指引】",
    meta.instructions,
    task.focusArea ? `【分配焦点 focus_area】${task.focusArea}` : "",
    "",
    "【共享 MCP 治理与只读红线】",
    mcpSection,
    "- 严禁篡改 `targets/` 原始样本，严禁并行执行未知样本或 Frida/GDB 动态调试。",
    "- 分析大函数/大类前先通过 `board_claim` 占锁（如 `func:0x401200` 或 `class:com.app.Crypto`），避免重复反编译。",
    "- 把地址、符号语义、常量、交叉引用结论通过 `board_post` (`fact` / `lead` / `proposal`) 写回黑板。",
  ]
    .filter(Boolean)
    .join("\n");

  return { tools, hooksExtension, systemPrompt };
}
