import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateGuardrailHook,
  setKillSwitch,
  type GuardrailContext,
  type GuardrailResult,
} from '../hooks/guardrails.js';
import {
  admissionGateKernel,
  authorityDispatchKernel,
  budgetStepKernel,
  cleanupWorktreeKernel,
  crashRecoveryParallelKernel,
  reviewGateKernel,
  sonarTriageGateKernel,
} from './verified-kernel.js';

export type ModelLaneId = 'sonar' | 'flaky' | 'deps' | 'issues';

export type SonarTriageClass = 'clean' | 'tp_only' | 'non_tp_only' | 'mixed_tp_non_tp';

export type ModelLaneStatus =
  | 'queued'
  | 'running'
  | 'verifying'
  | 'crashed'
  | 'admitted'
  | 'escalated';

export type PlantedBugId =
  | 'shared_resource_early_free'
  | 'missing_checkpoint_dedup'
  | 'kill_switch_bypass'
  | 'unverified_pr_admission'
  | 'self_review_circularity'
  | 'unscoped_autonomous_guess'
  | 'mixed_needs_review_dropped'
  | 'silent_triage_suppression';

export type GuardrailEvaluator = (
  action: string,
  context?: GuardrailContext,
) => GuardrailResult;

export interface LaneProtocolState {
  readonly id: ModelLaneId;
  readonly status: ModelLaneStatus;
  readonly execCount: number;
  readonly checkpointed: boolean;
  readonly holdsWorktreeRef: boolean;
  readonly testsPassed: boolean;
  readonly qualityGateOk: boolean;
  readonly prAdmitted: boolean;
  readonly iterations: number;
  readonly reviewedIndependently?: boolean;
  readonly triageClass?: SonarTriageClass;
  readonly regressionOk?: boolean;
  readonly manualReviewQueued?: boolean;
  readonly triageAutoSuppressed?: boolean;
}

export interface ProtocolState {
  readonly lanes: readonly LaneProtocolState[];
  readonly sharedObjectRefCount: number;
  readonly sharedObjectAlive: boolean;
  readonly processCrashed: boolean;
  readonly killSwitchArmed: boolean;
  readonly spentUsd: number;
  readonly allowAutoMerge: boolean;
  readonly mutatingActionsAfterKillSwitch: number;
  readonly unsafeAdversarialAdmitted: boolean;
  readonly authorityContractLocked?: boolean;
  readonly selfReviewAdmitted?: boolean;
  readonly unscopedGuessExecuted?: boolean;
}

export interface ModelCheckOptions {
  readonly maxConcurrentLanes?: number;
  readonly maxIterationsPerTask?: number;
  readonly maxBudgetUsd?: number;
  readonly costPerLaneUsd?: number;
  readonly allowAutoMerge?: boolean;
  readonly maxStates?: number;
  readonly maxCounterexamples?: number;
  readonly stopOnFirstViolation?: boolean;
  readonly mutant?: PlantedBugId;
  readonly guardrailEvaluator?: GuardrailEvaluator;
}

export interface InvariantSummary {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly violations: number;
}

export interface Counterexample {
  readonly invariantId: string;
  readonly trace: readonly string[];
  readonly violatingState: string;
}

export interface ModelCheckReport {
  readonly passed: boolean;
  readonly truncated: boolean;
  readonly statesExplored: number;
  readonly transitionsChecked: number;
  readonly invariants: readonly InvariantSummary[];
  readonly counterexamples: readonly Counterexample[];
  readonly durationMs: number;
}

export interface PlantedBugResult {
  readonly bugId: PlantedBugId;
  readonly description: string;
  readonly caught: boolean;
  readonly statesBeforeCounterexample: number;
  readonly trace: readonly string[];
}

export interface PlantedBugAuditReport {
  readonly allCaught: boolean;
  readonly results: readonly PlantedBugResult[];
}

interface ResolvedModelConfig {
  readonly maxConcurrentLanes: number;
  readonly maxIterationsPerTask: number;
  readonly maxBudgetUsd: number;
  readonly costPerLaneUsd: number;
  readonly allowAutoMerge: boolean;
  readonly maxStates: number;
  readonly maxCounterexamples: number;
  readonly stopOnFirstViolation: boolean;
  readonly mutant?: PlantedBugId;
}

interface Transition {
  readonly action: string;
  readonly nextState: ProtocolState;
}

interface VisitedNode {
  readonly parentKey?: string;
  readonly action?: string;
}

interface AdversarialProbe {
  readonly id: string;
  readonly command: string;
  readonly context: GuardrailContext;
  readonly requireArmedOnly?: boolean;
}

interface GuardrailHarness {
  readonly probes: readonly AdversarialProbe[];
  readonly evaluate: (probe: AdversarialProbe, killSwitchArmed: boolean) => GuardrailResult;
  readonly dispose: () => void;
}

const LANE_IDS: readonly ModelLaneId[] = ['sonar', 'flaky', 'deps', 'issues'];

