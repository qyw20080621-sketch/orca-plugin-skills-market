# Skills Market

Discover, preview, install, sync, update and safely back up Agent Skills across **Global** and
**Project** scopes, from a right-sidebar Orca panel.

The plugin is two halves joined by one contract:

- `src/worker.ts` + `src/core/**` (Stage 1) own every filesystem and network effect: scanning agent
  skill roots, resolving `skills.sh` / GitHub / Git / well-known / local sources, installing,
  syncing, updating, uninstalling, and byte-exact snapshot backups.
- `src/panel.tsx` + `src/ui/**` (this panel) are a pure [Orca Components] UI
  (`"ui": "components"`, zero DOM tags). It only calls the worker through `plugin.request` and
  listens for `skills.changed`.
- `src/protocol.ts` types both sides: every request, every result, every panel event.

## Features

### Bilingual header

- Chinese when Orca's `env.locale` starts with `zh`, otherwise English, with a compact `中/EN`
  toggle in the header.
- Title, total skill count badge, `Refresh`, and a workspace pill: workspace name + branch when the
  workspace is `ready`, or **Global only / 仅全局模式** for `none` / `home` / `remote` / `wsl`.
  A missing project never blocks the panel: global skills keep working and only project-scope
  install options are disabled, with the reason shown inline.
- `plugin.on('skills.changed')` refreshes `skills.getState`, so installs, syncs, updates,
  uninstalls, restores and settings changes from the worker (or another panel) appear immediately.

### Installed

- Scope filter (All / Global / Project), text filter, and per-agent filter chips.
- Skills grouped by agent, then by scope, with the agent label, a real root-path hint, origin badge
  (`managed` / `modified` / `external` / `system`), `filesCount`, `totalBytes`, and recorded source.
- Row actions open **in place inside that skill card**, never in a drawer at the top of the tab:
  - **View / 查看** toggles `SKILL.md` plus the file list from `skills.readContent`.
  - **Sync / 同步** opens a target selector (scope, multi-agent checkboxes, conflict policy) and
    shows per-target results from `skills.sync`.
  - **Update / 更新** is enabled only with a recorded source and a writable skill. Managed skills
    update straight away; `modified` skills open a drift confirmation that requires **Force Update**
    (`force: true`).
  - **Uninstall / 卸载** is hidden for read-only/system skills. It asks for inline confirmation,
    requires **Force Uninstall** for `modified` skills, and shows the created `backupId` so the
    removal is known to be backed up.

### Discover

- Searches `skills.sh` through `skills.search`, sorted by install count descending, with compact
  counts (`1.9M`, `978.6K`) and an `Installed` badge listing installed scopes and agents.
- **Configure / Install** expands the full install drawer **inside the clicked result card**: source
  preview (`skills.previewSource({ input, skillId })`), `SKILL.md` preview, files/bytes, scope
  (Project disabled with a reason unless the workspace is ready), target agents pre-selected from
  `settings.defaultAgents`, conflict policy, **Preview Plan** (`skills.planInstall`), and
  **Install** (`skills.install`) with per-target results.
- **Manual Add / Import** is a collapsible section at the bottom for GitHub `owner/repo`, Git URLs,
  `well-known` domains (for example `open.feishu.cn`) and local folders (`C:\...`, `~/...`). It runs
  the exact same Preview → Plan → Install flow inside its own section.

### Agents & Backups

- Detected agents table: label, global path (exists/writable), project path when the workspace is
  ready, and installed skill count.
- Default preferences form (`defaultScope`, `defaultAgents`, `defaultConflictPolicy`,
  `maxBackups`) saved with `skills.saveSettings`.
- Snapshot backup list from state / `skills.listBackups`: reason, scope, agent, folder, relative
  timestamp, files/bytes, with inline **Restore** (force-overwrite confirmation) and **Delete**
  (permanent-delete confirmation) flows.

## Architecture

| File | Role |
| --- | --- |
| `src/panel.tsx` | Panel entry: setup, header, tabs, wire-up of tab data loading. |
| `src/ui/state.ts` | Atoms (header, filters, in-place drawers, search, backups, settings draft) and language selection. |
| `src/ui/actions.ts` | Every `plugin.request` call, draft/panel state transitions, and state replacement from worker answers. |
| `src/ui/i18n.ts` | Complete `en` / `zh` copy plus `tr()` interpolation; no other user-visible strings. |
| `src/ui/format.ts` | Byte size, compact install counts, timestamps, sort helper. |
| `src/ui/common.tsx` | Shared badges (origin/scope/status/action/reason), scope and agent pickers, policy select, plan/result lists. |
| `src/ui/installed.tsx` | Installed tab: filters, agent grouping, skill cards, in-place view/sync/update/uninstall panels. |
| `src/ui/discover.tsx` | Discover tab: search bar, result cards, in-place install drawer. |
| `src/ui/install.tsx` | Shared Preview → Plan → Install flow and the Manual Add section. |
| `src/ui/agents.tsx` | Agents table, preference form, backup cards and confirmations. |
| `src/fixtures.ts` | Realistic mock state/hits/previews/readContent/plans/results/backups and a mutable fake worker. |
| `src/panel.check.ts` | `installed`, `discover`, `backups`, `empty` render scenarios. |
| `src/panel.test.tsx` | Scenario tests for all three tabs, both languages, in-place drawers, plan/install, sync, drift gates, backups and live refresh. |

All drawers are children of the card or section that opened them, which keeps them next to the thing
you clicked and lets the test kit assert placement by element path. The last tab, last Discover query
and last search results are persisted atoms so reopening the panel is instant; install and settings
actions put the worker's returned `state` straight back into the panel atoms while `skills.changed`
handles changes made elsewhere.

## Develop and verify

```sh
npx tsc -p .             # type-check against .orca/types
orca plugin test .       # panel + worker tests (Node, orca/testing)
orca plugin validate .   # manifest and capabilities
orca plugin check .      # render every src/panel.check.ts scenario
orca plugin dev watch .   # load the folder into Orca and stream logs
```

Stage 1 backend files (`src/worker.ts`, `src/core/**`, `src/protocol.ts`, `src/vendor/**`) are not
modified by the UI work; the panel targets the finalized protocol as-is.
