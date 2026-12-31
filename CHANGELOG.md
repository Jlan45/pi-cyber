# Changelog

## Unreleased

- Home quick-create entries on Pi Roam: a native Home launcher tile (`homePart`), a listed "Cyber tasks" app (`appView`) and a "新建 Cyber 任务" button in Coding's rail directly below New (`CodingRailSections`). The Cyber task center page creates a new session workspace and its `CyberSessionKind` from the page, engages workspace/initial `in_scope` scope and optionally starts a dual-graph swarm run immediately, then opens the Cyber console or session; it also lists recent Swarm runs filtered by the caller's own read access.

- Refactored Pi Roam Swarm into a single server-hosted ARTEX-style dual-graph engine (Chord persistent tables for runs, nodes, edges, global canonical assets, run-asset links, anchors, activity traces, todos and findings): one Planner loop + N atomic-claim Worker slot loops per session, per-intent resumable Durable conversations, program-level intent dedup and scope admission on anchor assets, wrap-up settlement for `exhausted` intents, explicit outcomes for positive, negative and interrupted paths, and default `exhaust_frontier` traversal that continues until frontier drains.
- Unified execution path: GUI `graph*` kind methods, legacy `enqueueOp` swarm ops and LLM `swarm_*` tools all delegate to the same Server `CyberGraphEngine`; retired dual-track subagent vs ownerless-conversation spawning and free-form file blackboard locking for Pi Roam.
- Full process recording and process-level worker reuse: `afterTool` hook automatically logs all planner/worker tool calls and results with workspace file spillover under `evidence/traces/`, and `cyber_graph_*` tools provide `search_traces` (excluding caller's own intent), `get_trace` and `get_worker_output`.
- Hardened worker guardrails and MCP concurrency: planner-only and worker-only tool allowlists enforced in `beforeTool` via persistent conversation role markers; workers blocked from scope edits, MCP lifecycle restarts and swarm control tools; MCP tool calls for workers restricted to an explicit read-only prefix allowlist plus mutating blacklist; `RoamMcpPool` `tools/call` serialized per server via fair FIFO `McpConcurrencyGate` (default limit 1).
- Rebuilt the Swarm GUI tab into a click-driven graph console (run controls, coverage & untested assets, intent queue with retry/steer/kill and per-intent trace viewer, lineage & shared todos & hints, worker trace search, full Markdown export mirrored to `reports/swarm-*.md`).

## [0.2.0]

- Full click-only Pi Roam GUI: Welcome workspace builder, header/composer/modal/side-pane entries, 6 functional tabs (Overview, Scope, Targets & Runtime, Ledger with finding triage and report generation, Reverse MCP cards with custom MCP and tool-path editors, Swarm dispatch/monitor/directive/proposal review) and `zh-Hans` message catalog.
- Worker background GUI operation runner (`worker-ops.ts`) and direct server machine `ExecutionEnv` methods (`reachMachine` + caller machine Use check).

- Dual-host packaging: one repository now serves both classic Pi (`pi` CLI packages via `package.json` `pi.extensions`) and Pi Roam (plugin `jlan45.cyber` under `roam/`, listed in `chord.plugins`).
- Pure logic cores (`scope-core`, `ledger-core`, `role-core`, `blackboard-core`, `path-utils`, `workspace-model`) extracted without changing classic Pi behavior or existing tests.
- Pi Roam native plugin: `CyberSessionKind` (`jlan45.cyber.session`) per-session state and view, agent tools, prompt sections, scope/noise/worker guard hooks, Requests approvals, reverse MCP pool over `MachineProcesses`, subagent-backed swarms with `BlackboardIndex` on `ExecutionEnv`, and React/Elanor control panel, side pane, HUD and slash suggestions.
