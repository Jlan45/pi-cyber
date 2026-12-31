# pi-cyber

面向网络安全场景的模块化 Pi 插件包（Pi Package）。以**统一 Cyber 工作区**（一次任务 / 同一目标一个目录）为上下文边界，在同一目录内通过工作模式切换开展渗透、逆向、溯源与修复。

## 核心模型

- **目录 = 任务边界**：`/cyber <任务名>` 在固定根目录下创建 `<name>-YYYYMMDD` 工作区并迁移会话。根目录默认 `~/cyber-workspaces`，可用环境变量 `PI_CYBER_ROOT` 或 `~/.pi/agent/pi-cyber/settings.json` 的 `workspaceRoot` 改；不再跟着 pi 的启动目录走
- **模式 = 工作视角**：`/cyber pentest|reverse` 只切换模式，不更换目录。每个模式只暴露自己的工具和命令；溯源、漏洞修复模式还没有实现，选择器里不列出
- **模式外就是普通会话**：没进入模式、或 `/cyber off` 之后，不注入工作区 prompt 和 skill，不重定向路径，bash 和 Pi 内置的一致（沿用你设置里的 `shellPath` / `shellCommandPrefix`）
- **产物落盘**：各模式写入工作区内约定子目录；范围与资产由 `scope.json` / `targets/` 共享

```text
<engagement>-YYYYMMDD/
├── .cyber/manifest.json
├── scope.json
├── targets/
├── notes/  evidence/  reports/
├── pentest/  reverse/  attribution/  remediation/
└── .cyber-tools/<toolName>/
```

## 目录结构

```text
pi-cyber/
├── package.json
├── tsconfig.json
├── src/shared/
│   ├── mode.ts          # 模式定义、按模式分组的工具/命令可见性
│   ├── engage.ts        # 一步进入：登记目标 + 建区 + 迁移会话
│   ├── workspace.ts     # 统一工作区创建 / 会话迁移 / 布局
│   ├── execution.ts     # 本机 / SSH 执行环境、主机密钥校验、SFTP 拉回
│   ├── swarm/           # 多代理蜂群调度器、工作区黑板、模式护栏与只读 MCP 代理
│   ├── tools.ts         # 通用 MCP 工具生命周期管理
│   └── scope.ts         # scope.json 解析与越界检查
├── extensions/
│   ├── core/            # /cyber 工作区总控 + 路径重定向
│   ├── pentest/         # 渗透：scope 护栏、工具、prompt
│   ├── reverse/         # 逆向：目标登记、工具、prompt
│   ├── swarm/           # 蜂群协调器工具（swarm_*）与 /swarm 监控面板
│   ├── attribution/
│   └── remediation/
├── skills/
├── prompts/
└── tests/               # npm test
```

## 快捷入口与热键（无需记忆命令）

除保留所有斜杠命令外，现在默认支持对话式进入、样本拖入自动识别和热键控制台：

- **自然语言直达（`cyber_enter`）**：直接说“对 `https://example.com` 做渗透评估”或“帮我分析 `./app.apk`”，模型会自动创建/绑定工作区、切换模式并推进后续步骤。
- **拖入样本路径自动识别**：在输入框里粘贴或拖入二进制 / APK / IPA / DEX / JAR 路径（支持带引号或转义空格），回车确认一次即可自动进入逆向模式、登记样本并预启动推荐 MCP。
- **全局热键 & 状态条**：进入 Cyber 模式后输入框上方会显示实时状态条（支持在 `Alt+C` 中切换「完整多行 / 紧凑单行」，并在 `~/.pi/agent/pi-cyber/settings.json` 通过 `animations: "first" | "always" | "off"` 和 `hudCompact` 配置）：
  - `Alt+C`：打开统一 **Cyber Control Hub**（切换/新建项目、切换模式、切 Runtime、编辑 Scope、管理/检查 MCP、切换 HUD 布局与动画策略）
  - `Alt+R`：渗透模式打开 Runtime 选择器（支持单屏表单新增/编辑/测试 SSH 连通性/删除，密码字段掩码显示并支持 `$ENV:VAR_NAME` 引用）；逆向模式打开 MCP 管理器（支持一键启停、切换当前分析样本、`check` 滚动诊断报告与编辑 `tool-paths.json`）
  - `Alt+M`：快速在「渗透」与「逆向」模式间切换
- **CLI 启动参数**：`pi -e . --cyber pentest` 或 `pi -e . --cyber reverse --cyber-target ./app.apk` 启动即就绪。

## 常用命令

