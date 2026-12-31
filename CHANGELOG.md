# Changelog

## [0.2.0]

- Dual-host packaging: one repository now serves both classic Pi (`pi` CLI packages via `package.json` `pi.extensions`) and Pi Roam (plugin `jlan45.cyber` under `roam/`, listed in `chord.plugins`).
- Pure logic cores (`scope-core`, `ledger-core`, `role-core`, `blackboard-core`, `path-utils`, `workspace-model`) extracted without changing classic Pi behavior or existing tests.
- Pi Roam native plugin: `CyberSessionKind` (`jlan45.cyber.session`) per-session state and view, agent tools, prompt sections, scope/noise/worker guard hooks, Requests approvals, reverse MCP pool over `MachineProcesses`, subagent-backed swarms with `BlackboardIndex` on `ExecutionEnv`, and React/Elanor control panel, side pane, HUD and slash suggestions.
