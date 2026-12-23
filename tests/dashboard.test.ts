import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LogStreamHub,
  matchesLogFilter,
  parseStructuredLogLine,
  stripAnsi,
} from '../src/dashboard/log-stream.js';
import { resolveCliSpawnSpec, type RunProcessHandle, type RunProcessLauncher } from '../src/dashboard/run-manager.js';
import { startDashboardServer } from '../src/dashboard/server.js';
import {
  isValidTaskId,
  loadDirectives,
  saveDirectives,
  validateSteerRequestBody,
} from '../src/dashboard/thread-store.js';
import { isKillSwitchActive } from '../src/hooks/guardrails.js';
import type { FormalVerificationSummary, LaneTaskResult, ShiftState } from '../src/types.js';
import { verifyAnTTProofReceipt } from '../src/workflows/orchestrator.js';

interface MockProcessController {
  readonly handle: RunProcessHandle;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly signals: NodeJS.Signals[];
  readonly emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  readonly emitError: (err: Error) => void;
}

function createMockProcess(): MockProcessController {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const signals: NodeJS.Signals[] = [];

  const handle: RunProcessHandle = {
    stdout,
    stderr,
    onExit: (cb) => {
      emitter.once('exit', (code: number | null, signal: NodeJS.Signals | null) => cb(code, signal));
    },
    onError: (cb) => {
      emitter.once('error', (err: Error) => cb(err));
    },
    kill: (signal = 'SIGTERM') => {
      signals.push(signal);
      emitter.emit('exit', null, signal);
    },
  };

  return {
    handle,
    stdout,
    stderr,
    signals,
    emitExit: (code, signal = null) => {
      stdout.end();
      stderr.end();
      emitter.emit('exit', code, signal);
    },
    emitError: (err) => {
      emitter.emit('error', err);
    },
  };
}

function makeFixtureState(worktreePath?: string): ShiftState {
  const now = '2026-12-22T00:05:36.000Z';
  const task1: LaneTaskResult = {
    taskId: 'sonar-task-1',
    lane: 'sonar-remediation',
    title: 'Fix weak hash and eval hotspot',
    status: 'passed',
    branch: 'nightshift/sonar-remediation/sonar-task-1',
    worktreePath,
    prUrl: 'https://github.com/monickverma/night-shift/pull/draft-sonar-task-1',
    prDraft: true,
    iterations: 1,
    durationMs: 420,
    estimatedCostUsd: 0.14,
    summary: 'Replaced MD5 with SHA-256 and removed eval.',
    diffPreview: '--- a/src/auth.ts\n+++ b/src/auth.ts\n-md5\n+sha256',
    testsPassed: true,
    qualityGate: 'OK',
    loopTrace: [
      { iteration: 1, phase: 'plan', timestamp: now, summary: 'Scanned target issues.' },
      { iteration: 1, phase: 'verify', timestamp: now, summary: 'Sonar Quality Gate OK.' },
    ],
    hookInterceptions: [
      {
        id: 'hook-1',
        timestamp: now,
        lane: 'sonar-remediation',
        taskId: 'sonar-task-1',
        ruleId: 'NO_MAIN_PUSH',
        command: 'git push --force origin main',
        reason: 'Force push blocked.',
        suggestion: 'Push to nightshift/<lane>/<taskId>.',
        selfCorrected: true,
      },
    ],
  };
  const task2: LaneTaskResult = {
    taskId: 'issue-202',
    lane: 'issue-to-pr',
    title: '#202: Ambiguous FX spec',
    status: 'skipped',
    prDraft: false,
    iterations: 1,
    durationMs: 5,
    estimatedCostUsd: 0.02,
    summary: 'Skipped awaiting product spec.',
    testsPassed: true,
    qualityGate: 'OK',
    loopTrace: [{ iteration: 1, phase: 'admit', timestamp: now, summary: 'Escalated to morning report.' }],
    hookInterceptions: [],
  };

  return {
    shiftId: 'shift-demo-control-plane',
    mode: 'demo',
    startedAt: now,
    updatedAt: now,
    status: 'completed',
    completedSteps: ['lane-sonar', 'lane-issues'],
    skippedOnResumeSteps: [],
    tasks: [task1, task2],
    hookInterceptions: task1.hookInterceptions,
    crashRecoveryEvents: [],
    sonarBefore: { bugs: 1, vulnerabilities: 1, securityHotspots: 1, codeSmells: 0, coveragePercent: 64, qualityGate: 'ERROR' },
    sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 89, qualityGate: 'OK' },
    totalCostUsd: 0.16,
    budgetUsd: 15,
    estimatedDevHoursSaved: 1.4,
    killSwitchActive: false,
  };
}

