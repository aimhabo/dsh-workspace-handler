# Changelog

All notable changes to `dsh-workspace-handler` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.2.0 - 2026-12-01

### Added

- Delete log: a separate `delete-log.jsonl` that records only delete targets which passed the gate (delete / rmdir / unlink), with sequence, time, scope, session name and target columns, plus the workspace key, session id and tool name in the record. 20 rows per page, server-side pagination, no total cap. Recorded before the tool runs — it is a gate decision log, not an execution receipt.
- `GET /__dsh-workspace-handler/deletelog?page=&pageSize=`: newest-first paged read, `pageSize` defaults to 20 (max 200); malformed lines are returned as `parseError` entries instead of breaking the page.
- Session names in the delete log are folded from `session/title` events, falling back to the session id when a session has no title yet.
- Test suite grew from 32 to 36 tests: delete-log pagination / no-cap / malformed-line tolerance / session-label folding, plus integration coverage for delete-log records and the `/deletelog` route.

### Fixed

- Primary buttons now use an explicit blue background with white text (`#4d6bfe` / `#ffffff`) instead of a theme accent with dark text, so "添加" and "添加工作区…" stay readable in dark themes.
- Three-level segmented control selected state: "读" uses dark text on its highlighted background, while "读写" and "读写删" use white text on explicit blue/red, so the selected label no longer blends into its background.

## 0.1.0 - 2026-11-30

### Added

- Initial release: per-directory grants at three levels (read / read-write / read-write-delete), defined globally and per workspace; unconfigured paths are denied. Resolution is longest-prefix within a scope, and a workspace match overrides global grants.
- Synchronous, fail-closed `ctx.tools.guard` tool gate covering known file tools, lexical classification of shell commands, explicit skipping of non-file tools, and unknown tools treated as writes.
- Sidebar "门禁" panel: scope selector (`global` + workspaces), entry table with three-level segmented control, add-directory form (paste an absolute path or use the host directory picker, with a native Windows folder dialog fallback), master switch and recent audit.
- Access audit in `access-log.jsonl`: time, channel, tool, operation, target, matched entry, level and outcome — never file contents; keeps the most recent 500 entries.
- Three read-only model tools `wsgate_status` / `wsgate_check` / `wsgate_log`; the model cannot add grants, change levels or flip the switch.
- Atomic `state.json` writes (temporary file + rename, no BOM); invalid JSON is preserved and the gate fails closed.
- 32 automated tests (core / service / toolgate / integration).
