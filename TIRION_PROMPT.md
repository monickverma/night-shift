# Master Autonomous Prompt for Tirion (Aiden Johnston Day 90 Style)

Copy/paste this prompt directly into **Tirion** (CLI or Desktop) inside `C:\Users\KIIT\night-shift` — or pipe it via Tirion CLI:

---

```text
Okay. This is a Night Shift Hackathon project ("NIGHT SHIFT — Autonomous 4-Lane Overnight Engineering Fleet") that we are building for the WeMakeDevs × Sonar × Future AGI hackathon.

Read `ARCHITECTURE.md` in this repository completely first — it contains every architectural decision, file layout, safety rule, and exact `@future-agi/omega-core` (v1.9.0) API surface we already locked in.

Let's make all decisions upfront and then let you build autonomously end-to-end:

1. **Stack & Runtime (Official Night Shift Scorecard Requirements)**
   - Node.js 22+ TypeScript ESM project (`"type": "module"`), Vitest for tests, zero heavy frontend frameworks (clean vanilla HTML/CSS/JS + SSE for the Columbia/T3-Code-inspired live dashboard so it loads instantaneously and passes SonarQube with zero bloat).
   - Install and use the REAL **`@future-agi/omega-core`**, **`@future-agi/omega-sdk`**, and **`@future-agi/omega-memory`** packages from npm (**NEVER** install anything from the `@omega` scope):
     - `defineWorkflow`, `AgentWorkflowRunner`, `inputStep`, `toolStep`, `agentStep`, `outputStep` for disk-checkpointed crash-safe overnight execution (survives `SIGKILL` / closed terminal and resumes from `.omega/checkpoints/` with ZERO repeated finished work — judges will run the pull-the-plug test themselves!).
     - `agent`, `createOmega`, `defineTeam`, `tool` for the Scout -> Solver -> Verifier multi-agent team.
     - `CommandSubagentRunner`, `SubagentSupervisor`, `FileSubagentSessionStore`, `LocalSandbox`, `createShellSubagentProfile` (Recipe 52) to wrap and supervise **`tirion --prompt`** workers inside isolated git worktrees with stripped secrets — hitting the **"Best" 20-point tie-breaker tier** where Omega delegates every code change to Tirion and nothing completes until SonarQube passes it.
   - Support BOTH:
     - **Live mode** (driving real `tirion --prompt` CLI, real `gh` draft PRs, real SonarQube Cloud API & scanner, real 6+ hour unattended run writing timestamped lines to `runs/night-shift.log`)
     - **Judge-reproducible demo & pull-the-plug mode** (`npm run demo` and `npm run pull-the-plug`) against the included `demo-target/` repo so any judge cloning the repo can reproduce the 4-lane run, guardrail hook blocks, SIGKILL crash-recovery, dashboard, and Morning Briefing Report on the first try.

2. **All 4 Overnight Lanes**
   Implement all 4 lanes cleanly under `src/workflows/lanes/`:
   - `sonar-remediation.ts`: Fetches/scans SonarQube issues (bugs, vulnerabilities, security hotspots, high complexity), isolates each batch in a git worktree, invokes Tirion worker, verifies tests + Sonar gate, opens draft PR.
   - `flaky-coverage.ts`: Detects flaky tests (multi-run stress check) and low-coverage files, fixes nondeterminism / adds unit tests, verifies 5/5 green runs + coverage delta.
   - `dep-cve-upgrade.ts`: Audits vulnerabilities/outdated deps, upgrades 1 package per isolated branch, runs build/tests/Sonar, classifies unresolvable breaking changes as `NEEDS_HUMAN`.
   - `issue-to-pr.ts`: Pulls labeled GitHub issues (`night-shift`), enforces TDD-first (writes failing repro test before patching), verifies full suite + Sonar gate, opens draft PR.

3. **Aiden Day 90 Safety & Autonomy Pillars**
   - `src/hooks/guardrails.ts`: Pre-execution explaining guardrail hooks that block destructive commands (`rm -rf`, `git push --force`, pushing to `main`, reading `.env`/secrets, `DROP TABLE`, escaping task worktree, or running when `.nightshift/KILL_SWITCH` exists) and return a clear explanation + safe alternative back to the agent.
   - `src/sandbox/worktree.ts`: Creates/manages isolated git worktrees under `.nightshift/worktrees/<lane>-<taskId>` on `nightshift/<lane>/<taskId>` branches. Never touches or pushes to `main`.
   - `src/logging/shift-logger.ts`: Writes both structured JSONL and clean readable logs to `runs/night-shift.log` (required for the hackathon's 6-hour run proof).

4. **Two Signature UIs (Must Look Exceptional)**
   - **Columbia / T3-Code-style Live Fleet Dashboard** (`src/dashboard/`): Dark theme (`#08080a` bg, `#121216` surface, `#26262d` hairline borders, `#ac9aff` violet accent, crisp monospace telemetry), live SSE updates, 4-lane matrix, Brain+Hands loop inspector, Hook Interceptions feed, global Kill Switch toggle, SonarQube Quality Gate badge, and checkpoint status.
   - **Morning Briefing Report** (`src/report/morning-briefing.ts`): Generates `reports/morning-briefing.html`, `reports/morning-briefing.md`, and `reports/morning-briefing.json` — designed to win the **"Best Morning Report" (AirPods 5)** prize ("clear, useful, honest about what went wrong, and fun to read"):
     - Executive 10-second KPI bar + **"Play 30-Second Morning Standup Audio"** button (browser Web Speech API voice note summarizing the night shift).
     - Before/after SonarQube metrics delta + per-lane verified PR cards with expandable diffs.
     - **"Brutally Honest Section: What Failed / Refused to Touch"** (admitting every skipped/failed task and why it was left for a human — judges explicitly favor honest reports over "all wins").
     - **"Almost Went Wrong (Saved by Guardrail Hooks)"** showing blocked destructive commands and how the agent self-corrected.
     - **"Crash & Recovery Audit"** timeline proving checkpoint durability across the shift.

5. **Built-In Demo Target & Verification Suite**
   - Create `demo-target/` (a small realistic TypeScript service with 2 intentional Sonar code smells/security hotspots, 1 flaky test, 1 low-coverage module, and 2 mock GitHub issues) so anyone can run `npm run demo` and watch the entire 4-lane fleet execute, trigger a guardrail hook, survive a simulated crash/resume, launch the dashboard, and generate the Morning Briefing Report.
   - Create `sonar-project.properties` and `.github/workflows/sonar.yml` so our own repo passes SonarQube Quality Gate cleanly (zero code smells, high test coverage, clean modular code with low cognitive complexity, zero hardcoded secrets).
   - Write comprehensive Vitest unit + integration tests in `tests/` covering: guardrail hooks, worktree isolation, Omega checkpoint crash-recovery, all 4 lanes, Morning Briefing generator, and dashboard API.

6. **Autonomy & Quality Standard**
   - Run `npm test`, `npm run typecheck`, and `npm run build` after implementing and fix every single error or warning until everything is 100% green.
   - Keep functions small and clean so SonarQube cognitive complexity stays well below threshold and test coverage is >= 80%.
   - Do not commit any secrets or `.env` files.

We have made all of the decisions at the start. Once you confirm you understand the plan, run autonomously with as many subagents/steps as you need until the codebase, tests, dashboard, and Morning Briefing Report are built and verified.

Any questions, permissions, or clarifications needed before you start?
```
