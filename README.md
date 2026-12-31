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

- 在 Plugins 页面点击 **Add plugin**，添加本仓库的文件夹路径（Pi Roam 会通过 `chord.plugins` 找到 `roam/`）；
- 或用本机 CLI：`pi-roam plugin install <仓库绝对路径>`；
- 已发布的 npm 包安装：`pi-roam plugin install npm:pi-cyber`（peer 依赖均标记为 optional，不会在安装一端时强拉另一端的运行时包）。

安装后在 Pi Roam 中：

1. 在会话输入框直接输入 `/cyber pentest` 或 `/cyber reverse ./sample.apk`，或直接用自然语言说“对 example.com 做渗透评估”。`/cyber` 在补全列表中也会提示。
2. Agent 调用 `cyber_enter` 后会在会话机器上创建（或绑定）Cyber 工作区、写入标准目录与 `scope.json`、部署当前模式的 `.pi/skills/` 技能，并创建会话级 `Cyber session` 对象绑定模式。
3. 当前会话头部会出现 **Cyber 状态按钮**，会话右侧 **“+” 菜单**中可打开 **Cyber control** 侧栏（也可按 `Alt+C`），输入框上方有 **Cyber** 快捷按钮，会话的 `+ New` / Settings 也能管理 `Cyber session`。
4. 按 `Alt+M` 可在渗透/逆向间切换；退出模式输入 `/cyber off` 或调用 `cyber_off`。

### 功能对照与 Pi Roam 原生语义差异

| 能力 | 经典 Pi | Pi Roam |
| --- | --- | --- |
| 模式与工作区状态 | `globalThis` + `pi.events` 广播（进程内单会话） | 每个会话独立的 `CyberSessionKind`（`jlan45.cyber.session`）持久化状态，互不串扰；普通会话只多两个轻量入口工具 `cyber_enter` / `cyber_off` |
| 会话与工作区绑定 | `SessionManager` 复制 JSONL + `ctx.switchSession` | 原生会话 `location`（`pi__sessions__session__configure`）切到工作区文件夹；会话存于 Durable store，不做 JSONL 文件迁移 |
| 远程 SSH 执行 | `ssh2` 重写内置文件/bash 工具 + `execution.json` | 用 Pi Roam 原生 `pi.ssh.host`（凭证进 vault、人工信任 host key）+ 会话 `location`；`pentest_set_execution` 切换 location 到目标 Machine，内置工具原生远端执行；worker 文件 I/O 全部走会话当前 `ExecutionEnv`（`api.env`） |
| Scope / Quiet 护栏 | `tool_call` hook + `ctx.ui.confirm` 弹窗 | Durable `ToolTask` `beforeTool` hook：`block` 直接拦截；`confirm` 挂起调用并发起 **`CyberBashApproval` Request**（人在会话卡片或 Inbox 审批，`RequestSettled` 信号唤醒，改命令即拒绝） |
| 不可信输出防护 | `tool_result` nonce 包裹 + 大输出落盘 | `afterTool` hook 同样包裹 `[[PI_CYBER_DATA]]` 随机 nonce 信封并中和伪造标记；超大 bash 输出写入会话机器的 `evidence/raw/` |
| 渗透台账与报告 | `pentest/assets.json`、coverage.jsonl、findings.json（5 轴证伪 + 原文引证） | 完整复刻到 `ExecutionEnv` 读写，文件格式一致；`pentest_set_scope` 默认经 `CyberScopeApproval` Request 确认后落盘（`skip_confirm: true` 可跳过） |
| 逆向 MCP | `pi.registerMcpServer` 动态注入 | 会话级 `RoamMcpPool` 通过 Pi Roam `MachineProcesses` 在会话机器上启动 stdio 进程（远程机器上同样可用），以 `mcp__<server>__<tool>` 命名空间工具暴露给 Code Mode（如 `mcp__ghidra`、`mcp__ida_pro`），支持 start/stop/reload/status/check |
| 自定义逆向 MCP 与工具路径 | `tools.json` + `~/.pi/agent/pi-cyber/tool-paths.json` | 内置 6 个工具配置外，可在工作区 `.cyber/tools.json` 写入 `{ "tools": [{ name, command, args 或 startCommand, mcp? }] }` 增加自定义 MCP；路径覆盖写工作区 `.cyber/tool-paths.json` 或 `reverse_tool` 的 `tool_paths` 参数 |
| Swarm 蜂群 | `createAgentSession` 自研 worker + 黑板 | 基于 Pi Roam 内置 **Subagents**（`pi__subagents__tools__spawn` 嵌套调用，`scope: "main"` 仅顶层主会话可派发）+ 纯 `BlackboardIndex` 在 `ExecutionEnv` 持久化黑板；子代理通过 Code Mode 调用 `mcp__cyber_board` 命名空间工具（`board_post`/`board_claim`/`board_release`/`board_query`/`board_delta`）；MCP 只读与 worker 范围/静态护栏由 hook 强制执行 |
| 审批与交互 UI | TUI Console/Selector/表单、`Alt+C`/`Alt+R` | React + Elanor：`Cyber session` 主视图、`SessionParts` 侧栏、Header chip、Composer HUD/补全、Requests 卡片 + Inbox、`toolCard`；Cmd+K 命令支持快捷键自定义 |

### 开发与测试

要求 Node 26（Pi Roam 1.12 的运行时版本）：

```bash
npm install --ignore-scripts
# 若 esbuild 二进制未生成，执行一次：node node_modules/esbuild/install.js

# 编辑 skills/*/SKILL.md 或 extensions/*/tools.json 后重新生成内嵌资源：
npm run assets:roam

npm run format       # Biome（覆盖 Pi Roam 新代码，不重排经典代码）
npm run check        # tsc 全量类型检查 + Biome --error-on-warnings + pi-roam plugin check

npm test             # 经典 Pi 测试（58 个）
npm run test:roam    # Pi Roam 服务端/环境/护栏/MCP/worker/Swarm 测试
# 浏览器组件测试（本机有 Chrome/Chromium，可用 CHROMIUM_BIN 指定路径）：
CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run test:roam:page
```

说明：`package.json` 的 `overrides` 将 `@earendil-works/pi-schema` 固定为 `1.12.0`，避免本地开发安装经典 `pi-agent-core@1.5.x` 时把旧版 `pi-schema@1.5.2` 提升到根目录造成同一进程出现两个 schema 实例。`peerDependenciesMeta` 把两端宿主 peer 均设为可选，避免交叉拉取。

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
