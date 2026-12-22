import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isKillSwitchActive } from '../hooks/guardrails.js';
import type { LogStreamHub } from './log-stream.js';

export type ShiftRunKind = 'demo' | 'live' | 'pull-the-plug';
export type ShiftRunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'halted';

export interface ShiftRunState {
  readonly runId?: string;
  readonly kind?: ShiftRunKind;
  readonly status: ShiftRunStatus;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly exitCode?: number | null;
  readonly phase: string;
  readonly progressPercent: number;
  readonly error?: string;
  readonly commandLabel?: string;
}

export interface RunProcessHandle {
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  readonly onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  readonly onError: (cb: (err: Error) => void) => void;
  readonly kill: (signal?: NodeJS.Signals) => void;
}

export interface SpawnSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly commandLabel: string;
}

export type RunProcessLauncher = (spec: SpawnSpec) => RunProcessHandle;

const MILESTONE_PROGRESS: ReadonlyArray<{
  readonly match: string;
  readonly phase: string;
  readonly progressPercent: number;
}> = [
  { match: '1/3 Launching child Night Shift worker', phase: 'Step 1/3 · Launching child worker (SIGKILL armed)', progressPercent: 20 },
  { match: '2/3 Process terminated (exit 137)', phase: 'Step 2/3 · Crash verified (exit 137) — checkpoint intact', progressPercent: 55 },
  { match: '3/3 Resuming in a fresh process', phase: 'Step 3/3 · Resuming from Omega disk checkpoint', progressPercent: 75 },
  { match: '[PULL-THE-PLUG] PASS', phase: 'Crash recovery verified (0 duplicate work)', progressPercent: 100 },
  { match: 'Starting Lane 1', phase: 'Running Lane 1 · Sonar Debt & Security', progressPercent: 20 },
  { match: 'lane-sonar', phase: 'Checkpointing Lane 1 · Sonar', progressPercent: 28 },
  { match: 'Starting Lane 2', phase: 'Running Lane 2 · Flaky Tests & Coverage', progressPercent: 42 },
  { match: 'lane-flaky', phase: 'Checkpointing Lane 2 · Flaky & Coverage', progressPercent: 50 },
  { match: 'Starting Lane 3', phase: 'Running Lane 3 · Deps & CVE Upgrades', progressPercent: 64 },
  { match: 'lane-deps', phase: 'Checkpointing Lane 3 · Deps & CVEs', progressPercent: 72 },
  { match: 'Starting Lane 4', phase: 'Running Lane 4 · Issues -> Draft PR', progressPercent: 82 },
  { match: 'verifier-gate', phase: 'Running Gatekeeper Verification', progressPercent: 92 },
  { match: 'shift_complete', phase: 'Shift complete — generating briefing', progressPercent: 98 },
  { match: 'Demo shift', phase: 'Demo shift complete', progressPercent: 100 },
];

export function resolveCliSpawnSpec(repoRoot: string, kind: ShiftRunKind): SpawnSpec {
  const root = path.resolve(repoRoot);
  const subArgs =
    kind === 'pull-the-plug'
      ? ['pull-the-plug']
      : kind === 'live'
        ? ['run', '--live']
        : ['demo'];
  const commandLabel = kind === 'pull-the-plug' ? 'nightshift pull-the-plug' : `nightshift ${subArgs.join(' ')}`;

  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const srcCli = path.join(root, 'src', 'cli.ts');
  if (fs.existsSync(tsxCli) && fs.existsSync(srcCli)) {
    return {
      executable: process.execPath,
      args: [tsxCli, srcCli, ...subArgs],
      cwd: root,
      commandLabel,
    };
  }

  const distCli = path.join(root, 'dist', 'cli.js');
  return {
    executable: process.execPath,
    args: [distCli, ...subArgs],
    cwd: root,
    commandLabel,
  };
}

function defaultProcessLauncher(spec: SpawnSpec): RunProcessHandle {
  const child: ChildProcess = spawn(spec.executable, [...spec.args], {
    cwd: spec.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    onExit: (cb) => {
      child.once('close', (code, signal) => cb(code, signal));
    },
    onError: (cb) => {
      child.once('error', cb);
    },
    kill: (signal = 'SIGTERM') => {
      if (!child.killed) {
        child.kill(signal);
      }
    },
  };
}

function attachLineStream(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine: (line: string) => void,
): void {
  if (!stream) {
    return;
  }
  let remainder = '';
  stream.on('data', (chunk: Buffer | string) => {
    remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = remainder.split('\n');
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      onLine(line);
    }
  });
  stream.on('end', () => {
    if (remainder.trim().length > 0) {
      onLine(remainder);
    }
    remainder = '';
  });
}

function detectProgressUpdate(
  line: string,
  current: ShiftRunState,
): { readonly phase: string; readonly progressPercent: number } | undefined {
  for (const milestone of MILESTONE_PROGRESS) {
    if (line.includes(milestone.match) && milestone.progressPercent >= current.progressPercent) {
      return { phase: milestone.phase, progressPercent: milestone.progressPercent };
    }
  }
  return undefined;
}

export class ShiftRunManager {
  private readonly repoRoot: string;
  private readonly killSwitchPath?: string;
  private readonly logHub: LogStreamHub;
  private readonly launcher: RunProcessLauncher;
  private readonly onStatusChange?: (state: ShiftRunState) => void;
  private activeHandle: RunProcessHandle | undefined;
  private state: ShiftRunState = {
    status: 'idle',
    phase: 'Idle — ready for next shift',
    progressPercent: 0,
  };
  private haltRequested = false;

