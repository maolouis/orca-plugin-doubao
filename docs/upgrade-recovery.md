# Upgrade and recovery

## Which version has which behavior

| Version | Directory status | Account/model behavior |
| --- | --- | --- |
| 0.3.12 | Approved in the original review; some catalog mirrors still resolve here | Predates the 0.4 account-neutral startup and can leave an already-running, account-specific session alive after a CLI login change. |
| 0.4.0 / 0.4.1 | Superseded by 0.4.2 | Starts without an account-specific `--model`, retries one rejected explicit model once, and refreshes the official model list after guided login. |
| 0.4.2 | Published only after the pinned Windows x64 and macOS arm64 artifact bytes pass CI and checksum verification | Adds account-generation fencing, quota request generations/account binding, hard-link diagnosis, safe build paths, and source-pinned v0.4.2 asset digests. |
| 0.4.3 | Superseded by 0.4.4 (guided switch could reload the panel before showing a QR) | Fixes guided switch redundancy logout, transient-auth handling, lock/QR auto-retry and unique QR assets; reloads account model catalogs without `copilot` slot overrides; archives verified quota per user ID while strictly refusing cross-account reuse. |
| 0.4.4 | Superseded by 0.4.5 (writing the QR PNG into `assets/` could trigger a dev-watcher reload that deleted the QR) | Defers session fencing until after a verified cross-account switch completes; handles real CLI preserved-session responses with strict logged-out confirmation and automatic re-logout on session restore; persists login/panel state so switching never reloads the panel over a QR. |
| 0.4.5 | Superseded by 0.4.6 (passport HTTP 403 errors were treated as transient cold-starts and retried in a loop) | Keeps QR PNGs and persisted `qr` state alive across dev-watcher worker reloads (`qrIssuedAt` freshness window + source-account bounce-back protection), so QR codes stay visible until scanned or genuinely expired. |
| 0.4.6 | Superseded by 0.4.7 (passport HTTP 403 with exit code 7 could still be misclassified as local transient retry) | Stops infinite QR retry loops on passport 403 (`身份验证服务`) rejections, shows real CLI errors, cleans up login processes on cancel, unlocks panel buttons reliably, makes official-page quota viewing cookie-free by default (optional in-panel sync still refuses cross-account cookies), and adds `--qr=full` terminal login with native Ctrl+C graceful cancel and auto sign-in detection. |
| 0.4.7 | Superseded by 0.4.8 (shim could swallow session/update notifications after mode/model/effort sync) | Strictly separates passport HTTP 403 rejections (including exit code 7 and binary-verified main text without `稍后重试`) from local transient retries, removes bare `稍后重试` overmatch, and explains gateway cooldown without presenting terminal login as a bypass. |
| 0.4.8 | Superseded by 0.4.9 (QR writes/deletes in assets/ could trigger dev-watcher reloads; post-QR failures were mixed into pre-QR retries) | Fixes shim dropping all `session/update` notifications (agent text and tool progress) after synthetic mode/model/effort sync replies by parsing top-level JSON-RPC `id` only, guarding internal replies with `hasId`, separating model/effort/mode sync flags, and emitting valid JSON id literals. |
| 0.4.9 | Built from exact pinned Windows x64 and macOS arm64 CI artifacts and verified by `release.yml` | Stores QR images under `node_modules/.doubao-acp-qr/` so dev-watcher never reloads mid-login and never touches `assets/`; separates post-QR failures from pre-QR retries (no exit-7 QR loops, accurate post-scan error messages instead of missing-QR errors); raises failed-auth grace to 20s; keeps switch anti-bounce anchors on failure; tracks and auto-resumes orphan `starting` flows; self-heals stale interrupted/switch cards to `signed-in` via identity probes. |

The source tree and a released native shim are separate artifacts. A new native
shim behavior is not installed from a release until both platform assets are
built, tested, published, and their SHA-256 values are pinned in `src/worker.ts`.

## Upgrade from a stale catalog copy

If the catalog reports `0.3.12` as up-to-date, do not infer that it contains the
0.4 fixes. Remove that catalog-installed copy using Orca's plugin UI/CLI, install
the intended current Git release, then:

1. Open the Doubao ACP panel and run **Install / repair bridge**.
2. Copy the displayed shim path into Orca's Kimi agent command override.
3. Fully restart Orca and open a new chat.
4. Confirm the panel version and that `shim.log` shows a new child start without
   an account-specific default `--model`.

The plugin does not terminate old external processes. Guided switching updates
the generation marker; shims from the current source observe it and shut down
only their own CLI child. A 0.3.12 binary cannot observe that marker, which is
why a full Orca restart is required during that upgrade.

## Content hash mismatch / crash loop

Do not compile to `assets/` inside an installed plugin directory. Orca verifies
that directory against its content hash, so any locally written binary causes a
content-hash mismatch and a worker restart loop. Remove and reinstall the
modified plugin copy through Orca. Do not edit the hash or patch Orca's files.

Build a source checkout to a temporary path instead. If manually testing, copy
only the result into the plugin-owned shim directory displayed by the panel
(`%LOCALAPPDATA%\doubao-acp\bin` on Windows or `~/.doubao-acp/bin` on macOS).

## Official runtime says it is invalid

The panel reports extra hard links on the official `doubao` and `update`
programs. The plugin performs this check read-only and will not remove anything.

1. Close the session that uses a hard-link mirror.
2. Identify the mirror or temporary directory that *you* created and remove
   only that mirror; never delete the official runtime directory.
3. Retry the official CLI. If link counts remain above one or the mirror source
   is unknown, use the official installer/update repair path.

No account, Cookie, browser database, official CLI file, or Orca installation
file needs to be modified for this diagnosis.