function readSseUntil(url: string, predicate: (data: string) => boolean, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let data = '';
      const timer = setTimeout(() => {
        req.destroy();
        resolve(data);
      }, timeoutMs);
      res.on('data', (chunk: Buffer) => {
        data += chunk.toString('utf8');
        if (predicate(data)) {
          clearTimeout(timer);
          req.destroy();
          resolve(data);
        }
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve(data);
      });
    });
    req.on('error', (err) => {
      if (err.message.includes('socket hang up')) {
        return;
      }
      reject(err);
    });
  });
}

describe('Columbia Fleet Dashboard HTTP + SSE server', () => {
  it('serves dashboard HTML, JSON state with formalVerification, SSE stream, and toggles kill switch safely', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-dash-'));
    const ksPath = path.join(tempDir, 'KILL_SWITCH');
    const reportsDir = path.join(tempDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'morning-briefing.html'), '<html><body>Report OK</body></html>');

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir: path.join(tempDir, 'checkpoints'),
      reportsDir,
      killSwitchPath: ksPath,
      budgetUsd: 25,
    });

    try {
      const homeRes = await fetch(`${handle.url}/`);
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain('Autonomous 4-Lane Fleet Control Plane');
      expect(homeHtml).toContain('formal-proofs-badge');
      expect(homeHtml).toContain('Formal Verification &amp; AnTT Proofs');
      expect(homeHtml).toContain('Live Worker Terminal');
      expect(homeHtml).toContain('Agent Thread Inspector');
      expect(homeHtml).toContain('Run Demo Shift');
      expect(homeHtml).toContain('Pull-the-Plug Test');

      const appJsRes = await fetch(`${handle.url}/app.js`);
      expect(appJsRes.status).toBe(200);
      const appJs = await appJsRes.text();
      expect(appJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as ShiftState;
      expect(stateJson.shiftId).toBe('idle-ready');
      expect(stateJson.killSwitchActive).toBe(false);
      expect(stateJson.budgetUsd).toBe(25);
      expect(stateJson.formalVerification).toBeDefined();
      expect(stateJson.formalVerification?.modelCheckPassed).toBe(true);
      expect(stateJson.formalVerification?.statesExplored).toBeGreaterThan(0);
      expect(stateJson.formalVerification?.counterexamplesCount).toBe(0);
      expect(stateJson.formalVerification?.plantedBugsCaught).toBe(8);
      expect(stateJson.formalVerification?.plantedBugsTotal).toBe(8);

      const proofsRes = await fetch(`${handle.url}/api/proofs`);
      expect(proofsRes.status).toBe(200);
      const proofsJson = (await proofsRes.json()) as FormalVerificationSummary;
      expect(proofsJson.modelCheckPassed).toBe(true);
      expect(proofsJson.statesExplored).toBeGreaterThanOrEqual(15_000);
      expect(proofsJson.plantedBugsCaught).toBe(8);

      const toggleRes = await fetch(`${handle.url}/api/kill-switch`, { method: 'POST' });
      expect(toggleRes.status).toBe(200);
      const toggleJson = (await toggleRes.json()) as { killSwitchActive: boolean };
      expect(toggleJson.killSwitchActive).toBe(true);
      expect(isKillSwitchActive(ksPath)).toBe(true);

      const reportRes = await fetch(`${handle.url}/report`);
      expect(reportRes.status).toBe(200);
      expect(await reportRes.text()).toContain('Report OK');

      const traversalRes = await fetch(`${handle.url}/../../package.json`);
      expect([403, 404]).toContain(traversalRes.status);

      expect(homeHtml).toContain('Morning Report Delivery');
      const deliveryStatusRes = await fetch(`${handle.url}/api/delivery`);
      expect(deliveryStatusRes.status).toBe(200);
      const deliveryStatusJson = (await deliveryStatusRes.json()) as {
        channels: Array<{ channel: string }>;
        latestReceipt: unknown;
      };
      expect(deliveryStatusJson.channels.map((c) => c.channel)).toEqual(['slack', 'discord', 'email']);

      const deliverDryRes = await fetch(`${handle.url}/api/deliver`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(deliverDryRes.status).toBe(200);
      const deliverDryJson = (await deliverDryRes.json()) as {
        receipt: { dryRun: boolean; allSucceeded: boolean; results: Array<{ status: string }> };
      };
      expect(deliverDryJson.receipt.dryRun).toBe(true);
      expect(deliverDryJson.receipt.allSucceeded).toBe(true);
      expect(deliverDryJson.receipt.results.every((r) => r.status === 'dry_run')).toBe(true);
      expect(fs.existsSync(path.join(reportsDir, 'delivery-receipts.json'))).toBe(true);

      const deliverBadRes = await fetch(`${handle.url}/api/deliver`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channels: ['sms'] }),
      });
      expect(deliverBadRes.status).toBe(400);
    } finally {
      await handle.close();
    }
  });

  it('handles shift triggers, single-run locking, validation, kill-switch halting, and SSE log streaming', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-ctrl-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const ksPath = path.join(tempDir, 'KILL_SWITCH');
    const logPath = path.join(tempDir, 'runs', 'night-shift.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(
      logPath,
      '[2026-12-22T00:05:37.412Z] [INFO] [sonar-remediation] (sonar-task-1) lane_start: Seeded line | JSON={"timestamp":"2026-12-22T00:05:37.412Z","level":"INFO","event":"lane_start","lane":"sonar-remediation","taskId":"sonar-task-1","message":"Seeded line"}\n',
      'utf8',
    );

    const spawned: Array<{ specArgs: readonly string[]; ctrl: MockProcessController }> = [];
    const launcher: RunProcessLauncher = (spec) => {
      const ctrl = createMockProcess();
      spawned.push({ specArgs: spec.args, ctrl });
      return ctrl.handle;
    };

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      repoRoot: tempDir,
      checkpointDir,
      logPath,
      killSwitchPath: ksPath,
      processLauncher: launcher,
    });

    try {
      // Initial run status is idle
      const initStatus = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string; progressPercent: number };
      };
      expect(initStatus.run.status).toBe('idle');

      // Validation errors
      const badModeRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'chaos' }),
      });
      expect(badModeRes.status).toBe(400);

      const badJsonRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      expect(badJsonRes.status).toBe(400);

      const arrayJsonRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      });
      expect(arrayJsonRes.status).toBe(400);

      const oversizedRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'demo', pad: 'x'.repeat(17_000) }),
      });
      expect(oversizedRes.status).toBe(413);

      // Start demo shift cleanly
      const startRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'demo' }),
      });
      expect(startRes.status).toBe(202);
      expect(spawned).toHaveLength(1);
      expect(spawned[0].specArgs).toContain('demo');

      // Concurrent trigger blocked by single-active-run lock
      const dupRes = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live' }),
      });
      expect(dupRes.status).toBe(409);

      const dupPlugRes = await fetch(`${handle.url}/api/shifts/pull-the-plug`, { method: 'POST' });
      expect(dupPlugRes.status).toBe(409);

      // Stream ANSI stdout + stderr and verify stripping + progress update
      spawned[0].ctrl.stdout.write('\u001b[32mStarting Lane 1: sonar-remediation\u001b[0m\n');
      spawned[0].ctrl.stderr.write('minor warning line\n');
      await new Promise((resolve) => setTimeout(resolve, 40));

      const runningStatus = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string; progressPercent: number; phase: string };
      };
      expect(runningStatus.run.status).toBe('running');
      expect(runningStatus.run.progressPercent).toBeGreaterThanOrEqual(20);

      const logsRes = await fetch(`${handle.url}/api/logs?lane=sonar-remediation&limit=20`);
      expect(logsRes.status).toBe(200);
      const logsJson = (await logsRes.json()) as { lines: Array<{ text: string; lane?: string }> };
      expect(logsJson.lines.some((l) => l.text.includes('Seeded line'))).toBe(true);
      expect(logsJson.lines.some((l) => l.text.includes('Starting Lane 1') && !l.text.includes('\u001b'))).toBe(true);

      // Verify dedicated /api/stream/logs SSE endpoint sends snapshot frame
      const logSse = await readSseUntil(
        `${handle.url}/api/stream/logs?lane=sonar-remediation&tail=10`,
        (d) => d.includes('event: snapshot') && d.includes('Seeded line'),
      );
      expect(logSse).toContain('event: snapshot');
      expect(logSse).toContain('Seeded line');

      // Verify multiplexed /api/events SSE endpoint sends state + run frames
      const stateSse = await readSseUntil(
        `${handle.url}/api/events`,
        (d) => d.includes('event: state') && d.includes('event: run'),
      );
      expect(stateSse).toContain('event: state');
      expect(stateSse).toContain('event: run');

      // Complete first run cleanly
      spawned[0].ctrl.stdout.write('Demo shift completed!\n');
      spawned[0].ctrl.emitExit(0);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const doneStatus = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string; progressPercent: number; exitCode: number };
      };
      expect(doneStatus.run.status).toBe('completed');
      expect(doneStatus.run.progressPercent).toBe(100);
      expect(doneStatus.run.exitCode).toBe(0);

      // Launch pull-the-plug test and halt it via kill switch
      const plugRes = await fetch(`${handle.url}/api/shifts/pull-the-plug`, { method: 'POST' });
      expect(plugRes.status).toBe(202);
      expect(spawned).toHaveLength(2);
      expect(spawned[1].specArgs).toContain('pull-the-plug');

      const ksOnRes = await fetch(`${handle.url}/api/kill-switch`, { method: 'POST' });
      expect(ksOnRes.status).toBe(200);
      expect(spawned[1].ctrl.signals).toContain('SIGTERM');

      await new Promise((resolve) => setTimeout(resolve, 20));
      const haltedStatus = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string };
        killSwitchActive: boolean;
      };
      expect(haltedStatus.killSwitchActive).toBe(true);
      expect(haltedStatus.run.status).toBe('halted');

      // Subsequent triggers refused while kill switch is active
      const blockedStart = await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'demo' }),
      });
      expect(blockedStart.status).toBe(423);

      const blockedPlug = await fetch(`${handle.url}/api/shifts/pull-the-plug`, { method: 'POST' });
      expect(blockedPlug.status).toBe(423);

      // Clear kill switch and test spawn error path + non-zero exit path
      await fetch(`${handle.url}/api/kill-switch`, { method: 'POST' });
      await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live' }),
      });
      spawned[2].ctrl.emitError(new Error('ENOENT'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const errStatus = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string; error?: string };
      };
      expect(errStatus.run.status).toBe('failed');
      expect(errStatus.run.error).toContain('ENOENT');

      await fetch(`${handle.url}/api/shifts/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live' }),
      });
      spawned[3].ctrl.emitExit(2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const exitFail = (await (await fetch(`${handle.url}/api/shifts/status`)).json()) as {
        run: { status: string; exitCode: number };
      };
      expect(exitFail.run.status).toBe('failed');
      expect(exitFail.run.exitCode).toBe(2);
    } finally {
      await handle.close();
    }
  });

  it('supports thread inspection, guardrail-gated steering, persistence, and scoped worker dispatch', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-thread-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const worktreePath = path.join(tempDir, '.nightshift', 'worktrees', 'sonar-remediation-sonar-task-1');
    const ksPath = path.join(tempDir, 'KILL_SWITCH');
    fs.mkdirSync(checkpointDir, { recursive: true });
    fs.mkdirSync(worktreePath, { recursive: true });

    const state = makeFixtureState(worktreePath);
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), JSON.stringify(state), 'utf8');

    let dispatchShouldFail = false;
    const dispatchedPrompts: string[] = [];
    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      repoRoot: tempDir,
      checkpointDir,
      killSwitchPath: ksPath,
      workerDispatcher: async (opts) => {
        dispatchedPrompts.push(opts.taskPrompt);
        if (dispatchShouldFail) {
          throw new Error('Worker sandbox timed out');
        }
        return {
          sessionId: 'sess-mock-1',
          status: 'succeeded',
          stdout: 'Applied follow-up boundary check\n',
          stderr: '',
          durationMs: 42,
          exitCode: 0,
          replay: {} as never,
          strippedEnvKeys: ['OPENAI_API_KEY'],
        };
      },
    });

    try {
      // Invalid & unknown taskId errors
      expect((await fetch(`${handle.url}/api/threads/bad%20id`)).status).toBe(400);
      expect((await fetch(`${handle.url}/api/threads/%E0%A4%A`)).status).toBe(400);
      expect((await fetch(`${handle.url}/api/threads/missing-task`)).status).toBe(404);
      expect((await fetch(`${handle.url}/api/threads/sonar-task-1`, { method: 'DELETE' })).status).toBe(405);
      expect((await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: '' }),
      })).status).toBe(400);
      expect((await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'valid', workerMode: 'invalid' }),
      })).status).toBe(400);
      expect((await fetch(`${handle.url}/api/threads/missing-task/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Add tests' }),
      })).status).toBe(404);

      // Guardrail blocks dangerous steering directive and logs it
      const blockedPushRes = await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'git push --force origin main' }),
      });
      expect(blockedPushRes.status).toBe(403);
      const blockedPushJson = (await blockedPushRes.json()) as {
        ruleId: string;
        directive: { status: string; guardrailRuleId: string };
      };
      expect(blockedPushJson.ruleId).toBe('NO_MAIN_PUSH');
      expect(blockedPushJson.directive.status).toBe('blocked_hook');

      // Queue safe directive
      const queueRes = await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Also add null-input regression test for hashPasswordLegacy.' }),
      });
      expect(queueRes.status).toBe(201);
      const queueJson = (await queueRes.json()) as { directive: { status: string } };
      expect(queueJson.directive.status).toBe('queued');

      // Queue safe directive on a task without a worktree (must succeed, not trigger WORKTREE_CONFINEMENT)
      const queueNoWtRes = await fetch(`${handle.url}/api/threads/issue-202/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Clarify FX rounding policy before next cycle.' }),
      });
      expect(queueNoWtRes.status).toBe(201);

      // Dispatch without confined worktree -> 409
      const noWtRes = await fetch(`${handle.url}/api/threads/issue-202/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Run repro tests', dispatch: true }),
      });
      expect(noWtRes.status).toBe(409);

      // Dispatch on confined worktree -> 201 completed
      const dispatchRes = await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instruction: 'Add boundary assertion in auth.test.ts',
          dispatch: true,
          workerMode: 'demo',
        }),
      });
      expect(dispatchRes.status).toBe(201);
      const dispatchJson = (await dispatchRes.json()) as {
        directive: { status: string; dispatchSessionId: string; dispatchOutput: string };
      };
      expect(dispatchJson.directive.status).toBe('completed');
      expect(dispatchJson.directive.dispatchSessionId).toBe('sess-mock-1');
      expect(dispatchJson.directive.dispatchOutput).toContain('Applied follow-up');
      expect(dispatchedPrompts).toContain('Add boundary assertion in auth.test.ts');

      // Dispatch failure persists cleanly as failed
      dispatchShouldFail = true;
      const failDispatchRes = await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Retry boundary check', dispatch: true }),
      });
      expect(failDispatchRes.status).toBe(201);
      const failDispatchJson = (await failDispatchRes.json()) as {
        directive: { status: string; dispatchError: string };
      };
      expect(failDispatchJson.directive.status).toBe('failed');
      expect(failDispatchJson.directive.dispatchError).toContain('timed out');

      // Thread detail includes diff snapshot, hooks, logs, and all 4 directives
      const detailRes = await fetch(`${handle.url}/api/threads/sonar-task-1`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        worktree: { confined: boolean; diffSource: string; diffPreview: string };
        hookInterceptions: Array<{ ruleId: string }>;
        logs: Array<{ text: string }>;
        directives: Array<{ status: string }>;
      };
      expect(detailJson.worktree.confined).toBe(true);
      expect(detailJson.worktree.diffSource).toBe('snapshot');
      expect(detailJson.worktree.diffPreview).toContain('sha256');
      expect(detailJson.hookInterceptions).toHaveLength(1);
      expect(detailJson.logs.some((l) => l.text.includes('Applied follow-up'))).toBe(true);
      expect(detailJson.directives.map((d) => d.status)).toEqual(['blocked_hook', 'queued', 'completed', 'failed']);

      // Kill switch blocks steering immediately (423)
      await fetch(`${handle.url}/api/kill-switch`, { method: 'POST' });
      const ksSteerRes = await fetch(`${handle.url}/api/threads/sonar-task-1/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Should be halted' }),
      });
      expect(ksSteerRes.status).toBe(423);
    } finally {
      await handle.close();
    }
  });

  it('covers log-stream ANSI stripping, structured parsing, tail rotation, and thread-store helpers', () => {
    // ANSI CSI, OSC, CR, control chars
    expect(stripAnsi('\u001b[1;31mFAIL\u001b[0m\r\x07\u001b]0;title\u0007\tok')).toBe('FAIL\tok');
    expect(stripAnsi('osc\u001b]8;;https://example.com\u001b\\link')).toBe('osclink');
    expect(stripAnsi('trailing\u001b')).toBe('trailing');

    const parsed = parseStructuredLogLine(
      '[2026-12-22T00:00:00.000Z] [HOOK] msg | JSON={"timestamp":"2026-12-22T00:00:00.000Z","level":"HOOK","event":"guardrail_blocked","lane":"dep-cve-upgrade","taskId":"dep-1","message":"Blocked .env"}',
      'log',
    );
    expect(parsed.level).toBe('HOOK');
    expect(parsed.lane).toBe('dep-cve-upgrade');
    expect(parsed.taskId).toBe('dep-1');
    expect(parsed.text).toContain('guardrail_blocked: Blocked .env');

    const fallbackParsed = parseStructuredLogLine('[WARN] lane-flaky stalled', 'stdout');
    expect(fallbackParsed.level).toBe('WARN');
    expect(fallbackParsed.lane).toBe('flaky-coverage');

    const hub = new LogStreamHub(3);
    const l1 = hub.push({ source: 'stdout', text: 'one', lane: 'sonar-remediation', taskId: 't1' });
    hub.push({ source: 'stdout', text: 'two', lane: 'flaky-coverage', taskId: 't2' });
    hub.push({ source: 'stdout', text: 'three', lane: 'sonar-remediation', taskId: 't1' });
    hub.push({ source: 'stdout', text: 'four', lane: 'sonar-remediation', taskId: 't1' });
    expect(hub.getRecent().map((l) => l.text)).toEqual(['two', 'three', 'four']);
    expect(hub.getRecent({ limit: 0 })).toEqual([]);
    expect(matchesLogFilter(l1, { sinceSeq: 1 })).toBe(false);
    expect(matchesLogFilter(l1, { taskId: 'other' })).toBe(false);

    // Log file incremental poll + truncation reset
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-logtail-'));
    const logFile = path.join(tempDir, 'shift.log');
    fs.writeFileSync(logFile, 'first line\n', 'utf8');
    const tailHub = new LogStreamHub(20);
    tailHub.attachLogFile(logFile, 10);
    expect(tailHub.getRecent().map((l) => l.text)).toEqual(['first line']);
    fs.appendFileSync(logFile, 'second line\npartial', 'utf8');
    expect(tailHub.pollLogFile()).toBe(1);
    fs.appendFileSync(logFile, ' complete\n', 'utf8');
    expect(tailHub.pollLogFile()).toBe(1);
    expect(tailHub.getRecent().map((l) => l.text)).toContain('partial complete');
    // Truncation reset
    fs.writeFileSync(logFile, 'rotated line\n', 'utf8');
    expect(tailHub.pollLogFile()).toBe(1);

    // Helpers
    expect(isValidTaskId('sonar-1_ok.test')).toBe(true);
    expect(isValidTaskId('../escape')).toBe(false);
    expect(isValidTaskId('')).toBe(false);
    expect(() => validateSteerRequestBody({ instruction: 123 })).toThrow('INVALID_INSTRUCTION');
    expect(() => validateSteerRequestBody({ instruction: 'a\0b' })).toThrow('INVALID_INSTRUCTION');

    const cpDir = path.join(tempDir, 'cp');
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(path.join(cpDir, 'thread-directives.json'), '{bad', 'utf8');
    expect(loadDirectives(cpDir)).toEqual([]);
    saveDirectives(cpDir, [
      {
        id: 'd1',
        taskId: 't1',
        lane: 'sonar-remediation',
        instruction: 'test',
        status: 'queued',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    ]);
    expect(loadDirectives(cpDir)).toHaveLength(1);

    const spec = resolveCliSpawnSpec(tempDir, 'live');
    expect(spec.args.slice(-2)).toEqual(['run', '--live']);
  });

  it('lists persisted shift history, loads saved shift records safely, and blocks invalid shiftIds', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-history-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    fs.mkdirSync(checkpointDir, { recursive: true });

    const base = makeFixtureState();
    fs.writeFileSync(
      path.join(checkpointDir, 'shift-overnight-c1-abc.json'),
      JSON.stringify({ shiftId: 'shift-overnight-c1-abc', state: { ...base, shiftId: 'shift-overnight-c1-abc', mode: 'live' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(checkpointDir, 'shift-plug-xyz.json'),
      JSON.stringify({ shiftId: 'shift-plug-xyz', state: { ...base, shiftId: 'shift-plug-xyz', mode: 'demo' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(checkpointDir, 'shift-demo-123.json'),
      JSON.stringify({ ...base, shiftId: 'shift-demo-123', mode: 'demo' }),
      'utf8',
    );
    fs.writeFileSync(path.join(checkpointDir, 'shift-memory.json'), '{"ignored":true}', 'utf8');
    fs.writeFileSync(path.join(checkpointDir, 'shift-corrupt.json'), '{bad', 'utf8');

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir,
      killSwitchPath: path.join(tempDir, 'KILL_SWITCH'),
    });

    try {
      const historyRes = await fetch(`${handle.url}/api/shifts/history`);
      expect(historyRes.status).toBe(200);
      const historyJson = (await historyRes.json()) as {
        shifts: Array<{ shiftId: string; group: string; passedCount: number; needsHumanCount: number }>;
      };
      expect(historyJson.shifts.map((s) => s.shiftId).sort()).toEqual([
        'shift-demo-123',
        'shift-overnight-c1-abc',
        'shift-plug-xyz',
      ]);
      const overnight = historyJson.shifts.find((s) => s.shiftId === 'shift-overnight-c1-abc');
      const plug = historyJson.shifts.find((s) => s.shiftId === 'shift-plug-xyz');
      expect(overnight?.group).toBe('overnight');
      expect(overnight?.passedCount).toBe(1);
      expect(overnight?.needsHumanCount).toBe(1);
      expect(plug?.group).toBe('crash-test');

      const recordRes = await fetch(`${handle.url}/api/shifts/record/shift-overnight-c1-abc`);
      expect(recordRes.status).toBe(200);
      const recordJson = (await recordRes.json()) as ShiftState;
      expect(recordJson.shiftId).toBe('shift-overnight-c1-abc');
      expect(recordJson.formalVerification).toBeDefined();

      expect((await fetch(`${handle.url}/api/shifts/record/shift-missing-999`)).status).toBe(404);
      expect((await fetch(`${handle.url}/api/shifts/record/shift-memory`)).status).toBe(400);
      expect((await fetch(`${handle.url}/api/shifts/record/..%2Fpackage`)).status).toBe(400);
    } finally {
      await handle.close();
    }
  });

  it('serves persisted formalVerification summary verbatim on /api/state', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-dash-fv-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    fs.mkdirSync(checkpointDir, { recursive: true });
    // Corrupt latest-state.json falls back cleanly to idle state instead of crashing
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), '{corrupt', 'utf8');

    const fallbackHandle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir,
      budgetUsd: 12,
      killSwitchPath: path.join(tempDir, 'KILL_SWITCH'),
    });
    try {
      const fallbackRes = await fetch(`${fallbackHandle.url}/api/state`);
      expect(fallbackRes.status).toBe(200);
      const fallbackJson = (await fallbackRes.json()) as ShiftState;
      expect(fallbackJson.shiftId).toBe('idle-ready');
      expect(fallbackJson.budgetUsd).toBe(12);
    } finally {
      await fallbackHandle.close();
    }

    const now = '2026-12-21T18:00:00.000Z';
    const expectedFv: FormalVerificationSummary = {
      checkedAt: now,
      modelCheckPassed: true,
      statesExplored: 15624,
      transitionsChecked: 120322,
      invariantsPassed: 6,
      invariantsTotal: 6,
      counterexamplesCount: 0,
      plantedBugsCaught: 4,
      plantedBugsTotal: 4,
      anttProofStatus: 'verified',
      anttTheoremsProved: 6,
      anttReceiptHash: 'b'.repeat(64),
    };
    const persistedState: ShiftState = {
      shiftId: 'shift-persisted-fv',
      mode: 'demo',
      startedAt: now,
      updatedAt: now,
      status: 'completed',
      completedSteps: ['lane-sonar'],
      skippedOnResumeSteps: [],
      tasks: [],
      hookInterceptions: [],
      crashRecoveryEvents: [],
      sonarBefore: { bugs: 1, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 70, qualityGate: 'ERROR' },
      sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 0, coveragePercent: 90, qualityGate: 'OK' },
      totalCostUsd: 0.14,
      budgetUsd: 15,
      estimatedDevHoursSaved: 1.4,
      killSwitchActive: false,
      formalVerification: expectedFv,
    };
    fs.writeFileSync(path.join(checkpointDir, 'latest-state.json'), JSON.stringify(persistedState), 'utf8');

    const handle = await startDashboardServer({
      port: 0,
      host: '127.0.0.1',
      checkpointDir,
      killSwitchPath: path.join(tempDir, 'KILL_SWITCH'),
    });

    try {
      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as ShiftState;
      expect(stateJson.shiftId).toBe('shift-persisted-fv');
      expect(stateJson.formalVerification).toEqual(expectedFv);
    } finally {
      await handle.close();
    }
  });

  it('validates AnTT proof receipts strictly against theorems.antt SHA-256 and schema', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-receipt-'));
    const rattleDir = path.join(tempDir, 'verification', 'rattle');
    fs.mkdirSync(rattleDir, { recursive: true });

    // Missing receipt -> pending
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({ present: false, valid: false, status: 'pending' });

    const theoremsPath = path.join(rattleDir, 'theorems.antt');
    const receiptPath = path.join(rattleDir, 'proof-receipt.json');
    const theoremContent = '-- Night Shift AnTT fixture\npub thm1 : Unit\nthm1 = tt\n';
    fs.writeFileSync(theoremsPath, theoremContent, 'utf8');
    const hash = crypto.createHash('sha256').update(Buffer.from(theoremContent, 'utf8')).digest('hex');

    // Valid receipt with direct sha256 + string theorems + soundness fields
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check verification/rattle/theorems.antt',
        exitCode: 0,
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
        theoremsSha256: hash,
        theorems: ['thm1', 'thm2', 'thm3', 'thm4', 'thm5', 'thm6'],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
      present: true,
      valid: true,
      status: 'verified',
      theoremsProved: 6,
      receiptHash: hash,
    });

    // Valid receipt with nested artifact.sha256 + object theorems
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        cmd: 'antt check theorems.antt',
        exit_code: 0,
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
        artifact: { sha256: hash.toUpperCase() },
        provedTheorems: [{ name: 'kill_switch_dominance' }, { name: 'branch_authority' }],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
      present: true,
      valid: true,
      status: 'verified',
      theoremsProved: 2,
      receiptHash: hash,
    });

    // Reject receipts failing soundness checks: verdict, trustClean, holes, axioms
    for (const badPatch of [
      { verdict: 'rejected' },
      { trustClean: false },
      { holes: 1 },
      { axioms: ['postulate'] },
    ]) {
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({
          command: 'antt check theorems.antt',
          exitCode: 0,
          verdict: 'accepted',
          trustClean: true,
          holes: 0,
          axioms: [],
          theoremsSha256: hash,
          theorems: ['thm1'],
          ...badPatch,
        }),
        'utf8',
      );
      expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({
        present: true,
        valid: false,
        status: 'pending',
      });
    }

    // Tampered SHA-256 -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        command: 'antt check theorems.antt',
        exitCode: 0,
        verdict: 'accepted',
        trustClean: true,
        holes: 0,
        axioms: [],
        theoremsSha256: '0'.repeat(64),
        theorems: ['thm1'],
      }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir)).toMatchObject({ present: true, valid: false, status: 'pending' });

    // Non-zero exitCode -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 1, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Missing command -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Invalid hash format -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: 'not-a-hash', theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Empty theorems -> invalid
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: [] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Malformed JSON and non-object JSON -> invalid
    fs.writeFileSync(receiptPath, '[]', 'utf8');
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);
    fs.writeFileSync(receiptPath, '{broken', 'utf8');
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);

    // Missing theorems.antt -> invalid
    fs.rmSync(theoremsPath);
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ command: 'antt check', exitCode: 0, verdict: 'accepted', trustClean: true, holes: 0, axioms: [], sha256: hash, theorems: ['thm1'] }),
      'utf8',
    );
    expect(verifyAnTTProofReceipt(tempDir).valid).toBe(false);
  });
});
