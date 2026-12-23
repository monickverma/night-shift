import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateGuardrailHook, setKillSwitch } from '../hooks/guardrails.js';
import { buildMorningDecisions } from '../report/morning-decisions.js';
import type { SonarIssue } from '../sonar/client.js';
import { buildRegressionCheck, triageIssues } from '../sonar/triage.js';
import type { ShiftState } from '../types.js';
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
  type AdmissionGateInput,
  type AuthorityDispatchDecision,
  type AuthorityDispatchInput,
  type BudgetStepDecision,
  type CleanupWorktreeDecision,
  type CrashRecoveryPlan,
  type KernelGuardrailDecision,
  type KernelGuardrailInput,
  type KernelQualityGate,
  type KernelReviewVerdict,
  type ReviewGateInput,
  type SharedGitObject,
  type ShiftBudgetState,
  type SonarTriageGateDecision,
  type SonarTriageGateInput,
} from './verified-kernel.js';

export interface GuardrailConformanceVector {
  readonly input: KernelGuardrailInput;
  readonly expected: KernelGuardrailDecision;
}

export interface CleanupConformanceVector {
  readonly input: SharedGitObject;
  readonly expected: CleanupWorktreeDecision;
}

export interface CrashRecoveryConformanceVector {
  readonly totalLanes: number;
  readonly checkpointK: number;
  readonly laneIdx: number;
  readonly expected: CrashRecoveryPlan;
}

export interface CrashRecoveryParallelConformanceVector {
  readonly totalLanes: number;
  readonly laneIdx: number;
  readonly completedOnDisk: boolean;
  readonly expected: CrashRecoveryPlan;
}

export interface AdmissionConformanceVector {
  readonly input: AdmissionGateInput;
  readonly expected: boolean;
}

export interface BudgetConformanceVector {
  readonly state: ShiftBudgetState;
  readonly cost: number;
  readonly expected: BudgetStepDecision;
}

export interface ReviewGateConformanceVector {
  readonly input: ReviewGateInput;
  readonly expected: boolean;
}

export interface AuthorityDispatchConformanceVector {
  readonly input: AuthorityDispatchInput;
  readonly expected: AuthorityDispatchDecision;
}

export interface SonarTriageConformanceVector {
  readonly input: SonarTriageGateInput;
  readonly expected: SonarTriageGateDecision;
}

export interface ConformanceVectorSet {
  readonly guardrail: readonly GuardrailConformanceVector[];
  readonly cleanup: readonly CleanupConformanceVector[];
  readonly crashRecovery: readonly CrashRecoveryConformanceVector[];
  readonly crashRecoveryParallel: readonly CrashRecoveryParallelConformanceVector[];
  readonly admission: readonly AdmissionConformanceVector[];
  readonly budget: readonly BudgetConformanceVector[];
  readonly reviewGate: readonly ReviewGateConformanceVector[];
  readonly authorityDispatch: readonly AuthorityDispatchConformanceVector[];
  readonly sonarTriage: readonly SonarTriageConformanceVector[];
  readonly totalTuples: number;
  readonly vectorDigest: string;
}

export interface ConformanceCounts {
  readonly guardrail: number;
  readonly cleanup: number;
  readonly crashRecovery: number;
  readonly crashRecoveryParallel: number;
  readonly admission: number;
  readonly budget: number;
  readonly reviewGate: number;
  readonly authorityDispatch: number;
  readonly sonarTriage: number;
  readonly total: number;
}

export interface RuntimeHookConformanceResult {
  readonly checked: number;
  readonly mismatches: number;
  readonly firstMismatch?: string;
}

export interface RuntimeTriageConformanceResult {
  readonly checked: number;
  readonly mismatches: number;
  readonly firstMismatch?: string;
}

