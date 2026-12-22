import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateGuardrailHook, isInsideDirectory, isKillSwitchActive, type GuardrailResult } from '../hooks/guardrails.js';
import { runTirionInSandbox, type TirionWorkerOptions, type TirionWorkerResult } from '../sandbox/tirion-worker.js';
import { getWorktreeDiff } from '../sandbox/worktree.js';
import type { BrainHandsLoopEntry, HookInterception, LaneId, LaneTaskResult, ShiftState } from '../types.js';
import type { DashboardLogLine, LogStreamHub } from './log-stream.js';

export type DirectiveStatus = 'queued' | 'dispatched' | 'blocked_hook' | 'completed' | 'failed';

export interface ThreadDirective {
  readonly id: string;
  readonly taskId: string;
  readonly lane: LaneId;
  readonly instruction: string;
  readonly status: DirectiveStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly guardrailRuleId?: string;
  readonly guardrailReason?: string;
  readonly dispatchSessionId?: string;
  readonly dispatchOutput?: string;
  readonly dispatchExitCode?: number;
  readonly dispatchError?: string;
}

export interface ThreadDetailPayload {
  readonly task: LaneTaskResult;
  readonly worktree: {
    readonly branch?: string;
    readonly worktreePath?: string;
    readonly confined: boolean;
    readonly diffSource: 'live_git' | 'snapshot' | 'none';
    readonly diffPreview: string;
  };
  readonly loopTrace: readonly BrainHandsLoopEntry[];
  readonly hookInterceptions: readonly HookInterception[];
  readonly logs: readonly DashboardLogLine[];
  readonly directives: readonly ThreadDirective[];
}

export type WorkerDispatcher = (options: TirionWorkerOptions) => Promise<TirionWorkerResult>;

export interface SteerThreadOutcome {
  readonly statusCode: 201 | 403 | 409 | 423;
  readonly body: {
    readonly directive?: ThreadDirective;
    readonly guardrail?: GuardrailResult;
    readonly ruleId?: string;
    readonly error?: string;
  };
}

const MAX_INSTRUCTION_LENGTH = 2000;
const MAX_DIFF_LENGTH = 32_768;
const MAX_DIRECTIVES_PER_FILE = 200;
const TASK_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

export function isValidTaskId(taskId: string): boolean {
  return TASK_ID_RE.test(taskId) && !taskId.includes('..');
}

export function validateSteerRequestBody(body: Record<string, unknown>): {
  readonly instruction: string;
  readonly dispatch: boolean;
  readonly workerMode?: 'demo' | 'live';
} {
  if (typeof body.instruction !== 'string') {
    throw new Error('INVALID_INSTRUCTION');
  }
  const trimmed = body.instruction.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INSTRUCTION_LENGTH || trimmed.includes('\0')) {
    throw new Error('INVALID_INSTRUCTION');
  }
  const dispatch = body.dispatch === true;
  let workerMode: 'demo' | 'live' | undefined;
  if (body.workerMode !== undefined) {
    if (body.workerMode !== 'demo' && body.workerMode !== 'live') {
      throw new Error('INVALID_WORKER_MODE');
    }
    workerMode = body.workerMode;
  }
  return { instruction: trimmed, dispatch, workerMode };
}

export function getDirectivesFilePath(checkpointDir: string): string {
  return path.join(path.resolve(checkpointDir), 'thread-directives.json');
}

export function loadDirectives(checkpointDir: string): ThreadDirective[] {
  const filePath = getDirectivesFilePath(checkpointDir);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as ThreadDirective[]) : [];
  } catch {
    return [];
  }
}