  constructor(options: {
    readonly repoRoot: string;
    readonly killSwitchPath?: string;
    readonly logHub: LogStreamHub;
    readonly launcher?: RunProcessLauncher;
    readonly onStatusChange?: (state: ShiftRunState) => void;
  }) {
    this.repoRoot = path.resolve(options.repoRoot);
    this.killSwitchPath = options.killSwitchPath;
    this.logHub = options.logHub;
    this.launcher = options.launcher ?? defaultProcessLauncher;
    this.onStatusChange = options.onStatusChange;
  }

  getStatus(): ShiftRunState {
    return { ...this.state };
  }

  isRunning(): boolean {
    return this.state.status === 'running';
  }

  start(kind: ShiftRunKind): ShiftRunState {
    if (isKillSwitchActive(this.killSwitchPath)) {
      throw new Error('KILL_SWITCH_ACTIVE');
    }
    if (this.state.status === 'running') {
      throw new Error('RUN_ALREADY_ACTIVE');
    }

    const spec = resolveCliSpawnSpec(this.repoRoot, kind);
    const runId = `run-${kind}-${crypto.randomBytes(3).toString('hex')}`;
    this.haltRequested = false;
    this.updateState({
      runId,
      kind,
      status: 'running',
      startedAt: new Date().toISOString(),
      phase: kind === 'pull-the-plug' ? 'Starting SIGKILL crash-recovery test...' : `Starting ${kind} shift...`,
      progressPercent: 5,
      commandLabel: spec.commandLabel,
    });

    this.logHub.push({
      source: 'system',
      level: 'INFO',
      event: 'control_run_start',
      runId,
      text: `Started ${spec.commandLabel} (${runId})`,
    });

    let handle: RunProcessHandle;
    try {
      handle = this.launcher(spec);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finalizeRun(runId, 'failed', null, msg);
      throw err;
    }

    this.activeHandle = handle;

    const handleLine = (source: 'stdout' | 'stderr', rawLine: string): void => {
      const emitted = this.logHub.pushRawLine(rawLine, source, { runId });
      if (!emitted || this.state.status !== 'running' || this.state.runId !== runId) {
        return;
      }
      const update = detectProgressUpdate(emitted.text, this.state);
      if (update) {
        this.updateState({
          ...this.state,
          phase: update.phase,
          progressPercent: update.progressPercent,
        });
      }
    };

    attachLineStream(handle.stdout, (line) => handleLine('stdout', line));
    attachLineStream(handle.stderr, (line) => handleLine('stderr', line));

    handle.onError((err) => {
      if (this.state.runId === runId && this.state.status === 'running') {
        this.logHub.push({
          source: 'system',
          level: 'ERROR',
          event: 'control_run_error',
          runId,
          text: `Failed to launch ${spec.commandLabel}: ${err.message}`,
        });
        this.finalizeRun(runId, 'failed', null, err.message);
      }
    });

    handle.onExit((code, signal) => {
      if (this.state.runId !== runId || this.state.status !== 'running') {
        return;
      }
      if (this.haltRequested) {
        this.finalizeRun(runId, 'halted', code, 'Halted by Kill Switch');
        return;
      }
      if (code === 0) {
        this.finalizeRun(runId, 'completed', 0);
        return;
      }
      const detail = signal ? `Terminated by signal ${signal}` : `Exited with code ${String(code)}`;
      this.finalizeRun(runId, 'failed', code, detail);
    });

    return this.getStatus();
  }

  haltActiveRun(reason: string): boolean {
    if (!this.activeHandle || this.state.status !== 'running') {
      return false;
    }
    this.haltRequested = true;
    const runId = this.state.runId ?? 'active';
    this.logHub.push({
      source: 'system',
      level: 'WARN',
      event: 'control_run_halt',
      runId,
      text: `${reason} — sending SIGTERM to ${runId}.`,
    });
    try {
      this.activeHandle.kill('SIGTERM');
    } catch {
      this.finalizeRun(runId, 'halted', null, reason);
    }
    return true;
  }

  dispose(): void {
    if (this.activeHandle && this.state.status === 'running') {
      this.haltActiveRun('Dashboard server closing');
    }
  }

  private finalizeRun(
    runId: string,
    status: 'completed' | 'failed' | 'halted',
    exitCode: number | null,
    error?: string,
  ): void {
    this.activeHandle = undefined;
    const endedAt = new Date().toISOString();
    const phase =
      status === 'completed'
        ? 'Completed cleanly'
        : status === 'halted'
          ? 'Halted by Kill Switch'
          : error ?? 'Run failed';
    this.updateState({
      ...this.state,
      status,
      endedAt,
      exitCode,
      phase,
      progressPercent: status === 'completed' ? 100 : this.state.progressPercent,
      error,
    });
    this.logHub.push({
      source: 'system',
      level: status === 'completed' ? 'INFO' : 'WARN',
      event: 'control_run_exit',
      runId,
      text: `Run ${runId} finished with status=${status}${exitCode !== null ? ` (exit ${exitCode})` : ''}.`,
    });
  }

  private updateState(next: ShiftRunState): void {
    this.state = next;
    this.onStatusChange?.(this.getStatus());
  }
}
