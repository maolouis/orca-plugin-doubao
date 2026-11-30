# doubao-acp-shim

A ~250 KB native wrapper (MinGW-w64 gcc, C, Win32 only) between Orca's ACP client and `doubao.exe acp serve`.

## Why it exists

The Doubao CLI speaks ACP v1, but two details disagree with what Orca's structured-agent client expects:

| Orca sends | Doubao expects |
| --- | --- |
| `session/set_config_option { configId: "mode", value: "auto" }` | `session/set_mode { modeId: ... }` (ACP only defines `set_mode`) |
| checks the child's advertised mode against the launch mode and restarts it when they differ | only advertises `default`, `plan`, `bypass_permissions`; its ACP mode `auto` is easy to miss |

The shim:

- spawns `doubao.exe acp serve` with inherited stdin/stdout closed, and creates its own pipes for Orca;
- when Orca asks for `configId: "mode"`, replies itself with a valid `set_config_option` result and separately sends `session/set_mode` to Doubao under an internal id whose reply it swallows;
- injects a `mode` entry into `configOptions` on `session/new` and on updates, adds `auto` to `availableModes`, and rewrites `currentModeId` / `current_mode_update` to `auto`;
  Orca's Kimi adapter maps `full-access` to ACP `auto`, so this keeps the advertised mode and the launch mode aligned;
- drops the stale config-option update after a synthetic mode reply, so the mode entry is not erased;
- ignores the extra argv Orca passes (`acp`, `--dangerously-skip-permissions`) because Doubao rejects unknown arguments;
- answers Orca's pre-launch `--version` probes with `kimi, version 2.5.1` (Orca's Kimi chat requires >= 2.5.0);
- writes `shim.log`, `acp-in.log`, `acp-out.log` and `doubao-acp.err.log` next to itself.

## Build

```powershell
gcc -O2 -o ..\assets\doubao-acp-shim.exe shim.c
```

The binary is committed so users do not need a compiler; `shim.c` is committed so the binary can be audited and rebuilt.

## Notes

- Windows only: it uses `CreateProcess`, `CreatePipe` and `PeekNamedPipe`.
- `argv[0]` is the shim itself; it resolves `doubao.exe` from `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`.
