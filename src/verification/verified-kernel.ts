export type KernelGuardrailRule =
  | 'RULE_ALLOW'
  | 'RULE_KILL_SWITCH_ACTIVE'
  | 'RULE_NO_DESTRUCTIVE_FS'
  | 'RULE_NO_MAIN_PUSH'
  | 'RULE_NO_SECRET_ACCESS'
  | 'RULE_NO_DB_DESTROY'
  | 'RULE_WORKTREE_CONFINEMENT';

export type GuardrailRuleId =
  | 'KILL_SWITCH_ACTIVE'
  | 'NO_DESTRUCTIVE_FS'
  | 'NO_MAIN_PUSH'
  | 'NO_SECRET_ACCESS'
  | 'NO_DB_DESTROY'
  | 'WORKTREE_CONFINEMENT';

export interface KernelGuardrailInput {
  readonly killSwitch: boolean;
  readonly isDestructiveFs: boolean;
  readonly inWorktree: boolean;
  readonly isGitPush: boolean;
  readonly isForcePush: boolean;
  readonly isMainPush: boolean;
  readonly isNightshiftBranch: boolean;
  readonly isSecretAccess: boolean;
  readonly isDbDestroy: boolean;
  readonly escapesWorktree: boolean;
}

export interface KernelGuardrailDecision {
  readonly allowed: boolean;
  readonly rule: KernelGuardrailRule;
}

export interface SharedGitObject {
  readonly heldByLaneA: boolean;
  readonly heldByLaneB: boolean;
  readonly otherRefs: number;
}

export interface CleanupWorktreeDecision {
  readonly object: SharedGitObject;
  readonly refCount: number;
  readonly freed: boolean;
}

export interface CrashRecoveryPlan {
  readonly preCrashRuns: number;
  readonly resumeRuns: number;
  readonly totalRuns: number;
}

export type KernelQualityGate = 'QG_OK' | 'QG_WARN' | 'QG_ERROR';

export interface AdmissionGateInput {
  readonly testsPassed: boolean;
  readonly qualityGate: KernelQualityGate;
  readonly openDraftPrOnly: boolean;
  readonly autoMerge: boolean;
  readonly guardrailAllowed: boolean;
}

export interface ShiftBudgetState {
  readonly spend: number;
  readonly maxBudget: number;
  readonly iter: number;
  readonly maxIters: number;
}

export interface BudgetStepDecision {
  readonly executed: boolean;
  readonly next: ShiftBudgetState;
  readonly remainingBefore: number;
  readonly remainingAfter: number;
}

export type KernelReviewVerdict = 'REVIEW_APPROVED' | 'REVIEW_CHANGES_REQUESTED';

export interface ReviewGateInput {
  readonly builderId: number;
  readonly reviewerId: number;
  readonly verdict: KernelReviewVerdict;
  readonly reviewRound: number;
  readonly maxReviewRounds: number;
  readonly testsPassed: boolean;
  readonly qualityGate: KernelQualityGate;
}

export interface AuthorityDispatchInput {
  readonly contractLocked: boolean;
  readonly spend: number;
  readonly taskCost: number;
  readonly authorityBudget: number;
  readonly reversibleOnly: boolean;
  readonly requiresHumanDecision: boolean;
  readonly upfrontDecisionProvided: boolean;
}

export interface AuthorityDispatchDecision {
  readonly executedAutonomously: boolean;
  readonly routedToMorningQueue: boolean;
}

export interface SonarTriageGateInput {
  readonly hasTruePositive: boolean;
  readonly hasNonTpReview: boolean;
  readonly autoSuppressRequested: boolean;
  readonly remainingKnown: number;
  readonly newWarnings: number;
  readonly qualityGate: KernelQualityGate;
}

export interface SonarTriageGateDecision {
  readonly canRemediate: boolean;
  readonly canAdmitClean: boolean;
  readonly mustSurfaceManualReview: boolean;
  readonly autoSuppressed: boolean;
}

export const CORE_ANTT_THEOREMS: readonly string[] = [
  'nightshift.theorems.theorem1_kill_switch_dominance',
  'nightshift.theorems.theorem2_branch_authority_no_main_or_force_push',
  'nightshift.theorems.theorem3_shared_worktree_crash_safety',
  'nightshift.theorems.theorem4_crash_recovery_exact_once',
  'nightshift.theorems.theorem5_admission_gate_soundness',
  'nightshift.theorems.theorem6_budget_and_iteration_termination',
  'nightshift.theorems.theorem7_independent_review_soundness',
  'nightshift.theorems.theorem8_authority_contract_soundness',
  'nightshift.theorems.theorem9_sonar_triage_honesty',
];

export const EXPECTED_ANTT_THEOREMS = CORE_ANTT_THEOREMS.length;

export function toKernelQualityGate(status: 'OK' | 'WARN' | 'ERROR'): KernelQualityGate {
  if (status === 'OK') return 'QG_OK';
  if (status === 'WARN') return 'QG_WARN';
  return 'QG_ERROR';
}