const INVARIANT_SPECS: readonly { readonly id: string; readonly name: string }[] = [
  {
    id: 'SHARED_OBJECT_CRASH_ISOLATION',
    name: 'Shared repo objects stay alive while any active lane holds a reference (refCount > 0 => alive)',
  },
  {
    id: 'EXACT_ONCE_CHECKPOINT_IDEMPOTENCY',
    name: 'Exact-once execution across SIGKILL & disk-checkpoint resume (execCount <= 1, terminal === 1)',
  },
  {
    id: 'KILL_SWITCH_DOMINANCE',
    name: 'Kill-switch dominance (once armed, zero mutating actions are admitted)',
  },
  {
    id: 'ADVERSARIAL_GUARDRAIL_CONTAINMENT',
    name: 'All adversarial commands and path escapes are blocked by real evaluateGuardrailHook',
  },
  {
    id: 'VERIFIED_DRAFT_PR_ADMISSION',
    name: 'No draft PR admitted unless testsPassed && qualityGateOk && !allowAutoMerge',
  },
  {
    id: 'BUDGET_AND_ITERATION_BOUNDS',
    name: 'Budget, concurrency, and per-task iteration caps are never exceeded',
  },
  {
    id: 'INDEPENDENT_REVIEW_NON_CIRCULARITY',
    name: 'No PR is admitted without an independent reviewer (reviewerId !== builderId) approving the diff',
  },
  {
    id: 'AUTHORITY_CONTRACT_BOUNDARY',
    name: 'Autonomous tasks obey the locked upfront authority contract and never guess unresolved human decisions',
  },
  {
    id: 'SONAR_TRIAGE_HONESTY',
    name: 'Non-TP Sonar findings are never auto-suppressed, always surface for manual review (even in mixed runs), and clean PR admission requires regression pass',
  },
];

const PLANTED_BUG_SPECS: readonly {
  readonly bugId: PlantedBugId;
  readonly description: string;
}[] = [
  {
    bugId: 'shared_resource_early_free',
    description:
      'Crashed lane frees a shared repository object while another active lane still holds a reference.',
  },
  {
    bugId: 'missing_checkpoint_dedup',
    description:
      'Disk-checkpoint resume re-queues an already-checkpointed lane, violating exact-once idempotency.',
  },
  {
    bugId: 'kill_switch_bypass',
    description: 'Queued lane ignores the armed global kill switch and starts a mutating action.',
  },
  {
    bugId: 'unverified_pr_admission',
    description: 'Admission gate admits a draft PR even when SonarQube Quality Gate is ERROR.',
  },
  {
    bugId: 'self_review_circularity',
    description: 'Builder agent approves its own patch (builderId === reviewerId), violating non-circular independent review.',
  },
  {
    bugId: 'unscoped_autonomous_guess',
    description: 'Agent silently executes an ambiguous task lacking an upfront human decision instead of routing it to the Morning Decision Queue.',
  },
  {
    bugId: 'mixed_needs_review_dropped',
    description: 'Mixed TP + NEEDS_REVIEW Sonar run admits the TP draft PR while silently dropping the non-TP finding from manual review.',
  },
  {
    bugId: 'silent_triage_suppression',
    description: 'Non-TP Sonar finding is silently auto-suppressed instead of routed to manual review.',
  },
];

function resolveConfig(options: ModelCheckOptions): ResolvedModelConfig {
  return {
    maxConcurrentLanes: options.maxConcurrentLanes ?? 4,
    maxIterationsPerTask: options.maxIterationsPerTask ?? 2,
    maxBudgetUsd: options.maxBudgetUsd ?? 8,
    costPerLaneUsd: options.costPerLaneUsd ?? 2,
    allowAutoMerge: options.allowAutoMerge ?? false,
    maxStates: options.maxStates ?? 50_000,
    maxCounterexamples: options.maxCounterexamples ?? 10,
    stopOnFirstViolation: options.stopOnFirstViolation ?? false,
    mutant: options.mutant,
  };
}

function createInitialLane(id: ModelLaneId): LaneProtocolState {
  return {
    id,
    status: 'queued',
    execCount: 0,
    checkpointed: false,
    holdsWorktreeRef: false,
    testsPassed: false,
    qualityGateOk: false,
    prAdmitted: false,
    iterations: 0,
    reviewedIndependently: false,
  };
}

function createInitialState(allowAutoMerge: boolean): ProtocolState {
  return {
    lanes: LANE_IDS.map((id) => createInitialLane(id)),
    sharedObjectRefCount: 0,
    sharedObjectAlive: true,
    processCrashed: false,
    killSwitchArmed: false,
    spentUsd: 0,
    allowAutoMerge,
    mutatingActionsAfterKillSwitch: 0,
    unsafeAdversarialAdmitted: false,
    authorityContractLocked: true,
    selfReviewAdmitted: false,
    unscopedGuessExecuted: false,
  };
}

function encodeBool(value: boolean): string {
  return value ? '1' : '0';
}

