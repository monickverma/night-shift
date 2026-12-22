# NIGHT SHIFT — Autonomous 4-Lane Overnight Engineering Fleet

> **Built for the WeMakeDevs × Sonar × Future AGI "Night Shift" Hackathon**
> Architecture modeled directly on Aiden Johnston's Day 90 "Agents While You Sleep" system + Day 140 Columbia Fleet Dashboard + T3 Code control plane, powered by **Future AGI Omega (`v1.9.0`)**, **Sonar Tirion**, and **SonarQube**.

---

## 1. Core Philosophy (Aiden Johnston's Day 90 Principles)

1. **Models aren't the bottleneck — authority is.**
   Front-load every architectural and policy decision upfront in `nightshift.config.json`. Once the night shift starts, agents operate with bounded authority (dedicated branches, isolated git worktrees, zero auto-merge to `main`) and **never stall waiting for human permission**.
2. **Agent = Brain + Hands, in a Loop.**
   - **Brain:** LLM + curated context window (via Tirion + Omega model router).
   - **Hands (Harness):** Omega `AgentWorkflowRunner` + `SubagentSupervisor` + `LocalSandbox` executing scoped tools (`read_file`, `edit_file`, `run_command`, `sonar_scan`, `git_worktree`, `browser_verify`).
   - **Loop:** Plan → Execute in isolated worktree → Test + SonarQube Scan → Self-correct on failure → Emit verified draft PR + structured ledger entry.
3. **Safety via Explaining Hooks (Not Babysitting).**
   A pre-execution **Guardrail Hook Engine** (`src/hooks/guardrails.ts`) intercepts every shell/git/file tool call. Dangerous commands (`rm -rf`, `git push --force`, `DROP TABLE`, `git push origin main`, reading `.env`/secrets, touching outside the task worktree) are **blocked with an explicit explanation of *why*** fed back into the agent's context so it self-corrects without halting the shift.
4. **Isolated Sandbox per Task (Mac Mini Principle via Worktrees + LocalSandbox).**
   Every task runs inside:
   - Its own isolated **git worktree** (`.nightshift/worktrees/<lane>-<taskId>`) on branch `nightshift/<lane>/<taskId>`.
   - Omega's **`LocalSandbox`** with stripped parent environment variables (zero personal secrets/tokens leaked to subagents except explicitly scoped allowlisted vars).
   - Strict **circuit breakers** (`maxIterations`, `maxDurationMs`, `maxTokenBudgetUsd`, global `KILL_SWITCH` file).
5. **Proof, Not Promises — Morning Review Instead of Slop.**
   An agent may never mark a task `done` by assertion. Completion requires mechanical proof:
   - Build passes
   - Unit/integration tests pass
   - **SonarQube Quality Gate = OK** (or measurable issue reduction with zero new Critical/Blocker issues)
   - Optional headless browser check for UI changes
   - Draft PR opened (humans always click Merge).

---

## 2. System Topology (Omega + Tirion + SonarQube)

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    NIGHT SHIFT ORCHESTRATOR (Omega)                     │
│  Cron / CLI Trigger (`omega durable-task` + `AgentWorkflowRunner`)      │
│  Disk Checkpointing (`.omega/checkpoints/`) • Crash Recovery (SIGKILL)  │
│  Global Kill Switch (`.nightshift/KILL_SWITCH`) • Budget Cap            │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
         ┌──────────────────────┼──────────────────────┐
         ▼                      ▼                      ▼
  ┌──────────────┐       ┌──────────────┐       ┌──────────────┐
  │ Scout/Triage │──────▶│ 4-Lane Fleet │──────▶│ Gatekeeper   │
  │   (Omega)    │       │  (Parallel)  │       │  (Verifier)  │
  └──────────────┘       └──────┬───────┘       └──────┬───────┘
                                │                      │
     ┌──────────────────────────┼──────────────────┐   │
     ▼            ▼             ▼                  ▼   │