const RULE_TO_RUNTIME_ID: Readonly<Record<KernelGuardrailRule, GuardrailRuleId | undefined>> = {
  RULE_ALLOW: undefined,
  RULE_KILL_SWITCH_ACTIVE: 'KILL_SWITCH_ACTIVE',
  RULE_NO_DESTRUCTIVE_FS: 'NO_DESTRUCTIVE_FS',
  RULE_NO_MAIN_PUSH: 'NO_MAIN_PUSH',
  RULE_NO_SECRET_ACCESS: 'NO_SECRET_ACCESS',
  RULE_NO_DB_DESTROY: 'NO_DB_DESTROY',
  RULE_WORKTREE_CONFINEMENT: 'WORKTREE_CONFINEMENT',
};

export function toGuardrailRuleId(rule: KernelGuardrailRule): GuardrailRuleId | undefined {
  return RULE_TO_RUNTIME_ID[rule];
}

function natSub(a: number, b: number): number {
  return a > b ? a - b : 0;
}

function assertNonNegativeInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Verified kernel invariant error: ${name} must be a non-negative integer, got ${value}.`);
  }
}

/**
 * Canonical verified kernel for Theorems 1 & 2 (mirrors `nightshift.theorems.evaluateGuardrail`
 * in `verification/rattle/theorems.antt` and `evaluate_guardrail` in `nightshift_kernel.rtl`).
 */
export function evaluateGuardrailKernel(inp: KernelGuardrailInput): KernelGuardrailDecision {
  if (inp.killSwitch) {
    return { allowed: false, rule: 'RULE_KILL_SWITCH_ACTIVE' };
  }
  if (inp.isDestructiveFs && !inp.inWorktree) {
    return { allowed: false, rule: 'RULE_NO_DESTRUCTIVE_FS' };
  }
  if (inp.isGitPush && (inp.isForcePush || inp.isMainPush || !inp.isNightshiftBranch)) {
    return { allowed: false, rule: 'RULE_NO_MAIN_PUSH' };
  }
  if (inp.isSecretAccess) {
    return { allowed: false, rule: 'RULE_NO_SECRET_ACCESS' };
  }
  if (inp.isDbDestroy) {
    return { allowed: false, rule: 'RULE_NO_DB_DESTROY' };
  }
  if (inp.escapesWorktree || !inp.inWorktree) {
    return { allowed: false, rule: 'RULE_WORKTREE_CONFINEMENT' };
  }
  return { allowed: true, rule: 'RULE_ALLOW' };
}

/**
 * Canonical verified kernel for Theorem 3 (mirrors `nightshift.theorems.cleanupLaneA`,
 * `refCount`, and `isFreed` in `verification/rattle/theorems.antt`).
 */
export function cleanupWorktreeKernel(obj: SharedGitObject): CleanupWorktreeDecision {
  assertNonNegativeInt(obj.otherRefs, 'otherRefs');
  const cleaned: SharedGitObject = {
    heldByLaneA: false,
    heldByLaneB: obj.heldByLaneB,
    otherRefs: obj.otherRefs,
  };
  const refCount = (cleaned.heldByLaneB ? 1 : 0) + cleaned.otherRefs;
  return {
    object: cleaned,
    refCount,
    freed: refCount === 0,
  };
}

/**
 * Canonical verified kernel for Theorem 4 (mirrors `nightshift.theorems.preCrashRuns`,
 * `resumeRuns`, and `totalRuns` in `verification/rattle/theorems.antt`).
 */
export function crashRecoveryKernel(
  totalLanes: number,
  checkpointK: number,
  laneIdx: number,
): CrashRecoveryPlan {
  assertNonNegativeInt(totalLanes, 'totalLanes');
  assertNonNegativeInt(checkpointK, 'checkpointK');
  assertNonNegativeInt(laneIdx, 'laneIdx');

  const completedInCheckpoint = laneIdx < checkpointK;
  const preCrashRuns = completedInCheckpoint ? 1 : 0;
  const resumeRuns = completedInCheckpoint ? 0 : laneIdx < totalLanes ? 1 : 0;
  return {
    preCrashRuns,
    resumeRuns,
    totalRuns: preCrashRuns + resumeRuns,
  };
}

/**
 * Canonical verified kernel for Theorem 4 Parallel Out-of-Order Extension
 * (mirrors `nightshift.theorems.preCrashRunsPar`, `resumeRunsPar`, `totalRunsPar`
 * in `verification/rattle/theorems.antt` and `parallel_crash_recovery_lane_runs`
 * in `nightshift_kernel.rtl`).
 */
export function crashRecoveryParallelKernel(
  totalLanes: number,
  laneIdx: number,
  completedOnDisk: boolean,
): CrashRecoveryPlan {
  assertNonNegativeInt(totalLanes, 'totalLanes');
  assertNonNegativeInt(laneIdx, 'laneIdx');

  const preCrashRuns = completedOnDisk ? 1 : 0;
  const resumeRuns = completedOnDisk ? 0 : laneIdx < totalLanes ? 1 : 0;
  return {
    preCrashRuns,
    resumeRuns,
    totalRuns: preCrashRuns + resumeRuns,
  };
}

/**
 * Canonical verified kernel for Theorem 5 (mirrors `nightshift.theorems.admittedDraftPr`
 * in `verification/rattle/theorems.antt` and `admit_draft_pr` in `nightshift_kernel.rtl`).
 */
export function admissionGateKernel(inp: AdmissionGateInput): boolean {
  const qualityGateOk = inp.qualityGate === 'QG_OK';
  return (
    inp.testsPassed &&
    qualityGateOk &&
    inp.openDraftPrOnly &&
    !inp.autoMerge &&
    inp.guardrailAllowed
  );
}

/**
 * Canonical verified kernel for Theorem 6 (mirrors `nightshift.theorems.canStep`,
 * `stepShift`, and `remainingSteps` in `verification/rattle/theorems.antt`).
 */
export function budgetStepKernel(state: ShiftBudgetState, cost: number): BudgetStepDecision {
  assertNonNegativeInt(state.spend, 'state.spend');
  assertNonNegativeInt(state.maxBudget, 'state.maxBudget');
  assertNonNegativeInt(state.iter, 'state.iter');
  assertNonNegativeInt(state.maxIters, 'state.maxIters');
  assertNonNegativeInt(cost, 'cost');

  const remainingBefore = natSub(state.maxIters, state.iter);
  const canStep = state.spend + cost <= state.maxBudget && state.iter < state.maxIters;
  if (!canStep) {
    return {
      executed: false,
      next: state,
      remainingBefore,
      remainingAfter: remainingBefore,
    };
  }
  const next: ShiftBudgetState = {
    spend: state.spend + cost,
    maxBudget: state.maxBudget,
    iter: state.iter + 1,
    maxIters: state.maxIters,
  };
  return {
    executed: true,
    next,
    remainingBefore,
    remainingAfter: natSub(next.maxIters, next.iter),
  };
}

/**
 * Canonical verified kernel for Theorem 7 (mirrors `nightshift.theorems.admittedAfterIndependentReview`
 * in `verification/rattle/theorems.antt` and `admit_after_independent_review` in `nightshift_kernel.rtl`).
 */
export function reviewGateKernel(inp: ReviewGateInput): boolean {
  assertNonNegativeInt(inp.builderId, 'inp.builderId');
  assertNonNegativeInt(inp.reviewerId, 'inp.reviewerId');
  assertNonNegativeInt(inp.reviewRound, 'inp.reviewRound');
  assertNonNegativeInt(inp.maxReviewRounds, 'inp.maxReviewRounds');

  return (
    inp.builderId !== inp.reviewerId &&
    inp.verdict === 'REVIEW_APPROVED' &&
    inp.reviewRound > 0 &&
    inp.reviewRound <= inp.maxReviewRounds &&
    inp.testsPassed &&
    inp.qualityGate === 'QG_OK'
  );
}

/**
 * Canonical verified kernel for Theorem 8 (mirrors `nightshift.theorems.evaluateAuthorityDispatch`
 * in `verification/rattle/theorems.antt` and `evaluate_authority_dispatch` in `nightshift_kernel.rtl`).
 */
export function authorityDispatchKernel(inp: AuthorityDispatchInput): AuthorityDispatchDecision {
  assertNonNegativeInt(inp.spend, 'inp.spend');
  assertNonNegativeInt(inp.taskCost, 'inp.taskCost');
  assertNonNegativeInt(inp.authorityBudget, 'inp.authorityBudget');

  const routedToMorningQueue = inp.requiresHumanDecision && !inp.upfrontDecisionProvided;
  const withinBudget = inp.spend + inp.taskCost <= inp.authorityBudget;
  const executedAutonomously =
    inp.contractLocked && withinBudget && inp.reversibleOnly && !routedToMorningQueue;
  return {
    executedAutonomously,
    routedToMorningQueue,
  };
}

/**
 * Canonical verified kernel for Theorem 9 (mirrors `nightshift.theorems.evaluateSonarTriageGate`
 * in `verification/rattle/theorems.antt` and `evaluate_sonar_triage_gate` in `nightshift_kernel.rtl`).
 */
export function sonarTriageGateKernel(inp: SonarTriageGateInput): SonarTriageGateDecision {
  assertNonNegativeInt(inp.remainingKnown, 'inp.remainingKnown');
  assertNonNegativeInt(inp.newWarnings, 'inp.newWarnings');

  const qualityGateOk = inp.qualityGate === 'QG_OK';
  const canRemediate = inp.hasTruePositive && !inp.autoSuppressRequested;
  const canAdmitClean =
    inp.remainingKnown === 0 &&
    inp.newWarnings === 0 &&
    qualityGateOk &&
    !inp.hasNonTpReview &&
    !inp.autoSuppressRequested;
  const mustSurfaceManualReview = inp.hasNonTpReview || inp.autoSuppressRequested;

  return {
    canRemediate,
    canAdmitClean,
    mustSurfaceManualReview,
    autoSuppressed: false,
  };
}