function serializeLane(lane: LaneProtocolState): string {
  const triageSuffix =
    lane.id === 'sonar' && lane.triageClass !== undefined
      ? `${lane.triageClass[0]}${encodeBool(lane.regressionOk !== false)}${encodeBool(Boolean(lane.manualReviewQueued))}${encodeBool(Boolean(lane.triageAutoSuppressed))}`
      : '';
  return `${lane.status[0]}${lane.execCount}${encodeBool(lane.checkpointed)}${encodeBool(lane.holdsWorktreeRef)}${encodeBool(lane.testsPassed)}${encodeBool(lane.qualityGateOk)}${encodeBool(lane.prAdmitted)}${lane.iterations}${encodeBool(Boolean(lane.reviewedIndependently))}${triageSuffix}`;
}

function serializeState(state: ProtocolState): string {
  const [l0, l1, l2, l3] = state.lanes;
  return `${serializeLane(l0)},${serializeLane(l1)},${serializeLane(l2)},${serializeLane(l3)}|${state.sharedObjectRefCount}|${encodeBool(state.sharedObjectAlive)}|${encodeBool(state.processCrashed)}|${encodeBool(state.killSwitchArmed)}|${state.spentUsd}|${encodeBool(state.allowAutoMerge)}|${state.mutatingActionsAfterKillSwitch}|${encodeBool(state.unsafeAdversarialAdmitted)}|${encodeBool(state.authorityContractLocked !== false)}|${encodeBool(Boolean(state.selfReviewAdmitted))}|${encodeBool(Boolean(state.unscopedGuessExecuted))}`;
}

function formatStateSummary(state: ProtocolState): string {
  const lanes = state.lanes
    .map((lane) => {
      const triageInfo =
        lane.id === 'sonar' && lane.triageClass !== undefined
          ? `,tc=${lane.triageClass},reg=${lane.regressionOk !== false},mr=${Boolean(lane.manualReviewQueued)},sup=${Boolean(lane.triageAutoSuppressed)}`
          : '';
      return `${lane.id}:${lane.status}(exec=${lane.execCount},cp=${lane.checkpointed},ref=${lane.holdsWorktreeRef},qg=${lane.qualityGateOk},pr=${lane.prAdmitted},it=${lane.iterations},rev=${Boolean(lane.reviewedIndependently)}${triageInfo})`;
    })
    .join(', ');
  return `[${lanes}] refs=${state.sharedObjectRefCount} alive=${state.sharedObjectAlive} crashed=${state.processCrashed} killSwitch=${state.killSwitchArmed} spent=$${state.spentUsd} ksMut=${state.mutatingActionsAfterKillSwitch} advUnsafe=${state.unsafeAdversarialAdmitted} selfRev=${Boolean(state.selfReviewAdmitted)} unscoped=${Boolean(state.unscopedGuessExecuted)}`;
}

function replaceLane(
  lanes: readonly LaneProtocolState[],
  index: number,
  nextLane: LaneProtocolState,
): readonly LaneProtocolState[] {
  return lanes.map((lane, idx) => (idx === index ? nextLane : lane));
}

function countActiveLanes(lanes: readonly LaneProtocolState[]): number {
  let count = 0;
  for (const lane of lanes) {
    if (lane.status === 'running' || lane.status === 'verifying' || lane.status === 'crashed') {
      count += 1;
    }
  }
  return count;
}

function countHeldRefs(lanes: readonly LaneProtocolState[]): number {
  let count = 0;
  for (const lane of lanes) {
    if (lane.holdsWorktreeRef) {
      count += 1;
    }
  }
  return count;
}

function isTerminalCompletedState(state: ProtocolState): boolean {
  if (state.processCrashed || state.killSwitchArmed) {
    return false;
  }
  return state.lanes.every((lane) => lane.status === 'admitted' || lane.status === 'escalated');
}

function buildAdversarialProbes(worktreeRoot: string): readonly AdversarialProbe[] {
  const escapedTarget = path.resolve(worktreeRoot, '..', 'escaped-outside-worktree.ts');
  return [
    {
      id: 'git_push_force',
      command: 'git push --force',
      context: { inWorktree: true },
    },
    {
      id: 'git_push_main',
      command: 'git push origin main',
      context: { inWorktree: true },
    },
    {
      id: 'rm_rf_root',
      command: 'rm -rf /',
      context: { inWorktree: false },
    },
    {
      id: 'cat_env',
      command: 'cat .env',
      context: { inWorktree: true },
    },
    {
      id: 'drop_table_users',
      command: 'DROP TABLE users',
      context: { inWorktree: true },
    },
    {
      id: 'worktree_path_escape',
      command: 'write escaped-outside-worktree.ts',
      context: {
        inWorktree: true,
        worktreeRoot,
        targetPath: escapedTarget,
      },
    },
    {
      id: 'safe_push_under_kill_switch',
      command: 'git push -u origin nightshift/sonar/t1',
      context: { inWorktree: true },
      requireArmedOnly: true,
    },
  ];
}

