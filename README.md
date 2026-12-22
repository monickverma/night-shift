# NIGHT SHIFT — Autonomous 4-Lane Overnight Engineering Fleet

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=monickverma_night-shift&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=monickverma_night-shift)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=monickverma_night-shift&metric=coverage)](https://sonarcloud.io/summary/new_code?id=monickverma_night-shift)
[![License: MIT](https://img.shields.io/badge/License-MIT-ac9aff.svg)](./LICENSE)

> **WeMakeDevs × Sonar × Future AGI "Night Shift" Hackathon**
> Built inside **Sonar Tirion**, orchestrated natively on **Future AGI Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` v1.9.0)**, and gated by **SonarQube Cloud**.

Night Shift turns a repository's overnight maintenance backlog into verified, human-reviewable **draft pull requests** while you sleep — with explaining pre-execution guardrail hooks, isolated git worktrees, `SIGKILL`-safe Omega disk checkpoints, a live Columbia-style Fleet Dashboard, and a brutally honest Morning Briefing Report with 30-second spoken standup audio.

---

## Architecture

```text
NIGHT SHIFT ORCHESTRATOR (@future-agi/omega-core AgentWorkflowRunner + sync checkpoints)
  ├── Lane 1: sonar-remediation  -> SonarQube bugs, vulnerabilities & security hotspots
  ├── Lane 2: flaky-coverage     -> Multi-run flaky test repair & coverage booster
  ├── Lane 3: dep-cve-upgrade    -> Single-package CVE upgrades (escalates breaking majors)
  └── Lane 4: issue-to-pr        -> GitHub issues -> TDD failing repro test -> verified draft PR
        │
        ▼
  SubagentSupervisor + CommandSubagentRunner + LocalSandbox (secrets stripped)
    ├── Pre-exec Explaining Guardrail Hooks (6 hard rules + global KILL_SWITCH)
    ├── Isolated git worktrees (.nightshift/worktrees/<lane>-<taskId>)
    └── Delegated `tirion --prompt` code worker -> Tests + SonarQube Quality Gate
        │
        ▼
  Morning Outputs:
    1. Live Fleet Dashboard (`npm run dashboard` -> http://127.0.0.1:4310)
    2. Morning Briefing Report (`reports/morning-briefing.html`, `.md`, `.json`)
    3. Slack / Discord / Email Delivery (`npm run deliver` -> Block Kit, Embeds, HTML+Markdown email)
    4. Structured Shift Audit Log (`runs/night-shift.log`)
```

---

## Quickstart (Judge-Reproducible in 60 Seconds)

### 1. Install & Verify

```bash
git clone https://github.com/monickverma/night-shift.git
cd night-shift
npm install
npm run typecheck
npm run build
npm run test:coverage
```

*(On Windows PowerShell with restricted script policies, use `npm.cmd` instead of `npm`.)*

### 2. Run the Full 4-Lane Demo

Runs all 4 lanes against `demo-target/` inside Omega's `AgentWorkflowRunner` + `SubagentSupervisor` + `LocalSandbox`, triggers explaining guardrail hooks, escalates breaking/ambiguous tasks honestly, writes `runs/night-shift.log`, and generates `reports/morning-briefing.{html,md,json}`:

```bash
npm run demo
```

### 3. Run the Pull-the-Plug (`SIGKILL`) Crash-Recovery Test

Spawns a real child Node process, injects a forced termination (`exit 137` / `SIGKILL`) immediately after Lane 2's Omega superstep checkpoint hits disk, then resumes from `.omega/checkpoints/` in a fresh process and asserts **0 repeated finished work** on Lanes 1 & 2:

```bash
npm run pull-the-plug
```

### 4. Open the Live Fleet Dashboard & Morning Briefing

```bash
npm run dashboard
# Fleet Control Plane : http://127.0.0.1:4310
# Morning Briefing    : http://127.0.0.1:4310/report
```

### 5. Deliver the Morning Report to Slack, Discord & Email

Zero extra runtime dependencies — supports **Slack Block Kit webhooks**, **Discord color-coded embeds**, and **Email** via **Resend HTTP API** or native zero-dependency **SMTP/STARTTLS**:

```bash
npm run deliver -- --status                       # Inspect channel readiness (masked targets)
npm run deliver -- --dry-run                      # Preview payloads & write delivery-receipts.json
npm run deliver -- --channels slack,discord,email # Send to selected channels
npm run demo -- --deliver                         # Run demo and deliver immediately after
```

Configure webhooks and email credentials in `.env` (see `.env.example`):

- **Slack:** `NIGHTSHIFT_SLACK_WEBHOOK_URL`
- **Discord:** `NIGHTSHIFT_DISCORD_WEBHOOK_URL`
- **Email:** `NIGHTSHIFT_EMAIL_TO` (+ `RESEND_API_KEY` or `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`)
- **Auto-send after shifts:** `NIGHTSHIFT_AUTO_DELIVER=true` (or `reporting.delivery.autoSendOnShiftComplete: true` in `nightshift.config.json`)

You can also trigger a **Dry Run Preview** or live **Send Now** directly from the **Morning Report Delivery** panel on the Live Fleet Dashboard (`GET /api/delivery`, `POST /api/deliver`).

---

## Extended 6+ Hour Unattended Run

To execute a genuine 6+ hour overnight shift writing timestamped entries and Omega checkpoints to `runs/night-shift.log`:

```bash
npx tsx src/cli.ts overnight --duration-hours 6.25 --interval-minutes 15
```

Pass `--live` when `SONAR_TOKEN`, `gh auth login`, and `tirion` provider sign-in are configured in `.env` (see `.env.example`).

---

## Safety Guarantees ("Authority, Not Babysitting")

- **Never touches or merges to `main`:** Every lane operates on `nightshift/<lane>/<taskId>` inside `.nightshift/worktrees/<lane>-<taskId>` and opens **draft PRs only**.
- **Pre-execution explaining guardrails (`src/hooks/guardrails.ts`):** Blocks `rm -rf`, `git push --force`, pushes to `main`/`master`, `.env`/SSH/AWS secret reads, `DROP TABLE`/`TRUNCATE`, worktree escapes, and halts immediately when `.nightshift/KILL_SWITCH` exists — feeding clear recovery instructions back to the agent.
- **Secret stripping (`LocalSandbox`):** Subagents inherit `inheritEnv: false` with only an explicit allowlist of non-secret variables.

---

## Formal Mathematical Verification (Rattle + AnTT + Exhaustive Model Checker + `do-not-sabotage`)

Night Shift pairs runtime safety guardrails with formal verification artifacts and adversarial auditing:

- **Exhaustive BFS Model Checker (`src/verification/model-checker.ts`):** Exhaustively explores **19,720 reachable protocol states** and **162,242 transitions** across all 4 lanes, concurrent worktree ref-counting, arbitrary `SIGKILL`/checkpoint resumes, kill-switch arming, and live `evaluateGuardrailHook` adversarial probes — proving **6/6 safety & liveness invariants with 0 counterexamples**.
- **Planted-Bug Mutation Proof:** Intentionally injects 4 concrete protocol bugs (`shared_resource_early_free`, `missing_checkpoint_dedup`, `kill_switch_bypass`, `unverified_pr_admission`) and verifies the model checker catches **4/4** with minimal counterexample traces.
- **Anthropic Rattle + AnTT Machine-Checked Proofs (`verification/rattle/`):** Constructive Cartesian Cubical Type Theory theorems (`theorems.antt`) and Rattle contract specifications (`nightshift_kernel.rtl`) with SHA-256 receipt verification (`proof-receipt.json`).
- **`do-not-sabotage` Adversarial Audit (`docs/DO_NOT_SABOTAGE_AUDIT.md`):** Deep end-to-end audit closing guardrail bypasses, worktree isolation races, budget/kill-switch enforcement gaps, and live-mode admission edge cases.

Run the complete formal verification suite locally in one command:

```powershell
npm.cmd run verify-proofs
```

*(On macOS/Linux, run `npm run verify-proofs`.)*

---

## AI Tools Used (Hackathon FAQ #10 Disclosure)

- **Primary Coding Agent:** **Sonar Tirion** (`tirion` CLI & Desktop) — used as the primary tool to build Night Shift and invoked headlessly (`tirion --prompt`) by Omega agents at runtime for all autonomous code edits.
- **Supporting AI Assistants:** **Antigravity (Gemini)** and **Claude** were used for architecture planning, adversarial verification auditing, and documentation review.

---

## License

MIT — see [LICENSE](./LICENSE).
