import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agent,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  agentStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStepResult,
  type JsonObject,
  type JsonValue,
} from '@future-agi/omega-core';
import { loadConfig, loadDotEnv, resolveLiveModelProvider, type NightShiftConfig } from '../config.js';
import { isKillSwitchActive } from '../hooks/guardrails.js';
import { captureOracle } from '../hooks/oracle.js';
import { ShiftLogger } from '../logging/shift-logger.js';
import { buildMorningDecisions } from '../report/morning-decisions.js';
import {
  SonarClient,
  scanLocalSonarIssues,
  summarizeSonarMetrics,
  type SonarQualityGateResult,
} from '../sonar/client.js';
import type {
  AuthorityContract,
  CrashRecoveryEvent,
  ExecutionMode,
  FormalVerificationSummary,
  HookInterception,
  LaneTaskResult,
  ShiftState,
  SonarMetricsSnapshot,
} from '../types.js';
import {
  runExhaustiveModelCheck,
  verifyPlantedBugDetection,
} from '../verification/model-checker.js';
import {
  buildAuthorityContract,
  canDispatchWorkers,
  getAuthorityContractPath,
  loadAuthorityContract,
} from './authority-contract.js';
import { runDepCveUpgradeLane } from './lanes/dep-cve-upgrade.js';
import { runFlakyCoverageLane } from './lanes/flaky-coverage.js';
import { runIssueToPrLane } from './lanes/issue-to-pr.js';
import { runSonarRemediationLane, type LaneRunContext } from './lanes/sonar-remediation.js';
import { createNightShiftTeam } from './team.js';

export interface PersistedShiftBundle {
  readonly shiftId: string;
  readonly state: ShiftState;
  readonly latestCheckpoint?: AgentWorkflowCheckpoint;
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly executedStepCounts: Record<string, number>;
}

export interface OrchestratorRunOptions {
  readonly shiftId?: string;
  readonly mode?: 'live' | 'demo';
  readonly executionMode?: ExecutionMode;
  readonly maxConcurrentLanes?: number;
  readonly targetDir?: string;
  readonly repoRoot?: string;
  readonly configPath?: string;
  readonly checkpointDir?: string;
  readonly logPath?: string;
  readonly crashAfterStep?: string;
  readonly cleanupWorktrees?: boolean;
  readonly authorityContract?: AuthorityContract;
  readonly onStateChange?: (state: ShiftState) => void;
}

export interface AnTTProofReceiptCheck {
  readonly present: boolean;
  readonly valid: boolean;
  readonly status: 'verified' | 'pending';
  readonly theoremsProved: number;
  readonly theoremNames: readonly string[];
  readonly receiptHash?: string;
  readonly error?: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickStringField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractReceiptSha256(obj: Record<string, unknown>): string | undefined {
  const direct = pickStringField(obj, [
    'theoremsSha256',
    'theorems_sha256',
    'theoremsAnttSha256',
    'sha256',
    'fileSha256',
    'hash',
  ]);
  if (direct) {
    return direct.toLowerCase();
  }
  for (const nestedKey of ['theoremsFile', 'artifact']) {
    const nested = obj[nestedKey];
    if (isPlainRecord(nested)) {
      const nestedHash = pickStringField(nested, ['sha256', 'hash']);
      if (nestedHash) {
        return nestedHash.toLowerCase();
      }
    }
  }
  return undefined;
}

function extractReceiptTheorems(obj: Record<string, unknown>): readonly string[] {
  const keys = ['theorems', 'provedTheorems', 'theoremsProved', 'proved_theorems', 'theoremNames'];
  for (const key of keys) {
    const val = obj[key];
    if (!Array.isArray(val)) {
      continue;
    }
    const names = val
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (isPlainRecord(item) && typeof item.name === 'string') return item.name.trim();
        return '';
      })
      .filter((name) => name.length > 0);
    if (names.length > 0) {
      return names;
    }
  }
  return [];
}

function invalidReceipt(error: string): AnTTProofReceiptCheck {
  return {
    present: true,
    valid: false,
    status: 'pending',
    theoremsProved: 0,
    theoremNames: [],
    error,
  };
}