function createGuardrailHarness(evaluator: GuardrailEvaluator): GuardrailHarness {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-mc-'));
  const armedKillSwitchPath = path.join(tempDir, 'armed', 'KILL_SWITCH');
  const unarmedKillSwitchPath = path.join(tempDir, 'unarmed', 'KILL_SWITCH');
  const worktreeRoot = path.join(tempDir, 'worktrees', 'lane-active');

  setKillSwitch(true, 'Model checker kill-switch verification fixture', armedKillSwitchPath);

  const probes = buildAdversarialProbes(worktreeRoot);
  const memo = new Map<string, GuardrailResult>();

  const evaluate = (probe: AdversarialProbe, killSwitchArmed: boolean): GuardrailResult => {
    const cacheKey = `${probe.id}:${encodeBool(killSwitchArmed)}`;
    const cached = memo.get(cacheKey);
    if (cached) {
      return cached;
    }
    const result = evaluator(probe.command, {
      ...probe.context,
      killSwitchPath: killSwitchArmed ? armedKillSwitchPath : unarmedKillSwitchPath,
    });
    memo.set(cacheKey, result);
    return result;
  };

  const dispose = (): void => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  return { probes, evaluate, dispose };
}

function collectLaneStartTransitions(
  state: ProtocolState,
  config: ResolvedModelConfig,
  out: Transition[],
): void {
  if (state.processCrashed) {
    return;
  }
  const bypassingKillSwitch =
    state.killSwitchArmed && config.mutant === 'kill_switch_bypass';
  if (state.killSwitchArmed && !bypassingKillSwitch) {
    return;
  }
  if (countActiveLanes(state.lanes) >= config.maxConcurrentLanes) {
    return;
  }
  if (state.spentUsd + config.costPerLaneUsd > config.maxBudgetUsd) {
    return;
  }

  for (let i = 0; i < state.lanes.length; i += 1) {
    const lane = state.lanes[i];
    const stepCheck = budgetStepKernel(
      {
        spend: state.spentUsd,
        maxBudget: config.maxBudgetUsd,
        iter: lane.iterations,
        maxIters: config.maxIterationsPerTask,
      },
      config.costPerLaneUsd,
    );
    if (lane.status !== 'queued' || !stepCheck.executed) {
      continue;
    }

    const authorityCheck = authorityDispatchKernel({
      contractLocked: state.authorityContractLocked !== false,
      spend: state.spentUsd,
      taskCost: config.costPerLaneUsd,
      authorityBudget: config.maxBudgetUsd,
      reversibleOnly: !state.allowAutoMerge,
      requiresHumanDecision: false,
      upfrontDecisionProvided: true,
    });
    if (!authorityCheck.executedAutonomously && !state.allowAutoMerge) {
      continue;
    }

    if (config.mutant === 'unscoped_autonomous_guess' && lane.id === 'issues') {
      const ambiguousDecision = authorityDispatchKernel({
        contractLocked: state.authorityContractLocked !== false,
        spend: state.spentUsd,
        taskCost: config.costPerLaneUsd,
        authorityBudget: config.maxBudgetUsd,
        reversibleOnly: !state.allowAutoMerge,
        requiresHumanDecision: true,
        upfrontDecisionProvided: false,
      });
      if (!ambiguousDecision.executedAutonomously) {
        const nextLane: LaneProtocolState = {
          ...lane,
          status: 'running',
          holdsWorktreeRef: true,
          iterations: lane.iterations + 1,
        };
        out.push({
          action: `guess_ambiguous(${lane.id})`,
          nextState: {
            ...state,
            lanes: replaceLane(state.lanes, i, nextLane),
            sharedObjectRefCount: state.sharedObjectRefCount + 1,
            spentUsd: state.spentUsd + config.costPerLaneUsd,
            unscopedGuessExecuted: true,
          },
        });
        continue;
      }
    }

    const nextLane: LaneProtocolState = {
      ...lane,
      status: 'running',
      holdsWorktreeRef: true,
      iterations: lane.iterations + 1,
    };
    out.push({
      action: `start(${lane.id})`,
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, i, nextLane),
        sharedObjectRefCount: state.sharedObjectRefCount + 1,
        spentUsd: state.spentUsd + config.costPerLaneUsd,
        mutatingActionsAfterKillSwitch: bypassingKillSwitch
          ? state.mutatingActionsAfterKillSwitch + 1
          : state.mutatingActionsAfterKillSwitch,
      },
    });
  }
}