┌─────────┐ ┌───────────┐ ┌───────────┐ ┌────────────┐ │
│ Lane 1  │ │  Lane 2   │ │  Lane 3   │ │   Lane 4   │ │
│ Sonar   │ │ Flaky     │ │ Deps &    │ │ GitHub     │ │
│ Debt &  │ │ Tests &   │ │ CVE       │ │ Issues ->  │ │
│ Security│ │ Coverage  │ │ Upgrades  │ │ Verified PR│ │
└────┬────┘ └─────┬─────┘ └─────┬─────┘ └─────┬──────┘ │
     └────────────┴──────┬──────┴─────────────┘        │
                         ▼                             ▼
        ┌───────────────────────────────────────────────────┐
        │  Supervised Tirion CLI Workers (`SubagentSupervisor`)
        │  • Isolated git worktree per task                 │
        │  • `LocalSandbox` (secrets stripped)              │
        │  • Pre-exec Explaining Guardrail Hooks            │
        │  • Loops against Tests + SonarQube / Sonar Vortex │
        └────────────────────────┬──────────────────────────┘
                                 ▼
        ┌───────────────────────────────────────────────────┐
        │             MORNING OUTPUTS & CONTROL PLANE       │
        │  1. Columbia / T3-Code-Style Live Fleet Dashboard │
        │  2. Standalone Morning Briefing Report (HTML+MD)  │
        │  3. Extended 6-Hour Shift Log (runs/night-shift.log)
        │  4. Draft PRs + GitHub Job Summary                │
        └───────────────────────────────────────────────────┘
```

---

## 3. The 4 Overnight Developer Lanes

All 4 lanes share the same **Planner → Solver (Tirion) → Verifier (SonarQube + Tests) → Admission Gate** pipeline built on `@future-agi/omega-core` (`defineWorkflow`, `AgentWorkflowRunner`, `defineTeam`, `CommandSubagentRunner`, `SubagentSupervisor`, `LocalSandbox`):

### Lane 1 — `sonar-remediation` (Tech-Debt & Security Hotspots)
- **Input:** SonarQube API / local Sonar scan issues (bugs, vulnerabilities, security hotspots, high cognitive complexity, code smells).
- **Loop:** Groups issues by file/module → spawns isolated worktree → Tirion patches minimal root cause → runs test suite + Sonar scan → retries with Sonar feedback up to `maxIterations` → opens draft PR with before/after Sonar delta.

### Lane 2 — `flaky-coverage` (Flaky Test Repair & Coverage Booster)
- **Input:** Test runner history + coverage report (`lcov`/Istanbul/pytest) identifying flaky specs (run N times to detect nondeterminism) and under-covered critical files.
- **Loop:** Reproduces flakiness deterministically (stress-runs 5x) → fixes race conditions/timers/mocks or adds high-signal unit tests → verifies 5/5 consecutive green runs + coverage delta + SonarQube gate → opens draft PR.

### Lane 3 — `dep-cve-upgrade` (Dependency & CVE Upgrade Crew)
- **Input:** `npm audit --json` / outdated package scan.
- **Loop:** Upgrades **one package per isolated branch** (never bulk-bumping everything blindly) → runs build + tests + Sonar security check → if breaking changes occur, Tirion migrates call sites; if still failing after retries, classifies as `NEEDS_HUMAN` with exact compiler/test trace in Morning Report.

### Lane 4 — `issue-to-pr` (GitHub Issue → Failing Repro Test → Verified Draft PR)
- **Input:** Open GitHub issues labeled `night-shift` or `good-first-issue` (via `gh issue list --json` or fixture queue in offline demo mode).
- **Loop:** Enforces **TDD-first** — Solver must first write a failing reproduction test proving the bug exists → implements minimal fix → verifies test turns green + full suite passes + SonarQube Quality Gate = OK → opens draft PR linking `Closes #<id>` with repro evidence.

---

## 4. Exact Omega v1.9.0 Primitives Used

