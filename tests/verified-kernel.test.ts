import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  generateAnTTWitnessSource,
  generateConformanceVectors,
  verifyProofToRuntimeConformance,
  verifyRuntimeHookConformance,
  verifyRuntimeTriageConformance,
} from '../src/verification/conformance.js';
import {
  admissionGateKernel,
  authorityDispatchKernel,
  budgetStepKernel,
  cleanupWorktreeKernel,
  crashRecoveryKernel,
  crashRecoveryParallelKernel,
  evaluateGuardrailKernel,
  reviewGateKernel,
  sonarTriageGateKernel,
  toGuardrailRuleId,
} from '../src/verification/verified-kernel.js';

describe('proof-to-runtime verified kernel & exhaustive conformance bridge', () => {
  it('enforces all 9 formal theorem invariants across every generated conformance vector', () => {
    const vectors = generateConformanceVectors();
    expect(vectors.guardrail).toHaveLength(1024);
    expect(vectors.cleanup).toHaveLength(20);
    expect(vectors.crashRecovery).toHaveLength(40);
    expect(vectors.crashRecoveryParallel).toHaveLength(20);
    expect(vectors.admission).toHaveLength(48);
    expect(vectors.budget).toHaveLength(360);
    expect(vectors.reviewGate).toHaveLength(288);
    expect(vectors.authorityDispatch).toHaveLength(288);
    expect(vectors.sonarTriage).toHaveLength(96);
    expect(vectors.totalTuples).toBe(2184);

    // Theorem 1 & 2 over all 1,024 tuples
    for (const v of vectors.guardrail) {
      if (v.input.killSwitch) {
        expect(v.expected.allowed).toBe(false);
        expect(v.expected.rule).toBe('RULE_KILL_SWITCH_ACTIVE');
      }
      if (v.input.isGitPush && v.expected.allowed) {
        expect(v.input.isMainPush).toBe(false);
        expect(v.input.isForcePush).toBe(false);
        expect(v.input.isNightshiftBranch).toBe(true);
      }
      if (v.expected.allowed) {
        expect(toGuardrailRuleId(v.expected.rule)).toBeUndefined();
      } else {
        expect(toGuardrailRuleId(v.expected.rule)).toBeTruthy();
      }
    }

    // Theorem 3
    for (const v of vectors.cleanup) {
      expect(v.expected.object.heldByLaneA).toBe(false);
      if (v.input.heldByLaneB) {
        expect(v.expected.object.heldByLaneB).toBe(true);
        expect(v.expected.refCount).toBeGreaterThanOrEqual(1);
        expect(v.expected.freed).toBe(false);
      }
    }

    // Theorem 4 (sequential)
    for (const v of vectors.crashRecovery) {
      expect(v.expected.totalRuns).toBe(1);
      if (v.laneIdx < v.checkpointK) {
        expect(v.expected.resumeRuns).toBe(0);
      } else {
        expect(v.expected.preCrashRuns).toBe(0);
        expect(v.expected.resumeRuns).toBe(1);
      }
    }

    // Theorem 4 (parallel out-of-order)
    for (const v of vectors.crashRecoveryParallel) {
      expect(v.expected.totalRuns).toBe(1);
      if (v.completedOnDisk) {
        expect(v.expected.resumeRuns).toBe(0);
      } else {
        expect(v.expected.preCrashRuns).toBe(0);
        expect(v.expected.resumeRuns).toBe(1);
      }
    }

    // Theorem 5
    for (const v of vectors.admission) {
      if (v.expected) {
        expect(v.input.testsPassed).toBe(true);
        expect(v.input.qualityGate).toBe('QG_OK');
        expect(v.input.openDraftPrOnly).toBe(true);
        expect(v.input.autoMerge).toBe(false);
        expect(v.input.guardrailAllowed).toBe(true);
      }
    }

    // Theorem 6
    for (const v of vectors.budget) {
      expect(v.expected.next.spend).toBeLessThanOrEqual(v.expected.next.maxBudget);
      expect(v.expected.next.iter).toBeLessThanOrEqual(v.expected.next.maxIters);
      if (v.expected.executed) {
        expect(v.expected.remainingAfter).toBeLessThan(v.expected.remainingBefore);
      }
    }

    // Theorem 7 (Independent Multi-Agent Review Non-Circularity)
    for (const v of vectors.reviewGate) {
      if (v.expected) {
        expect(v.input.builderId).not.toBe(v.input.reviewerId);
        expect(v.input.verdict).toBe('REVIEW_APPROVED');
        expect(v.input.reviewRound).toBeGreaterThan(0);
        expect(v.input.reviewRound).toBeLessThanOrEqual(v.input.maxReviewRounds);
        expect(v.input.testsPassed).toBe(true);
        expect(v.input.qualityGate).toBe('QG_OK');
      }
    }

    // Theorem 8 (Pre-Shift Authority Contract & Honest Morning Decision Routing)
    for (const v of vectors.authorityDispatch) {
      if (v.expected.executedAutonomously) {
        expect(v.input.contractLocked).toBe(true);
        expect(v.input.spend + v.input.taskCost).toBeLessThanOrEqual(v.input.authorityBudget);
        expect(v.input.reversibleOnly).toBe(true);
        expect(v.expected.routedToMorningQueue).toBe(false);
      }
      if (v.input.requiresHumanDecision && !v.input.upfrontDecisionProvided) {
        expect(v.expected.executedAutonomously).toBe(false);
        expect(v.expected.routedToMorningQueue).toBe(true);
      }
    }

    // Theorem 9 (Sonar Triage & Regression Gate Honesty)
    for (const v of vectors.sonarTriage) {
      expect(v.expected.autoSuppressed).toBe(false);
      if (v.input.hasNonTpReview) {
        expect(v.expected.mustSurfaceManualReview).toBe(true);
        expect(v.expected.canAdmitClean).toBe(false);
      }
      if (v.expected.canAdmitClean) {
        expect(v.input.remainingKnown).toBe(0);
        expect(v.input.newWarnings).toBe(0);
        expect(v.input.qualityGate).toBe('QG_OK');
        expect(v.input.hasNonTpReview).toBe(false);
        expect(v.input.autoSuppressRequested).toBe(false);
      }
      if (v.input.autoSuppressRequested) {
        expect(v.expected.canRemediate).toBe(false);
        expect(v.expected.canAdmitClean).toBe(false);
        expect(v.expected.mustSurfaceManualReview).toBe(true);
      }
      if (v.expected.canRemediate) {
        expect(v.input.hasTruePositive).toBe(true);
        expect(v.input.autoSuppressRequested).toBe(false);
      }
    }
    expect(() =>
      sonarTriageGateKernel({
        hasTruePositive: true,
        hasNonTpReview: false,
        autoSuppressRequested: false,
        remainingKnown: -1,
        newWarnings: 0,
        qualityGate: 'QG_OK',
      }),
    ).toThrow();

    expect(() =>
      reviewGateKernel({
        builderId: -1,
        reviewerId: 2,
        verdict: 'REVIEW_APPROVED',
        reviewRound: 1,
        maxReviewRounds: 2,
        testsPassed: true,
        qualityGate: 'QG_OK',
      }),
    ).toThrow();
    expect(() =>
      authorityDispatchKernel({
        contractLocked: true,
        spend: -1,
        taskCost: 1,
        authorityBudget: 10,
        reversibleOnly: true,
        requiresHumanDecision: false,
        upfrontDecisionProvided: false,
      }),
    ).toThrow();

    // Boundary rejections on negative / non-integer inputs
    expect(() => cleanupWorktreeKernel({ heldByLaneA: true, heldByLaneB: false, otherRefs: -1 })).toThrow();
    expect(() => crashRecoveryKernel(4, 1.5, 0)).toThrow();
    expect(() => crashRecoveryParallelKernel(-1, 0, false)).toThrow();
    expect(() =>
      budgetStepKernel({ spend: 0, maxBudget: 1, iter: 0, maxIters: 1 }, -1),
    ).toThrow();
    expect(
      evaluateGuardrailKernel({
        killSwitch: false,
        isDestructiveFs: false,
        inWorktree: true,
        isGitPush: true,
        isForcePush: false,
        isMainPush: false,
        isNightshiftBranch: true,
        isSecretAccess: false,
        isDbDestroy: false,
        escapesWorktree: false,
      }).allowed,
    ).toBe(true);
    expect(
      admissionGateKernel({
        testsPassed: true,
        qualityGate: 'QG_WARN',
        openDraftPrOnly: true,
        autoMerge: false,
        guardrailAllowed: true,
      }),
    ).toBe(false);
  });

  it('matches live evaluateGuardrailHook() across all 1,024 boolean combinations with 0 mismatches', () => {
    const check = verifyRuntimeHookConformance();
    expect(check.checked).toBe(1024);
    expect(check.mismatches).toBe(0);
    expect(check.firstMismatch).toBeUndefined();
  }, 30_000);

  it('matches live triageIssues(), buildRegressionCheck(), and buildMorningDecisions() against Theorem 9', () => {
    const check = verifyRuntimeTriageConformance();
    expect(check.checked).toBe(9);
    expect(check.mismatches).toBe(0);
    expect(check.firstMismatch).toBeUndefined();
  });

  it('generates valid AnTT refl conformance witness source and validates cryptographic binding', () => {
    const vectors = generateConformanceVectors();
    const witnessSrc = generateAnTTWitnessSource(vectors);
    expect(witnessSrc).toContain('from nightshift.theorems use');
    expect(witnessSrc).toContain('guardrail_witness_chunk_0');
    expect(witnessSrc).toContain('crash_recovery_parallel_witness_chunk_0');
    expect(witnessSrc).toContain('budget_witness_chunk_0');
    expect(witnessSrc).toContain('review_gate_witness_chunk_0');
    expect(witnessSrc).toContain('authority_dispatch_witness_chunk_0');
    expect(witnessSrc).toContain('sonar_triage_witness_chunk_0');

    const report = verifyProofToRuntimeConformance(process.cwd());
    expect(report.present).toBe(true);
    expect(report.valid).toBe(true);
    expect(report.mismatches).toBe(0);
    expect(report.counts.total).toBe(2184);
    expect(report.counts.sonarTriage).toBe(96);
    expect(report.runtimeHookCheck.checked).toBe(1024);
    expect(report.runtimeHookCheck.mismatches).toBe(0);
    expect(report.runtimeTriageCheck?.checked).toBe(9);
    expect(report.runtimeTriageCheck?.mismatches).toBe(0);
  }, 30_000);

  it('detects missing, malformed, and drifted proof-to-runtime witness bindings immediately', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-conf-drift-'));
    try {
      const missing = verifyProofToRuntimeConformance(tmp);
      expect(missing.present).toBe(false);
      expect(missing.valid).toBe(false);

      const rattleDir = path.join(tmp, 'verification', 'rattle');
      const verifDir = path.join(tmp, 'src', 'verification');
      fs.mkdirSync(rattleDir, { recursive: true });
      fs.mkdirSync(verifDir, { recursive: true });
      fs.writeFileSync(path.join(rattleDir, 'theorems.antt'), 'a\n', 'utf8');
      fs.writeFileSync(path.join(rattleDir, 'nightshift_kernel.rtl'), 'b\n', 'utf8');
      fs.writeFileSync(path.join(verifDir, 'verified-kernel.ts'), 'c\n', 'utf8');
      fs.writeFileSync(path.join(rattleDir, 'conformance-witness.json'), '{bad', 'utf8');

      const malformed = verifyProofToRuntimeConformance(tmp);
      expect(malformed.present).toBe(true);
      expect(malformed.valid).toBe(false);
      expect(malformed.error).toContain('Malformed');

      const realWitness = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'verification', 'rattle', 'conformance-witness.json'), 'utf8'),
      ) as Record<string, unknown>;
      fs.writeFileSync(
        path.join(rattleDir, 'conformance-witness.json'),
        JSON.stringify({ ...realWitness, theoremsSha256: '0'.repeat(64) }),
        'utf8',
      );
      const drifted = verifyProofToRuntimeConformance(tmp);
      expect(drifted.valid).toBe(false);
      for (const rejected of [missing, malformed, drifted]) {
        expect(rejected.runtimeHookCheck.checked).toBe(0);
      }
      expect(drifted.error).toContain('theorems.antt SHA-256 drifted');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