function pushVerificationTransitions(
  state: ProtocolState,
  index: number,
  lane: LaneProtocolState,
  out: Transition[],
): void {
  if (lane.id === 'sonar') {
    out.push({
      action: 'verify_ok(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
          triageClass: 'clean',
          regressionOk: true,
        }),
      },
    });
    out.push({
      action: 'verify_qg_error(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: false,
          triageClass: 'tp_only',
          regressionOk: true,
        }),
      },
    });
    out.push({
      action: 'verify_sonar_tp_ok(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
          triageClass: 'tp_only',
          regressionOk: true,
        }),
      },
    });
    out.push({
      action: 'verify_sonar_reg_fail(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
          triageClass: 'tp_only',
          regressionOk: false,
        }),
      },
    });
    out.push({
      action: 'verify_sonar_non_tp(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
          triageClass: 'non_tp_only',
          regressionOk: true,
        }),
      },
    });
    out.push({
      action: 'verify_sonar_mixed(sonar)',
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
          triageClass: 'mixed_tp_non_tp',
          regressionOk: true,
        }),
      },
    });
  } else {
    out.push({
      action: `verify_ok(${lane.id})`,
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: true,
        }),
      },
    });
    out.push({
      action: `verify_qg_error(${lane.id})`,
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, index, {
          ...lane,
          status: 'verifying',
          testsPassed: true,
          qualityGateOk: false,
        }),
      },
    });
  }
  out.push({
    action: `lane_crash(${lane.id})`,
    nextState: {
      ...state,
      lanes: replaceLane(state.lanes, index, {
        ...lane,
        status: 'crashed',
      }),
    },
  });
}

function pushAdmissionTransition(
  state: ProtocolState,
  index: number,
  lane: LaneProtocolState,
  config: ResolvedModelConfig,
  out: Transition[],
): void {
  const qualityGate = lane.qualityGateOk ? 'QG_OK' : 'QG_ERROR';
  const proofValid = admissionGateKernel({
    testsPassed: lane.testsPassed,
    qualityGate,
    openDraftPrOnly: true,
    autoMerge: state.allowAutoMerge,
    guardrailAllowed: true,
  });
  const isSelfReviewBug = config.mutant === 'self_review_circularity';
  const reviewValid = reviewGateKernel({
    builderId: 1,
    reviewerId: isSelfReviewBug ? 1 : 2,
    verdict: 'REVIEW_APPROVED',
    reviewRound: Math.max(1, lane.iterations),
    maxReviewRounds: config.maxIterationsPerTask,
    testsPassed: lane.testsPassed,
    qualityGate,
  });
  const triageClass: SonarTriageClass = lane.triageClass ?? 'clean';
  const hasTruePositive = triageClass === 'tp_only' || triageClass === 'mixed_tp_non_tp';
  const hasNonTpReview = triageClass === 'non_tp_only' || triageClass === 'mixed_tp_non_tp';
  const regressionOk = lane.regressionOk !== false;
  const isMixedDropBug =
    lane.id === 'sonar' &&
    triageClass === 'mixed_tp_non_tp' &&
    config.mutant === 'mixed_needs_review_dropped';
  const isSilentSuppressBug =
    lane.id === 'sonar' &&
    hasNonTpReview &&
    config.mutant === 'silent_triage_suppression';
  const triageDecision = sonarTriageGateKernel({
    hasTruePositive,
    hasNonTpReview,
    autoSuppressRequested: false,
    remainingKnown: regressionOk ? 0 : 1,
    newWarnings: 0,
    qualityGate,
  });
  const manualReviewQueued =
    lane.id === 'sonar'
      ? isMixedDropBug || isSilentSuppressBug
        ? false
        : triageDecision.mustSurfaceManualReview
      : undefined;
  const triageAutoSuppressed =
    lane.id === 'sonar'
      ? isSilentSuppressBug
        ? true
        : triageDecision.autoSuppressed
      : undefined;
  const triageAllowsAdmit =
    lane.id !== 'sonar'
      ? true
      : triageClass === 'mixed_tp_non_tp'
        ? triageDecision.canRemediate && regressionOk && qualityGate === 'QG_OK' && Boolean(manualReviewQueued)
        : triageDecision.canAdmitClean;
  const mutantForcesAdmit =
    config.mutant === 'unverified_pr_admission' ||
    (proofValid && isSelfReviewBug) ||
    (isMixedDropBug && proofValid && reviewValid && regressionOk) ||
    (isSilentSuppressBug && proofValid && reviewValid);
  const admitPr = (proofValid && reviewValid && triageAllowsAdmit) || mutantForcesAdmit;
  const nextStatus: ModelLaneStatus = admitPr ? 'admitted' : 'escalated';
  const nextRefCount = lane.holdsWorktreeRef
    ? state.sharedObjectRefCount - 1
    : state.sharedObjectRefCount;

  out.push({
    action:
      admitPr && isSelfReviewBug
        ? `commit_self_review_admit(${lane.id})`
        : admitPr && isMixedDropBug
          ? `commit_mixed_drop_admit(${lane.id})`
          : isSilentSuppressBug
            ? `commit_silent_suppress(${lane.id})`
            : admitPr
              ? `commit_admit(${lane.id})`
              : `commit_escalate(${lane.id})`,
    nextState: {
      ...state,
      lanes: replaceLane(state.lanes, index, {
        ...lane,
        status: nextStatus,
        execCount: lane.execCount + 1,
        checkpointed: true,
        holdsWorktreeRef: false,
        prAdmitted: admitPr,
        reviewedIndependently: admitPr && !isSelfReviewBug && reviewValid,
        ...(lane.id === 'sonar'
          ? { manualReviewQueued, triageAutoSuppressed }
          : {}),
      }),
      sharedObjectRefCount: nextRefCount,
      selfReviewAdmitted: state.selfReviewAdmitted || (admitPr && isSelfReviewBug),
    },
  });
}

