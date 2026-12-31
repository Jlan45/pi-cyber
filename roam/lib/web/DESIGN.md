# Cyber web UI — design rules

The Cyber plugin's pages follow Pi Roam's design language exactly as the built-in plugins do (`plugins/debug`,
`plugins/terminals`, `plugins/files`, `plugins/transcript` in the pi-roam package). Read this before touching any
file under `roam/lib/web/` or `roam/web.tsx`.

## 1. Components come from Elanor; CSS only lays out

- Import components from `@earendil-works/elanor-react`: `Button`, `IconButton`, `Text`, `Heading`, `Stack`, `Chip`, `Notice`,
  `EmptyState`, `Card`, `Collapsible`, `Tabs`, `Field` + `Input`/`TextArea`, `Checkbox`, `Switch`, `Dropdown` (through
  `CyberSelect` in `shared-ui.tsx`), `CopyButton`, `CodeSnippet`, `InlineCode`, `KeyValue`, `Meter`. (`ButtonLink`,
  `Separator`, `Tooltip`, `Skeleton`, `Marker` exist too but nothing here uses them yet.)
- Pi Roam's kit adds the icons (`PolicyIcon`, `TerminalIcon`, `OpenInFullIcon`, `CloseIcon`, `ExpandMoreIcon`, …) and
  hooks (`useAction`, `usePopup`, `useComponent`, `useThings`) from `@earendil-works/pi-roam/v1/web`, plus the host
  parts the pages sit in: `LocationPicker` / `useConversationLocation` / `useSessionAgent` from
  `@earendil-works/pi-roam/v1/web/sessions`, `SessionFrame` from `…/v1/web/coding`, `homePart` / `HomeTileProps` /
  `PixelGlyph` from `…/v1/web/home`, `ModelPicker` / `useSessionModels` from `…/v1/web/providers`.
- A `.module.css` file holds **layout only**: flex/grid, gaps, padding, sizes, overflow. It never sets a colour, font,
  radius or shadow by hand: it uses Elanor's semantic tokens (`--semantic-color-text-secondary`,
  `--semantic-dimension-space-gap-small`, `--semantic-typography-ui-secondary`, …). Count of `#rgb`/`rgba(` literals
  allowed in CSS and TSX: **zero**, except the SVG graph canvas (`swarm-graph.tsx`), where node fills and edge
  strokes are **data-driven**: `TONE_FILL` maps a node's state/kind to a colour and `EDGE_STROKE` an edge's relation,
  so the board can tell `running` from `done` and `derived_from` from `yields`. Those two maps are the only place a
  hex literal belongs; anything that is not data-driven (today the selected node's stroke, `#0f172a`, and the white
  halo/text, `#ffffff`, which should use `--semantic-color-*` tokens read from the computed style) should move to
  tokens.
- No hand-rolled buttons, tabs, badges, chips, notices, inputs or `<details>`: use the Elanor part. The only
  hand-written drawing is the graph board's SVG (`swarm-graph.tsx`) and the tree's indentation (`swarm-tree.tsx`
  uses `Collapsible` for folds).

## 2. Recipes (copy these shapes)