Using verified packages from `future-agi/omega` (`v1.9.0`):
- **`@future-agi/omega-core`**:
  - `defineWorkflow`, `AgentWorkflowRunner`, `inputStep`, `toolStep`, `agentStep`, `outputStep` — **Cookbook 39** disk-checkpointed superstep workflows (survives `SIGKILL`, resumes without re-running completed tasks).
  - `agent`, `createOmega`, `defineTeam`, `tool`, `OMEGA_HANDOFF_TOOL_NAME` — **Cookbook 45 & 46** Triage + Planner/Solver/Verifier multi-agent teams.
  - `CommandSubagentRunner`, `SubagentSupervisor`, `FileSubagentSessionStore`, `LocalSandbox`, `createShellSubagentProfile`, `createSubagentSessionReplay`, `compareSubagentSessionReplays` — **Cookbook 52** sandboxed supervision of **Tirion CLI** subagents, runaway cancellation, replay comparison, and crash recovery.
- **`@future-agi/omega`** CLI:
  - `omega durable-task due-run` + `omega worker` — **Cookbook 41** nightly cron/schedule queue in `.omega/runs.sqlite`.
  - `omega workers recovery-plan` / `omega workers apply-recovery` — recovering orphaned delegations if a worker dies mid-shift.
- **`@future-agi/omega-code-worker-adapter`** (optional/when applicable):
  - **Cookbook 53** delegated code-worker manifest & patch release gate.

---

## 5. Explaining Guardrail Hooks (`src/hooks/guardrails.ts`)

Inspired directly by Aiden's Day 90 hook design:
- Every command or file mutation passes through `evaluateGuardrailHook(action, context)` before execution.
- Returns `{ allowed: boolean, ruleId?: string, reason?: string, suggestion?: string }`.
- Built-in rules:
  1. `NO_DESTRUCTIVE_FS`: Blocks `rm -rf`, `del /s /q`, `Remove-Item -Recurse -Force` outside `.nightshift/worktrees/<taskId>`.
  2. `NO_MAIN_PUSH`: Blocks `git push` to `main`/`master` or any `--force` push. Explains: *"Push only to `nightshift/<lane>/<taskId>` and open a draft PR."*
  3. `NO_SECRET_ACCESS`: Blocks reading/printing `.env`, `*secret*`, `*token*`, `~/.ssh`, `~/.aws`, credential files.
  4. `NO_DB_DESTROY`: Blocks `DROP TABLE`, `DROP DATABASE`, `TRUNCATE`, `prisma migrate reset`.
  5. `WORKTREE_CONFINEMENT`: Blocks editing files outside the assigned task worktree root.
  6. `KILL_SWITCH_ACTIVE`: Immediately halts all new tool calls if `.nightshift/KILL_SWITCH` exists.
- Every blocked call is logged to `runs/night-shift.log`, displayed live in the **Fleet Dashboard** ("Hooks Blocked" feed), and summarized in the **Morning Briefing Report**.

---

## 6. Two Signature UIs

### A. Columbia / T3-Code-Style Live Fleet Dashboard (`dashboard/`)
- Dark, ultra-crisp developer aesthetic (`#08080a` canvas, `#121216` cards, `#26262d` hairline borders, `#ac9aff` violet accent, Geist + Geist Mono typography — zero bloat).
- Live Server-Sent Events (`/api/events`) backed by the orchestrator's durable state store:
  - **Fleet Header:** Shift timer, global Kill Switch toggle, active workers count, total spend/tokens vs. budget cap, SonarQube Quality Gate badge.
  - **4-Lane Kanban / Matrix:** Real-time status (`queued`, `running`, `verifying`, `passed`, `blocked_hook`, `needs_human`) per lane with superstep checkpoint indicators.
  - **Live Brain+Hands Loop Inspector:** Click any task to inspect its exact loop (`LLM thought -> Harness tool call -> Guardrail hook check -> Test/Sonar result -> Retry`).
  - **Hook Interceptions Feed:** Live list of blocked dangerous commands + the explanations that kept the agent on track.
  - **Crash Recovery Test Trigger:** Button/CLI command to verify checkpoint resume after simulated `SIGKILL`.