export function saveDirectives(checkpointDir: string, directives: readonly ThreadDirective[]): void {
  const dir = path.resolve(checkpointDir);
  fs.mkdirSync(dir, { recursive: true });
  const capped =
    directives.length > MAX_DIRECTIVES_PER_FILE
      ? directives.slice(directives.length - MAX_DIRECTIVES_PER_FILE)
      : directives;
  const target = getDirectivesFilePath(dir);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(capped, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

export function listDirectivesForTask(checkpointDir: string, taskId: string): ThreadDirective[] {
  return loadDirectives(checkpointDir).filter((d) => d.taskId === taskId);
}

function resolveConfinedWorktree(repoRoot: string, task: LaneTaskResult): string | undefined {
  if (!task.worktreePath) {
    return undefined;
  }
  const resolvedRoot = path.resolve(repoRoot);
  const candidate = path.resolve(task.worktreePath);
  const worktreesBase = path.join(resolvedRoot, '.nightshift', 'worktrees');
  const demoBase = path.join(resolvedRoot, 'demo-target');
  const inManagedRoot = isInsideDirectory(candidate, worktreesBase) || isInsideDirectory(candidate, demoBase);
  if (!inManagedRoot || !fs.existsSync(candidate)) {
    return undefined;
  }
  return candidate;
}

export function buildThreadDetail(
  state: ShiftState,
  task: LaneTaskResult,
  options: {
    readonly repoRoot: string;
    readonly checkpointDir: string;
    readonly logHub: LogStreamHub;
  },
): ThreadDetailPayload {
  const confinedPath = resolveConfinedWorktree(options.repoRoot, task);
  let diffSource: 'live_git' | 'snapshot' | 'none' = 'none';
  let diffPreview = '';

  if (confinedPath) {
    const liveDiff = getWorktreeDiff(confinedPath);
    if (liveDiff.length > 0) {
      diffSource = 'live_git';
      diffPreview = liveDiff.slice(0, MAX_DIFF_LENGTH);
    }
  }
  if (!diffPreview && task.diffPreview) {
    diffSource = 'snapshot';
    diffPreview = task.diffPreview.slice(0, MAX_DIFF_LENGTH);
  }

  const hooks = [
    ...task.hookInterceptions,
    ...state.hookInterceptions.filter(
      (h) => h.taskId === task.taskId && !task.hookInterceptions.some((existing) => existing.id === h.id),
    ),
  ];

  return {
    task,
    worktree: {
      branch: task.branch,
      worktreePath: task.worktreePath,
      confined: Boolean(confinedPath),
      diffSource,
      diffPreview,
    },
    loopTrace: task.loopTrace,
    hookInterceptions: hooks,
    logs: options.logHub.getRecent({ taskId: task.taskId, limit: 150 }),
    directives: listDirectivesForTask(options.checkpointDir, task.taskId),
  };
}

function appendDirective(checkpointDir: string, entry: ThreadDirective): ThreadDirective {
  const all = loadDirectives(checkpointDir);
  all.push(entry);
  saveDirectives(checkpointDir, all);
  return entry;
}

function updateDirective(
  checkpointDir: string,
  id: string,
  patch: Partial<ThreadDirective>,
): ThreadDirective | undefined {
  const all = loadDirectives(checkpointDir);
  const idx = all.findIndex((d) => d.id === id);
  if (idx === -1) {
    return undefined;
  }
  const updated: ThreadDirective = {
    ...all[idx],
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  all[idx] = updated;
  saveDirectives(checkpointDir, all);
  return updated;
}

function streamWorkerOutput(
  logHub: LogStreamHub,
  task: LaneTaskResult,
  result: TirionWorkerResult,
): void {
  for (const line of result.stdout.split('\n')) {
    logHub.pushRawLine(line, 'stdout', { lane: task.lane, taskId: task.taskId });
  }
  for (const line of result.stderr.split('\n')) {
    logHub.pushRawLine(line, 'stderr', { lane: task.lane, taskId: task.taskId });
  }
}

export async function steerTaskThread(options: {
  readonly repoRoot: string;
  readonly checkpointDir: string;
  readonly killSwitchPath?: string;
  readonly logHub: LogStreamHub;
  readonly task: LaneTaskResult;
  readonly instruction: string;
  readonly dispatch: boolean;
  readonly workerMode: 'demo' | 'live';
  readonly dispatchWorker?: WorkerDispatcher;
}): Promise<SteerThreadOutcome> {
  const now = new Date().toISOString();
  const id = `dir-${crypto.randomBytes(4).toString('hex')}`;

  if (isKillSwitchActive(options.killSwitchPath)) {
    return {
      statusCode: 423,
      body: {
        ruleId: 'KILL_SWITCH_ACTIVE',
        error: 'Kill switch is active — turn it off before steering or dispatching worker directives.',
      },
    };
  }

  const confinedPath = resolveConfinedWorktree(options.repoRoot, options.task);
  const guard = evaluateGuardrailHook(options.instruction, {
    ...(confinedPath
      ? { inWorktree: true, worktreeRoot: confinedPath, targetPath: confinedPath }
      : {}),
    killSwitchPath: options.killSwitchPath,
  });

  if (!guard.allowed) {
    const blocked = appendDirective(options.checkpointDir, {
      id,
      taskId: options.task.taskId,
      lane: options.task.lane,
      instruction: options.instruction,
      status: 'blocked_hook',
      createdAt: now,
      updatedAt: now,
      guardrailRuleId: guard.ruleId,
      guardrailReason: guard.reason,
    });
    options.logHub.push({
      source: 'system',
      level: 'HOOK',
      event: 'steer_guardrail_blocked',
      lane: options.task.lane,
      taskId: options.task.taskId,
      text: `${guard.ruleId}: Steering directive blocked — ${guard.reason ?? 'policy violation'}`,
    });
    return {
      statusCode: 403,
      body: {
        directive: blocked,
        guardrail: guard,
        ruleId: guard.ruleId,
        error: `Guardrail ${guard.ruleId} blocked directive: ${guard.reason ?? 'policy violation'}`,
      },
    };
  }

  if (!options.dispatch) {
    const queued = appendDirective(options.checkpointDir, {
      id,
      taskId: options.task.taskId,
      lane: options.task.lane,
      instruction: options.instruction,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    });
    options.logHub.push({
      source: 'system',
      level: 'INFO',
      event: 'steer_queued',
      lane: options.task.lane,
      taskId: options.task.taskId,
      text: `Queued follow-up directive ${id} for next cycle: ${options.instruction.slice(0, 140)}`,
    });
    return { statusCode: 201, body: { directive: queued, guardrail: guard } };
  }

  if (!confinedPath) {
    return {
      statusCode: 409,
      body: {
        error: 'Task has no active confined worktree on disk. Queue the directive for the next cycle instead.',
      },
    };
  }

  appendDirective(options.checkpointDir, {
    id,
    taskId: options.task.taskId,
    lane: options.task.lane,
    instruction: options.instruction,
    status: 'dispatched',
    createdAt: now,
    updatedAt: now,
  });

  const dispatcher = options.dispatchWorker ?? runTirionInSandbox;
  options.logHub.push({
    source: 'system',
    level: 'INFO',
    event: 'steer_dispatch_start',
    lane: options.task.lane,
    taskId: options.task.taskId,
    text: `Dispatching directive ${id} to scoped Tirion worker (${options.workerMode} mode)...`,
  });

  try {
    const result = await dispatcher({
      worktreePath: confinedPath,
      taskPrompt: options.instruction,
      lane: options.task.lane,
      taskId: options.task.taskId,
      mode: options.workerMode,
      timeoutMs: 60_000,
      sessionStorePath: path.join(options.checkpointDir, 'subagent-sessions.json'),
      killSwitchPath: options.killSwitchPath,
    });
    streamWorkerOutput(options.logHub, options.task, result);
    const completed = updateDirective(options.checkpointDir, id, {
      status: result.status === 'succeeded' ? 'completed' : 'failed',
      dispatchSessionId: result.sessionId,
      dispatchOutput: (result.stdout || result.stderr).slice(0, 4000),
      dispatchExitCode: result.exitCode,
    });
    return { statusCode: 201, body: { directive: completed, guardrail: guard } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failed = updateDirective(options.checkpointDir, id, {
      status: 'failed',
      dispatchError: msg.slice(0, 1000),
    });
    options.logHub.push({
      source: 'system',
      level: 'ERROR',
      event: 'steer_dispatch_failed',
      lane: options.task.lane,
      taskId: options.task.taskId,
      text: `Directive ${id} dispatch failed: ${msg}`,
    });
    return { statusCode: 201, body: { directive: failed, guardrail: guard, error: msg } };
  }
}
