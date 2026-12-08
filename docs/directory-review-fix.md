# Directory review remediation (issue #3, five required changes)

Branch: `fix/directory-review` (based on `main` = 0.3.10 / 244e7c4).
Scope: make the plugin comply with the Orca directory policy. **No merge to main,
no version bump, no tag/release in this branch** — publishing is a separate,
explicit step that must also repoint `SHIM_RELEASE_URL` / `SHIM_SHA256` at the new tag.

## 1. No read-write mutations of Orca's `profile-state.db`

- Removed `backupDb()` (unpruned full-DB copies) and every `update …` statement.
- `src/worker.ts` now opens the DB **read-only** (`new DatabaseSync(DB, { readOnly: true })`)
  solely to report bridge status (`readBridge`).
- `agentCmdOverrides.kimi` is no longer written by the plugin. `install` installs the
  shim and returns the exact override snippet (`overrideSnippet`) for the person to
  apply in **Orca Settings → Agent command overrides → kimi**, then restart Orca.
  Rationale: the worker `settings` API is `settings:own` (plugin-owned only); there is
  no sanctioned API to write Orca's global settings, and directory policy forbids
  touching Orca's private databases.
- `restore` / `deactivate` clean plugin-owned files and tell the person to remove the
  kimi override in the Settings UI; they never write the DB.

## 2. No automatic patching of the Doubao CLI `main.js`

- Deleted `patch_cli_js()` and its startup call from `shim/shim.c`; the shim never
  modifies the vendor bundle.
- `session/delete` is still forwarded; on `-32601` (unpatched CLI) the shim replies `{}`
  so callers degrade gracefully instead of erroring.
- Real deletion is an **explicit, backed-up, reversible user action**:
  - `node tools/patch-doubao-cli-session-delete.js <main.js>` — keeps a pristine
    `<main.js>.before-session-delete` backup before writing.
  - `node tools/restore-doubao-cli.js <main.js>` — restores the backup and removes it.
  - `deactivate`/`restore` also revert that backup if present.

## 3. No terminating unrelated Doubao service processes

- Deleted `find_service_pid()`, `service_polluted()`, `ensure_clean_service()` and the
  `TerminateProcess` on the per-user `doubao.exe --type=service`.
- The only `TerminateProcess` left targets **our own** watchdog child (`gChildProc`).
- Per-session identity isolation is preserved where it is lawful: `build_child_env()`
  strips single-session vars from **our own child's** environment before spawn; we never
  read or kill other processes.

## 4. Complete cleanup + `deactivate` export

- Added `export async function deactivate()` (Orca awaits it before stopping the worker):
  clears all timers via `disposers`, then cleans up **only if the bridge is no longer
  wired** (`bridgeStillWired()` reads `agentCmdOverrides.kimi` read-only). A plain
  worker reload while Kimi still launches the shim must never delete a live binary or
  its logs; an actual uninstall/rollback does.
- `cleanupPluginArtifacts()` removes: the shim binary, `.old-*` / `.running-*` /
  legacy `.before-*` copies (parking locked ones), `logs/`, the effort file (next to
  the exe), the cookie file, the whole `backups/` dir, and reverts an opt-in CLI patch
  from its backup.
- `restore` runs the same cleanup unconditionally. Nothing plugin-owned is left behind.

## 5. Bounded, opt-in chat traffic logging

- Full JSON-RPC payloads (`acp-in.log` / `acp-out.log`) are **off by default**; enable
  with `DOUBAO_ACP_LOG_FULL=1`.
- When enabled, each traffic log is capped at 8 MiB and rotated to a single `.1`
  archive (`rotate_if_big`), checked at open and every watchdog tick (`cap_full_logs`).
- `shim.log` (watchdog metadata, not chat payloads) is also capped/rotated.
- All traffic-log writes and rotation are serialised by a dedicated `gLogLock`
  (gLogOut writes already held `gOutLock`; lock ordering is gOutLock → gLogLock, and
  rotation takes only gLogLock, so no deadlock / use-after-close).

## Verification

- `gcc -O2 -Wall -Wextra` on `shim/shim.c`: clean, zero warnings.
- `esbuild --bundle --platform=node` on `src/worker.ts`: clean.
- Sandboxed `deactivate()` test: shim/.old/.running/logs/effort/cookie/backups removed,
  `main.js` restored from backup, backup consumed — all PASS.
- Live shim regression: default run creates **no** `acp-in/out.log` (shim.log only) and
  answers `initialize`; `DOUBAO_ACP_LOG_FULL=1` run creates both; vendor `main.js`
  SHA-256 unchanged across runs (no auto-patch).

## Behaviour trade-offs to communicate

- New installs no longer auto-wire the kimi override; the person pastes it in Orca
  Settings once (policy requirement). Existing installs keep working.
- Without the opt-in CLI patch, `session/delete` returns `{}` (graceful no-op) rather
  than deleting cloud history; real deletion requires the explicit patch script.