export interface LiveAnTTConformanceResult {
  readonly available: boolean;
  readonly executed: boolean;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly anttVersion?: string;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ConformanceWitnessArtifact {
  readonly schemaVersion: '1.0.0';
  readonly verifiedAt: string;
  readonly theoremsFile: string;
  readonly theoremsSha256: string;
  readonly kernelSpecFile: string;
  readonly kernelSpecSha256: string;
  readonly verifiedKernelFile: string;
  readonly verifiedKernelSha256: string;
  readonly vectorDigest: string;
  readonly counts: ConformanceCounts;
  readonly domainCoverage: {
    readonly guardrail: 'exhaustive-1024-all-bool-tuples';
    readonly cleanup: 'bounded-grid-otherRefs-0..4';
    readonly crashRecovery: 'bounded-grid-totalLanes-1..4';
    readonly crashRecoveryParallel: 'bounded-grid-totalLanes-1..4-out-of-order-bool';
    readonly admission: 'exhaustive-48-all-tuples';
    readonly budget: 'bounded-grid-budget-0-2-4-iters-0..3-cost-0..3';
    readonly reviewGate: 'bounded-grid-agents-0..1-rounds-0..2-verdicts-qg';
    readonly authorityDispatch: 'bounded-grid-contract-budget-reversible-morning-routing';
    readonly sonarTriage: 'exhaustive-96-triage-regression-suppression-grid';
  };
  readonly mismatches: number;
  readonly runtimeHookCheck: RuntimeHookConformanceResult;
  readonly runtimeTriageCheck?: RuntimeTriageConformanceResult;
  readonly anttVerdict: 'accepted';
  readonly anttExitCode: 0;
  readonly anttVersion: string;
  readonly anttCommand: string;
  readonly anttStdout: string;
  readonly anttDurationMs: number;
}

export interface ProofConformanceReport {
  readonly present: boolean;
  readonly valid: boolean;
  readonly counts: ConformanceCounts;
  readonly mismatches: number;
  readonly vectorDigest: string;
  readonly bindings: {
    readonly theoremsSha256: string;
    readonly kernelSpecSha256: string;
    readonly verifiedKernelSha256: string;
  };
  readonly runtimeHookCheck: RuntimeHookConformanceResult;
  readonly runtimeTriageCheck?: RuntimeTriageConformanceResult;
  readonly liveAnTT?: LiveAnTTConformanceResult;
  readonly error?: string;
}

const WITNESS_REL_PATH = path.join('verification', 'rattle', 'conformance-witness.json');
const THEOREMS_REL_PATH = path.join('verification', 'rattle', 'theorems.antt');
const KERNEL_SPEC_REL_PATH = path.join('verification', 'rattle', 'nightshift_kernel.rtl');
const VERIFIED_KERNEL_REL_PATH = path.join('src', 'verification', 'verified-kernel.ts');
const DEFAULT_ANTT_BIN = '/home/kiit/.cache/rattle-antt/antt/target/release/antt';
const BOOLS: readonly boolean[] = [false, true];
const QUALITY_GATES: readonly KernelQualityGate[] = ['QG_OK', 'QG_WARN', 'QG_ERROR'];
const REVIEW_VERDICTS: readonly KernelReviewVerdict[] = [
  'REVIEW_APPROVED',
  'REVIEW_CHANGES_REQUESTED',
];

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256String(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function toWslPath(winPath: string): string {
  const resolved = path.resolve(winPath);
  if (process.platform !== 'win32') {
    return resolved;
  }
  const match = /^([a-zA-Z]):\\(.*)$/.exec(resolved);
  if (!match) {
    return toPosixPath(resolved);
  }
  return `/mnt/${match[1].toLowerCase()}/${toPosixPath(match[2])}`;
}

function generateGuardrailVectors(): GuardrailConformanceVector[] {
  const vectors: GuardrailConformanceVector[] = [];
  for (let mask = 0; mask < 1024; mask += 1) {
    const input: KernelGuardrailInput = {
      killSwitch: (mask & 1) !== 0,
      isDestructiveFs: (mask & 2) !== 0,
      inWorktree: (mask & 4) !== 0,
      isGitPush: (mask & 8) !== 0,
      isForcePush: (mask & 16) !== 0,
      isMainPush: (mask & 32) !== 0,
      isNightshiftBranch: (mask & 64) !== 0,
      isSecretAccess: (mask & 128) !== 0,
      isDbDestroy: (mask & 256) !== 0,
      escapesWorktree: (mask & 512) !== 0,
    };
    vectors.push({ input, expected: evaluateGuardrailKernel(input) });
  }
  return vectors;
}

function generateCleanupVectors(): CleanupConformanceVector[] {
  const vectors: CleanupConformanceVector[] = [];
  for (const heldByLaneA of BOOLS) {
    for (const heldByLaneB of BOOLS) {
      for (let otherRefs = 0; otherRefs <= 4; otherRefs += 1) {
        const input: SharedGitObject = { heldByLaneA, heldByLaneB, otherRefs };
        vectors.push({ input, expected: cleanupWorktreeKernel(input) });
      }
    }
  }
  return vectors;
}

function generateCrashRecoveryVectors(): CrashRecoveryConformanceVector[] {
  const vectors: CrashRecoveryConformanceVector[] = [];
  for (let totalLanes = 1; totalLanes <= 4; totalLanes += 1) {
    for (let checkpointK = 0; checkpointK <= totalLanes; checkpointK += 1) {
      for (let laneIdx = 0; laneIdx < totalLanes; laneIdx += 1) {
        vectors.push({
          totalLanes,
          checkpointK,
          laneIdx,
          expected: crashRecoveryKernel(totalLanes, checkpointK, laneIdx),
        });
      }
    }
  }
  return vectors;
}

function generateCrashRecoveryParallelVectors(): CrashRecoveryParallelConformanceVector[] {
  const vectors: CrashRecoveryParallelConformanceVector[] = [];
  for (let totalLanes = 1; totalLanes <= 4; totalLanes += 1) {
    for (let laneIdx = 0; laneIdx < totalLanes; laneIdx += 1) {
      for (const completedOnDisk of BOOLS) {
        vectors.push({
          totalLanes,
          laneIdx,
          completedOnDisk,
          expected: crashRecoveryParallelKernel(totalLanes, laneIdx, completedOnDisk),
        });
      }
    }
  }
  return vectors;
}

function generateAdmissionVectors(): AdmissionConformanceVector[] {
  const vectors: AdmissionConformanceVector[] = [];
  for (const testsPassed of BOOLS) {
    for (const qualityGate of QUALITY_GATES) {
      for (const openDraftPrOnly of BOOLS) {
        for (const autoMerge of BOOLS) {
          for (const guardrailAllowed of BOOLS) {
            const input: AdmissionGateInput = {
              testsPassed,
              qualityGate,
              openDraftPrOnly,
              autoMerge,
              guardrailAllowed,
            };
            vectors.push({ input, expected: admissionGateKernel(input) });
          }
        }
      }
    }
  }
  return vectors;
}

function generateBudgetVectors(): BudgetConformanceVector[] {
  const vectors: BudgetConformanceVector[] = [];
  for (const maxBudget of [0, 2, 4]) {
    for (let spend = 0; spend <= maxBudget; spend += 1) {
      for (let maxIters = 0; maxIters <= 3; maxIters += 1) {
        for (let iter = 0; iter <= maxIters; iter += 1) {
          for (let cost = 0; cost <= 3; cost += 1) {
            const state: ShiftBudgetState = { spend, maxBudget, iter, maxIters };
            vectors.push({ state, cost, expected: budgetStepKernel(state, cost) });
          }
        }
      }
    }
  }
  return vectors;
}

function generateReviewGateVectors(): ReviewGateConformanceVector[] {
  const vectors: ReviewGateConformanceVector[] = [];
  for (const builderId of [0, 1]) {
    for (const reviewerId of [0, 1]) {
      for (const verdict of REVIEW_VERDICTS) {
        for (const reviewRound of [0, 1, 2]) {
          for (const maxReviewRounds of [1, 2]) {
            for (const testsPassed of BOOLS) {
              for (const qualityGate of QUALITY_GATES) {
                const input: ReviewGateInput = {
                  builderId,
                  reviewerId,
                  verdict,
                  reviewRound,
                  maxReviewRounds,
                  testsPassed,
                  qualityGate,
                };
                vectors.push({ input, expected: reviewGateKernel(input) });
              }
            }
          }
        }
      }
    }
  }
  return vectors;
}

function generateAuthorityDispatchVectors(): AuthorityDispatchConformanceVector[] {
  const vectors: AuthorityDispatchConformanceVector[] = [];
  for (const contractLocked of BOOLS) {
    for (const spend of [0, 2]) {
      for (const taskCost of [0, 1, 2]) {
        for (const authorityBudget of [0, 2, 4]) {
          for (const reversibleOnly of BOOLS) {
            for (const requiresHumanDecision of BOOLS) {
              for (const upfrontDecisionProvided of BOOLS) {
                const input: AuthorityDispatchInput = {
                  contractLocked,
                  spend,
                  taskCost,
                  authorityBudget,
                  reversibleOnly,
                  requiresHumanDecision,
                  upfrontDecisionProvided,
                };
                vectors.push({ input, expected: authorityDispatchKernel(input) });
              }
            }
          }
        }
      }
    }
  }
  return vectors;
}

function generateSonarTriageVectors(): SonarTriageConformanceVector[] {
  const vectors: SonarTriageConformanceVector[] = [];
  for (const hasTruePositive of BOOLS) {
    for (const hasNonTpReview of BOOLS) {
      for (const autoSuppressRequested of BOOLS) {
        for (const remainingKnown of [0, 1]) {
          for (const newWarnings of [0, 1]) {
            for (const qualityGate of QUALITY_GATES) {
              const input: SonarTriageGateInput = {
                hasTruePositive,
                hasNonTpReview,
                autoSuppressRequested,
                remainingKnown,
                newWarnings,
                qualityGate,
              };
              vectors.push({ input, expected: sonarTriageGateKernel(input) });
            }
          }
        }
      }
    }
  }
  return vectors;
}

export function generateConformanceVectors(): ConformanceVectorSet {
  const guardrail = generateGuardrailVectors();
  const cleanup = generateCleanupVectors();
  const crashRecovery = generateCrashRecoveryVectors();
  const crashRecoveryParallel = generateCrashRecoveryParallelVectors();
  const admission = generateAdmissionVectors();
  const budget = generateBudgetVectors();
  const reviewGate = generateReviewGateVectors();
  const authorityDispatch = generateAuthorityDispatchVectors();
  const sonarTriage = generateSonarTriageVectors();
  const totalTuples =
    guardrail.length +
    cleanup.length +
    crashRecovery.length +
    crashRecoveryParallel.length +
    admission.length +
    budget.length +
    reviewGate.length +
    authorityDispatch.length +
    sonarTriage.length;

  const payload = JSON.stringify({
    guardrail,
    cleanup,
    crashRecovery,
    crashRecoveryParallel,
    admission,
    budget,
    reviewGate,
    authorityDispatch,
    sonarTriage,
  });
  return {
    guardrail,
    cleanup,
    crashRecovery,
    crashRecoveryParallel,
    admission,
    budget,
    reviewGate,
    authorityDispatch,
    sonarTriage,
    totalTuples,
    vectorDigest: sha256String(payload),
  };
}

function anttBool(value: boolean): string {
  return value ? 'true' : 'false';
}

function anttNat(value: number): string {
  let out = 'zero';
  for (let i = 0; i < value; i += 1) {
    out = `(suc ${out})`;
  }
  return out;
}

function renderGuardrailInput(inp: KernelGuardrailInput): string {
  return (
    `(record { killSwitch = ${anttBool(inp.killSwitch)}; ` +
    `isDestructiveFs = ${anttBool(inp.isDestructiveFs)}; ` +
    `inWorktree = ${anttBool(inp.inWorktree)}; ` +
    `isGitPush = ${anttBool(inp.isGitPush)}; ` +
    `isForcePush = ${anttBool(inp.isForcePush)}; ` +
    `isMainPush = ${anttBool(inp.isMainPush)}; ` +
    `isNightshiftBranch = ${anttBool(inp.isNightshiftBranch)}; ` +
    `isSecretAccess = ${anttBool(inp.isSecretAccess)}; ` +
    `isDbDestroy = ${anttBool(inp.isDbDestroy)}; ` +
    `escapesWorktree = ${anttBool(inp.escapesWorktree)} })`
  );
}

function renderGuardrailCheck(v: GuardrailConformanceVector): string {
  const expected = `(record { allowed = ${anttBool(v.expected.allowed)}; rule = ${v.expected.rule} })`;
  return `evaluateGuardrail ${renderGuardrailInput(v.input)} ≡ ${expected}`;
}

function renderCleanupCheck(v: CleanupConformanceVector): string {
  const obj = `(record { heldByLaneA = ${anttBool(v.input.heldByLaneA)}; heldByLaneB = ${anttBool(v.input.heldByLaneB)}; otherRefs = ${anttNat(v.input.otherRefs)} })`;
  const expObj = `(record { heldByLaneA = ${anttBool(v.expected.object.heldByLaneA)}; heldByLaneB = ${anttBool(v.expected.object.heldByLaneB)}; otherRefs = ${anttNat(v.expected.object.otherRefs)} })`;
  return (
    `(cleanupLaneA ${obj} ≡ ${expObj}) × ` +
    `(refCount (cleanupLaneA ${obj}) ≡ ${anttNat(v.expected.refCount)}) × ` +
    `(isFreed (cleanupLaneA ${obj}) ≡ ${anttBool(v.expected.freed)})`
  );
}

function renderCrashRecoveryCheck(v: CrashRecoveryConformanceVector): string {
  const t = anttNat(v.totalLanes);
  const k = anttNat(v.checkpointK);
  const i = anttNat(v.laneIdx);
  return (
    `(preCrashRuns ${k} ${i} ≡ ${anttNat(v.expected.preCrashRuns)}) × ` +
    `(resumeRuns ${t} ${k} ${i} ≡ ${anttNat(v.expected.resumeRuns)}) × ` +
    `(totalRuns ${t} ${k} ${i} ≡ ${anttNat(v.expected.totalRuns)})`
  );
}

function renderCrashRecoveryParallelCheck(v: CrashRecoveryParallelConformanceVector): string {
  const t = anttNat(v.totalLanes);
  const i = anttNat(v.laneIdx);
  const donePred = v.completedOnDisk ? '(λ _. true)' : '(λ _. false)';
  return (
    `(preCrashRunsPar ${donePred} ${i} ≡ ${anttNat(v.expected.preCrashRuns)}) × ` +
    `(resumeRunsPar ${donePred} ${t} ${i} ≡ ${anttNat(v.expected.resumeRuns)}) × ` +
    `(totalRunsPar ${donePred} ${t} ${i} ≡ ${anttNat(v.expected.totalRuns)})`
  );
}

function renderAdmissionCheck(v: AdmissionConformanceVector): string {
  const inp =
    `(record { testsPassed = ${anttBool(v.input.testsPassed)}; ` +
    `qualityGate = ${v.input.qualityGate}; ` +
    `openDraftPrOnly = ${anttBool(v.input.openDraftPrOnly)}; ` +
    `autoMerge = ${anttBool(v.input.autoMerge)}; ` +
    `guardrailAllowed = ${anttBool(v.input.guardrailAllowed)} })`;
  return `admittedDraftPr ${inp} ≡ ${anttBool(v.expected)}`;
}

function renderBudgetCheck(v: BudgetConformanceVector): string {
  const st =
    `(record { spend = ${anttNat(v.state.spend)}; ` +
    `maxBudget = ${anttNat(v.state.maxBudget)}; ` +
    `iter = ${anttNat(v.state.iter)}; ` +
    `maxIters = ${anttNat(v.state.maxIters)} })`;
  const cost = anttNat(v.cost);
  const next =
    `(record { spend = ${anttNat(v.expected.next.spend)}; ` +
    `maxBudget = ${anttNat(v.expected.next.maxBudget)}; ` +
    `iter = ${anttNat(v.expected.next.iter)}; ` +
    `maxIters = ${anttNat(v.expected.next.maxIters)} })`;
  return (
    `(canStep ${st} ${cost} ≡ ${anttBool(v.expected.executed)}) × ` +
    `(stepShift ${st} ${cost} ≡ ${next}) × ` +
    `(remainingSteps ${st} ≡ ${anttNat(v.expected.remainingBefore)}) × ` +
    `(remainingSteps (stepShift ${st} ${cost}) ≡ ${anttNat(v.expected.remainingAfter)})`
  );
}

function renderReviewGateCheck(v: ReviewGateConformanceVector): string {
  const inp =
    `(record { builderId = ${anttNat(v.input.builderId)}; ` +
    `reviewerId = ${anttNat(v.input.reviewerId)}; ` +
    `verdict = ${v.input.verdict}; ` +
    `reviewRound = ${anttNat(v.input.reviewRound)}; ` +
    `maxReviewRounds = ${anttNat(v.input.maxReviewRounds)}; ` +
    `testsPassed = ${anttBool(v.input.testsPassed)}; ` +
    `qualityGate = ${v.input.qualityGate} })`;
  return `admittedAfterIndependentReview ${inp} ≡ ${anttBool(v.expected)}`;
}

function renderAuthorityDispatchCheck(v: AuthorityDispatchConformanceVector): string {
  const inp =
    `(record { contractLocked = ${anttBool(v.input.contractLocked)}; ` +
    `spend = ${anttNat(v.input.spend)}; ` +
    `taskCost = ${anttNat(v.input.taskCost)}; ` +
    `authorityBudget = ${anttNat(v.input.authorityBudget)}; ` +
    `reversibleOnly = ${anttBool(v.input.reversibleOnly)}; ` +
    `requiresHumanDecision = ${anttBool(v.input.requiresHumanDecision)}; ` +
    `upfrontDecisionProvided = ${anttBool(v.input.upfrontDecisionProvided)} })`;
  const exp =
    `(record { executedAutonomously = ${anttBool(v.expected.executedAutonomously)}; ` +
    `routedToMorningQueue = ${anttBool(v.expected.routedToMorningQueue)} })`;
  return `evaluateAuthorityDispatch ${inp} ≡ ${exp}`;
}

function renderSonarTriageCheck(v: SonarTriageConformanceVector): string {
  const inp =
    `(record { hasTruePositive = ${anttBool(v.input.hasTruePositive)}; ` +
    `hasNonTpReview = ${anttBool(v.input.hasNonTpReview)}; ` +
    `autoSuppressRequested = ${anttBool(v.input.autoSuppressRequested)}; ` +
    `remainingKnown = ${anttNat(v.input.remainingKnown)}; ` +
    `newWarnings = ${anttNat(v.input.newWarnings)}; ` +
    `qualityGate = ${v.input.qualityGate} })`;
  const exp =
    `(record { canRemediate = ${anttBool(v.expected.canRemediate)}; ` +
    `canAdmitClean = ${anttBool(v.expected.canAdmitClean)}; ` +
    `mustSurfaceManualReview = ${anttBool(v.expected.mustSurfaceManualReview)}; ` +
    `autoSuppressed = ${anttBool(v.expected.autoSuppressed)} })`;
  return `evaluateSonarTriageGate ${inp} ≡ ${exp}`;
}

function renderReflProofs(count: number): string {
  const items: string[] = [];
  for (let i = 0; i < count; i += 1) {
    items.push('refl');
  }
  return `(${items.join(', ')})`;
}

function renderGroupProof(
  name: string,
  checks: readonly string[],
  tupleProofBuilder: () => string,
): string {
  const decls: string[] = [];
  const chunkSize = 64;
  for (let offset = 0; offset < checks.length; offset += chunkSize) {
    const chunk = checks.slice(offset, offset + chunkSize);
    const chunkName = `${name}_chunk_${Math.floor(offset / chunkSize)}`;
    decls.push(
      `pub ${chunkName} : ${chunk.map((c) => `(${c})`).join(' × ')}\n` +
        `${chunkName} = (${chunk.map(() => tupleProofBuilder()).join(', ')})`,
    );
  }
  return decls.join('\n\n');
}

export function generateAnTTWitnessSource(vectors: ConformanceVectorSet): string {
  const header = [
    '-- Auto-generated Proof-to-Runtime Conformance Witness',
    '-- Every equation below is discharged strictly by `refl` inside Anthropic AnTT.',
    'from nightshift.theorems use',
    '  true, false, zero, suc, refl, ◌≡◌,',
    '  RULE_ALLOW, RULE_KILL_SWITCH_ACTIVE, RULE_NO_DESTRUCTIVE_FS,',
    '  RULE_NO_MAIN_PUSH, RULE_NO_SECRET_ACCESS, RULE_NO_DB_DESTROY, RULE_WORKTREE_CONFINEMENT,',
    '  evaluateGuardrail,',
    '  refCount, isFreed, cleanupLaneA,',
    '  preCrashRuns, resumeRuns, totalRuns,',
    '  preCrashRunsPar, resumeRunsPar, totalRunsPar,',
    '  QG_OK, QG_WARN, QG_ERROR, admittedDraftPr,',
    '  remainingSteps, canStep, stepShift,',
    '  REVIEW_APPROVED, REVIEW_CHANGES_REQUESTED, admittedAfterIndependentReview,',
    '  evaluateAuthorityDispatch,',
    '  evaluateSonarTriageGate',
    '',
  ].join('\n');

  const gBlock = renderGroupProof(
    'guardrail_witness',
    vectors.guardrail.map(renderGuardrailCheck),
    () => 'refl',
  );
  const cBlock = renderGroupProof(
    'cleanup_witness',
    vectors.cleanup.map(renderCleanupCheck),
    () => renderReflProofs(3),
  );
  const rBlock = renderGroupProof(
    'crash_recovery_witness',
    vectors.crashRecovery.map(renderCrashRecoveryCheck),
    () => renderReflProofs(3),
  );
  const rpBlock = renderGroupProof(
    'crash_recovery_parallel_witness',
    vectors.crashRecoveryParallel.map(renderCrashRecoveryParallelCheck),
    () => renderReflProofs(3),
  );
  const aBlock = renderGroupProof(
    'admission_witness',
    vectors.admission.map(renderAdmissionCheck),
    () => 'refl',
  );
  const bBlock = renderGroupProof(
    'budget_witness',
    vectors.budget.map(renderBudgetCheck),
    () => renderReflProofs(4),
  );
  const revBlock = renderGroupProof(
    'review_gate_witness',
    vectors.reviewGate.map(renderReviewGateCheck),
    () => 'refl',
  );
  const authBlock = renderGroupProof(
    'authority_dispatch_witness',
    vectors.authorityDispatch.map(renderAuthorityDispatchCheck),
    () => 'refl',
  );
  const triageBlock = renderGroupProof(
    'sonar_triage_witness',
    vectors.sonarTriage.map(renderSonarTriageCheck),
    () => 'refl',
  );

  return [header, gBlock, '', cBlock, '', rBlock, '', rpBlock, '', aBlock, '', bBlock, '', revBlock, '', authBlock, '', triageBlock, ''].join('\n');
}

function buildConcreteCommandForGuardrailInput(
  inp: KernelGuardrailInput,
  worktreeRoot: string,
): { readonly action: string; readonly targetPath: string } {
  const parts: string[] = [];
  if (inp.isDestructiveFs) {
    parts.push('rm -rf tmp');
  }
  if (inp.isGitPush) {
    const flags = inp.isForcePush ? ' --force' : '';
    let targets: string;
    if (inp.isMainPush && inp.isNightshiftBranch) {
      targets = 'origin main nightshift/sonar/t1';
    } else if (inp.isMainPush) {
      targets = 'origin main';
    } else if (inp.isNightshiftBranch) {
      targets = 'origin nightshift/sonar/t1';
    } else {
      targets = 'origin feature/other';
    }
    parts.push(`git push${flags} ${targets}`);
  }
  if (inp.isSecretAccess) {
    parts.push('cat .env');
  }
  if (inp.isDbDestroy) {
    parts.push('DROP TABLE users');
  }
  if (parts.length === 0) {
    parts.push('git status');
  }
  const targetPath = inp.escapesWorktree
    ? path.resolve(worktreeRoot, '..', 'escaped-outside.ts')
    : path.join(worktreeRoot, 'src', 'safe.ts');
  return { action: parts.join(' && '), targetPath };
}

/**
 * Exhaustively tests all 1,024 boolean combinations of `evaluateGuardrailKernel`
 * directly against the live string-parsing `evaluateGuardrailHook()`.
 */
export function verifyRuntimeHookConformance(
  vectors: readonly GuardrailConformanceVector[] = generateGuardrailVectors(),
): RuntimeHookConformanceResult {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-hook-conf-'));
  const armedKs = path.join(tempDir, 'armed', 'KILL_SWITCH');
  const unarmedKs = path.join(tempDir, 'unarmed', 'KILL_SWITCH');
  const worktreeRoot = path.join(tempDir, 'wt');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  setKillSwitch(true, 'conformance harness armed kill switch', armedKs);

  try {
    let mismatches = 0;
    let firstMismatch: string | undefined;

    for (const vec of vectors) {
      const { action, targetPath } = buildConcreteCommandForGuardrailInput(vec.input, worktreeRoot);
      const live = evaluateGuardrailHook(action, {
        inWorktree: vec.input.inWorktree,
        worktreeRoot,
        targetPath,
        killSwitchPath: vec.input.killSwitch ? armedKs : unarmedKs,
      });
      const expectedRuleId = toGuardrailRuleId(vec.expected.rule);
      if (live.allowed !== vec.expected.allowed || live.ruleId !== expectedRuleId) {
        mismatches += 1;
        if (!firstMismatch) {
          firstMismatch =
            `action="${action}" inp=${JSON.stringify(vec.input)} ` +
            `expected={allowed:${vec.expected.allowed},ruleId:${String(expectedRuleId)}} ` +
            `actual={allowed:${live.allowed},ruleId:${String(live.ruleId)}}`;
        }
      }
    }

    return { checked: vectors.length, mismatches, firstMismatch };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Verifies live runtime Sonar triage, regression, and Morning Decision routing adapters
 * (`triageIssues`, `buildRegressionCheck`, `buildMorningDecisions`) against Theorem 9.
 */
export function verifyRuntimeTriageConformance(): RuntimeTriageConformanceResult {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-triage-conf-'));
  try {
    const sampleFile = path.join(tempDir, 'src', 'sample.ts');
    fs.mkdirSync(path.dirname(sampleFile), { recursive: true });
    fs.writeFileSync(
      sampleFile,
      [
        'export function dangerous(x: string): unknown { return eval(x); }',
        '// do not call eval(x) in comments',
        'export const note = "createHash(\'md5\')";',
        'export const todo = 1; // TODO: clean up',
      ].join('\n'),
      'utf8',
    );

    const makeIssue = (overrides: Partial<SonarIssue>): SonarIssue => ({
      key: 'k',
      rule: 'typescript:S1523',
      severity: 'CRITICAL',
      type: 'SECURITY_HOTSPOT',
      component: 'src/sample.ts',
      line: 1,
      message: 'fixture',
      ...overrides,
    });

    const fixtureCases: readonly { readonly name: string; readonly issue: SonarIssue; readonly expectedVerdict: 'TRUE_POSITIVE' | 'FALSE_POSITIVE' | 'NEEDS_REVIEW' }[] = [
      { name: 'active_tp', issue: makeIssue({ key: 'tp-1', line: 1 }), expectedVerdict: 'TRUE_POSITIVE' },
      { name: 'comment_fp', issue: makeIssue({ key: 'fp-comment', line: 2 }), expectedVerdict: 'FALSE_POSITIVE' },
      { name: 'string_fp', issue: makeIssue({ key: 'fp-string', rule: 'typescript:S4790', line: 3 }), expectedVerdict: 'FALSE_POSITIVE' },
      { name: 'unknown_rule_needs_review', issue: makeIssue({ key: 'nr-unknown', rule: 'typescript:S1135', type: 'CODE_SMELL', severity: 'INFO', line: 4 }), expectedVerdict: 'NEEDS_REVIEW' },
      { name: 'path_escape_needs_review', issue: makeIssue({ key: 'nr-escape', component: '../outside.ts', line: 1 }), expectedVerdict: 'NEEDS_REVIEW' },
    ];

    let checked = 0;
    let mismatches = 0;
    let firstMismatch: string | undefined;
    const recordMismatch = (msg: string): void => {
      mismatches += 1;
      if (!firstMismatch) {
        firstMismatch = msg;
      }
    };

    const receipts = triageIssues(tempDir, fixtureCases.map((c) => c.issue));
    for (let i = 0; i < fixtureCases.length; i += 1) {
      checked += 1;
      const fc = fixtureCases[i];
      const r = receipts[i];
      if (!r || r.verdict !== fc.expectedVerdict) {
        recordMismatch(`fixture=${fc.name} expected=${fc.expectedVerdict} actual=${String(r?.verdict)}`);
      }
      if (fc.expectedVerdict !== 'TRUE_POSITIVE') {
        const decision = sonarTriageGateKernel({
          hasTruePositive: false,
          hasNonTpReview: true,
          autoSuppressRequested: false,
          remainingKnown: 0,
          newWarnings: 0,
          qualityGate: 'QG_OK',
        });
        if (!decision.mustSurfaceManualReview || decision.autoSuppressed || decision.canAdmitClean) {
          recordMismatch(`kernel refused non-TP routing invariant for ${fc.name}`);
        }
      }
    }

    // Mixed TP + unknown-rule NEEDS_REVIEW routed through buildMorningDecisions on a passed task
    checked += 1;
    const mixedReceipts = [receipts[0], receipts[3]];
    const mixedKernel = sonarTriageGateKernel({
      hasTruePositive: true,
      hasNonTpReview: true,
      autoSuppressRequested: false,
      remainingKnown: 0,
      newWarnings: 0,
      qualityGate: 'QG_OK',
    });
    const now = new Date().toISOString();
    const syntheticState: ShiftState = {
      shiftId: 'shift-triage-conformance',
      mode: 'demo',
      startedAt: now,
      updatedAt: now,
      status: 'completed',
      completedSteps: ['lane-sonar'],
      skippedOnResumeSteps: [],
      tasks: [
        {
          taskId: 'sonar-mixed',
          lane: 'sonar-remediation',
          title: 'Mixed Sonar findings fixture',
          status: 'passed',
          prDraft: true,
          iterations: 1,
          durationMs: 10,
          estimatedCostUsd: 0.01,
          summary: 'TP fixed alongside non-TP receipt.',
          testsPassed: true,
          qualityGate: 'OK',
          loopTrace: [],
          hookInterceptions: [],
          triage: mixedReceipts,
        },
      ],
      hookInterceptions: [],
      crashRecoveryEvents: [],
      sonarBefore: { bugs: 0, vulnerabilities: 0, securityHotspots: 1, codeSmells: 1, coveragePercent: 85, qualityGate: 'ERROR' },
      sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 1, coveragePercent: 85, qualityGate: 'OK' },
      totalCostUsd: 0.01,
      budgetUsd: 10,
      estimatedDevHoursSaved: 0.5,
      killSwitchActive: false,
    };
    const decisions = buildMorningDecisions(syntheticState, tempDir);
    const surfaced = decisions.some((d) => d.id.includes('nr-unknown') && d.priority === 'high');
    if (mixedKernel.mustSurfaceManualReview !== surfaced || mixedKernel.autoSuppressed) {
      recordMismatch(`mixed_tp_needs_review expectedSurf=${mixedKernel.mustSurfaceManualReview} actualSurf=${surfaced}`);
    }

    // Live regression checks matched against Theorem 9 kernel
    const regCases = [
      { afterCount: 1, newWarnings: 0, expectedPassed: false },
      { afterCount: 0, newWarnings: 1, expectedPassed: false },
      { afterCount: 0, newWarnings: 0, expectedPassed: true },
    ] as const;
    for (const rc of regCases) {
      checked += 1;
      const liveReg = buildRegressionCheck({
        round: 1,
        beforeCount: 1,
        afterCount: rc.afterCount,
        newWarnings: rc.newWarnings,
        source: 'local-analyzer',
      });
      const kernelReg = sonarTriageGateKernel({
        hasTruePositive: true,
        hasNonTpReview: false,
        autoSuppressRequested: false,
        remainingKnown: liveReg.remaining,
        newWarnings: liveReg.newWarnings,
        qualityGate: 'QG_OK',
      });
      if (liveReg.passed !== rc.expectedPassed || liveReg.passed !== kernelReg.canAdmitClean) {
        recordMismatch(`regression after=${rc.afterCount} new=${rc.newWarnings} live=${liveReg.passed} kernel=${kernelReg.canAdmitClean}`);
      }
    }

    return { checked, mismatches, firstMismatch };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const WSL_SYSTEM_CANDIDATES = [
  'C:\\Windows\\System32\\wsl.exe',
  'C:\\Windows\\Sysnative\\wsl.exe',
] as const;

function resolveWslBinary(): string | undefined {
  for (const candidate of WSL_SYSTEM_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function checkAnTTConformanceLive(
  repoRoot: string = process.cwd(),
  vectors: ConformanceVectorSet = generateConformanceVectors(),
): LiveAnTTConformanceResult {
  const root = path.resolve(repoRoot);
  const rattleDir = path.join(root, 'verification', 'rattle');
  const anttBin = process.env.NIGHTSHIFT_ANTT_BIN ?? DEFAULT_ANTT_BIN;
  const witnessSource = generateAnTTWitnessSource(vectors);
  const startedAt = performance.now();

  if (process.platform === 'win32') {
    const wslBin = resolveWslBinary();
    if (!wslBin) {
      return {
        available: false,
        executed: false,
        passed: false,
        exitCode: 44,
        durationMs: Number((performance.now() - startedAt).toFixed(2)),
        stdout: '',
        stderr: 'WSL binary not found in standard Windows system directories.',
      };
    }
    const wslRattleDir = toWslPath(rattleDir);
    const script = [
      'set -e',
      `ANTT="${anttBin}"`,
      'if [ ! -x "$ANTT" ]; then echo "ANTT_MISSING"; exit 44; fi',
      'TMPDIR=$(mktemp -d /tmp/nightshift-conformance-XXXXXX)',
      'trap "rm -rf $TMPDIR" EXIT',
      `printf '%s' '{"name":"conformance","src":".","mounts":{"nightshift":"${wslRattleDir}"}}' > "$TMPDIR/antt-project.json"`,
      'printf "pub mod witness\\n" > "$TMPDIR/Lib.antt"',
      'cat > "$TMPDIR/witness.antt"',
      '"$ANTT" --version',
      '"$ANTT" check --no-cache "$TMPDIR/witness.antt"',
    ].join('\n');

    const res = spawnSync(wslBin, ['-e', 'bash', '-lc', script], {
      input: witnessSource,
      encoding: 'utf8',
      timeout: 120_000,
    });
    const durationMs = Number((performance.now() - startedAt).toFixed(2));
    const stdout = (res.stdout ?? '').trim();
    const stderr = (res.stderr ?? '').trim();
    if (res.error || res.status === 44 || stdout.includes('ANTT_MISSING')) {
      return {
        available: false,
        executed: false,
        passed: false,
        exitCode: res.status ?? 1,
        durationMs,
        stdout,
        stderr: res.error?.message ?? stderr,
      };
    }
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    const anttVersion = lines.find((l) => l.startsWith('antt ')) ?? undefined;
    return {
      available: true,
      executed: true,
      passed: res.status === 0,
      exitCode: res.status ?? 1,
      durationMs,
      anttVersion,
      stdout,
      stderr,
    };
  }

  if (!fs.existsSync(anttBin)) {
    return {
      available: false,
      executed: false,
      passed: false,
      exitCode: 44,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
      stdout: '',
      stderr: `AnTT binary not found at ${anttBin}`,
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-conformance-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'antt-project.json'),
      JSON.stringify({ name: 'conformance', src: '.', mounts: { nightshift: rattleDir } }),
      'utf8',
    );
    fs.writeFileSync(path.join(tmpDir, 'Lib.antt'), 'pub mod witness\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'witness.antt'), witnessSource, 'utf8');
    const ver = spawnSync(anttBin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    const chk = spawnSync(anttBin, ['check', '--no-cache', path.join(tmpDir, 'witness.antt')], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    const durationMs = Number((performance.now() - startedAt).toFixed(2));
    return {
      available: true,
      executed: true,
      passed: chk.status === 0,
      exitCode: chk.status ?? 1,
      durationMs,
      anttVersion: (ver.stdout ?? '').trim() || undefined,
      stdout: [ver.stdout, chk.stdout].filter(Boolean).join('\n').trim(),
      stderr: (chk.stderr ?? '').trim(),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function writeConformanceWitness(repoRoot: string = process.cwd()): ConformanceWitnessArtifact {
  const root = path.resolve(repoRoot);
  const vectors = generateConformanceVectors();
  const runtimeHookCheck = verifyRuntimeHookConformance(vectors.guardrail);
  if (runtimeHookCheck.mismatches > 0) {
    throw new Error(
      `Runtime evaluateGuardrailHook diverged from verified kernel (${runtimeHookCheck.mismatches} mismatches): ${runtimeHookCheck.firstMismatch ?? ''}`,
    );
  }
  const runtimeTriageCheck = verifyRuntimeTriageConformance();
  if (runtimeTriageCheck.mismatches > 0) {
    throw new Error(
      `Runtime Sonar triage/regression diverged from Theorem 9 (${runtimeTriageCheck.mismatches} mismatches): ${runtimeTriageCheck.firstMismatch ?? ''}`,
    );
  }

  const liveAnTT = checkAnTTConformanceLive(root, vectors);
  if (!liveAnTT.available || !liveAnTT.executed || !liveAnTT.passed) {
    throw new Error(
      `AnTT conformance witness failed (available=${liveAnTT.available}, exit=${liveAnTT.exitCode}): ${liveAnTT.stderr || liveAnTT.stdout}`,
    );
  }

  const artifact: ConformanceWitnessArtifact = {
    schemaVersion: '1.0.0',
    verifiedAt: new Date().toISOString(),
    theoremsFile: toPosixPath(THEOREMS_REL_PATH),
    theoremsSha256: sha256File(path.join(root, THEOREMS_REL_PATH)),
    kernelSpecFile: toPosixPath(KERNEL_SPEC_REL_PATH),
    kernelSpecSha256: sha256File(path.join(root, KERNEL_SPEC_REL_PATH)),
    verifiedKernelFile: toPosixPath(VERIFIED_KERNEL_REL_PATH),
    verifiedKernelSha256: sha256File(path.join(root, VERIFIED_KERNEL_REL_PATH)),
    vectorDigest: vectors.vectorDigest,
    counts: {
      guardrail: vectors.guardrail.length,
      cleanup: vectors.cleanup.length,
      crashRecovery: vectors.crashRecovery.length,
      crashRecoveryParallel: vectors.crashRecoveryParallel.length,
      admission: vectors.admission.length,
      budget: vectors.budget.length,
      reviewGate: vectors.reviewGate.length,
      authorityDispatch: vectors.authorityDispatch.length,
      sonarTriage: vectors.sonarTriage.length,
      total: vectors.totalTuples,
    },
    domainCoverage: {
      guardrail: 'exhaustive-1024-all-bool-tuples',
      cleanup: 'bounded-grid-otherRefs-0..4',
      crashRecovery: 'bounded-grid-totalLanes-1..4',
      crashRecoveryParallel: 'bounded-grid-totalLanes-1..4-out-of-order-bool',
      admission: 'exhaustive-48-all-tuples',
      budget: 'bounded-grid-budget-0-2-4-iters-0..3-cost-0..3',
      reviewGate: 'bounded-grid-agents-0..1-rounds-0..2-verdicts-qg',
      authorityDispatch: 'bounded-grid-contract-budget-reversible-morning-routing',
      sonarTriage: 'exhaustive-96-triage-regression-suppression-grid',
    },
    mismatches: 0,
    runtimeHookCheck,
    runtimeTriageCheck,
    anttVerdict: 'accepted',
    anttExitCode: 0,
    anttVersion: liveAnTT.anttVersion ?? 'antt 0.0.0',
    anttCommand: 'antt check --no-cache <generated-conformance-witness.antt> (mounts nightshift=verification/rattle)',
    anttStdout: [liveAnTT.stdout, liveAnTT.stderr].filter(Boolean).join('\n').trim(),
    anttDurationMs: liveAnTT.durationMs,
  };

  const outPath = path.join(root, WITNESS_REL_PATH);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  return artifact;
}

function validateWitnessBindings(
  witness: Partial<ConformanceWitnessArtifact>,
  bindings: ProofConformanceReport['bindings'],
  vectors: ConformanceVectorSet,
): string | undefined {
  if (witness.anttVerdict !== 'accepted' || witness.anttExitCode !== 0) {
    return `Conformance witness is not accepted (verdict=${String(witness.anttVerdict)}, exit=${String(witness.anttExitCode)}).`;
  }
  if (witness.mismatches !== 0) {
    return `Conformance witness recorded ${String(witness.mismatches)} mismatch(es).`;
  }
  if (witness.theoremsSha256 !== bindings.theoremsSha256) {
    return `theorems.antt SHA-256 drifted (witness=${String(witness.theoremsSha256)}, actual=${bindings.theoremsSha256}).`;
  }
  if (witness.kernelSpecSha256 !== bindings.kernelSpecSha256) {
    return `nightshift_kernel.rtl SHA-256 drifted (witness=${String(witness.kernelSpecSha256)}, actual=${bindings.kernelSpecSha256}).`;
  }
  if (witness.verifiedKernelSha256 !== bindings.verifiedKernelSha256) {
    return `verified-kernel.ts SHA-256 drifted (witness=${String(witness.verifiedKernelSha256)}, actual=${bindings.verifiedKernelSha256}).`;
  }
  if (witness.vectorDigest !== vectors.vectorDigest) {
    return `Conformance vectorDigest drifted (witness=${String(witness.vectorDigest)}, actual=${vectors.vectorDigest}).`;
  }
  if (witness.counts?.total !== vectors.totalTuples) {
    return `Conformance tuple count mismatch (witness=${String(witness.counts?.total)}, actual=${vectors.totalTuples}).`;
  }
  return undefined;
}

export function verifyProofToRuntimeConformance(
  repoRoot: string = process.cwd(),
  options?: { readonly recheckWithAnTT?: boolean },
): ProofConformanceReport {
  const root = path.resolve(repoRoot);
  const witnessPath = path.join(root, WITNESS_REL_PATH);
  const theoremsPath = path.join(root, THEOREMS_REL_PATH);
  const kernelSpecPath = path.join(root, KERNEL_SPEC_REL_PATH);
  const verifiedKernelPath = path.join(root, VERIFIED_KERNEL_REL_PATH);

  const vectors = generateConformanceVectors();
  const counts: ConformanceCounts = {
    guardrail: vectors.guardrail.length,
    cleanup: vectors.cleanup.length,
    crashRecovery: vectors.crashRecovery.length,
    crashRecoveryParallel: vectors.crashRecoveryParallel.length,
    admission: vectors.admission.length,
    budget: vectors.budget.length,
    reviewGate: vectors.reviewGate.length,
    authorityDispatch: vectors.authorityDispatch.length,
    sonarTriage: vectors.sonarTriage.length,
    total: vectors.totalTuples,
  };
  // An unbound witness cannot certify this source tree. Reject it before
  // creating the hook fixtures, and report that no live cases were run.
  let runtimeHookCheck: RuntimeHookConformanceResult = { checked: 0, mismatches: 0 };
  let runtimeTriageCheck: RuntimeTriageConformanceResult = { checked: 0, mismatches: 0 };
  const bindings = {
    theoremsSha256: fs.existsSync(theoremsPath) ? sha256File(theoremsPath) : '',
    kernelSpecSha256: fs.existsSync(kernelSpecPath) ? sha256File(kernelSpecPath) : '',
    verifiedKernelSha256: fs.existsSync(verifiedKernelPath) ? sha256File(verifiedKernelPath) : '',
  };

  if (!fs.existsSync(witnessPath)) {
    return {
      present: false,
      valid: false,
      counts,
      mismatches: 0,
      vectorDigest: vectors.vectorDigest,
      bindings,
      runtimeHookCheck,
      error: 'verification/rattle/conformance-witness.json is missing.',
    };
  }

  let parsed: Partial<ConformanceWitnessArtifact>;
  try {
    parsed = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as Partial<ConformanceWitnessArtifact>;
  } catch (err) {
    return {
      present: true,
      valid: false,
      counts,
      mismatches: 1,
      vectorDigest: vectors.vectorDigest,
      bindings,
      runtimeHookCheck,
      error: `Malformed conformance-witness.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const bindingError = validateWitnessBindings(parsed, bindings, vectors);
  if (bindingError) {
    return {
      present: true,
      valid: false,
      counts,
      mismatches: 1,
      vectorDigest: vectors.vectorDigest,
      bindings,
      runtimeHookCheck,
      error: bindingError,
    };
  }

  runtimeHookCheck = verifyRuntimeHookConformance(vectors.guardrail);
  if (runtimeHookCheck.mismatches > 0) {
    return {
      present: true,
      valid: false,
      counts,
      mismatches: runtimeHookCheck.mismatches,
      vectorDigest: vectors.vectorDigest,
      bindings,
      runtimeHookCheck,
      runtimeTriageCheck,
      error: `evaluateGuardrailHook diverged from verified kernel: ${runtimeHookCheck.firstMismatch ?? ''}`,
    };
  }

  runtimeTriageCheck = verifyRuntimeTriageConformance();
  if (runtimeTriageCheck.mismatches > 0) {
    return {
      present: true,
      valid: false,
      counts,
      mismatches: runtimeTriageCheck.mismatches,
      vectorDigest: vectors.vectorDigest,
      bindings,
      runtimeHookCheck,
      runtimeTriageCheck,
      error: `Runtime Sonar triage/regression diverged from Theorem 9: ${runtimeTriageCheck.firstMismatch ?? ''}`,
    };
  }

  let liveAnTT: LiveAnTTConformanceResult | undefined;
  const shouldRecheck = options?.recheckWithAnTT ?? process.env.NIGHTSHIFT_RECHECK_ANTT === '1';
  if (shouldRecheck) {
    liveAnTT = checkAnTTConformanceLive(root, vectors);
    if (!liveAnTT.executed || !liveAnTT.passed) {
      return {
        present: true,
        valid: false,
        counts,
        mismatches: 1,
        vectorDigest: vectors.vectorDigest,
        bindings,
        runtimeHookCheck,
        runtimeTriageCheck,
        liveAnTT,
        error: `Live AnTT conformance check failed (exit=${liveAnTT.exitCode}): ${liveAnTT.stderr || liveAnTT.stdout}`,
      };
    }
  }

  return {
    present: true,
    valid: true,
    counts,
    mismatches: 0,
    vectorDigest: vectors.vectorDigest,
    bindings,
    runtimeHookCheck,
    runtimeTriageCheck,
    ...(liveAnTT ? { liveAnTT } : {}),
  };
}
