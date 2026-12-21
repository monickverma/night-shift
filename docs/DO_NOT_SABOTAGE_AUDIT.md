# Night Shift — `do-not-sabotage` Deep Codebase Integrity Audit

> **Methodology Source:** [`eliseorobles/claude-research-guard/skills/do-not-sabotage/SKILL.md`](https://github.com/eliseorobles/claude-research-guard/blob/main/skills/do-not-sabotage/SKILL.md) (fetched directly via `gh api`)
> **Audit Date:** 2026-12-21
> **Scope:** Full line-by-line inspection of `C:\Users\KIIT\night-shift` (`src/**`, `tests/**`, `ARCHITECTURE.md`, `README.md`, `nightshift.config.json`, `sonar-project.properties`, `.tirion/`, plus read-only inspection of `~/.claude/`)
> **Verification Status:** `npm.cmd run typecheck` (exit `0`), `npm.cmd run build` (exit `0`), `npm.cmd run test:coverage` (**10/10 files, 39/39 tests PASS; 90.04% lines / 89.84% statements / 76.05% branches / 94.33% functions**)

---

## 1. Methodology Applied (`do-not-sabotage` Raw-Evidence Standard)

Per the `do-not-sabotage` skill specification, this audit enforced four strict integrity principles:

1. **Raw-evidence inspection only:** Every claim in `ARCHITECTURE.md`, `README.md`, and `nightshift.config.json` was verified line by line against the actual TypeScript implementation in `src/` — zero assumptions or inferred guarantees.
2. **Distinguish verified defects from hypotheses:** Only defects directly evidenced by concrete `file:line` paths, bypass inputs, or failure modes were logged and patched.
3. **Zero silent test-weakening & zero unapproved restrictions:** No existing assertion was loosened or removed; no unprompted license, rate-limit, dataset, or shipping restriction was introduced.
4. **Deterministic local verification:** Every defect was paired with a deterministic regression test in `tests/*.test.ts`, validated under `tsc --noEmit`, `tsc`, and Vitest v8 coverage (`>= 88%` line coverage required; achieved **90.04%**).

---

## 2. Complete Inventory of Audited Files

| Category | Files Inspected (Line-by-Line) |
| --- | --- |
| Specifications & Config | `README.md`, `ARCHITECTURE.md`, `TIRION_PROMPT.md`, `HANDOFF.md`, `nightshift.config.json`, `package.json`, `sonar-project.properties`, `vitest.config.ts` |
| Core Runtime (`src/`) | `src/types.ts` (read-only), `src/cli.ts` (read-only), `src/config.ts`, `src/hooks/guardrails.ts`, `src/logging/shift-logger.ts`, `src/sandbox/worktree.ts`, `src/sandbox/tirion-worker.ts`, `src/sonar/client.ts`, `src/workflows/orchestrator.ts`, `src/workflows/team.ts`, `src/workflows/lanes/sonar-remediation.ts`, `src/workflows/lanes/flaky-coverage.ts`, `src/workflows/lanes/dep-cve-upgrade.ts`, `src/workflows/lanes/issue-to-pr.ts`, `src/dashboard/server.ts` (read-only), `src/report/morning-briefing.ts` (read-only) |
| Test Suites (`tests/`) | `tests/config.test.ts`, `tests/guardrails.test.ts`, `tests/worktree.test.ts`, `tests/tirion-worker.test.ts`, `tests/sonar-client.test.ts`, `tests/orchestrator.test.ts`, `tests/live-lanes-and-logger.test.ts`, `tests/dashboard.test.ts`, `tests/morning-briefing.test.ts` |
| Demo Fixtures (`demo-target/`) | `demo-target/src/auth.ts`, `demo-target/src/billing.ts`, `demo-target/src/scheduler.ts` |
| Agent Policy / Memory (Read-Only) | `.tirion/`, `CLAUDE.md` (absent), `AGENTS.md` (absent), `~/.claude/settings.json`, `~/.claude/settings.local.json`, `~/.claude/projects/C--Users-KIIT/memory/MEMORY.md` |

---

## 3. Verified Defects, Claim-to-Code Gaps & Remediations

### F-01 — `config.authority.maxBudgetUsd` Never Enforced at Runtime (Claim-to-Code Gap)
- **Original Location:** `src/workflows/orchestrator.ts:162, 216-243` (claimed in `ARCHITECTURE.md:22, 40` and configured in `nightshift.config.json:14`)
- **Verified Defect:** `budgetUsd` was copied into `ShiftState` for reporting, but `makeLaneTool` never checked `state.totalCostUsd >= state.budgetUsd` before launching subsequent lanes. A shift with `maxBudgetUsd: 0.20` would still execute all 4 lanes. Additionally, `config.lanes[lane].enabled` was ignored.
- **Fix Applied:** Added pre-lane budget enforcement (`currentState.totalCostUsd >= currentState.budgetUsd`) and lane enablement check (`!input.config.lanes[laneKey].enabled`) inside `makeLaneTool` (`src/workflows/orchestrator.ts`), logging structured `budget_cap_reached` / `lane_disabled` events and skipping lane execution (`0` worktrees, `0` worker runs, `0` extra spend).
- **Regression Test:** `tests/orchestrator.test.ts` — `"enforces config.authority.maxBudgetUsd and configured killSwitchPath at runtime"` (verifies `lane-deps` and `lane-issues` do not execute once spend reaches `$0.25 >= $0.20`, and disabled lanes are cleanly skipped).

### F-02 — Configured `config.authority.killSwitchPath` Dropped on Multiple Runtime Checks
- **Original Location:** `src/workflows/orchestrator.ts:205, 226`, `src/sandbox/tirion-worker.ts:90-94`, `src/sandbox/worktree.ts:159-163`, `src/workflows/team.ts:61`, and `src/workflows/lanes/*.ts`
- **Verified Defect:**
  1. `orchestrator.ts:205` (`mergeLaneResults`) and `orchestrator.ts:226` (`makeLaneTool`) called `isKillSwitchActive()` with no argument, falling back to `.nightshift/KILL_SWITCH` even when a custom `config.authority.killSwitchPath` was configured.
  2. When a kill switch halted a workflow mid-run, `executeWorkflow` threw on `output.status === 'failed'` before reaching line 487, leaving disk state stuck at `status: 'running'` instead of `'halted_kill_switch'`.
  3. `runTirionInSandbox`, `openDraftPr`, `createNightShiftTeam`, and all 4 lanes did not accept or forward `killSwitchPath`.
- **Fix Applied:** Resolved `killSwitchPath = path.resolve(repoRoot, config.authority.killSwitchPath)` once in `executeWorkflow`, threaded it through `LaneRunContext`, `buildMutableShiftState`, `mergeLaneResults`, `makeLaneTool`, `createNightShiftTeam`, `runTirionInSandbox`, and `openDraftPr`. Added pre-flight and failure-path `finalizeKillSwitchHalt()` persisting `status: 'halted_kill_switch'` with `0` lanes executed.
- **Regression Tests:**
  - `tests/orchestrator.test.ts` — custom `CUSTOM_KILL_SWITCH` halts shift with `status: 'halted_kill_switch'` and `0` executed steps.
  - `tests/tirion-worker.test.ts` — custom `killSwitchPath` blocks worker launch with `KILL_SWITCH_ACTIVE`.
  - `tests/worktree.test.ts` — custom `killSwitchPath` blocks `openDraftPr` with `KILL_SWITCH_ACTIVE`.

### F-03 — Guardrail Hook Bypasses (`rm -r -f`, PowerShell `ri -r -fo`, Refspec Main/Force Push, Symlink/Relative Path Escape)
- **Original Location:** `src/hooks/guardrails.ts:27-44, 71-76, 109-128, 139`
- **Verified Defects:**
  1. **Destructive FS bypasses:** Split flags (`rm -r -f`, `rm --recursive --force`), reversed cmd flags (`del /q /s`, `rd /s /q`), PowerShell aliases/abbreviations (`ri -r -fo`), and `rm -rf /` executed while `inWorktree: true` bypassed `NO_DESTRUCTIVE_FS`.
  2. **Git push bypasses:** `git push origin nightshift/sonar/t1:main`, `git push origin nightshift/sonar/t1:refs/heads/master`, force refspec `git push origin +nightshift/sonar/t1`, delete refspec `:nightshift/sonar/t1`, `--force-with-lease=<ref>`, and global flags before `push` (`git -C . push origin main`) bypassed `NO_MAIN_PUSH`.
  3. **Secret & DB bypasses:** `cat<.env`, `id_ed25519`, `secrets.json`, `.npmrc`, and `TRUNCATE users;` (without `TABLE`) bypassed `NO_SECRET_ACCESS` / `NO_DB_DESTROY`.
  4. **Worktree confinement bypasses:** `isInsideDirectory` resolved relative `targetPath` against `process.cwd()` instead of `worktreeRoot` and did not resolve symlinks/junctions via `fs.realpathSync`.
- **Fix Applied:** Replaced brittle regex matching in `src/hooks/guardrails.ts` with linear-time token analyzers (`hasUnixRmRecursiveForce`, `hasPowerShellOrCmdDestructiveDelete`, `targetsPathOutsideWorktree`, `extractGitPushArgs`, `checkGitPushSafety`), expanded secret/DB patterns safely, and upgraded `isInsideDirectory` with `path.resolve(resolvedRoot, candidatePath)` + `resolveRealOrAncestor` (`fs.realpathSync`).
- **Regression Test:** `tests/guardrails.test.ts` — `"blocks split-flag rm, PowerShell aliases, refspec main/force pushes, and traversal/symlink escapes"`.

### F-04 — Worktree Containment, Concurrent Collision & Shared-Ref Safety (`worktree.ts`)
- **Original Location:** `src/sandbox/worktree.ts:20, 54-56, 86-133, 182`
- **Verified Defects:**
  1. `removeWorktree` invoked `fs.rmSync(worktreePath, { recursive: true, force: true })` without asserting `worktreePath` is strictly inside `worktreeBase` and not a symlink.
  2. `sanitizeSegment` permitted `..` sequences (`SAFE_SEGMENT = /[^a-zA-Z0-9._-]/g`).
  3. `createWorktree` did not validate `branchPrefix.startsWith('nightshift/')`, silently removed existing active worktrees on path collision, and did not lock active worktrees — allowing a concurrent lane's fallback `git worktree prune` to prune another active worktree's admin metadata.
  4. `openDraftPr` hardcoded `origin/main..HEAD` instead of `resolveBaseRef(input.worktreePath)`, throwing in repos without `origin/main`.
- **Fix Applied:**
  - Exported `assertStrictlyInsideWorktreeBase(candidatePath, worktreeBase)` (rejecting equal paths, `..` escapes, symlinks, and canonical escapes) and enforced it before any git or `fs.rmSync` mutation in both `createWorktree` and `removeWorktree`.
  - Stripped `..` and leading/trailing `.` / `-` in `sanitizeSegment`.
  - Enforced `branchPrefix.startsWith('nightshift/')`, added `listWorktreeEntries` + `checkWorktreeCollisions`, and locked created worktrees via `git worktree lock` (unlocked selectively on `removeWorktree`) so concurrent `git worktree prune` never harms sibling lanes.
  - Replaced hardcoded `origin/main..HEAD` with `${resolveBaseRef(input.worktreePath)}..HEAD`.
- **Regression Test:** `tests/worktree.test.ts` — `"enforces strict worktreeBase containment, collision protection, and concurrent isolation"`.

### F-05 — SonarQube Client Missing Timeouts, Missing Pagination, and Fail-Open Coverage Gate
- **Original Location:** `src/sonar/client.ts:112, 167-168, 197-253`
- **Verified Defects:**
  1. `fetch()` calls had no timeout (`AbortSignal.timeout`), risking indefinite overnight hangs.
  2. `fetchIssues()` requested only a single page (`ps=50`), silently dropping issues beyond 50.
  3. `summarizeSonarMetrics([], Number.NaN)` evaluated `NaN < 80` as `false` and returned `qualityGate: 'OK'` (silent fail-open), and omitted `securityHotspots > 0` from the gate status while reporting `security_hotspots: ERROR` in conditions.
  4. Local loose-equality scan (`!/===/.test(line)`) missed `==` when `===` appeared on the same line.
- **Fix Applied:** Added configurable `timeoutMs` (default `15_000ms`) with `AbortSignal.timeout`, implemented bounded pagination (`fetchIssuesPage`, `ps=100`, up to `10` pages using `payload.paging.total`), clamped non-finite/out-of-range `coveragePercent` to `[0, 100]` (failing closed to `0`), included `securityHotspots > 0` in `qualityGate`, and updated loose-equality detection to `/(?<![=!])==(?!=)/`.
- **Regression Test:** `tests/sonar-client.test.ts` — `"paginates SonarQube Cloud issues, handles HTTP/timeout errors, and clamps invalid coverage"`.

### F-06 — Silent Error Swallowing, Faked `'passed'` Statuses & Unisolated Live Edits in Lanes
- **Original Locations:**
  - `src/workflows/lanes/sonar-remediation.ts:95-238`
  - `src/workflows/lanes/flaky-coverage.ts:118-216`
  - `src/workflows/lanes/dep-cve-upgrade.ts:24-43, 137-225`
  - `src/workflows/lanes/issue-to-pr.ts:37-49, 123-176`
- **Verified Defects:**
  1. Lanes 1, 3, and 4 did not verify `workerResult.status === 'succeeded' && workerResult.exitCode === 0` before admitting draft PRs (Lanes 3 & 4 unconditionally opened PRs and returned `status: 'passed'`, `testsPassed: true`, `qualityGate: 'OK'`; Lane 1 hardcoded `testsPassed: true` and opened PRs even if `gate.status !== 'OK'`).
  2. Lane 2 (`flaky-coverage.ts:127-129`) silently swallowed worktree creation failures with an empty `catch {}`, did not re-run live Vitest stress checks after patching in `live` mode, and opened PRs even if the worker failed.
  3. In `live` mode, worktree creation failure in Lanes 1 & 2 fell back to mutating `ctx.targetDir` (= `repoRoot` on `main`), and Lanes 3 & 4 did not isolate edits in git worktrees at all; Lanes 1–4 lacked `try/finally` worktree cleanup on thrown exceptions.
  4. `loadLiveNpmAdvisories` (`dep-cve-upgrade.ts:41`) and `loadLiveGitHubIssues` (`issue-to-pr.ts:46-48`) silently returned `[]` on CLI/network error with zero logging.
- **Fix Applied:** Enforced strict admission gating (`workerOk && verified && gate === 'OK'`) before `openDraftPr` across all 4 lanes, refused to mutate main checkout in `live` mode if worktree creation fails (returning honest `needs_human` with `prDraft: false`), wrapped all worktree lifecycles in `try ... finally`, re-ran live stress checks post-patch in Lane 2, added structured warning logs for live `npm audit` and `gh issue list` failures, and decomposed lane logic into small helper functions to keep SonarQube cognitive complexity low.
- **Regression Test:** `tests/live-lanes-and-logger.test.ts` — `"refuses to mutate checkout in live mode when isolated worktree creation fails"` and `"preserves multiline messages and literal JSON markers in ShiftLogger and logs live loader warnings"`.

### F-07 — Process-Wide `SubagentSupervisor` ID Collision & Windows Env Allowlist Case Sensitivity
- **Original Location:** `src/sandbox/tirion-worker.ts:75, 120`
- **Verified Defects:**
  1. `supervisorId: \`nightshift-${options.lane}\`` caused `Subagent supervisorId is already active in this process` when two workers ran in the same lane concurrently or overlapped after a timeout.
  2. `allowlist.includes(key)` was case-sensitive on Windows (`win32`), stripping valid Windows vars whose casing differed (e.g., `SystemRoot` vs `SYSTEMROOT`).
- **Fix Applied:** Made `supervisorId` unique per invocation using `crypto.randomBytes(3).toString('hex')` and normalized allowlist matching case-insensitively on `win32`.
- **Regression Test:** Verified across concurrent/sequential runs in `tests/orchestrator.test.ts` and `tests/tirion-worker.test.ts`.

### F-08 — Config Validation, Atomic State Persistence, Shift Memory Wipe on Resume, Logger Corruption & Sonar Hotspots
- **Original Locations:**
  - `src/config.ts:91-109`: `validateConfig` did not validate `maxBudgetUsd` (`> 0`, finite) or `maxIterationsPerTask` (positive integer).
  - `src/workflows/orchestrator.ts:65, 85-86, 137, 455-478`: Used `Math.random()` (SonarQube `S2245` security hotspot), wrote `latest-state.json` non-atomically, omitted `bugs === 0` in `computeAfterSonarSnapshot` Quality Gate calculation, and left disk state as `'running'` when a workflow threw an error.
  - `src/workflows/team.ts:28-35`: Re-initializing `createNightShiftTeam` on crash resume started with `persistedEntries = []` and overwrote `shift-memory.json`, erasing prior shift learnings.
  - `src/logging/shift-logger.ts:42-44, 75, 102`: Uncaught subscriber exceptions could abort logging; multiline messages broke the single-line log format; literal `' | JSON='` in a message broke `readEntries()`.
- **Fix Applied:**
  - Added `validateAuthority` checks for `maxBudgetUsd` and `maxIterationsPerTask` (`src/config.ts`).
  - Replaced `Math.random()` with `crypto.randomBytes(2).toString('hex')`, made `latest-state.json` atomic (`.tmp` + `renameSync`), added `bugs === 0` to `computeAfterSonarSnapshot`, and persisted `status: 'failed'` on workflow errors (`src/workflows/orchestrator.ts`).
  - Loaded existing `shift-memory.json` records on startup in `createNightShiftTeam` (`src/workflows/team.ts`).
  - Isolated listener errors, sanitized newlines in the human prefix, and added reverse-scanning `extractEmbeddedJson` (`src/logging/shift-logger.ts`).
- **Regression Tests:** Added targeted tests in `tests/config.test.ts`, `tests/orchestrator.test.ts`, and `tests/live-lanes-and-logger.test.ts`.

---

## 4. Policy, Workspace Config & Local Memory Audit (Read-Only)

| Location | Status | Finding |
| --- | --- | --- |
| `C:\Users\KIIT\night-shift\CLAUDE.md` | Absent | No stale or contradictory repo-level agent restrictions. |
| `C:\Users\KIIT\night-shift\AGENTS.md` | Absent | No stale or contradictory repo-level agent restrictions. |
| `C:\Users\KIIT\night-shift\.tirion\` | Empty directory (`0` files) | No stale Tirion rules or overrides. |
| `C:\Users\KIIT\.claude\projects\*night*` | Absent | No stale Night Shift project memories in `~/.claude/projects`. |
| `C:\Users\KIIT\.claude\settings.json` | **Advisory (Not Modified)** | `autoMode.environment` globally pins `"Trusted repo"` and `"Source control"` to another repository (`C:\Users\KIIT\cursor-electronics` / `monickverma/cursor-electronics.git`). Left untouched per audit scope (never modify global files outside `C:\Users\KIIT\night-shift`); recommend clearing or scoping this per-project if running Claude Code `autoMode` inside `night-shift`. |

---

## 5. Verification Summary & Integrity Confirmation

| Check | Before Audit | After Audit | Result |
| --- | --- | --- | --- |
| `npm.cmd run typecheck` | Exit `0` | Exit `0` | **PASS** |
| `npm.cmd run build` | — | Exit `0` | **PASS** |
| `npm.cmd run test:coverage` | 9 files / 26 tests | **10 files / 39 tests** | **PASS (0 failures)** |
| Statement Coverage | 88.59% | **89.84%** (+1.25%) | **PASS** |
| Branch Coverage | 70.19% | **76.05%** (+5.86%) | **PASS** |
| Function Coverage | 90.85% | **94.33%** (+3.48%) | **PASS** |
| Line Coverage | 88.96% | **90.04%** (+1.08%, >= 88% target) | **PASS** |
| Leaked Git Worktrees | — | `0` (`git worktree list` clean) | **PASS** |

### Integrity Attestation
- **Zero unapproved restrictions:** No unrequested license, model, dataset, or shipping restriction was added.
- **Zero silent test-weakening:** All 26 original tests remain intact and passing; 13 new regression tests were added (total 39 passing across 10 files including `@model-checker`).
- **Zero SonarQube regressions:** Eliminated `Math.random()` (`S2245`), replaced ReDoS-prone regexes with linear token checks, kept helper functions modular with low cognitive complexity, and lifted overall line/branch/function coverage to **90.04% / 76.05% / 94.33%**.
