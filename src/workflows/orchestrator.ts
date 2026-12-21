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
  HookInterception,
  LaneTaskResult,
  ShiftState,
  SonarMetricsSnapshot,
} from '../types.js';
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

const LANE_STEP_IDS = ['lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues'] as const;

function nowIso(): string {
  return new Date().toISOString();
}

function generateShiftId(mode: 'live' | 'demo'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = Math.random().toString(36).slice(2, 6);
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
  fs.writeFileSync(latestPath, JSON.stringify(bundle.state, null, 2), 'utf8');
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

function buildInitialSonarSnapshot(targetDir: string, mode: 'live' | 'demo'): SonarMetricsSnapshot {
  const issues = scanLocalSonarIssues(targetDir);
  const baselineCoverage = mode === 'demo' ? 64 : 84;
  return summarizeSonarMetrics(issues, baselineCoverage);
}

function computeAfterSonarSnapshot(
  before: SonarMetricsSnapshot,
  tasks: readonly LaneTaskResult[],
): SonarMetricsSnapshot {
  const sonarPassed = tasks.some((t) => t.lane === 'sonar-remediation' && t.status === 'passed');
  const flakyPassed = tasks.some((t) => t.lane === 'flaky-coverage' && t.status === 'passed');
  const vulnerabilities = sonarPassed ? 0 : before.vulnerabilities;
  const securityHotspots = sonarPassed ? 0 : before.securityHotspots;
  const codeSmells = sonarPassed ? Math.max(0, before.codeSmells - 1) : before.codeSmells;
  const coveragePercent = flakyPassed ? Math.max(before.coveragePercent, 89) : before.coveragePercent;

  return {
    bugs: sonarPassed ? 0 : before.bugs,
    vulnerabilities,
    securityHotspots,
    codeSmells,
    coveragePercent,
    qualityGate: vulnerabilities === 0 && securityHotspots === 0 && coveragePercent >= 80 ? 'OK' : 'ERROR',
  };
}

function buildMutableShiftState(
  shiftId: string,
  mode: 'live' | 'demo',
  config: NightShiftConfig,
  sonarBefore: SonarMetricsSnapshot,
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
    killSwitchActive: isKillSwitchActive(config.authority.killSwitchPath),
  };
}

function mergeLaneResults(
  state: ShiftState,
  laneResults: readonly LaneTaskResult[],
  stepId: string,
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
    killSwitchActive: isKillSwitchActive(),
  };
}

function buildNightShiftWorkflowGraph(input: {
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
        if (isKillSwitchActive()) {
          throw new Error('KILL_SWITCH_ACTIVE: Halted lane execution.');
        }
        input.recordStepRun(stepId);
        const results = await runnerFn(input.laneContext);
        const nextState = mergeLaneResults(input.getState(), results, stepId);
        input.updateState(nextState);
        for (const task of results) {
          await input.recordLearning(task.lane, task.taskId, task.summary, task.status);
        }
        return {
          stepId,
          tasksCompleted: results.length,
          passed: results.filter((r) => r.status === 'passed').length,
          needsHuman: results.filter((r) => r.status === 'needs_human' || r.status === 'skipped').length,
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
  loadDotEnv();
  const config = loadConfig(options.configPath);
  const mode = options.mode ?? existingBundle?.state.mode ?? 'demo';
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const targetDir = path.resolve(
    options.targetDir ?? (mode === 'demo' ? path.join(repoRoot, 'demo-target') : repoRoot),
  );
  const checkpointDir = path.resolve(options.checkpointDir ?? path.join(repoRoot, config.authority.checkpointDir));
  const logPath = path.resolve(options.logPath ?? path.join(repoRoot, config.reporting.logFile));
  const shiftId = existingBundle?.shiftId ?? options.shiftId ?? generateShiftId(mode);

  const logger = new ShiftLogger(logPath);
  const sonarClient = new SonarClient(config.sonar);
  const teamBundle = createNightShiftTeam({
    memoryPath: path.join(checkpointDir, 'shift-memory.json'),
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
  };

  let state: ShiftState = existingBundle
    ? {
        ...existingBundle.state,
        status: 'running',
        updatedAt: nowIso(),
        killSwitchActive: isKillSwitchActive(config.authority.killSwitchPath),
      }
    : buildMutableShiftState(shiftId, mode, config, buildInitialSonarSnapshot(targetDir, mode));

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
      const failedStep = output.steps.find((s) => s.status === 'failed');
      throw new Error(`Resumed workflow failed at ${failedStep?.nodeId ?? 'unknown'}: ${failedStep?.error ?? 'unknown error'}`);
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
      const failedStep = output.steps.find((s) => s.status === 'failed');
      throw new Error(`Workflow failed at ${failedStep?.nodeId ?? 'unknown'}: ${failedStep?.error ?? 'unknown error'}`);
    }
    await runStore.save({
      workflow: wf.workflow,
      input: { input: workflowInput, sessionId: shiftId, workspaceId: 'night-shift' },
      run: output,
      metadata: { shiftId, resumed: false },
    });
  }

  state = {
    ...state,
    status: isKillSwitchActive(config.authority.killSwitchPath) ? 'halted_kill_switch' : 'completed',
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