export function verifyAnTTProofReceipt(repoRoot: string = process.cwd()): AnTTProofReceiptCheck {
  const root = path.resolve(repoRoot);
  const receiptPath = path.join(root, 'verification', 'rattle', 'proof-receipt.json');
  if (!fs.existsSync(receiptPath)) {
    return { present: false, valid: false, status: 'pending', theoremsProved: 0, theoremNames: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (err) {
    return invalidReceipt(`Malformed proof-receipt.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isPlainRecord(parsed)) {
    return invalidReceipt('proof-receipt.json root must be a JSON object.');
  }

  const exitCode = parsed.exitCode ?? parsed.exit_code;
  if (exitCode !== 0) {
    return invalidReceipt(`AnTT proof receipt exitCode must be 0, got ${String(exitCode)}.`);
  }

  if (parsed.verdict !== 'accepted') {
    return invalidReceipt(`AnTT proof receipt verdict must be "accepted", got ${String(parsed.verdict)}.`);
  }

  if (parsed.trustClean !== true) {
    return invalidReceipt('AnTT proof receipt must assert trustClean: true.');
  }

  if (parsed.holes !== 0) {
    return invalidReceipt(`AnTT proof receipt must have 0 holes, got ${String(parsed.holes)}.`);
  }

  if (!Array.isArray(parsed.axioms) || parsed.axioms.length > 0) {
    return invalidReceipt('AnTT proof receipt must have an empty axioms array ([]).');
  }

  const command = pickStringField(parsed, ['command', 'cmd']);
  if (!command) {
    return invalidReceipt('AnTT proof receipt is missing a non-empty command field.');
  }

  const expectedHash = extractReceiptSha256(parsed);
  if (!expectedHash || !SHA256_HEX_RE.test(expectedHash)) {
    return invalidReceipt('AnTT proof receipt is missing a valid 64-char SHA-256 hash.');
  }

  const theoremsPath = path.join(root, 'verification', 'rattle', 'theorems.antt');
  if (!fs.existsSync(theoremsPath)) {
    return invalidReceipt('verification/rattle/theorems.antt is missing.');
  }

  const actualHash = crypto.createHash('sha256').update(fs.readFileSync(theoremsPath)).digest('hex');
  if (actualHash !== expectedHash) {
    return invalidReceipt(`SHA-256 mismatch for theorems.antt (receipt=${expectedHash}, actual=${actualHash}).`);
  }

  const theoremNames = extractReceiptTheorems(parsed);
  if (theoremNames.length === 0) {
    return invalidReceipt('AnTT proof receipt must list at least one proved theorem.');
  }

  return {
    present: true,
    valid: true,
    status: 'verified',
    theoremsProved: theoremNames.length,
    theoremNames,
    receiptHash: actualHash,
  };
}

export function computeFormalVerificationSummary(
  repoRoot: string = process.cwd(),
): FormalVerificationSummary {
  const modelReport = runExhaustiveModelCheck();
  const plantedReport = verifyPlantedBugDetection();
  const antt = verifyAnTTProofReceipt(repoRoot);
  const invariantsPassed = modelReport.invariants.filter((inv) => inv.passed).length;
  const plantedBugsCaught = plantedReport.results.filter((res) => res.caught).length;

  return {
    checkedAt: nowIso(),
    modelCheckPassed: modelReport.passed && plantedReport.allCaught,
    statesExplored: modelReport.statesExplored,
    transitionsChecked: modelReport.transitionsChecked,
    invariantsPassed,
    invariantsTotal: modelReport.invariants.length,
    counterexamplesCount: modelReport.counterexamples.length,
    plantedBugsCaught,
    plantedBugsTotal: plantedReport.results.length,
    anttProofStatus: antt.status,
    anttTheoremsProved: antt.theoremsProved,
    ...(antt.receiptHash ? { anttReceiptHash: antt.receiptHash } : {}),
  };
}

const LANE_STEP_IDS = ['lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues'] as const;
type LaneStepId = (typeof LANE_STEP_IDS)[number];

const LANE_STEP_ID_SET = new Set<string>(LANE_STEP_IDS);

// Reserve one task before launch. Multi-task lanes reserve each subsequent
// task synchronously so parallel workers cannot spend the same balance.
const TASK_COST_USD: Record<LaneStepId, number> = {
  'lane-sonar': 0.14,
  'lane-flaky': 0.11,
  'lane-deps': 0.09,
  'lane-issues': 0.12,
};

function isLaneStepId(nodeId: string): nodeId is LaneStepId {
  return LANE_STEP_ID_SET.has(nodeId);
}

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY';
      if (attempt < maxAttempts && retryable) {
        sleepSync(20 * 2 ** (attempt - 1));
        continue;
      }
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup failure for temp file
      }
      throw err;
    }
  }
}

export function resolveExecutionMode(
  options: Pick<OrchestratorRunOptions, 'executionMode' | 'maxConcurrentLanes'>,
  config: NightShiftConfig,
  existingBundle?: PersistedShiftBundle,
): ExecutionMode {
  if (options.executionMode) {
    return options.executionMode;
  }
  if (existingBundle?.state.executionMode) {
    return existingBundle.state.executionMode;
  }
  if (config.authority.executionMode) {
    return config.authority.executionMode;
  }
  const configuredMax = options.maxConcurrentLanes ?? config.authority.maxConcurrentLanes;
  return configuredMax > 1 ? 'parallel' : 'sequential';
}

function nowIso(): string {
  return new Date().toISOString();
}

function generateShiftId(mode: 'live' | 'demo'): string {
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-').slice(0, 19);
  const rand = crypto.randomBytes(2).toString('hex');
  return `shift-${mode}-${stamp}-${rand}`;
}

export function getCheckpointFilePath(checkpointDir: string, shiftId: string): string {
  return path.join(path.resolve(checkpointDir), `${shiftId}.json`);
}

export function getLatestStatePath(checkpointDir: string): string {
  return path.join(path.resolve(checkpointDir), 'latest-state.json');
}

export function savePersistedShift(checkpointDir: string, bundle: PersistedShiftBundle): void {
  const dir = path.resolve(checkpointDir);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(getCheckpointFilePath(dir, bundle.shiftId), bundle);
  writeJsonAtomic(getLatestStatePath(dir), bundle.state);
}

export function loadPersistedShift(checkpointDir: string, shiftId?: string): PersistedShiftBundle | undefined {
  const dir = path.resolve(checkpointDir);
  if (!fs.existsSync(dir)) {
    return undefined;
  }
  if (shiftId) {
    const target = getCheckpointFilePath(dir, shiftId);
    if (!fs.existsSync(target)) {
      return undefined;
    }
    return JSON.parse(fs.readFileSync(target, 'utf8')) as PersistedShiftBundle;
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('shift-') && f.endsWith('.json'))
    .map((f) => ({ file: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  if (files.length === 0) {
    return undefined;
  }
  return JSON.parse(fs.readFileSync(path.join(dir, files[0].file), 'utf8')) as PersistedShiftBundle;
}

async function resolveInitialSonarSnapshot(
  sonarClient: SonarClient,
  targetDir: string,
  mode: 'live' | 'demo',
  logger: ShiftLogger,
): Promise<{ readonly snapshot: SonarMetricsSnapshot; readonly receipt: SonarQualityGateResult }> {
  if (mode === 'live' && sonarClient.hasCloudAccess()) {
    try {
      const gate = await sonarClient.fetchQualityGate(undefined, 0);
      const snapshot = await sonarClient.fetchMetrics(gate.status);
      return { snapshot, receipt: gate };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('sonar_initial_failed', `Live SonarQube Cloud baseline fetch failed (failing closed): ${msg}`);
      const errorReceipt: SonarQualityGateResult = {
        status: 'ERROR',
        source: 'sonarcloud-api',
        projectKey: sonarClient.getProjectKey(),
        conditions: [{ metricKey: 'cloud_api', status: 'ERROR', actualValue: msg.slice(0, 120) }],
      };
      return {
        snapshot: {
          bugs: 0,
          vulnerabilities: 0,
          securityHotspots: 0,
          codeSmells: 0,
          coveragePercent: 0,
          qualityGate: 'ERROR',
        },
        receipt: errorReceipt,
      };
    }
  }
  const issues = scanLocalSonarIssues(targetDir);
  const snapshot = summarizeSonarMetrics(issues, mode === 'demo' ? 64 : 0);
  return {
    snapshot,
    receipt: {
      status: snapshot.qualityGate,
      source: 'local-analyzer',
      projectKey: sonarClient.getProjectKey(),
      conditions: [
        { metricKey: 'vulnerabilities', status: snapshot.vulnerabilities === 0 ? 'OK' : 'ERROR', actualValue: String(snapshot.vulnerabilities) },
        { metricKey: 'security_hotspots', status: snapshot.securityHotspots === 0 ? 'OK' : 'ERROR', actualValue: String(snapshot.securityHotspots) },
        { metricKey: 'coverage', status: snapshot.coveragePercent >= 80 ? 'OK' : 'ERROR', actualValue: `${snapshot.coveragePercent}%` },
      ],
    },
  };
}

function computeAfterSonarSnapshot(
  before: SonarMetricsSnapshot,
  tasks: readonly LaneTaskResult[],
  mode: 'live' | 'demo',
): SonarMetricsSnapshot {
  // Draft PRs do not modify main; keep live cloud baseline unchanged.
  if (mode === 'live') {
    return before;
  }
  const sonarPassed = tasks.some((t) => t.lane === 'sonar-remediation' && t.status === 'passed');
  const flakyPassed = tasks.some((t) => t.lane === 'flaky-coverage' && t.status === 'passed');
  const bugs = sonarPassed ? 0 : before.bugs;
  const vulnerabilities = sonarPassed ? 0 : before.vulnerabilities;
  const securityHotspots = sonarPassed ? 0 : before.securityHotspots;
  const codeSmells = sonarPassed ? Math.max(0, before.codeSmells - 1) : before.codeSmells;
  const coveragePercent = flakyPassed ? Math.max(before.coveragePercent, 89) : before.coveragePercent;

  return {
    bugs,
    vulnerabilities,
    securityHotspots,
    codeSmells,
    coveragePercent,
    qualityGate:
      bugs === 0 && vulnerabilities === 0 && securityHotspots === 0 && coveragePercent >= 80
        ? 'OK'
        : 'ERROR',
  };
}

function buildMutableShiftState(
  shiftId: string,
  mode: 'live' | 'demo',
  executionMode: ExecutionMode,
  maxConcurrentLanes: number,
  config: NightShiftConfig,
  sonarBefore: SonarMetricsSnapshot,
  killSwitchPath: string,
  authorityContract?: AuthorityContract,
  receipts?: { readonly oracleDigest?: string; readonly sonarReceipt?: SonarQualityGateResult },
): ShiftState {
  const now = nowIso();
  return {
    shiftId,
    mode,
    executionMode,
    maxConcurrentLanes,
    startedAt: now,
    updatedAt: now,
    status: 'running',
    completedSteps: [],
    skippedOnResumeSteps: [],
    tasks: [],
    hookInterceptions: [],
    crashRecoveryEvents: [],
    sonarBefore,
    sonarAfter: sonarBefore,
    totalCostUsd: 0,
    budgetUsd: authorityContract
      ? Math.min(config.authority.maxBudgetUsd, authorityContract.maxBudgetUsd)
      : config.authority.maxBudgetUsd,
    estimatedDevHoursSaved: 0,
    killSwitchActive: isKillSwitchActive(killSwitchPath),
    ...(authorityContract ? { authorityContract } : {}),
    ...(receipts?.oracleDigest ? { oracleDigest: receipts.oracleDigest } : {}),
    ...(receipts?.sonarReceipt ? { sonarReceipt: receipts.sonarReceipt } : {}),
  };
}

function mergeLaneResults(
  state: ShiftState,
  laneResults: readonly LaneTaskResult[],
  stepId: string,
  killSwitchPath: string,
): ShiftState {
  const existingIds = new Set(state.tasks.map((t) => t.taskId));
  const mergedTasks = [
    ...state.tasks,
    ...laneResults.filter((r) => !existingIds.has(r.taskId)),
  ];
  const existingHooks = new Set(state.hookInterceptions.map((h) => h.id));
  const newHooks: HookInterception[] = [];
  for (const r of laneResults) {
    for (const h of r.hookInterceptions) {
      if (!existingHooks.has(h.id)) {
        newHooks.push(h);
      }
    }
  }
  const completedSteps = state.completedSteps.includes(stepId)
    ? state.completedSteps
    : [...state.completedSteps, stepId];
  const totalCostUsd = Number(
    mergedTasks.reduce((sum, task) => sum + task.estimatedCostUsd, 0).toFixed(4),
  );
  const passedCount = mergedTasks.filter((t) => t.status === 'passed').length;

  return {
    ...state,
    updatedAt: nowIso(),
    currentStep: stepId,
    completedSteps,
    tasks: mergedTasks,
    hookInterceptions: [...state.hookInterceptions, ...newHooks],
    sonarAfter: computeAfterSonarSnapshot(state.sonarBefore, mergedTasks, state.mode),
    totalCostUsd,
    estimatedDevHoursSaved: Number((passedCount * 1.4).toFixed(1)),
    killSwitchActive: isKillSwitchActive(killSwitchPath),
  };
}

const STEP_TO_LANE_KEY: Record<(typeof LANE_STEP_IDS)[number], keyof NightShiftConfig['lanes']> = {
  'lane-sonar': 'sonar-remediation',
  'lane-flaky': 'flaky-coverage',
  'lane-deps': 'dep-cve-upgrade',
  'lane-issues': 'issue-to-pr',
};

function buildParallelWorkflow(input: {
  readonly sonarToolName: string;
  readonly flakyToolName: string;
  readonly depsToolName: string;
  readonly issuesToolName: string;
  readonly gatekeeperId: string;
}): AgentWorkflow {
  return {
    id: 'night-shift-4lane-parallel-workflow',
    name: 'Night Shift 4-Lane Parallel Fleet',
    description: 'Disk-checkpointed parallel superstep DAG 4-lane overnight engineering workflow on Omega v1.9.0',
    entryNodeIds: ['start'],
    outputNodeId: 'finish',
    nodes: [
      { id: 'start', kind: 'input' },
      { id: 'lane-sonar', kind: 'tool', config: { tool: input.sonarToolName } },
      { id: 'lane-flaky', kind: 'tool', config: { tool: input.flakyToolName } },
      { id: 'lane-deps', kind: 'tool', config: { tool: input.depsToolName } },
      { id: 'lane-issues', kind: 'tool', config: { tool: input.issuesToolName } },
      { id: 'verifier-gate', kind: 'agent', config: { agentId: input.gatekeeperId, joinInput: 'array' } },
      { id: 'finish', kind: 'output' },
    ],
    edges: [
      { id: 'start-lane-sonar', source: 'start', target: 'lane-sonar', kind: 'next' },
      { id: 'start-lane-flaky', source: 'start', target: 'lane-flaky', kind: 'next' },
      { id: 'start-lane-deps', source: 'start', target: 'lane-deps', kind: 'next' },
      { id: 'start-lane-issues', source: 'start', target: 'lane-issues', kind: 'next' },
      { id: 'lane-sonar-verifier-gate', source: 'lane-sonar', target: 'verifier-gate', kind: 'next' },
      { id: 'lane-flaky-verifier-gate', source: 'lane-flaky', target: 'verifier-gate', kind: 'next' },
      { id: 'lane-deps-verifier-gate', source: 'lane-deps', target: 'verifier-gate', kind: 'next' },
      { id: 'lane-issues-verifier-gate', source: 'lane-issues', target: 'verifier-gate', kind: 'next' },
      { id: 'verifier-gate-finish', source: 'verifier-gate', target: 'finish', kind: 'next' },
    ],
  };
}

function buildPartialParallelCheckpoint(input: {
  readonly shiftId: string;
  readonly superstep: number;
  readonly baseCheckpoint: AgentWorkflowCheckpoint;
  readonly workflowInput: JsonObject;
  readonly startStep?: AgentWorkflowStepResult;
  readonly completedLaneIds: ReadonlySet<string>;
  readonly completedLaneSteps: ReadonlyMap<string, AgentWorkflowStepResult>;
  readonly nodeOutputs: Readonly<Record<string, JsonValue>>;
}): AgentWorkflowCheckpoint | undefined {
  const orderedCompleted = LANE_STEP_IDS.filter((id) => input.completedLaneIds.has(id));
  if (orderedCompleted.length === 0) {
    return undefined;
  }
  const allDone = orderedCompleted.length === LANE_STEP_IDS.length;
  const matchedEdgeSet = new Set<string>(input.baseCheckpoint.matchedEdgeIds);
  for (const laneId of orderedCompleted) {
    matchedEdgeSet.add(`${laneId}-verifier-gate`);
  }
  const stepsList: JsonObject[] = [];
  if (input.startStep) {
    stepsList.push(input.startStep as unknown as JsonObject);
  }
  for (const laneId of orderedCompleted) {
    const step = input.completedLaneSteps.get(laneId);
    if (step) {
      stepsList.push(step as unknown as JsonObject);
    }
  }
  const fingerprint = (input.baseCheckpoint as { readonly graphFingerprint?: string }).graphFingerprint;
  return {
    id: `partial_${input.shiftId}_s${input.superstep}_${orderedCompleted.length}`,
    phase: allDone ? 'after_superstep' : 'failed',
    superstep: input.superstep,
    createdAt: nowIso(),
    completedNodeIds: ['start', ...orderedCompleted],
    scheduledNodeIds: ['start', ...LANE_STEP_IDS],
    matchedEdgeIds: [...matchedEdgeSet],
    nextNodeIds: allDone ? ['verifier-gate'] : [],
    state: {
      input: input.workflowInput,
      nodes: { ...input.nodeOutputs },
      steps: stepsList,
    },
    ...(fingerprint ? { graphFingerprint: fingerprint } : {}),
  } as AgentWorkflowCheckpoint;
}

function buildNightShiftWorkflowGraph(input: {
  readonly config: NightShiftConfig;
  readonly executionMode: ExecutionMode;
  readonly killSwitchPath: string;
  readonly laneContext: LaneRunContext;
  readonly getState: () => ShiftState;
  readonly updateState: (next: ShiftState) => void;
  readonly recordStepRun: (stepId: string) => void;
  readonly recordLearning: (lane: string, taskId: string, summary: string, outcome: string) => Promise<void>;
}) {
  let reservedCostUsd = 0;

  const makeLaneTool = (
    name: string,
    stepId: LaneStepId,
    runnerFn: (ctx: LaneRunContext) => Promise<LaneTaskResult[]>,
  ) =>
    tool({
      name,
      description: `Execute Night Shift ${stepId} lane in isolated sandbox`,
      inputSchema: { type: 'object', additionalProperties: true },
      execute: async () => {
        if (isKillSwitchActive(input.killSwitchPath)) {
          throw new Error('KILL_SWITCH_ACTIVE: Halted lane execution.');
        }
        const laneKey = STEP_TO_LANE_KEY[stepId];
        if (!input.config.lanes[laneKey].enabled) {
          input.laneContext.logger.info('lane_disabled', `Skipping disabled lane ${stepId}.`, {
            lane: laneKey,
          });
          return { stepId, tasksCompleted: 0, passed: 0, needsHuman: 0, outcome: 'disabled' };
        }
        const cost = TASK_COST_USD[stepId];
        let laneReservation = 0;
        const reserveTask = (): boolean => {
          const currentState = input.getState();
          const projectedSpend = Number((currentState.totalCostUsd + reservedCostUsd + cost).toFixed(4));
          if (projectedSpend <= currentState.budgetUsd) {
            laneReservation = Number((laneReservation + cost).toFixed(4));
            reservedCostUsd = Number((reservedCostUsd + cost).toFixed(4));
            return true;
          }
          input.laneContext.logger.warn(
            'budget_cap_reached',
            `Skipping ${stepId} task: projected spend ($${projectedSpend.toFixed(2)}) exceeds maxBudgetUsd ($${currentState.budgetUsd.toFixed(2)}).`,
            {
              lane: laneKey,
              data: {
                stepId,
                totalCostUsd: currentState.totalCostUsd,
                reservedCostUsd,
                budgetUsd: currentState.budgetUsd,
              },
            },
          );
          return false;
        };
        if (!reserveTask()) {
          return { stepId, tasksCompleted: 0, passed: 0, needsHuman: 0, outcome: 'budget_exceeded' };
        }
        const releaseReservation = (): void => {
          reservedCostUsd = Number((reservedCostUsd - laneReservation).toFixed(4));
          laneReservation = 0;
        };

        try {
          input.recordStepRun(stepId);
          const results = await runnerFn({
            ...input.laneContext,
            reserveAdditionalTask: reserveTask,
            currentSpendUsd: () => input.getState().totalCostUsd + reservedCostUsd - cost,
          });
          const nextState = mergeLaneResults(input.getState(), results, stepId, input.killSwitchPath);
          input.updateState(nextState);
          releaseReservation();
          for (const task of results) {
            await input.recordLearning(task.lane, task.taskId, task.summary, task.status);
          }
          return {
            stepId,
            tasksCompleted: results.length,
            passed: results.filter((r) => r.status === 'passed').length,
            needsHuman: results.filter((r) => r.status === 'needs_human' || r.status === 'skipped').length,
            outcome: 'executed',
          };
        } finally {
          releaseReservation();
        }
      },
    });

  const sonarTool = makeLaneTool('run_sonar_lane', 'lane-sonar', runSonarRemediationLane);
  const flakyTool = makeLaneTool('run_flaky_lane', 'lane-flaky', runFlakyCoverageLane);
  const depsTool = makeLaneTool('run_deps_lane', 'lane-deps', runDepCveUpgradeLane);
  const issuesTool = makeLaneTool('run_issues_lane', 'lane-issues', runIssueToPrLane);

  const liveModel = resolveLiveModelProvider(input.laneContext.mode);

  const gatekeeperAgent = agent({
    id: 'nightshift-gatekeeper',
    name: 'Gatekeeper',
    model: liveModel.modelId,
    tools: [],
    instructions: 'Verify all 4 overnight lanes produced mechanical proof and summarize shift admission status.',
  });

  const workflow: AgentWorkflow =
    input.executionMode === 'parallel'
      ? buildParallelWorkflow({
          sonarToolName: sonarTool.name,
          flakyToolName: flakyTool.name,
          depsToolName: depsTool.name,
          issuesToolName: issuesTool.name,
          gatekeeperId: gatekeeperAgent.spec.id,
        })
      : defineWorkflow({
          id: 'night-shift-4lane-workflow',
          name: 'Night Shift 4-Lane Autonomous Fleet',
          description: 'Disk-checkpointed 4-lane overnight engineering workflow on Omega v1.9.0',
          steps: [
            inputStep('start'),
            toolStep('lane-sonar', sonarTool),
            toolStep('lane-flaky', flakyTool),
            toolStep('lane-deps', depsTool),
            toolStep('lane-issues', issuesTool),
            agentStep('verifier-gate', gatekeeperAgent),
            outputStep('finish'),
          ],
        }).workflow;

  const app = createOmega({
    agents: [gatekeeperAgent],
    tools: [sonarTool, flakyTool, depsTool, issuesTool],
    providers: liveModel.providers.length > 0 ? liveModel.providers : undefined,
  });

  return { workflow, app, gatekeeperSpec: gatekeeperAgent.spec };
}

async function executeWorkflow(
  options: OrchestratorRunOptions,
  existingBundle?: PersistedShiftBundle,
): Promise<PersistedShiftBundle> {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  loadDotEnv(path.join(repoRoot, '.env'));
  const config = loadConfig(options.configPath);
  const mode = options.mode ?? existingBundle?.state.mode ?? 'demo';
  if (existingBundle && existingBundle.state.mode !== mode) {
    throw new Error('Cannot resume a shift in a different execution environment.');
  }
  const executionMode = resolveExecutionMode(options, config, existingBundle);
  const targetDir = path.resolve(
    options.targetDir ?? (mode === 'demo' ? path.join(repoRoot, 'demo-target') : repoRoot),
  );
  const loadedContract =
    existingBundle?.state.authorityContract ??
    options.authorityContract ??
    loadAuthorityContract(repoRoot, mode);
  if (!loadedContract && fs.existsSync(getAuthorityContractPath(repoRoot, mode))) {
    throw new Error('Invalid authority contract. Review and re-lock the contract before starting a shift.');
  }
  const authorityContract =
    loadedContract ??
    buildAuthorityContract({
      repoRoot,
      targetDir,
      mode,
      config,
      locked: true,
    });
  if (!canDispatchWorkers(authorityContract) || (authorityContract.mode ?? 'demo') !== mode) {
    throw new Error('Authority contract does not permit worker dispatch in this mode.');
  }
  const configuredMaxConcurrent = Math.min(
    options.maxConcurrentLanes ?? LANE_STEP_IDS.length,
    authorityContract.maxConcurrentLanes,
    config.authority.maxConcurrentLanes,
  );
  const maxConcurrentLanes =
    executionMode === 'parallel' ? Math.max(1, Math.min(configuredMaxConcurrent, LANE_STEP_IDS.length)) : 1;
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, config.authority.checkpointDir));
  const logPath = path.resolve(options.logPath ?? path.join(repoRoot, config.reporting.logFile));
  const killSwitchPath = path.resolve(repoRoot, config.authority.killSwitchPath);
  const shiftId = existingBundle?.shiftId ?? options.shiftId ?? generateShiftId(mode);

  const logger = new ShiftLogger(logPath);
  const sonarClient = new SonarClient(
    mode === 'demo'
      ? { ...config.sonar, token: '', publicProject: false }
      : { ...config.sonar, publicProject: true },
  );
  const oracleDigest = captureOracle(repoRoot).digest;
  const teamBundle = createNightShiftTeam({
    memoryPath: path.join(checkpointDir, 'shift-memory.json'),
    killSwitchPath,
  });

  const laneContext: LaneRunContext = {
    shiftId,
    mode,
    targetDir,
    repoRoot,
    worktreeRoot: path.join(repoRoot, config.authority.worktreeRoot),
    checkpointDir,
    logger,
    sonarClient,
    tirionCommand: config.tirion.command,
    timeoutMs: config.tirion.timeoutMs,
    cleanupWorktrees: options.cleanupWorktrees ?? true,
    killSwitchPath,
    stressRuns: config.lanes['flaky-coverage'].stressRuns,
    maxTasksPerShift: {
      'sonar-remediation': config.lanes['sonar-remediation'].maxTasksPerShift,
      'flaky-coverage': config.lanes['flaky-coverage'].maxTasksPerShift,
      'dep-cve-upgrade': config.lanes['dep-cve-upgrade'].maxTasksPerShift,
      'issue-to-pr': config.lanes['issue-to-pr'].maxTasksPerShift,
    },
    maxIterationsPerTask: Math.min(authorityContract.maxIterationsPerTask, config.authority.maxIterationsPerTask),
    browserVerify: config.browserVerify,
    authorityContract,
  };

  let state: ShiftState;
  if (existingBundle) {
    state = {
      ...existingBundle.state,
      maxConcurrentLanes,
      budgetUsd: Math.min(existingBundle.state.budgetUsd, config.authority.maxBudgetUsd, authorityContract.maxBudgetUsd),
      status: 'running',
      updatedAt: nowIso(),
      killSwitchActive: isKillSwitchActive(killSwitchPath),
      authorityContract,
      oracleDigest,
    };
  } else {
    const initialSonar = await resolveInitialSonarSnapshot(sonarClient, targetDir, mode, logger);
    state = buildMutableShiftState(
      shiftId,
      mode,
      executionMode,
      maxConcurrentLanes,
      config,
      initialSonar.snapshot,
      killSwitchPath,
      authorityContract,
      { oracleDigest, sonarReceipt: initialSonar.receipt },
    );
  }

  const checkpoints: AgentWorkflowCheckpoint[] = existingBundle ? [...existingBundle.checkpoints] : [];
  let steps: AgentWorkflowStepResult[] = existingBundle ? [...existingBundle.steps] : [];
  const executedStepCounts: Record<string, number> = existingBundle
    ? { ...existingBundle.executedStepCounts }
    : {};

  const persist = (latestCheckpoint?: AgentWorkflowCheckpoint): PersistedShiftBundle => {
    const effectiveCheckpoint = latestCheckpoint ?? checkpoints[checkpoints.length - 1];
    if (effectiveCheckpoint) {
      const checkpointDigest = crypto
        .createHash('sha256')
        .update(JSON.stringify(effectiveCheckpoint))
        .digest('hex');
      state = { ...state, checkpointDigest };
    }
    const bundle: PersistedShiftBundle = {
      shiftId,
      state,
      latestCheckpoint: effectiveCheckpoint,
      checkpoints,
      steps,
      executedStepCounts,
    };
    savePersistedShift(checkpointDir, bundle);
    options.onStateChange?.(state);
    return bundle;
  };

  const workflowInput: JsonObject = {
    shiftId,
    mode,
    executionMode,
    targetDir,
  };

  let baseSuperstepCheckpoint: AgentWorkflowCheckpoint | undefined =
    existingBundle?.latestCheckpoint && existingBundle.latestCheckpoint.completedNodeIds.includes('start')
      ? existingBundle.latestCheckpoint
      : undefined;
  let startStepRecord: AgentWorkflowStepResult | undefined = existingBundle?.steps.find(
    (s) => s.nodeId === 'start',
  );
  const completedLaneIds = new Set<string>(
    existingBundle?.latestCheckpoint?.completedNodeIds.filter(isLaneStepId) ?? [],
  );
  const completedLaneSteps = new Map<string, AgentWorkflowStepResult>(
    (existingBundle?.steps ?? [])
      .filter((s) => isLaneStepId(s.nodeId) && s.status === 'succeeded')
      .map((s) => [s.nodeId, s]),
  );
  const existingNodesObj = isPlainRecord(existingBundle?.latestCheckpoint?.state?.nodes)
    ? (existingBundle.latestCheckpoint.state.nodes as Record<string, JsonValue>)
    : {};
  const parallelNodeOutputs: Record<string, JsonValue> = { ...existingNodesObj };

  const persistCrashAndExit = (cp: AgentWorkflowCheckpoint, stepId: string): never => {
    const crashEvent: CrashRecoveryEvent = {
      timestamp: nowIso(),
      kind: 'process_killed',
      superstep: cp.superstep,
      stepId,
      detail: `Simulated SIGKILL injected immediately after checkpointing "${stepId}".`,
    };
    state = {
      ...state,
      status: 'crashed',
      updatedAt: nowIso(),
      crashRecoveryEvents: [...state.crashRecoveryEvents, crashEvent],
    };
    logger.error('simulated_sigkill', crashEvent.detail, { data: { shiftId, step: stepId, executionMode } });
    persist(cp);
    process.exit(137);
  };

  const { workflow, app, gatekeeperSpec } = buildNightShiftWorkflowGraph({
    config,
    executionMode,
    killSwitchPath,
    laneContext,
    getState: () => state,
    updateState: (next) => {
      state = next;
    },
    recordStepRun: (stepId) => {
      executedStepCounts[stepId] = (executedStepCounts[stepId] ?? 0) + 1;
    },
    recordLearning: async (lane, taskId, summary, outcome) => {
      await teamBundle.recordShiftLearning({ lane, taskId, summary, outcome });
    },
  });

  const handleParallelStepFinished = (
    nodeId: string,
    stepResult: AgentWorkflowStepResult,
    superstep: number,
  ): void => {
    if (executionMode !== 'parallel') {
      return;
    }
    if (nodeId === 'start') {
      startStepRecord = stepResult;
      parallelNodeOutputs.start = (stepResult.output ?? null) as JsonValue;
      return;
    }
    if (!isLaneStepId(nodeId) || stepResult.status !== 'succeeded') {
      return;
    }
    completedLaneIds.add(nodeId);
    completedLaneSteps.set(nodeId, stepResult);
    parallelNodeOutputs[nodeId] = (stepResult.output ?? null) as JsonValue;
    if (!baseSuperstepCheckpoint) {
      return;
    }
    const partialCp = buildPartialParallelCheckpoint({
      shiftId,
      superstep,
      baseCheckpoint: baseSuperstepCheckpoint,
      workflowInput,
      startStep: startStepRecord,
      completedLaneIds,
      completedLaneSteps,
      nodeOutputs: parallelNodeOutputs,
    });
    if (!partialCp) {
      return;
    }
    steps = [...(startStepRecord ? [startStepRecord] : []), ...completedLaneSteps.values()];
    persist(partialCp);
    if (options.crashAfterStep === nodeId) {
      persistCrashAndExit(partialCp, nodeId);
    }
  };

  const runStore = new FileWorkflowRunStore(path.join(checkpointDir, 'omega-workflow-runs.json'));
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    agents: [gatekeeperSpec],
    journal: false,
    durability: 'sync',
    maxConcurrency: maxConcurrentLanes,
    onEvent: async (event) => {
      if (event.kind === 'workflow.step.finished' && event.nodeId && event.step) {
        handleParallelStepFinished(event.nodeId, event.step, event.superstep ?? 1);
        return;
      }
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        const cp = event.checkpoint;
        checkpoints.push(cp);
        if (executionMode === 'parallel' && cp.superstep === 0 && cp.completedNodeIds.includes('start')) {
          baseSuperstepCheckpoint = cp;
        }
        const lastCompleted = cp.completedNodeIds[cp.completedNodeIds.length - 1] ?? 'start';
        const recoveryEvent: CrashRecoveryEvent = {
          timestamp: nowIso(),
          kind: 'checkpoint_saved',
          superstep: cp.superstep,
          stepId: lastCompleted,
          detail: `Omega superstep ${cp.superstep} checkpoint persisted (${cp.completedNodeIds.length} nodes complete).`,
        };
        state = {
          ...state,
          updatedAt: nowIso(),
          crashRecoveryEvents: [...state.crashRecoveryEvents, recoveryEvent],
        };
        logger.checkpoint('omega_checkpoint', recoveryEvent.detail, {
          data: { shiftId, superstep: cp.superstep, completedNodeIds: cp.completedNodeIds, executionMode },
        });
        persist(cp);

        if (options.crashAfterStep && cp.completedNodeIds.includes(options.crashAfterStep)) {
          persistCrashAndExit(cp, options.crashAfterStep);
        }
      }
    },
  });

  const finalizeKillSwitchHalt = (): PersistedShiftBundle => {
    state = {
      ...state,
      status: 'halted_kill_switch',
      killSwitchActive: true,
      formalVerification: computeFormalVerificationSummary(repoRoot),
      endedAt: nowIso(),
      updatedAt: nowIso(),
    };
    logger.warn('shift_halted_kill_switch', `Halted Night Shift ${shiftId}: kill switch active at ${killSwitchPath}.`, {
      data: { shiftId, killSwitchPath },
    });
    return persist();
  };

  if (isKillSwitchActive(killSwitchPath)) {
    return finalizeKillSwitchHalt();
  }

  const handleFailedWorkflow = (
    outputSteps: readonly AgentWorkflowStepResult[],
    label: string,
  ): PersistedShiftBundle | undefined => {
    if (isKillSwitchActive(killSwitchPath)) {
      return finalizeKillSwitchHalt();
    }
    state = {
      ...state,
      status: 'failed',
      endedAt: nowIso(),
      updatedAt: nowIso(),
    };
    persist();
    const failedStep = outputSteps.find((s) => s.status === 'failed');
    throw new Error(`${label} failed at ${failedStep?.nodeId ?? 'unknown'}: ${failedStep?.error ?? 'unknown error'}`);
  };

  if (existingBundle?.latestCheckpoint) {
    const cp = existingBundle.latestCheckpoint;
    const skippedSteps = LANE_STEP_IDS.filter((id) => cp.completedNodeIds.includes(id));
    const resumeEvent: CrashRecoveryEvent = {
      timestamp: nowIso(),
      kind: 'resumed_from_disk',
      superstep: cp.superstep,
      stepId: cp.nextNodeIds[0] ?? 'finish',
      detail: `Resumed shift ${shiftId} from Omega checkpoint superstep ${cp.superstep}; skipping ${skippedSteps.length} completed lane(s): ${skippedSteps.join(', ')}.`,
    };
    const skippedEvents: CrashRecoveryEvent[] = skippedSteps.map((stepId) => ({
      timestamp: nowIso(),
      kind: 'step_skipped',
      superstep: cp.superstep,
      stepId,
      detail: `Skipped already-completed step "${stepId}" (0 duplicate work).`,
    }));

    state = {
      ...state,
      skippedOnResumeSteps: [...new Set([...state.skippedOnResumeSteps, ...skippedSteps])],
      crashRecoveryEvents: [...state.crashRecoveryEvents, resumeEvent, ...skippedEvents],
    };
    logger.checkpoint('omega_resume', resumeEvent.detail, {
      data: { shiftId, skippedSteps, nextNodeIds: cp.nextNodeIds },
    });

    const output = await runner.resume(
      workflow,
      { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      {
        checkpoint: cp,
        previousSteps: existingBundle.steps,
        previousCheckpoints: existingBundle.checkpoints,
      },
    );
    steps = [...output.steps];
    if (output.status === 'failed') {
      const halted = handleFailedWorkflow(output.steps, 'Resumed workflow');
      if (halted) return halted;
    }
    await runStore.save({
      workflow,
      input: { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      run: output,
      metadata: { shiftId, resumed: true, executionMode, maxConcurrentLanes },
    });
  } else {
    logger.info('shift_start', `Starting Night Shift ${shiftId} in ${mode} mode (${executionMode}, maxConcurrency=${maxConcurrentLanes})`, {
      data: { shiftId, mode, executionMode, maxConcurrentLanes, targetDir },
    });
    const output = await runner.run(workflow, {
      input: workflowInput,
      sessionId: shiftId,
      workspaceId: 'night-shift',
    });
    steps = [...output.steps];
    if (output.status === 'failed') {
      const halted = handleFailedWorkflow(output.steps, 'Workflow');
      if (halted) return halted;
    }
    await runStore.save({
      workflow,
      input: { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      run: output,
      metadata: { shiftId, resumed: false, executionMode, maxConcurrentLanes },
    });
  }

  const formalVerification = computeFormalVerificationSummary(repoRoot);
  const morningDecisions = buildMorningDecisions(state, repoRoot);

  state = {
    ...state,
    status: isKillSwitchActive(killSwitchPath) ? 'halted_kill_switch' : 'completed',
    killSwitchActive: isKillSwitchActive(killSwitchPath),
    formalVerification,
    morningDecisions,
    endedAt: nowIso(),
    updatedAt: nowIso(),
  };

  logger.info(
    'shift_complete',
    `Night Shift ${shiftId} finished (${state.tasks.filter((t) => t.status === 'passed').length} passed, ${state.tasks.filter((t) => t.status === 'needs_human' || t.status === 'skipped').length} escalated/skipped, ${state.hookInterceptions.length} hooks blocked)`,
    { data: { shiftId, totalCostUsd: state.totalCostUsd, qualityGate: state.sonarAfter.qualityGate } },
  );

  return persist();
}

export async function runNightShift(options: OrchestratorRunOptions = {}): Promise<PersistedShiftBundle> {
  return executeWorkflow(options);
}

export async function resumeNightShift(
  shiftId?: string,
  options: OrchestratorRunOptions = {},
): Promise<PersistedShiftBundle> {
  const config = loadConfig(options.configPath);
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, config.authority.checkpointDir));
  const existing = loadPersistedShift(checkpointDir, shiftId);
  if (!existing) {
    throw new Error(`No persisted Night Shift checkpoint found in ${checkpointDir}${shiftId ? ` for ${shiftId}` : ''}.`);
  }
  return executeWorkflow({ ...options, shiftId: existing.shiftId }, existing);
}