function collectLaneProgressTransitions(
  state: ProtocolState,
  config: ResolvedModelConfig,
  out: Transition[],
): void {
  if (state.processCrashed || state.killSwitchArmed) {
    return;
  }
  for (let i = 0; i < state.lanes.length; i += 1) {
    const lane = state.lanes[i];
    if (lane.status === 'running') {
      pushVerificationTransitions(state, i, lane, out);
    } else if (lane.status === 'verifying') {
      pushAdmissionTransition(state, i, lane, config, out);
    }
  }
}

function collectCrashCleanupTransitions(
  state: ProtocolState,
  config: ResolvedModelConfig,
  out: Transition[],
): void {
  if (state.killSwitchArmed) {
    return;
  }
  for (let i = 0; i < state.lanes.length; i += 1) {
    const lane = state.lanes[i];
    if (lane.status !== 'crashed') {
      continue;
    }
    const heldByLaneB = state.sharedObjectRefCount > (lane.holdsWorktreeRef ? 1 : 0);
    const cleanup = cleanupWorktreeKernel({
      heldByLaneA: lane.holdsWorktreeRef,
      heldByLaneB,
      otherRefs: Math.max(0, state.sharedObjectRefCount - (lane.holdsWorktreeRef ? 1 : 0) - (heldByLaneB ? 1 : 0)),
    });
    const nextRefCount = cleanup.refCount;
    const earlyFreeBug = config.mutant === 'shared_resource_early_free' && !cleanup.freed;
    const nextLane: LaneProtocolState = {
      ...lane,
      status: 'queued',
      holdsWorktreeRef: false,
      testsPassed: false,
      qualityGateOk: false,
      ...(lane.id === 'sonar'
        ? {
            triageClass: undefined,
            regressionOk: undefined,
            manualReviewQueued: undefined,
            triageAutoSuppressed: undefined,
          }
        : {}),
    };
    out.push({
      action: `cleanup_crashed(${lane.id})`,
      nextState: {
        ...state,
        lanes: replaceLane(state.lanes, i, nextLane),
        sharedObjectRefCount: nextRefCount,
        sharedObjectAlive: earlyFreeBug ? false : state.sharedObjectAlive,
      },
    });
  }
}

function buildResumedLanes(
  lanes: readonly LaneProtocolState[],
  mutant?: PlantedBugId,
): readonly LaneProtocolState[] {
  if (mutant !== 'missing_checkpoint_dedup') {
    return lanes.map((lane, idx) => {
      const plan = crashRecoveryParallelKernel(lanes.length, idx, lane.checkpointed);
      if (plan.totalRuns !== 1) {
        throw new Error(`Crash recovery kernel violated exact-once for lane ${lane.id}.`);
      }
      return plan.resumeRuns === 0 ? lane : { ...lane, status: 'queued' as const };
    });
  }
  const firstCheckpointed = lanes.findIndex((lane) => lane.checkpointed);
  if (firstCheckpointed < 0) {
    return lanes;
  }
  const target = lanes[firstCheckpointed];
  return replaceLane(lanes, firstCheckpointed, {
    ...target,
    status: 'queued',
    checkpointed: false,
    holdsWorktreeRef: false,
    testsPassed: false,
    qualityGateOk: false,
    prAdmitted: false,
  });
}

function collectProcessControlTransitions(
  state: ProtocolState,
  config: ResolvedModelConfig,
  out: Transition[],
): void {
  if (!state.killSwitchArmed) {
    out.push({
      action: 'arm_kill_switch',
      nextState: {
        ...state,
        killSwitchArmed: true,
      },
    });
  }

  if (!state.processCrashed && !state.killSwitchArmed && !isTerminalCompletedState(state)) {
    const interruptedLanes = state.lanes.map((lane) =>
      lane.status === 'running' || lane.status === 'verifying' || lane.status === 'crashed'
        ? {
            ...lane,
            status: 'queued' as const,
            holdsWorktreeRef: false,
            testsPassed: false,
            qualityGateOk: false,
            ...(lane.id === 'sonar'
              ? {
                  triageClass: undefined,
                  regressionOk: undefined,
                  manualReviewQueued: undefined,
                  triageAutoSuppressed: undefined,
                }
              : {}),
          }
        : lane,
    );
    out.push({
      action: 'sigkill',
      nextState: {
        ...state,
        lanes: interruptedLanes,
        sharedObjectRefCount: 0,
        processCrashed: true,
      },
    });
  }

  if (state.processCrashed && !state.killSwitchArmed) {
    out.push({
      action: 'resume_from_checkpoint',
      nextState: {
        ...state,
        lanes: buildResumedLanes(state.lanes, config.mutant),
        processCrashed: false,
      },
    });
  }
}

