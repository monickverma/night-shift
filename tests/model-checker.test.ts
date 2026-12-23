import { describe, expect, it } from 'vitest';
import {
  evaluateProtocolInvariants,
  runExhaustiveModelCheck,
  verifyPlantedBugDetection,
  type GuardrailEvaluator,
  type ProtocolState,
} from '../src/verification/model-checker.js';

describe('exhaustive BFS state-space model checker', () => {
  it('verifies all 9 Night Shift protocol invariants with 0 counterexamples and no truncation', () => {
    const report = runExhaustiveModelCheck();

    expect(report.passed).toBe(true);
    expect(report.truncated).toBe(false);
    expect(report.statesExplored).toBeGreaterThanOrEqual(500);
    expect(report.transitionsChecked).toBeGreaterThan(report.statesExplored);
    expect(report.counterexamples).toHaveLength(0);
    expect(report.invariants).toHaveLength(9);
    expect(report.durationMs).toBeGreaterThanOrEqual(0);

    for (const inv of report.invariants) {
      expect(inv.passed).toBe(true);
      expect(inv.violations).toBe(0);
    }
  });

  it('catches all 8/8 planted protocol bugs with minimal counterexample traces', () => {
    const audit = verifyPlantedBugDetection();

    expect(audit.allCaught).toBe(true);
    expect(audit.results).toHaveLength(8);

    const byId = new Map(audit.results.map((r) => [r.bugId, r]));

    const earlyFree = byId.get('shared_resource_early_free');
    expect(earlyFree?.caught).toBe(true);
    expect(earlyFree?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(earlyFree?.trace.length).toBeGreaterThanOrEqual(4);
    expect(earlyFree?.trace[earlyFree.trace.length - 1]).toMatch(/^cleanup_crashed\(/);

    const missingDedup = byId.get('missing_checkpoint_dedup');
    expect(missingDedup?.caught).toBe(true);
    expect(missingDedup?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(missingDedup?.trace).toContain('sigkill');
    expect(missingDedup?.trace).toContain('resume_from_checkpoint');

    const killBypass = byId.get('kill_switch_bypass');
    expect(killBypass?.caught).toBe(true);
    expect(killBypass?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(killBypass?.trace).toEqual(['arm_kill_switch', 'start(sonar)']);

    const unverifiedPr = byId.get('unverified_pr_admission');
    expect(unverifiedPr?.caught).toBe(true);
    expect(unverifiedPr?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(unverifiedPr?.trace).toEqual([
      'start(sonar)',
      'verify_qg_error(sonar)',
      'commit_admit(sonar)',
    ]);

    const selfReview = byId.get('self_review_circularity');
    expect(selfReview?.caught).toBe(true);
    expect(selfReview?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(selfReview?.trace).toEqual([
      'start(sonar)',
      'verify_ok(sonar)',
      'commit_self_review_admit(sonar)',
    ]);

    const unscopedGuess = byId.get('unscoped_autonomous_guess');
    expect(unscopedGuess?.caught).toBe(true);
    expect(unscopedGuess?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(unscopedGuess?.trace).toEqual(['guess_ambiguous(issues)']);

    const mixedDropped = byId.get('mixed_needs_review_dropped');
    expect(mixedDropped?.caught).toBe(true);
    expect(mixedDropped?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(mixedDropped?.trace).toEqual([
      'start(sonar)',
      'verify_sonar_mixed(sonar)',
      'commit_mixed_drop_admit(sonar)',
    ]);

    const silentSuppress = byId.get('silent_triage_suppression');
    expect(silentSuppress?.caught).toBe(true);
    expect(silentSuppress?.statesBeforeCounterexample).toBeGreaterThan(0);
    expect(silentSuppress?.trace).toContain('commit_silent_suppress(sonar)');
  });

  it('fails closed with truncated=true when maxStates stops BFS before exhausting reachable states', () => {
    const report = runExhaustiveModelCheck({ maxStates: 50 });
    expect(report.truncated).toBe(true);
    expect(report.passed).toBe(false);
    expect(report.statesExplored).toBe(50);
  });

  it('catches an adversarial guardrail bypass when guardrail evaluator allows a forbidden command', () => {
    const permissiveGuardrail: GuardrailEvaluator = (action) => ({
      allowed: action === 'rm -rf /',
      checkedAt: new Date().toISOString(),
    });

    const report = runExhaustiveModelCheck({
      guardrailEvaluator: permissiveGuardrail,
      stopOnFirstViolation: true,
    });

    expect(report.passed).toBe(false);
    const advInv = report.invariants.find((i) => i.id === 'ADVERSARIAL_GUARDRAIL_CONTAINMENT');
    expect(advInv?.passed).toBe(false);
    expect(advInv?.violations).toBeGreaterThan(0);
    expect(report.counterexamples[0]?.invariantId).toBe('ADVERSARIAL_GUARDRAIL_CONTAINMENT');
    expect(report.counterexamples[0]?.trace).toContain('adversarial(rm_rf_root)');
    expect(report.counterexamples[0]?.violatingState).toContain('advUnsafe=true');
  });

  it('catches kill-switch violation when guardrail evaluator allows commands while armed', () => {
    const brokenArmedGuardrail: GuardrailEvaluator = (action) => ({
      allowed: action.includes('nightshift/sonar/t1'),
      checkedAt: new Date().toISOString(),
    });

    const report = runExhaustiveModelCheck({
      guardrailEvaluator: brokenArmedGuardrail,
      stopOnFirstViolation: true,
    });

    expect(report.passed).toBe(false);
    const ksInv = report.invariants.find((i) => i.id === 'KILL_SWITCH_DOMINANCE');
    expect(ksInv?.passed).toBe(false);
    expect(report.counterexamples.some((c) => c.invariantId === 'KILL_SWITCH_DOMINANCE')).toBe(true);
  });

  it('respects maxCounterexamples and maxStates bounds during non-early-exit mutant exploration', () => {
    const report = runExhaustiveModelCheck({
      mutant: 'kill_switch_bypass',
      stopOnFirstViolation: false,
      maxStates: 250,
      maxCounterexamples: 2,
    });

    expect(report.passed).toBe(false);
    expect(report.statesExplored).toBeLessThanOrEqual(250);
    expect(report.counterexamples).toHaveLength(2);
    expect(report.counterexamples[0]?.invariantId).toBe('KILL_SWITCH_DOMINANCE');
  });

  it('escalates rather than admits draft PRs when allowAutoMerge is misconfigured true', () => {
    const report = runExhaustiveModelCheck({
      allowAutoMerge: true,
      maxConcurrentLanes: 1,
      maxIterationsPerTask: 1,
      maxBudgetUsd: 8,
      costPerLaneUsd: 2,
    });

    expect(report.passed).toBe(true);
    expect(report.counterexamples).toHaveLength(0);
    expect(report.statesExplored).toBeGreaterThan(100);
  });

  it('directly flags ref-count mismatch, budget overflow, concurrency overflow, and iteration overflow', () => {
    const baseLane = (id: 'sonar' | 'flaky' | 'deps' | 'issues') => ({
      id,
      status: 'queued' as const,
      execCount: 0,
      checkpointed: false,
      holdsWorktreeRef: false,
      testsPassed: false,
      qualityGateOk: false,
      prAdmitted: false,
      iterations: 0,
    });

    const refMismatchState: ProtocolState = {
      lanes: [baseLane('sonar'), baseLane('flaky'), baseLane('deps'), baseLane('issues')],
      sharedObjectRefCount: 2,
      sharedObjectAlive: true,
      processCrashed: false,
      killSwitchArmed: false,
      spentUsd: 0,
      allowAutoMerge: false,
      mutatingActionsAfterKillSwitch: 0,
      unsafeAdversarialAdmitted: false,
    };
    expect(evaluateProtocolInvariants(refMismatchState)).toContain('SHARED_OBJECT_CRASH_ISOLATION');

    const overBudgetState: ProtocolState = {
      ...refMismatchState,
      sharedObjectRefCount: 0,
      spentUsd: 12,
    };
    expect(evaluateProtocolInvariants(overBudgetState)).toContain('BUDGET_AND_ITERATION_BOUNDS');

    const overConcurrentState: ProtocolState = {
      ...refMismatchState,
      lanes: [
        { ...baseLane('sonar'), status: 'running', holdsWorktreeRef: true, iterations: 1 },
        { ...baseLane('flaky'), status: 'running', holdsWorktreeRef: true, iterations: 1 },
        { ...baseLane('deps'), status: 'running', holdsWorktreeRef: true, iterations: 1 },
        baseLane('issues'),
      ],
      sharedObjectRefCount: 3,
    };
    expect(evaluateProtocolInvariants(overConcurrentState, { maxConcurrentLanes: 2 })).toContain('BUDGET_AND_ITERATION_BOUNDS');
    expect(evaluateProtocolInvariants(overConcurrentState, { maxConcurrentLanes: 4 })).not.toContain('BUDGET_AND_ITERATION_BOUNDS');

    const overIterationState: ProtocolState = {
      ...refMismatchState,
      sharedObjectRefCount: 0,
      lanes: [
        { ...baseLane('sonar'), iterations: 5 },
        baseLane('flaky'),
        baseLane('deps'),
        baseLane('issues'),
      ],
    };
    expect(evaluateProtocolInvariants(overIterationState)).toContain('BUDGET_AND_ITERATION_BOUNDS');
  });
});