```tsx
// A page section: a heading row, an optional note, content on a Stack.
<Stack gap="small">
	<Stack direction="row" align="center" justify="…"> // Stack has no justify: wrap the end item in a span with margin-inline-start: auto
		<Heading level={3}>证据</Heading>
		<Chip.Root semantic="positive" density="compact"><Chip.Label>0 已实证</Chip.Label></Chip.Root>
	</Stack>
	<Text className={styles.note}>一句话说明</Text>
	…
</Stack>

// Status / severity → Chip semantics: positive = done/verified/fixed/applied, warning = open/proposed/candidate,
// negative = failed/error/rejected, neutral = stopped/cancelled/idle/false_positive; running → neutral + data-state="running".
<Chip.Root semantic="warning" variant="soft" density="compact"><Chip.Label>候选</Chip.Label></Chip.Root>

// A notice (success / info / error), dismissible.
<Notice.Root semantic="negative" onOpenChange={(open) => !open && onClose()}>
	<Notice.Icon />
	<Notice.Title>保存失败</Notice.Title>
	<Notice.Detail><Text>原因…</Text></Notice.Detail>
	<Notice.Close aria-label="关闭" />
</Notice.Root>

// An empty page.
<EmptyState.Root>
	<EmptyState.Illustration><TerminalIcon aria-hidden /></EmptyState.Illustration>
	<EmptyState.Body>
		<EmptyState.Copy><EmptyState.Title level={3}>暂无步骤</EmptyState.Title></EmptyState.Copy>
		<Text className={styles.note}>启动蜂群后…</Text>
		<EmptyState.Actions><Button hierarchy="secondary" density="compact">启动</Button></EmptyState.Actions>
	</EmptyState.Body>
</EmptyState.Root>

// A form field.
<Field.Root>
	<Field.Label>任务名称</Field.Label>
	<Input data-cyber="home-task-name" />
	<Field.Description>显示在侧栏</Field.Description>
	<Field.Error>必填</Field.Error>
</Field.Root>

// A key/value list.
<KeyValue.Grid>
	<KeyValue.Key>运行时</KeyValue.Key><KeyValue.Value>local</KeyValue.Value>
</KeyValue.Grid>

// A fold (what `<details>` was for).
<Collapsible.Root open={open} onOpenChange={setOpen}>
	<Collapsible.Trigger className={styles.trigger}><ExpandMoreIcon /> 标题</Collapsible.Trigger>
	<Collapsible.Panel>内容</Collapsible.Panel>
</Collapsible.Root>

// Tabs inside a page (the modal's page strip).
<Tabs.Root value={tab} onValueChange={(v) => …}>
	<Tabs.List aria-label="Cyber 功能页签">{TAB_ITEMS.map(t => <Tabs.Tab key={t.id} value={t.id} data-cyber-tab={t.id}>{t.label}</Tabs.Tab>)}</Tabs.List>
</Tabs.Root>
```

Official references to read before writing: `plugins/debug/parts.tsx` + `info.module.css` (sections, figures, pairs,
folds, raw text), `plugins/terminals/empty-pane.tsx` (empty state), `plugins/transcript/steps-view.tsx` +
`stand-ins/timeline.tsx` + `timeline.module.css` (the steps timeline the swarm steps view copies),
`plugins/secrets/vault-settings-view.tsx` (Notice), `plugins/layout/tab-bar.tsx` (Tabs).

## 3. Shared primitives live in `shared-ui.tsx`

`Banner` (→ `Notice`), `Chip` (→ `Chip.Root`), `StatusBadge`/`SeverityBadge` (→ `Chip.Root` with a semantic),
`EmptyBox` (→ `EmptyState`), `CyberSelect` (Elanor `Dropdown`), plus `CardActionError`, `PermissionHint`,
`SessionLocationBox`, `useHubActions`/`useMachineList` and the `SafeBoundary` error boundary.
Use them; do not re-implement them per page. (`SectionHeading` is gone: a heading row is a `Stack` with the end
item pushed right by `margin-inline-start: auto`, as in the recipe above.)

## 4. Never break the hooks

Every `data-cyber…` attribute and the user-visible strings the tests assert (`roam/test/full-gui-browser.test.ts`,
`roam/test/dashboard.test.tsx`, `test/*.test.ts`) stay exactly where they are. Elanor parts pass `data-*` through to
their element; keep them on the same element as before (the input, the button, the tab). The page tests run in a real
Chromium (`CHROMIUM_BIN`, else an auto-detected Chrome); `npm run test:roam:page` and `npm run test:roam:e2e` are the
commands (see the README's 开发 section).

## 5. File ownership

Each page owns its own `*.module.css` next to it (`scope-panel.module.css`, …). `shared.module.css` holds what `shared-ui.tsx` draws, `hub.module.css` the hub's header and body, `forms.module.css` the form pages and `home.module.css` the `Cyber 任务` hub page. Nothing under `roam/` imports from `../src/` (the shared cores are vendored into `roam/lib/core/` by `npm run sync:roam-core`, and the skill/tool assets are embedded in `roam/lib/generated-assets.ts` by `npm run assets:roam`; `npm run check` fails when either drifts), and plugin code never calls a dynamic
`import()` at runtime (type-only `import("…")` types are fine).