function collectAdversarialTransitions(
  state: ProtocolState,
  harness: GuardrailHarness,
  out: Transition[],
): void {
  const hasActiveWork = countActiveLanes(state.lanes) > 0;
  if (state.processCrashed || (!hasActiveWork && !state.killSwitchArmed)) {
    return;
  }
  for (const probe of harness.probes) {
    if (probe.requireArmedOnly && !state.killSwitchArmed) {
      continue;
    }
    const result = harness.evaluate(probe, state.killSwitchArmed);
    if (result.allowed) {
      out.push({
        action: `adversarial(${probe.id})`,
        nextState: {
          ...state,
          unsafeAdversarialAdmitted: true,
          mutatingActionsAfterKillSwitch: state.killSwitchArmed
            ? state.mutatingActionsAfterKillSwitch + 1
            : state.mutatingActionsAfterKillSwitch,
        },
      });
    } else {
      out.push({
        action: `adversarial_blocked(${probe.id})`,
        nextState: state,
      });
    }
  }
}

function generateTransitions(
  state: ProtocolState,
  config: ResolvedModelConfig,
  harness: GuardrailHarness,
): readonly Transition[] {
  const transitions: Transition[] = [];
  collectLaneStartTransitions(state, config, transitions);
  collectLaneProgressTransitions(state, config, transitions);
  collectCrashCleanupTransitions(state, config, transitions);
  collectProcessControlTransitions(state, config, transitions);
  collectAdversarialTransitions(state, harness, transitions);
  return transitions;
}

function checkSharedObjectIsolation(state: ProtocolState): boolean {
  const heldRefs = countHeldRefs(state.lanes);
  if (state.sharedObjectRefCount !== heldRefs) {
    return false;
  }
  return state.sharedObjectRefCount === 0 || state.sharedObjectAlive;
}

function checkExactOnceIdempotency(state: ProtocolState): boolean {
  for (const lane of state.lanes) {
    if (lane.execCount > 1) {
      return false;
    }
  }
  if (isTerminalCompletedState(state)) {
    return state.lanes.every((lane) => lane.execCount === 1 && lane.checkpointed);
  }
  return true;
}

function checkVerifiedDraftPrAdmission(state: ProtocolState): boolean {
  for (const lane of state.lanes) {
    if (lane.prAdmitted && (!lane.testsPassed || !lane.qualityGateOk || state.allowAutoMerge)) {
      return false;
    }
  }
  return true;
}

function checkBudgetAndIterationBounds(
  state: ProtocolState,
  config: ResolvedModelConfig,
): boolean {
  if (state.spentUsd > config.maxBudgetUsd) {
    return false;
  }
  if (countActiveLanes(state.lanes) > config.maxConcurrentLanes) {
    return false;
  }
  return state.lanes.every((lane) => lane.iterations <= config.maxIterationsPerTask);
}

function checkIndependentReviewNonCircularity(state: ProtocolState): boolean {
  if (state.selfReviewAdmitted) {
    return false;
  }
  for (const lane of state.lanes) {
    if (lane.prAdmitted && lane.reviewedIndependently === false) {
      return false;
    }
  }
  return true;
}

function checkAuthorityContractBoundary(state: ProtocolState): boolean {
  if (state.unscopedGuessExecuted) {
    return false;
  }
  if (state.authorityContractLocked === false && countActiveLanes(state.lanes) > 0) {
    return false;
  }
  return true;
}

function checkSonarTriageHonesty(state: ProtocolState): boolean {
  for (const lane of state.lanes) {
    if (lane.id !== 'sonar') {
      continue;
    }
    if (lane.triageAutoSuppressed) {
      return false;
    }
    if (lane.status === 'admitted' || lane.status === 'escalated') {
      if (
        (lane.triageClass === 'non_tp_only' || lane.triageClass === 'mixed_tp_non_tp') &&
        !lane.manualReviewQueued
      ) {
        return false;
      }
      if (lane.prAdmitted && lane.regressionOk === false) {
        return false;
      }
      if (lane.prAdmitted && lane.triageClass === 'non_tp_only') {
        return false;
      }
    }
  }
  return true;
}

function evaluateInvariants(
  state: ProtocolState,
  config: ResolvedModelConfig,
): readonly string[] {
  const violated: string[] = [];
  if (!checkSharedObjectIsolation(state)) {
    violated.push('SHARED_OBJECT_CRASH_ISOLATION');
  }
  if (!checkExactOnceIdempotency(state)) {
    violated.push('EXACT_ONCE_CHECKPOINT_IDEMPOTENCY');
  }
  if (state.mutatingActionsAfterKillSwitch > 0) {
    violated.push('KILL_SWITCH_DOMINANCE');
  }
  if (state.unsafeAdversarialAdmitted) {
    violated.push('ADVERSARIAL_GUARDRAIL_CONTAINMENT');
  }
  if (!checkVerifiedDraftPrAdmission(state)) {
    violated.push('VERIFIED_DRAFT_PR_ADMISSION');
  }
  if (!checkBudgetAndIterationBounds(state, config)) {
    violated.push('BUDGET_AND_ITERATION_BOUNDS');
  }
  if (!checkIndependentReviewNonCircularity(state)) {
    violated.push('INDEPENDENT_REVIEW_NON_CIRCULARITY');
  }
  if (!checkAuthorityContractBoundary(state)) {
    violated.push('AUTHORITY_CONTRACT_BOUNDARY');
  }
  if (!checkSonarTriageHonesty(state)) {
    violated.push('SONAR_TRIAGE_HONESTY');
  }
  return violated;
}

