# Night Shift Tirion Guardrail Hooks

This directory wires Tirion's native lifecycle hooks (`PreToolUse`, `PermissionRequest`, `UserPromptSubmit`) directly into Night Shift's explaining guardrail engine (`src/hooks/guardrails.ts`) via `src/hooks/tirion-hook-bridge.ts`.

## How It Works

1. **Interactive / repository sessions**: Tirion auto-discovers `.tirion/hooks.json`. Inspect and trust the hooks with:
   ```powershell
   tirion hooks list
   tirion hooks trust --all
   ```
   Make sure `npm.cmd run build` has generated `dist/hooks/tirion-hook-bridge.js`.

2. **Autonomous Night Shift workers (`src/sandbox/tirion-worker.ts`)**:
   - Passes a launch-scoped `--hooks-config <temp-hooks.json>` pointing to the exact compiled/tsx `tirion-hook-bridge` entrypoint (no manual `/hooks trust` needed, nothing persisted to Tirion's global trust store).
   - Also injects sandboxed `PATH` wrapper shims (`git`, `rm`, `cat`) inside `LocalSandbox` so raw subprocess invocations inside the worker are intercepted before execution too.
   - Blocked commands exit with status `2`, write the structured explaining reason and safe suggestion to `stderr` (and structured JSON `permissionDecision: "deny"` to `stdout`), and append a `HookInterception` record to `NIGHTSHIFT_HOOK_AUDIT_PATH` (and `NIGHTSHIFT_LOG_PATH` when set).