| 命令 | 作用 |
|------|------|
| `/cyber` | 播放开场动画后进入固定大小的 Cyber Console（项目预览、启动模式切换、新建项目与历史会话恢复） |
| `/cyber <任务名>` | 直接创建工作区并迁移会话 |
| `/cyber reverse <样本路径>` | 一步完成：建区（无工作区时）、登记样本、进入逆向模式 |
| `/cyber pentest\|reverse` | 在当前工作区内切换模式 |
| `/cyber off` | 退出工作模式（保留目录） |
| `/pentest` / `/reverse` | 已进入工作模式后在两个模式间切换；`/reverse <路径>` 同时登记样本 |
| `/runtime` | 仅渗透模式：选择或管理执行环境，远程时接管 bash / `!` |
| `/reverse-tools` | 仅逆向模式：TUI 下无参直接打开 MCP 管理面板，或带子命令 `/reverse-tools [status \| check [name] \| start <name> \| stop <name> \| reload [name]]` |
| `/swarm` | 渗透/逆向模式：打开实时分栏蜂群监控看板（Workers / Facts & 冲突 / Leads / Proposals 审批 / Runs 切换，`/swarm models` 直达模型配置） |

## 多代理蜂群（Agent Swarm + 黑板协同）

进入 `pentest` 或 `reverse` 模式后，主会话自动担任 **Coordinator**，可通过 `swarm_dispatch`、`swarm_status`、`swarm_blackboard`、`swarm_directive`、`swarm_wait`、`swarm_cancel` 调度隔离执行的多视角 worker（`swarm_dispatch` 默认 `wait=false` 异步派发不阻塞对话，运行中可通过 `/swarm` 或工具随时查看黑板，完成后自动推送汇总唤醒 Coordinator）：

- **蜂群模型指定（5 层优先级）**：`task.model` > `swarm_dispatch.default_model` > 工作区 `.cyber/swarm.json` > 全局 `~/.pi/agent/pi-cyber/swarm.json` > 主会话当前模型；支持按角色指定（如侦察/分诊用快模型，验证/子系统分析用强模型）与思考深度（`thinking_level`），未匹配时在 Digest 与 `swarm_status` 返回明确回退警告；可通过 `/swarm models` 或 `Alt+C` 居中弹窗图形化配置。

- **黑板通信（`.cyber/swarm/<runId>/`）**：
  - `events.jsonl`（Append-only 事件流：`fact` / `claim` / `release` / `lead` / `proposal` / `directive`）与 `snapshot.json`、`digest.md`、`workers/<workerId>/`。
  - 同一 `key` 的事实自动去重并检测冲突；高开销探测前通过 `board_claim` 抢占带 TTL 的互斥锁；> 2KB 载荷自动溢出转存到 `workers/<id>/raw/`；通过工具有限游标做增量 delta 推送，无新事件时 0 token 开销。
- **渗透蜂群（`pentest`）**：`recon-network` / `recon-web` / `surface-analyst` / `vuln-verifier` / `evidence-auditor`；硬性校验 `scope.json`（含 `allow_always` 非目标基础设施白名单）与 `sub_scope`、`quiet` 档自动限制并发为 1、复用共享 SSH 通道限流池与独立远端 `.swarm/<runId>/<workerId>/`、远程证据自动 SFTP 拉回核验。
- **逆向蜂群（`reverse`）**：`triage-scout` / `layer-analyst` / `subsystem-analyst` / `algo-verifier`；**零重复拉起 MCP**，通过只读代理串行排队复用主会话的 Ghidra / IDA（含只读模板查询 `mcp__ida_pro__readonly_query`）/ Rizin / jadx / apk / ipa，禁止修改 `targets/` 或并行运行未知样本，符号重命名与注释修改一律提交为黑板 `proposal` 由 Coordinator 审核落地。

## 渗透模式要点

1. `/cyber <任务名>` 创建工作区  
2. 配置执行环境（列表，含 `name` / `type`；ssh 含认证）：  
   - 全局默认：`~/.pi/agent/pi-cyber/execution.json`（`/runtime ssh lab root@host --global`）  
   - 工作区覆盖：`.cyber/execution.json`（同名覆盖 + `active`）  
   - 切换：`/runtime` 选择器，或 `/runtime use <name>` / `local`
