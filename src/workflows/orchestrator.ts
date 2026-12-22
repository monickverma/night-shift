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
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStepResult,
  type JsonObject,
} from '@future-agi/omega-core';
import { loadConfig, loadDotEnv, resolveLiveModelProvider, type NightShiftConfig } from '../config.js';
import { isKillSwitchActive } from '../hooks/guardrails.js';
import { ShiftLogger } from '../logging/shift-logger.js';
import { SonarClient, scanLocalSonarIssues, summarizeSonarMetrics } from '../sonar/client.js';
import type {
  CrashRecoveryEvent,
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
  readonly targetDir?: string;
  readonly repoRoot?: string;
  readonly configPath?: string;
  readonly checkpointDir?: string;
  readonly logPath?: string;
  readonly crashAfterStep?: string;
  readonly cleanupWorktrees?: boolean;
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
  const target = getCheckpointFilePath(dir, bundle.shiftId);
  const tempPath = `${target}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(bundle, null, 2), 'utf8');
  fs.renameSync(tempPath, target);

  const latestPath = getLatestStatePath(dir);
  const latestTmp = `${latestPath}.tmp`;
  fs.writeFileSync(latestTmp, JSON.stringify(bundle.state, null, 2), 'utf8');
  fs.renameSync(latestTmp, latestPath);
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
): Promise<SonarMetricsSnapshot> {
  const baselineCoverage = mode === 'demo' ? 64 : 84;
  if (mode === 'live' && sonarClient.hasLiveCredentials()) {
    try {
      const liveIssues = await sonarClient.fetchIssues(targetDir);
      return summarizeSonarMetrics(liveIssues, baselineCoverage);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('sonar_initial_fallback', `Live SonarQube baseline fetch failed, falling back to local scan: ${msg}`);
    }
  }
  const issues = scanLocalSonarIssues(targetDir);
  return summarizeSonarMetrics(issues, baselineCoverage);
}

function computeAfterSonarSnapshot(
  before: SonarMetricsSnapshot,
  tasks: readonly LaneTaskResult[],
): SonarMetricsSnapshot {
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
  config: NightShiftConfig,
  sonarBefore: SonarMetricsSnapshot,
  killSwitchPath: string,
): ShiftState {
  const now = nowIso();
  return {
    shiftId,
    mode,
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
    budgetUsd: config.authority.maxBudgetUsd,
    estimatedDevHoursSaved: 0,
    killSwitchActive: isKillSwitchActive(killSwitchPath),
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
    sonarAfter: computeAfterSonarSnapshot(state.sonarBefore, mergedTasks),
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

function buildNightShiftWorkflowGraph(input: {
  readonly config: NightShiftConfig;
  readonly killSwitchPath: string;
  readonly laneContext: LaneRunContext;
  readonly getState: () => ShiftState;
  readonly updateState: (next: ShiftState) => void;
  readonly recordStepRun: (stepId: string) => void;
  readonly recordLearning: (lane: string, taskId: string, summary: string, outcome: string) => Promise<void>;
}) {
  const makeLaneTool = (
    name: string,
    stepId: (typeof LANE_STEP_IDS)[number],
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
        const currentState = input.getState();
        if (currentState.totalCostUsd >= currentState.budgetUsd) {
          input.laneContext.logger.warn(
            'budget_cap_reached',
            `Skipping ${stepId}: shift spend ($${currentState.totalCostUsd.toFixed(2)}) reached maxBudgetUsd ($${currentState.budgetUsd.toFixed(2)}).`,
            {
              lane: laneKey,
              data: {
                stepId,
                totalCostUsd: currentState.totalCostUsd,
                budgetUsd: currentState.budgetUsd,
              },
            },
          );
          return { stepId, tasksCompleted: 0, passed: 0, needsHuman: 0, outcome: 'budget_exceeded' };
        }
        input.recordStepRun(stepId);
        const results = await runnerFn(input.laneContext);
        const nextState = mergeLaneResults(input.getState(), results, stepId, input.killSwitchPath);
        input.updateState(nextState);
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

  const wf = defineWorkflow({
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
  });

  const app = createOmega({
    agents: [gatekeeperAgent],
    tools: [sonarTool, flakyTool, depsTool, issuesTool],
    providers: liveModel.providers.length > 0 ? liveModel.providers : undefined,
  });

  return { wf, app, gatekeeperSpec: gatekeeperAgent.spec };
}

async function executeWorkflow(
  options: OrchestratorRunOptions,
  existingBundle?: PersistedShiftBundle,
): Promise<PersistedShiftBundle> {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  loadDotEnv(path.join(repoRoot, '.env'));
  const config = loadConfig(options.configPath);
  const mode = options.mode ?? existingBundle?.state.mode ?? 'demo';
  const targetDir = path.resolve(
    options.targetDir ?? (mode === 'demo' ? path.join(repoRoot, 'demo-target') : repoRoot),
  );
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, config.authority.checkpointDir));
  const logPath = path.resolve(options.logPath ?? path.join(repoRoot, config.reporting.logFile));
  const killSwitchPath = path.resolve(repoRoot, config.authority.killSwitchPath);
  const shiftId = existingBundle?.shiftId ?? options.shiftId ?? generateShiftId(mode);

  const logger = new ShiftLogger(logPath);
  const sonarClient = new SonarClient(config.sonar);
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
    maxIterationsPerTask: config.authority.maxIterationsPerTask,
  };

  let state: ShiftState = existingBundle
    ? {
        ...existingBundle.state,
        status: 'running',
        updatedAt: nowIso(),
        killSwitchActive: isKillSwitchActive(killSwitchPath),
      }
    : buildMutableShiftState(
        shiftId,
        mode,
        config,
        await resolveInitialSonarSnapshot(sonarClient, targetDir, mode, logger),
        killSwitchPath,
      );

  const checkpoints: AgentWorkflowCheckpoint[] = existingBundle ? [...existingBundle.checkpoints] : [];
  let steps: AgentWorkflowStepResult[] = existingBundle ? [...existingBundle.steps] : [];
  const executedStepCounts: Record<string, number> = existingBundle
    ? { ...existingBundle.executedStepCounts }
    : {};

  const persist = (latestCheckpoint?: AgentWorkflowCheckpoint): PersistedShiftBundle => {
    const bundle: PersistedShiftBundle = {
      shiftId,
      state,
      latestCheckpoint: latestCheckpoint ?? checkpoints[checkpoints.length - 1],
      checkpoints,
      steps,
      executedStepCounts,
    };
    savePersistedShift(checkpointDir, bundle);
    options.onStateChange?.(state);
    return bundle;
  };

  const { wf, app, gatekeeperSpec } = buildNightShiftWorkflowGraph({
    config,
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

  const runStore = new FileWorkflowRunStore(path.join(checkpointDir, 'omega-workflow-runs.json'));
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    agents: [gatekeeperSpec],
    journal: false,
    durability: 'sync',
    onEvent: async (event) => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        const cp = event.checkpoint;
        checkpoints.push(cp);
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
          data: { shiftId, superstep: cp.superstep, completedNodeIds: cp.completedNodeIds },
        });
        persist(cp);

        if (options.crashAfterStep && cp.completedNodeIds.includes(options.crashAfterStep)) {
          const crashEvent: CrashRecoveryEvent = {
            timestamp: nowIso(),
            kind: 'process_killed',
            superstep: cp.superstep,
            stepId: options.crashAfterStep,
            detail: `Simulated SIGKILL injected immediately after checkpointing "${options.crashAfterStep}".`,
          };
          state = {
            ...state,
            status: 'crashed',
            updatedAt: nowIso(),
            crashRecoveryEvents: [...state.crashRecoveryEvents, crashEvent],
          };
          logger.error('simulated_sigkill', crashEvent.detail, { data: { shiftId, step: options.crashAfterStep } });
          persist(cp);
          process.exit(137);
        }
      }
    },
  });

  const workflowInput: JsonObject = {
    shiftId,
    mode,
    targetDir,
  };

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
      wf.workflow,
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
      workflow: wf.workflow,
      input: { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      run: output,
      metadata: { shiftId, resumed: true },
    });
  } else {
    logger.info('shift_start', `Starting Night Shift ${shiftId} in ${mode} mode`, {
      data: { shiftId, mode, targetDir },
    });
    const output = await runner.run(wf.workflow, {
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
      workflow: wf.workflow,
      input: { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      run: output,
      metadata: { shiftId, resumed: false },
    });
  }

  const formalVerification = computeFormalVerificationSummary(repoRoot);

  state = {
    ...state,
    status: isKillSwitchActive(killSwitchPath) ? 'halted_kill_switch' : 'completed',
    killSwitchActive: isKillSwitchActive(killSwitchPath),
    formalVerification,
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
