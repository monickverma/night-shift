# Night Shift Formal Mathematical Proofs (Anthropic Rattle + AnTT)

This directory contains **machine-checked constructive formal proofs** of Night Shift's core safety, concurrency, crash-recovery, admission, and termination invariants using Anthropic's open-source **AnTT** (Cartesian cubical type theory proof assistant) and **Rattle** contract specification language (`https://github.com/anthropics/rattle`).

## Files

| File | Purpose |
|---|---|
| `theorems.antt` | Self-contained, axiom-free AnTT formalization and machine-checked proofs of all 9 Night Shift safety theorems (107 admitted declarations, 0 rejected, 0 holes, 0 axioms, 0 native extensions). |
| `Lib.antt` & `antt-project.json` | Minimal AnTT library manifest (`nightshift`) so `antt check` works out of the box with zero external library mount dependencies. |
| `nightshift_kernel.rtl` | Authentic Rattle kernel contract specification (`#[total]`, `requires { ... }`, `ensures { ... }`) modeling the Night Shift guardrail, worktree cleanup, crash-recovery, admission gate, budget step, review and authority rules. |
| `proof-receipt.json` | Machine-verifiable proof receipt recording the exact `anthropics/rattle` commit SHA, compiled `antt` binary version/build ID, exact check command, exit code `0`, SHA-256 of `theorems.antt`, all 9 proved theorem names, and raw `antt` stdout. |
| `conformance-witness.json` | Records 2,184 equations across the nine modeled rules (incl. `sonarTriage=96`), live runtime checks (`1,024/1,024` hooks, `9/9` triage), and the exact hashes of the checked sources. |

## Machine-Checked Theorems (`theorems.antt`)

All 9 theorems are proved constructively in pure Cartesian cubical type theory (`trust.clean = true`, `axioms = []`, `holes = 0`, `native_extensions = []`):

1. **`nightshift.theorems.theorem1_kill_switch_dominance`** (`src/hooks/guardrails.ts`):
   `inp.killSwitch ≡ true → (evaluateGuardrail inp).allowed ≡ false × (evaluateGuardrail inp).rule ≡ RULE_KILL_SWITCH_ACTIVE`
2. **`nightshift.theorems.theorem2_branch_authority_no_main_or_force_push`** (`src/hooks/guardrails.ts`):
   `inp.isGitPush ≡ true → (evaluateGuardrail inp).allowed ≡ true → (inp.isMainPush ≡ false) × (inp.isForcePush ≡ false) × (inp.isNightshiftBranch ≡ true)`
3. **`nightshift.theorems.theorem3_shared_worktree_crash_safety`** + **`theorem3_shared_object_store_crash_safety`** (`src/sandbox/worktree.ts`):
   When two concurrent lanes share repository objects, crashing and cleaning up Lane A preserves Lane B's reference, keeps `0 < refCount`, and guarantees `isFreed ≡ false` (proved per-object and inductively across an arbitrary repository object store list).
4. **`nightshift.theorems.theorem4_crash_recovery_exact_once`** (`src/workflows/orchestrator.ts`):
   For any workflow of `totalLanes` lanes and any crash checkpoint `k ≤ totalLanes`, resuming from disk executes every lane `i < totalLanes` **exactly once** (`totalRuns ≡ 1`), with `0` repeated finished work (`i < k → resumeRuns ≡ 0`) and `0` skipped uncompleted work (`k ≤ i → preCrashRuns ≡ 0 × resumeRuns ≡ 1`).
5. **`nightshift.theorems.theorem5_admission_gate_soundness`** (`src/config.ts`, `src/workflows/lanes/*.ts`):
   `admittedDraftPr a ≡ true → (a.testsPassed ≡ true) × (a.qualityGate ≡ QG_OK) × (a.autoMerge ≡ false) × (a.openDraftPrOnly ≡ true) × (a.guardrailAllowed ≡ true)`
6. **`nightshift.theorems.theorem6_budget_and_iteration_termination`** (`src/config.ts`, `src/workflows/orchestrator.ts`):
   Every guarded step preserves `spend ≤ maxBudget` and `iter ≤ maxIters`, and every executed step strictly decreases the bounded termination measure (`remainingSteps (stepShift s cost) < remainingSteps s`).
7. **`nightshift.theorems.theorem7_independent_review_soundness`** (`src/workflows/review-loop.ts`) requires distinct builder and reviewer identities, an approval within the round limit, passing tests and a green gate for admission.
8. **`nightshift.theorems.theorem8_authority_contract_soundness`** (`src/workflows/authority-contract.ts`) requires a locked, reversible contract and sufficient budget for autonomous execution. A missing required decision routes the task to the morning queue.
9. **`nightshift.theorems.theorem9_sonar_triage_honesty`** (`src/sonar/triage.ts`, `src/workflows/lanes/sonar-remediation.ts`, `src/report/morning-decisions.ts`) proves that any `FALSE_POSITIVE` or `NEEDS_REVIEW` finding must surface for manual review (`mustSurfaceManualReview ≡ true`, `autoSuppressed ≡ false`, `canAdmitClean ≡ false`), even in mixed batches where confirmed true positives are repaired.

The conformance witness covers a finite input grid. The full set includes all 1,024 Boolean guardrail combinations. The arithmetic domains are bounded for conformance testing.

## Reproducing the Machine-Checked Proof

> **Note for Windows users:** `anthropics/rattle` contains `antt/crates/antt-refiner/src/con.rs`, which cannot be checked out on Windows NTFS because `con.*` is a reserved Win32 device name. Build and run `antt` inside **WSL2 (Ubuntu / x86-64 Linux)** as shown below.

```bash
# 1. Clone Anthropic's rattle repository (Linux / WSL2 Ubuntu)
git clone --depth 1 https://github.com/anthropics/rattle.git ~/.cache/rattle-antt

# 2. Install C compiler and rustup (if not already installed)
sudo apt-get update && sudo apt-get install -y build-essential pkg-config
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain none
source "$HOME/.cargo/env"

# 3. Build the real AnTT proof assistant binary in release mode
#    (rustup automatically installs the toolchain pinned in antt/rust-toolchain.toml)
cd ~/.cache/rattle-antt/antt
cargo build --release -p antt

# 4. Machine-check Night Shift's 9 formal proofs with caching disabled
~/.cache/rattle-antt/antt/target/release/antt check --no-cache /path/to/night-shift/verification/rattle/theorems.antt

# Optional: inspect the full zero-axiom JSON verdict report
~/.cache/rattle-antt/antt/target/release/antt report --no-cache /path/to/night-shift/verification/rattle/theorems.antt
```

Expected output (exit code `0`):

```text
.../verification/rattle/theorems.antt: 107 declaration(s) admitted, 0 rejected, 0 with holes
```