3. `pentest_set_scope` 写入授权范围（`in_scope` / `out_of_scope` / `noise_profile`，默认 `balanced`；也可通过 `Alt+C` 切换 `quiet` / `balanced` / `aggressive` 噪音档位）  
4. 信息收集与安全评估（远程 SSH runtime 激活时，`bash`、`read`、`write`、`edit`、`ls`、`find`、`grep` 与 `!` / `!!` 全部直接在远端执行；不再注入本机 MCP）：
   - `bash` 输出自动包一层随机 nonce `[[PI_CYBER_DATA ...]]` 防 Prompt Injection，超大输出自动落盘到 `evidence/raw/`
   - `quiet` 模式下高噪音扫描/爆破命令触发弹窗确认
   - 结构化账本：`pentest_record_assets`（`pentest/assets.json`）、`pentest_record_coverage`（`pentest/coverage.jsonl`）、`pentest_record_finding`（`pentest/findings.json`，校验工作区证据文件 + 原文引证 + 5 轴证伪门控，支持复测）
5. 如需将远端文件拉回本机 `evidence/` 留档，可用 `pentest_fetch` 通过 SFTP 拉回  
6. 证据与报告写入工作区（可用 `pentest_render_report` 一键生成标准报告到 `reports/`）

授权范围（`scope.json`）：
- `pentest_set_scope` 写入 `in_scope` / `out_of_scope` 并可通过 `Alt+C` 多字段表单编辑 `allow_always` 与 `enforcement`（`confirm` 默认越界弹窗确认 / `block` 硬拦截 / `prompt-only`）
- 可用 `pentest_check_scope` 辅助核对目标（支持域名、通配符、IPv4/IPv6 与 CIDR）

SSH 执行环境：
- 主机密钥默认 `accept-new`：首次连接记下指纹（`~/.pi/agent/pi-cyber/known_hosts`，同时读 `~/.ssh/known_hosts`），之后密钥变了会拒绝连接。环境里可设 `hostKeyCheck` 为 `strict` 或 `off`
- `execution.json` 无效时不会回退到本机，bash 和 `!` 会被直接拒绝并提示原因
- `execution.json` 以 0600 权限原子写入；优先用 key 或 ssh-agent，密码与私钥口令支持 `$ENV:VAR_NAME` 引用环境变量避免明文落盘

## 逆向模式要点

1. 任何时候：`/cyber reverse <样本路径>`。没有工作区就按样本名在工作区根目录下新建，登记样本并进入逆向模式  
2. 已在逆向模式：`/reverse <二进制>` 或 `reverse_add_target` 将样本拷入 `targets/`  
3. 模型用 `reverse_tool`（或你用 `/reverse-tools`）按类型启动 MCP：原生用 IDA / Ghidra / Rizin，APK 用 `apk`（smali）和 `jadx`（Java），IPA 用 `ipa`。`reverse_tool start` 会等到 MCP 连上或失败才返回；同一个工具重复 start 不会重启；`target` 参数可指定分析哪个已登记样本
   - `tools.json` 里 `mcp.timeout` 是单次请求超时，单位**秒**；`mcp.startupTimeoutSec` 是启动上限，超过就报失败
4. 工具路径不写死在仓库里。首次启动会在 `~/.pi/agent/pi-cyber/tool-paths.json` 写入探测结果，改这个文件即可换 Ghidra、Java、Rizin、jadx jar 等位置
5. 环境自检：在逆向模式里运行 `/reverse-tools check`（或单独检查某个工具 `/reverse-tools check ghidra`），或在仓库目录执行 `npm run check:mcp`，会真实拉起各逆向 MCP 并做 JSON-RPC 握手验证


---

## 双宿主支持：经典 Pi 与 Pi Roam（v0.2.0）

本仓库从 `0.2.0` 起同时兼容两个宿主，**同一套核心逻辑，两个原生适配层**：

- **经典 Pi（`pi` CLI）**：保持原有 Pi Package 结构，入口仍是 `package.json` 的 `pi.extensions` 指向的 `extensions/*/index.ts`，完整支持原有 TUI、快捷键、ssh2 远程 Runtime、SessionManager JSONL 会话迁移和自研 Swarm。
- **Pi Roam**：使用原生插件机制，插件文件夹为 `roam/`（`package.json` 中 `"chord": { "plugins": ["roam"] }` 声明），插件名 `jlan45.cyber`。服务端、Worker 与 Web 页面分别走 `thingServer` / `thingHarness` / `thingPage` 等原生 API，不依赖 `pi-coding-agent` 或 `pi-tui`。

### 目录结构（双宿主相关部分）