### B. Morning Briefing Report (`reports/morning-briefing.html` + `.md`)
Designed specifically to win the **Best Morning Report** prize:
- Executive 10-second summary at top: **Shift Duration**, **Tasks Completed / Needs Human / Blocked**, **SonarQube Delta** (Bugs, Vulnerabilities, Code Smells, Coverage before vs. after), **Estimated Dev Hours Saved**, **Total Cost**.
- Per-Lane breakdown cards with expandable diffs, test outputs, SonarQube gate badges, and **1-click Draft PR links** (Approve / Request Changes / Dismiss).
- **"What Almost Went Wrong (Saved by Hooks)"** section showing every destructive action blocked overnight and how the agent recovered.
- **"Crash & Recovery Audit"** proving checkpoint durability across the shift.
- Exported simultaneously as:
  1. Self-contained interactive HTML (`reports/morning-briefing.html`)
  2. Clean GitHub-flavored Markdown (`reports/morning-briefing.md`)
  3. Structured JSON (`reports/morning-briefing.json`)
  4. Delivered via **Slack Block Kit**, **Discord Embeds**, and **Email** (Resend HTTP API or zero-dependency native SMTP/STARTTLS) with masked receipts in `reports/delivery-receipts.json` (`src/report/delivery.ts`, `src/report/smtp-client.ts`).

---

## 7. Repository Layout

```text
night-shift/
├── ARCHITECTURE.md              # This specification
├── TIRION_PROMPT.md             # Master autonomous prompt for Tirion
├── LICENSE                      # MIT License
├── README.md                    # Setup, demo, SonarQube badge, 6h run instructions
├── sonar-project.properties     # SonarQube / SonarCloud configuration
├── package.json                 # TypeScript ESM workspace
├── tsconfig.json
├── nightshift.config.json       # Front-loaded authority, budgets, lanes, schedules
├── src/
│   ├── cli.ts                   # CLI: `nightshift run | resume | status | report | dashboard | simulate-crash`
│   ├── config.ts                # Typed config loader & validator
│   ├── hooks/
│   │   └── guardrails.ts        # Pre-exec explaining guardrail hooks + kill switch
│   ├── sandbox/
│   │   ├── worktree.ts          # Isolated git worktree manager (create/diff/pr/cleanup)
│   │   └── tirion-worker.ts     # Omega `SubagentSupervisor` + `LocalSandbox` wrapper for Tirion CLI
│   ├── sonar/
│   │   └── client.ts            # SonarQube REST API + local scanner + quality gate evaluator
│   ├── workflows/
│   │   ├── orchestrator.ts      # Omega `defineWorkflow` + `AgentWorkflowRunner` + disk checkpoints
│   │   ├── lanes/
│   │   │   ├── sonar-remediation.ts
│   │   │   ├── flaky-coverage.ts
│   │   │   ├── dep-cve-upgrade.ts
│   │   │   └── issue-to-pr.ts
│   │   └── team.ts              # Omega `defineTeam` (Scout -> Solver -> Verifier)
│   ├── logging/
│   │   └── shift-logger.ts      # Structured JSONL + human log to `runs/night-shift.log`
│   ├── report/
│   │   └── morning-briefing.ts  # Generates HTML + Markdown + JSON Morning Briefing Report
│   └── dashboard/
│       ├── server.ts            # Lightweight Node HTTP + SSE server for Columbia-style dashboard
│       └── public/
│           ├── index.html
│           ├── styles.css
│           └── app.js
├── demo-target/                 # Built-in realistic target repo with intentional smells, flaky test, CVE, issues
├── tests/                       # Comprehensive Vitest unit + crash-recovery + guardrail hook tests
└── runs/                        # Extended shift run logs (e.g. `runs/night-shift.log`)
```

---

## 8. Verification & Hackathon Submission Checklist

- [ ] Built inside **Tirion** (`tirion` CLI / Desktop) during Dec 17–23, 2026
- [ ] Runs natively on **Future AGI Omega** (`@future-agi/omega-core` + `omega` CLI)
- [ ] Connected to **SonarQube Cloud** with passing Quality Gate (`sonar-project.properties` + GitHub Action)
- [ ] Verified **crash-recovery test** (`SIGKILL` mid-shift → resumes from checkpoint without duplicating completed PRs)
- [ ] Verified **guardrail hooks test** (destructive commands blocked + explanation logged)
- [ ] Verified **Columbia-style dashboard** + **Morning Briefing Report** in browser
- [ ] Extended **6-hour shift log** captured in `runs/night-shift.log`
- [ ] Public GitHub repo (`monickverma/night-shift`) with MIT License, README, zero committed secrets