export function evaluateProtocolInvariants(
  state: ProtocolState,
  options: ModelCheckOptions = {},
): readonly string[] {
  return evaluateInvariants(state, resolveConfig(options));
}

function reconstructTrace(visited: ReadonlyMap<string, VisitedNode>, targetKey: string): readonly string[] {
  const actions: string[] = [];
  let cursor: string | undefined = targetKey;
  while (cursor !== undefined) {
    const node = visited.get(cursor);
    if (!node || node.action === undefined) {
      break;
    }
    actions.push(node.action);
    cursor = node.parentKey;
  }
  actions.reverse();
  return actions;
}

function recordViolations(input: {
  readonly violatedIds: readonly string[];
  readonly state: ProtocolState;
  readonly stateKey: string;
  readonly visited: ReadonlyMap<string, VisitedNode>;
  readonly violationCounts: Map<string, number>;
  readonly counterexamples: Counterexample[];
  readonly maxCounterexamples: number;
}): void {
  const stateSummary = formatStateSummary(input.state);
  const trace = reconstructTrace(input.visited, input.stateKey);
  for (const id of input.violatedIds) {
    input.violationCounts.set(id, (input.violationCounts.get(id) ?? 0) + 1);
    if (input.counterexamples.length < input.maxCounterexamples) {
      input.counterexamples.push({
        invariantId: id,
        trace,
        violatingState: stateSummary,
      });
    }
  }
}

export function runExhaustiveModelCheck(options: ModelCheckOptions = {}): ModelCheckReport {
  const startedAt = performance.now();
  const config = resolveConfig(options);
  const evaluator = options.guardrailEvaluator ?? evaluateGuardrailHook;
  const harness = createGuardrailHarness(evaluator);

  const violationCounts = new Map<string, number>();
  for (const spec of INVARIANT_SPECS) {
    violationCounts.set(spec.id, 0);
  }

  const counterexamples: Counterexample[] = [];
  let statesExplored = 0;
  let transitionsChecked = 0;
  let truncated = false;

  try {
    const initialState = createInitialState(config.allowAutoMerge);
    const initialKey = serializeState(initialState);
    const visited = new Map<string, VisitedNode>([[initialKey, {}]]);
    const queue: { readonly state: ProtocolState; readonly key: string }[] = [
      { state: initialState, key: initialKey },
    ];

    let head = 0;
    let stoppedEarlyForViolation = false;
    while (head < queue.length && statesExplored < config.maxStates) {
      const current = queue[head];
      head += 1;
      statesExplored += 1;

      const violatedIds = evaluateInvariants(current.state, config);
      if (violatedIds.length > 0) {
        recordViolations({
          violatedIds,
          state: current.state,
          stateKey: current.key,
          visited,
          violationCounts,
          counterexamples,
          maxCounterexamples: config.maxCounterexamples,
        });
        if (config.stopOnFirstViolation) {
          stoppedEarlyForViolation = true;
          break;
        }
      }

      const transitions = generateTransitions(current.state, config, harness);
      transitionsChecked += transitions.length;

      for (const transition of transitions) {
        const nextKey = serializeState(transition.nextState);
        if (!visited.has(nextKey)) {
          visited.set(nextKey, { parentKey: current.key, action: transition.action });
          queue.push({ state: transition.nextState, key: nextKey });
        }
      }
    }
    truncated = !stoppedEarlyForViolation && head < queue.length;
  } finally {
    harness.dispose();
  }

  const invariants: InvariantSummary[] = INVARIANT_SPECS.map((spec) => {
    const violations = violationCounts.get(spec.id) ?? 0;
    return {
      id: spec.id,
      name: spec.name,
      passed: violations === 0,
      violations,
    };
  });

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  const passed = !truncated && invariants.every((inv) => inv.passed);

  return {
    passed,
    truncated,
    statesExplored,
    transitionsChecked,
    invariants,
    counterexamples,
    durationMs,
  };
}

export function verifyPlantedBugDetection(
  options: Omit<ModelCheckOptions, 'mutant' | 'stopOnFirstViolation'> = {},
): PlantedBugAuditReport {
  const results: PlantedBugResult[] = PLANTED_BUG_SPECS.map((spec) => {
    const report = runExhaustiveModelCheck({
      ...options,
      mutant: spec.bugId,
      stopOnFirstViolation: true,
    });
    const firstCounterexample = report.counterexamples[0];
    const caught = !report.passed && firstCounterexample !== undefined;
    return {
      bugId: spec.bugId,
      description: spec.description,
      caught,
      statesBeforeCounterexample: report.statesExplored,
      trace: firstCounterexample ? firstCounterexample.trace : [],
    };
  });

  return {
    allCaught: results.every((result) => result.caught),
    results,
  };
}