```text
roam/                      # Pi Roam 插件目录（manifest、server/worker/web facets、测试）
  plugin.json              # jlan45.cyber 插件清单
  plugin.ts                # cyberPlugin = plugin("jlan45.cyber")
  contract.ts              # CyberSessionKind（mode/scope/targets/swarm 状态与方法）、审批 Requests、View token
  contract.web.ts          # Web 端 sidePart token
  server.ts                # thingServer + thingValue 持久化 + serveRequestTypes
  worker.ts                # thingHarness 提供按模式过滤的工具、prompt、护栏 hooks；MCP/Swarm 运行时
  web.tsx                  # thingPage 视图、SessionParts 侧栏与头部按钮、Composer HUD 与 / 补全、审批表单、Cmd+K 命令
  lib/                     # Pi Roam 运行时适配（ExecutionEnv 文件层、台账、MCP 池、Swarm、Hooks）
  test/                    # 真实 Chromium 页面组件测试
src/shared/*-core.ts       # 与宿主无关的纯逻辑内核（scope、ledger、role、blackboard、path、manifest），两端共用
extensions/                # 经典 Pi 扩展入口（原样保留）
src/shared/                # 经典逻辑 + 纯内核再导出
```

### 安装与运行

**经典 Pi**（不变）：

```bash
pi -e .
pi -e ./extensions/pentest/index.ts
```

**Pi Roam**：

- 在 Plugins 页面点击 **Add plugin**，添加本仓库的文件夹路径（Pi Roam 通过 `chord.plugins` 找到 `roam/`）；
- 或用本机 CLI：`pi-roam plugin install <仓库绝对路径>`；
- 已发布的 npm 包安装：`pi-roam plugin install npm:pi-cyber`。

### Pi Roam 图形界面（全部功能均可点击完成，无需敲命令）

安装后无需输入 `/cyber` 或让模型代劳，以下任一入口都能打开同一个完整工作台：

- **会话头部按钮**：每个会话顶部都有 `Cyber` 按钮（进入模式后显示 `Cyber · 渗透` / `Cyber · 逆向`），点击打开全屏弹窗工作台（快捷键 `Alt+C`）。
- **输入框图标按钮**：会话输入框工具栏（Send 按钮旁）有盾牌图标按钮 `data-cyber-composer-hub`，点击直接弹出工作台；输入框下方的 Cyber 状态条在模式激活时也可点击打开。
- **会话右侧栏**：会话区域右上角 **“+” 菜单 → Cyber control** 可把同一工作台停靠在侧边分栏（窄宽度下卡片自适应单列，手机上也适配）；点工作台右上角“放大窗口”图标可切换全屏弹窗。

#### 首次进入：Welcome 创建工作区

未开启的会话打开工作台会显示引导卡片：

1. 点击选择 **渗透测试 Pentest** 或 **逆向工程 Reverse** 卡片；
2. 填项目名称，在原生 **`LocationPicker`**（机器下拉 + 文件夹浏览选择器，可浏览远程机器目录）选择执行机器与保存根目录，或点“使用当前会话目录”；也可填可选目标样本路径（会自动复制进 `targets/`）；
3. 点击 **创建工作区并进入 … 模式**：页面直接通过服务端 kind 方法完成建区、`scope.json`、技能部署、目标复制与绑定（不经过模型对话，秒级完成）。下方折叠区还能“绑定已有 Cyber 工作区目录”。

#### 工作台 6 个标签页

