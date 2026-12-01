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
  detectNoisyCommandInQuietMode,
  formatDataEnvelopePromptRule,
  formatNoiseProfilePromptSection,
  parseSimpleCommandArgv,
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
  extractHostsFromCommand,
  formatScopePromptSection,
  isAllowedAlways,
  type CyberScope,
} from "../scope.ts";
import { quoteShellPath, readManifest, sanitizeWorkspaceName } from "../workspace.ts";
import { buildReverseMcpProxyTools } from "./mcp-proxy.ts";
import type { AsyncSemaphore } from "./semaphore.ts";
import type {
  PentestWorkerRole,
  ReverseWorkerRole,
  SwarmMode,
  SwarmParentContext,
  SwarmTaskSpec,
  SwarmWorkerRole,
} from "./types.ts";

export interface RoleProfileMeta {
  role: SwarmWorkerRole;
  mode: SwarmMode;
  label: string;
  description: string;
  defaultTopics: readonly string[];
  defaultMaxTurns: number;
  instructions: string;
}

export const PENTEST_ROLE_PROFILES: Record<PentestWorkerRole, RoleProfileMeta> = {
  "recon-network": {
    role: "recon-network",
    mode: "pentest",
    label: "网络侦察兵",
    description: "负责端口扫描、服务识别、ASN/CIDR 测绘与资产去重入账",
    defaultTopics: ["network", "infra", "directive"],
    defaultMaxTurns: 12,
    instructions:
      "聚焦端口、协议栈与基础设施指纹；先用 `board_claim` 锁住子网/主机再扫，发现写入 `pentest_record_assets` 并发布 `fact`（topic=`network`, key=`port:<host>:<port>`）和给 web/vuln 的 `lead`。",
  },
  "recon-web": {
    role: "recon-web",
    mode: "pentest",
    label: "Web 测绘兵",
    description: "负责 HTTP 指纹、虚拟主机、目录路由与接口端点发现",
    defaultTopics: ["web", "network", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "聚焦 HTTP 响应头、WAF 指纹、隐藏路由与 API 端点；严格遵守限速与噪音档位；将存活站点写入 `pentest_record_assets` 并通过 `board_post` 发布高价值接口 `lead`。",
  },
  "surface-analyst": {
    role: "surface-analyst",
    mode: "pentest",
    label: "攻击面分析员",
    description: "负责梳理参数、认证鉴权边界、上传点、SSRF/SQLi/IDOR 高风险点",
    defaultTopics: ["web", "surface", "vuln", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "基于已有证据或轻量化 HTTP 请求枚举输入参数、会话逻辑与权限模型，按攻击面生成精准验证假设（`lead` targetRole=`vuln-verifier`）并记录 `pentest_record_coverage`。",
  },
  "vuln-verifier": {
    role: "vuln-verifier",
    mode: "pentest",
    label: "漏洞验证员",
    description: "执行最小化 PoC 复现、5 轴证伪核验与结构化漏洞登记",
    defaultTopics: ["vuln", "surface", "web", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "仅对已有高价值线索做最小无害验证；先 `board_claim` 再验证；将完整请求/响应证据保存后调用 `pentest_record_finding`（附逐字 quote 与 5 轴证伪）及 `pentest_record_coverage`。",
  },
  "evidence-auditor": {
    role: "evidence-auditor",
    mode: "pentest",
    label: "复核审计员",
    description: "交叉复核候选漏洞、核对证据真实性与补充覆盖度缺口",
    defaultTopics: ["*"],
    defaultMaxTurns: 10,
    instructions:
      "针对黑板上的 `candidate` 或冲突事实独立复核证据文件与响应原文，发现误报及时用 `board_post` 标出冲突并更新 `pentest_record_finding`。",
  },
};

export const REVERSE_ROLE_PROFILES: Record<ReverseWorkerRole, RoleProfileMeta> = {
  "triage-scout": {
    role: "triage-scout",
    mode: "reverse",
    label: "分诊侦察员",
    description: "负责样本格式、架构、加壳检测、导入导出表与可疑字符串初筛",
    defaultTopics: ["triage", "directive"],
    defaultMaxTurns: 10,
    instructions:
      "完成文件头/节区/导入表/字符串与打包特征分诊；通过 `board_post` 发布 fact（key 如 `bin:arch`, `bin:packer`, `strings:ioc`）并为协议/加密子系统发出 `lead`。",
  },
  "layer-analyst": {
    role: "layer-analyst",
    mode: "reverse",
    label: "跨层分析员",
    description: "负责 APK Java/Smali ↔ native .so 或 IPA Mach-O 分层边界映射",
    defaultTopics: ["triage", "layer", "subsystem", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "追踪 JNI 注册、Flutter/Unity 边界、资源与配置加载点；通过只读 MCP 代理与静态搜索串联跨层调用链，发现符号重命名建议通过 `board_post` kind=`proposal` 提交。",
  },
  "subsystem-analyst": {
    role: "subsystem-analyst",
    mode: "reverse",
    label: "子系统剖析员",
    description: "深度逆向指定模块（加解密、授权校验、网络协议、核心状态机）",
    defaultTopics: ["*"],
    defaultMaxTurns: 16,
    instructions:
      "聚焦分配的 `focusArea`（函数地址/类/子系统），通过 `board_claim` 认领目标后用只读 MCP 代理反编译分析；禁止直接改 IDB/Ghidra，函数重命名/注释一律以 `board_post` kind=`proposal` 提交。",
  },
  "algo-verifier": {
    role: "algo-verifier",
    mode: "reverse",
    label: "算法还原验证员",
    description: "在 reverse/scripts/ 下编写离线 Python/Node 还原脚本验证加解密/签名算法",
    defaultTopics: ["crypto", "subsystem", "directive"],
    defaultMaxTurns: 12,
    instructions:
      "基于子系统分析结果编写离线验证脚本（仅写入 `reverse/scripts/`），严禁运行工作区 `targets/` 中的原始未知样本；把验证通过的密钥、常量和脚本路径发布到黑板。",
  },
};

export function getRolesForMode(mode: SwarmMode): RoleProfileMeta[] {
  return mode === "pentest"
    ? Object.values(PENTEST_ROLE_PROFILES)
    : Object.values(REVERSE_ROLE_PROFILES);
}

export function isValidRoleForMode(mode: SwarmMode, role: string): role is SwarmWorkerRole {
  return mode === "pentest" ? role in PENTEST_ROLE_PROFILES : role in REVERSE_ROLE_PROFILES;
}

export function getRoleMeta(mode: SwarmMode, role: SwarmWorkerRole): RoleProfileMeta {
  if (mode === "pentest") {
    return PENTEST_ROLE_PROFILES[role as PentestWorkerRole];
  }
  return REVERSE_ROLE_PROFILES[role as ReverseWorkerRole];
}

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

/**
 * Hard worker-side bash guardrail for pentest mode: verifies workspace scope, optional worker
 * subScope, and quiet noise-profile command restrictions.
 */
export function evaluatePentestWorkerBashGuard(input: {
  command: string;
  scope: CyberScope;
  subScope?: readonly string[];
}): { allowed: boolean; reason?: string } {
  const hosts = extractHostsFromCommand(input.command);

  for (const host of hosts) {
    if (isAllowedAlways(input.scope, host)) continue;

    const scopeRes = checkScope(input.scope, host);
    if (!scopeRes.ok) {
      return {
        allowed: false,
        reason: `Swarm 越界拦截: ${scopeRes.reason}`,
      };
    }

    if (input.subScope && input.subScope.length > 0) {
      const narrowedScope: CyberScope = {
        ...input.scope,
        in_scope: [...input.subScope],
      };
      const subRes = checkScope(narrowedScope, host);
      if (!subRes.ok) {
        return {
          allowed: false,
          reason: `Swarm subScope 拦截: 目标 "${host}" 不在本 worker 分配的 subScope (${input.subScope.join(", ")}) 内。`,
        };
      }
    }
  }

  if (input.scope.noise_profile === "quiet") {
    const noisy = detectNoisyCommandInQuietMode(input.command);
    if (noisy.risky) {
      return {
        allowed: false,
        reason: `Swarm quiet 模式拦截高噪音扫描 (${noisy.binary ?? "scanner"})；请改用低噪探测或联系 Coordinator 调整 noise_profile。`,
      };
    }
  }

  return { allowed: true };
}

const SAFE_STATIC_TARGET_BINS = new Set([
  "file",
  "strings",
  "readelf",
  "objdump",
  "nm",
  "otool",
  "nm-classic",
  "rabin2",
  "rizin",
  "sha256sum",
  "shasum",
  "md5sum",
  "hexdump",
  "xxd",
  "ls",
  "stat",
  "wc",
  "head",
  "tail",
  "grep",
  "rg",
  "unzip",
  "javap",
]);

/**
 * Hard worker-side bash guardrail for reverse mode: blocks mutations to `targets/` and blocks
 * executing unknown target binaries or dynamic instrumentation inside parallel swarm workers.
 */
export function evaluateReverseWorkerBashGuard(input: {
  command: string;
  workspaceDir: string;
}): { allowed: boolean; reason?: string } {
  const cmd = input.command.trim();
  if (!cmd) return { allowed: true };

  const dynamicPattern = /(?:^|[;&|]\s*)(?:frida|gdb|lldb|strace|ltrace|wine|qemu-[^\s]+)\b/i;
  if (dynamicPattern.test(cmd)) {
    return {
      allowed: false,
      reason: "Swarm reverse worker 禁止并行执行动态调试/插桩命令（请由 Coordinator 串行推进）。",
    };
  }

  const destructiveTargetsPattern =
    /(?:^|[;&|]\s*)(?:rm|mv|chmod|chown|dd|truncate|shred)\b[^\n;]*\btargets(?:\/|\b)|>\s*[^\s]*\btargets\//i;
  if (destructiveTargetsPattern.test(cmd)) {
    return {
      allowed: false,
      reason: "Swarm reverse worker 禁止修改或删除 `targets/` 下的原始样本。",
    };
  }

  const directExecTargetsPattern =
    /(?:^|[;&|\s'"])(?:\.\/)?targets\/[^\s'"]+|\btmp\/targets\//i;
  const escapedWsTargets = input.workspaceDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const absExecPattern = new RegExp(`(?:^|[;&|\\s'"])${escapedWsTargets}\\/targets\\/[^\\s'"]+`, "i");

  if (directExecTargetsPattern.test(cmd) || absExecPattern.test(cmd)) {
    const argv = parseSimpleCommandArgv(cmd);
    if (!argv) {
      return {
        allowed: false,
        reason: "Swarm reverse worker 禁止在复合命令/重定向中引用 `targets/` 样本（仅允许单一只读静态检查命令）。",
      };
    }
    const bin = argv[0]!.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    const rizinMutating = bin === "rizin" && argv.some((a) => a === "-w" || a === "-oo");
    if (!SAFE_STATIC_TARGET_BINS.has(bin) || rizinMutating) {
      return {
        allowed: false,
        reason: "Swarm reverse worker 禁止直接运行 `targets/` 中的样本文件（仅允许静态只读命令检查）。",
      };
    }
  }

  return { allowed: true };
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
