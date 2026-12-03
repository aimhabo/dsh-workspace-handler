# dsh-workspace-handler · per-directory access gate

A directory access gate for **DeepSeek Harness (DSH)**: grant per-directory access at one of three levels — read / read-write / read-write-delete — with grants defined **globally** and **per workspace**. Any path that matches no grant is **denied** (an allow-list).

Version 0.2.0. 36 automated tests pass. This is an authorization gate in front of host tool calls — not a sandbox and not a security audit (see [Known limitations](#known-limitations)).

## What it does

```
model tool call
   │
   ├─ ctx.tools.guard()   ← this plugin: synchronous, fail-closed final veto
   │      tool name + arguments / shell command text → collectTargets → resolveTarget → denial message
   │
   └─ the tool actually runs (read / write / edit / pwsh / …)
```

Decision order:

1. If the **current workspace** has a directory that matches the target, use its longest-prefix level.
2. Otherwise use the longest-prefix match among **global** grants.
3. Otherwise **deny** (the default level is `deny`).

A match in the current workspace takes precedence over global grants regardless of depth; within one scope the longest path prefix wins. Paths are compared per segment and case-insensitively.

## Semantics

### Scopes

Grants live in two layers:

- **Global grants** apply to every workspace (and to sessions that are not inside any workspace).
- **Per-workspace grants** belong to one workspace root and override the global layer for that workspace.

The current workspace is derived from the **session working directory** (`exec.agent.session.header.cwd`; the host process cwd is used only when the session has none): an exact configured workspace root, otherwise the deepest configured workspace root that is an ancestor of the cwd. If neither exists, only global grants apply.

| Settings | Target | Result |
|---|---|---|
| `E:\proj` = read; `E:\proj\secret` = full | `E:\proj\a\x` | read |
| same | `E:\proj\secret\x` | full |
| same | `E:\proj\secret2\x` | read (whole-segment compare — `secret2` is not covered by `secret`) |
| global `E:\ws` = read; workspace W has `E:\ws\a` = full | `E:\ws\a\x` (session in W) | full |
| global `E:\ws\a\b` = full; workspace W has `E:\ws` = read | `E:\ws\a\b\x` (session in W) | read (workspace scope wins) |

Once a workspace entry matches, the global layer is not consulted for that path — even if the workspace level is too low for the requested operation.

### Levels and operations

| Level | UI label | Allows |
|---|---|---|
| `read` | 读 (Read) | browse directories, read files |
| `write` | 读写 (Read-write) | + create / modify / move / copy |
| `full` | 读写删 (Read-write-delete) | + delete / rmdir |
| (`deny`, internal) | not exposed | only the default value and the "no match" outcome |

The engine ranks operations as `traverse < read < write < delete` and levels as `deny < read < write < full`; an operation is allowed when the level ranks at least as high as the operation.

### Path resolution

Entry keys must be absolute paths. A key is normalized with Windows semantics: `.`/`..` resolved, trailing separators removed, drive letter upper-cased. To make junctions and symbolic links visible to the gate, the target is resolved through the real path of its deepest existing ancestor (the remaining segments are appended); if that realpath call fails, the literal path is used — never a broader one. Relative paths in tool arguments are resolved against the session cwd; paths that cannot be parsed as absolute Windows paths are denied.

The gate ships **disabled** (`enabled = false`). While disabled, it does not intercept tool calls at all.

## In-app panel

The sidebar entry reads **门禁** (Gate, `sidebar.panellist`, order 6) and opens a full-page view:

- **Master switch** (off by default; while off, nothing is intercepted);
- Left column — scopes: `全局` (global) plus every workspace (DSH-registered workspaces ∪ configured workspaces);
- Right column — the selected scope's entries: path, three-level segmented control, delete;
- **Add directory**: paste an absolute path, or click **选择文件夹** to use the host directory picker (on Windows the native folder dialog is the fallback);
- **Recent audit**: time / tool / operation / path / result, up to 20 entries;
- **Delete log**, directly below the recent audit: only delete targets that the gate allowed. Columns are sequence, time, scope, session name, target; 20 rows per page, server-side pagination, no total cap;
- Every change is written to disk immediately and applies to the next tool call.

The panel UI strings are currently Chinese-only; `locale/en.json` carries just the plugin title and description shown in the host's plugin list.

## Relationship to the npm package `dsh-workspace-gate`

The npm package `dsh-workspace-gate` (author M1r0er) is a different plugin: it hides a plugin’s tool schemas and system-prompt section per workspace. This plugin is a **directory access gate**: per-directory read / read-write / read-write-delete grants, global defaults inherited by every workspace, per-workspace overrides on overlapping paths, default-deny for unconfigured paths while enabled, plus an in-app panel, audit log and delete log. The two are unrelated; this package is not a fork of it.

The data directory keeps the historical name `~/.dsh/dsh-workspace-gate/` only so upgrades from older installs keep their state.

## Install

Command-line install (once published to npm): `dsh plugin add dsh-workspace-handler`. Tested with DSH 0.2.2-rc.1 (desktop profile).

Install the package as a bundle (desktop **Plugins** page, or `plugin_manager install_bundle`); `package.json` declares `dsh.bundle.patch` → `cordis.patch.yml` and `dsh.client` for the browser half. The host half (guard, HTTP routes, model tools) activates immediately; refresh the web UI if the sidebar entry does not appear.

Or wire it manually in the profile:

```jsonc
// ~/.dsh/profiles/<profile>/package.json
"dependencies": { "dsh-workspace-handler": "link:E:/path/to/dsh-workspace-handler" }
```

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml
- insert:
    - id: workspace-handler
      name: 'dsh-workspace-handler'
```

⚠️ **`dsh-workspace-handler` and `dsh-isolation-gate` are alternatives.** Both install a `ctx.tools.guard` hook, and `dsh-isolation-gate` additionally registers its own `gate_*` model tools. Enable only one gate plugin at a time: disable the old plugin, configure grants in this panel, verify them with `wsgate_check`, then turn the master switch on.

## Data & audit

| File | Purpose |
|---|---|
| `~/.dsh/dsh-workspace-gate/state.json` | Single source of truth: `enabled`, `defaultLevel`, `global.entries`, `workspaces[<root>].entries` |
| `~/.dsh/dsh-workspace-gate/access-log.jsonl` | Audit: path names and decisions only — **never file contents**; keeps the most recent 500 entries |
| `~/.dsh/dsh-workspace-gate/delete-log.jsonl` | Delete log: delete targets that passed the gate, recorded before the tool runs (time, scope, session name, target, tool); **no total cap**, append-only |

> The data directory keeps its historical name `~/.dsh/dsh-workspace-gate/` (the npm package name differs) so state and logs survive upgrades from older installs.

A missing or empty state file is a valid empty state: no grants and the gate disabled; once enabled with no grants, every path is denied. A state file with invalid JSON is **not overwritten**: the gate denies and asks for manual repair. State is written via a temporary file plus rename, without a BOM.

## HTTP API (local, same-origin)

Everything is served under the `/__dsh-workspace-handler` prefix:

```
GET  /ping             GET  /state?auditLimit=     GET  /workspaces
POST /entry            POST /entry/remove          POST /workspace   { action: add|remove|rename }
POST /enabled          POST /pick                  POST /check       POST /toolcheck
GET  /log?limit=       GET  /deletelog?page=&pageSize=20              POST /audit/clear
```

- Requests whose `Origin` is not `localhost`, `127.0.0.1` or `[::1]` are rejected with `403`; requests without an `Origin` (local scripts) are accepted.
- Wrong method → `405`; failed operations return `{ "ok": false, "error": … }` with status `400`.
- `auditLimit` defaults to 10 (max 200); `limit` defaults to 20 (max 200); `pageSize` defaults to 20 (max 200).

## Model tools (read-only)

| Tool | Purpose |
|---|---|
| `wsgate_status` | Show the master switch, default level, global and per-workspace grants plus counts |
| `wsgate_check` | Dry-run a decision for one path and operation (`path`, `op`, optional `workspace`); does not read file contents |
| `wsgate_log` | Read the most recent audit entries (`limit`, default 20, max 200) |

The model **cannot** add grants, change levels or flip the switch: those actions exist only on the local HTTP routes used by the panel.

## Tool gate behavior

- Known file tools are mapped by tool name: read-class (`read`, `read_image`, `grep`, `glob`, …) and write-class (`write`, `edit`, `mkdir`, `move`, `copy`, …) plus delete-class (`delete`, `rmdir`, `unlink`). Paths are collected from the tool's argument keys.
- Shell tools (`pwsh`, `bash`, …) are classified by a lexical pass over the command text: `cd` targets and relative paths resolved against the cwd, redirections, pipes and newlines handled segment by segment, and `bash -c` / `pwsh -Command` recursed into. An unrecognized command that mentions a path is treated as a **write** (better to over-deny than under-deny).
- Non-file tools are explicitly skipped (`send_message`, `team_task_*`, `schedule_*`, subagents, web tools, …). The plugin's own `wsgate_*` tools are skipped as well.
- Unknown tools contribute only values from strict path keys that look like paths, and are treated as writes.
- Relative argument paths resolve against the session cwd, not the host process cwd.
- If the decision logic itself throws, the call is **denied** (fail-closed).
- A denied call is appended to `access-log.jsonl`; successful calls are not logged by the guard (to keep the log readable), and allowed deletes get their own `delete-log.jsonl` record. The `/check` and `/toolcheck` endpoints additionally log matched allows.

## Known limitations

- **Positive grants only.** There are no negative entries, so you cannot block one subdirectory of a granted parent — give the subdirectory a lower level instead (e.g. parent `full`, child `read`). Full blocking relies on DSH's own sandbox.
- **Authorization, not a sandbox.** Only host tool calls are covered; other processes that read or write the same files are unaffected. This is not a security audit or a security boundary.
- **Workspace selection follows the session cwd.** Sessions opened in the same directory share one workspace configuration; a cwd outside every configured workspace root gets global grants only.
- **Shell classification is a text heuristic.** Variables, encoded commands, or a `chdir` inside a script can bypass it; commands are not executed or parsed by a real shell.
- **Windows semantics.** Path handling uses `win32` (drive letters, UNC); this release targets DSH on Windows.
- **Chinese-only UI text.** Panel strings and the denial messages the model sees are Chinese-only.
- **Unbounded delete log.** `delete-log.jsonl` is deliberately append-only and uncapped; delete the file manually to reclaim space.

## Development

Requires Node.js >= 20.11. The package has no npm runtime dependencies and declares no `@deepseek-ai/*` peer dependencies; `tools` is the only hard-injected service (`inject: ['tools']`). `webServer`, `directoryPicker` and `workspaceRegistry` are looked up opportunistically; without them the HTTP routes wait for `webServer`, the directory picker falls back to pasting a path, and workspace enumeration is unavailable.

```bash
npm run check   # node --check on index.js, client.js and lib/*.js
npm test        # 36 tests: core / service / toolgate / delete-log / integration
```