| 标签页 | 图形化功能 |
| --- | --- |
| **概览** | 模式切换（渗透/逆向/退出）、机器与工作区摘要、授权范围/MCP/台账/蜂群统计卡片、快捷操作按钮；未绑定时也可内联建区。顶部实时显示后台队列执行数 `执行中 N` 与可关闭的通知横幅 |
| **范围护栏** | `in_scope` / `out_of_scope` / `allow_always` 三条列表编辑器（输入添加、逐条移除，支持逗号/换行批量添加）、授权状态/噪音档位/越界策略选择、授权说明；“保存授权范围”直接写 `scope.json` 与状态（`saveScopeGui`）。“实时范围检查”输入目标即显示绿色允许/红色拒绝判定结果 |
| **目标与执行** | 添加目标（复制进 `targets/`）、设为当前逆向分析样本、移除登记（保留磁盘文件）；当前会话执行机器与目录展示及原生 `LocationPicker` 切换会话 location（`moveLocation`） |
| **渗透台账** | 统计卡片（资产/范围内资产/已实证/候选/覆盖/缺口）、搜索过滤、子标签查看漏洞发现/资产清单/覆盖缺口；“刷新台账”直接读取工作区 JSON/JSONL；“生成 Markdown 报告”直接在工作区 `reports/` 生成报告并显示路径。漏洞卡片展开可看原文引证、5 轴证伪与核验问题，并有 **重新核验 / 标记误报 / 标记已修复 / 恢复候选** 一键按钮，直接落盘更新 `findings.json` |
| **逆向工具 (MCP)** | 6 个内置工具（ghidra / ida-pro / rizin / jadx / apk / ipa）+ 自定义 MCP 卡片：显示状态徽章（stopped/starting/running/error/checking）、命名空间、工具数与样本目标；点击 **启动/停止/重载/诊断** 入队后台操作（立即显示进行中状态，完成后自动更新工具数与结果），“一键检查全部”依次健康检查全部工具并可在卡片中展开查看诊断报告与工具列表；上方可选默认分析样本；内置 **自定义 MCP 管理**（增删/启用开关/超时，保存同步 `.cyber/tools.json`）和 **工具路径配置编辑器**（保存同步 `.cyber/tool-paths.json`） |
| **蜂群协同** | 并发数/默认模型/思考深度默认配置；4 套角色预设一键载入；任务草稿构建器（角色下拉、标题、提示词、子范围或焦点样本）+ **派发蜂群** 按钮（无需对话，后台直接在 Durable 会话里并行运行 worker）；实时运行监控（worker 状态与最新报告自动约 2 秒刷新，支持全部取消/单个取消/刷新状态与黑板）、指导指令下发框（广播或定向指定 worker），以及黑板 **事实（冲突高亮与确认数）/ 线索 / 提案（一键标记采纳或拒绝）** 三个子视图 |

> 状态同步机制：纯文件/范围/台账操作由 `server.ts` 服务端 kind 方法直接通过 `reachMachine` 获取目标机器 `ExecutionEnv` 完成（并检查调用人对机器的 Use 权限）；MCP 池操作与蜂群控制通过写入 `gui.pendingOps` 队列，由 worker 后台循环 `worker-ops.ts` 执行后用 `applyWorkerReport` 写回 `gui` 状态切片，页面通过 `useHeld` 自动实时刷新。

### 经典交互（均保留兼容）

在 Pi Roam 里仍然可以输入 `/cyber pentest`、`/cyber reverse ./app.apk`、`/cyber off`（输入框 `/` 补全也有提示），或用自然语言驱动 Agent 调用 `cyber_enter`、`cyber_off` 和各模式工具。需要人工审批时，越界命令确认与 `pentest_set_scope` 确认会以 **审批卡片 + Inbox 待办** 出现（中文 `zh-Hans` 与英文 `en` 文案均已内置，无语言回退告警）。Swarm 的 LLM `swarm_*` 工具仍走原生 Subagents；界面派发的 Swarm 则走 Durable 会话后台运行。

### 架构对照速览

| 能力 | 经典 Pi | Pi Roam |
| --- | --- | --- |
| 模式与工作区状态 | `globalThis` + `pi.events` 广播 | 会话级 `CyberSessionKind` v2（`cyber` + `gui` 两个 `thingValue` 持久化），互不串号；类型版本经 `Kind.evolve` 平滑升级无需迁移 |
| 会话与工作区绑定 | `SessionManager` JSONL + `ctx.switchSession` | 原生 `moveLocation` / `location`；页面内置 `LocationPicker` 选机器与目录 |
| 远程 SSH 执行 | `ssh2` 重写内置工具 | 原生 `pi.ssh.host` + 会话 `location` + `ExecutionEnv`（服务端 `reachMachine` 检查 Use 权限） |
| Scope / Quiet 护栏 | `ctx.ui.confirm` 弹窗 | `ToolTask` `beforeTool` hook + 挂起 `Request`（`CyberBashApproval`）卡片/Inbox 审批 |
| 逆向 MCP | `pi.registerMcpServer` | 会话级 `RoamMcpPool` 经 `MachineProcesses` 在会话机器启动 stdio 进程，以 `mcp__<server>` Code Mode 命名空间工具暴露 |
| Swarm | `createAgentSession` worker | LLM 工具走内置 Subagents；GUI 派发走 Durable `createConversation` + `open.submit`（无需主编排对话）；共用 `BlackboardIndex` 黑板与护栏 hooks |

## 开发

```bash
npm run typecheck
npm test
npm run check:mcp
```

## 本地调试

加载整个插件包：

```bash
pi -e .
```

仅加载单个扩展：

```bash
pi -e ./extensions/pentest/index.ts
```
