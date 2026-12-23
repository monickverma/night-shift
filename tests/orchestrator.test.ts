import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import type { LaneTaskResult } from '../src/types.js';
import * as depLane from '../src/workflows/lanes/dep-cve-upgrade.js';
import * as flakyLane from '../src/workflows/lanes/flaky-coverage.js';
import * as issueLane from '../src/workflows/lanes/issue-to-pr.js';
import * as sonarLane from '../src/workflows/lanes/sonar-remediation.js';
import {
  loadPersistedShift,
  resolveExecutionMode,
  resumeNightShift,
  runNightShift,
  savePersistedShift,
} from '../src/workflows/orchestrator.js';
import { createNightShiftTeam } from '../src/workflows/team.js';

function makeMockTask(lane: LaneTaskResult['lane'], taskId: string, cost: number): LaneTaskResult {
  return {
    taskId,
    lane,
    title: `Mock ${taskId}`,
    status: 'passed',
    prDraft: true,
    iterations: 1,
    durationMs: 10,
    estimatedCostUsd: cost,
    summary: `Completed ${taskId}`,
    testsPassed: true,
    qualityGate: 'OK',
    loopTrace: [],
    hookInterceptions: [],
  };
}

describe('Omega orchestrator, 4 lanes, team memory, and crash recovery', () => {
  it('runs all 4 lanes in a true parallel Omega superstep DAG in demo mode', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-orch-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    const bundle = await runNightShift({
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      shiftId: 'shift-test-full',
      checkpointDir,
      logPath,
      cleanupWorktrees: true,
    });

    expect(bundle.state.status).toBe('completed');
    expect(bundle.state.executionMode).toBe('parallel');
    expect(bundle.state.maxConcurrentLanes).toBe(4);
    expect([...bundle.state.completedSteps].sort()).toEqual([
      'lane-deps',
      'lane-flaky',
      'lane-issues',
      'lane-sonar',
    ]);
    expect(bundle.state.tasks.filter((t) => t.status === 'passed').length).toBeGreaterThanOrEqual(4);
    expect(bundle.state.tasks.some((t) => t.status === 'needs_human')).toBe(true);
    expect(bundle.state.tasks.some((t) => t.status === 'skipped')).toBe(true);
    expect(bundle.state.hookInterceptions.length).toBeGreaterThanOrEqual(2);
    expect(bundle.state.sonarAfter.qualityGate).toBe('OK');

    // Verify Omega fanned out all 4 lanes in superstep 0 -> superstep 1 simultaneously
    const fanOutCp = bundle.checkpoints.find((cp) => cp.superstep === 0);
    expect([...(fanOutCp?.nextNodeIds ?? [])].sort()).toEqual([
      'lane-deps',
      'lane-flaky',
      'lane-issues',
      'lane-sonar',
    ]);
    const parallelLaneSupersteps = bundle.steps
      .filter((s) => s.nodeId.startsWith('lane-'))
      .map((s) => s.superstep);
    expect(parallelLaneSupersteps).toEqual([1, 1, 1, 1]);

    // Each lane uses its own session store file to eliminate Windows cross-lane lock contention
    for (const laneName of ['sonar-remediation', 'flaky-coverage', 'dep-cve-upgrade', 'issue-to-pr']) {
      expect(fs.existsSync(path.join(checkpointDir, `subagent-sessions-${laneName}.json`))).toBe(true);
    }

    const logger = new ShiftLogger(logPath);
    const entries = logger.readEntries();
    expect(entries.some((e) => e.level === 'CHECKPOINT')).toBe(true);
    expect(entries.some((e) => e.level === 'HOOK')).toBe(true);
  }, 25_000);

  it('proves all 4 lanes enter concurrently before any exits via a 4-way barrier', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-barrier-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    let entered = 0;
    let releaseBarrier!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const enterAndWait = async (lane: LaneTaskResult['lane'], taskId: string): Promise<LaneTaskResult[]> => {
      entered += 1;
      if (entered === 4) {
        releaseBarrier();
      }
      await Promise.race([
        allEntered,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Barrier timed out at ${entered}/4 lanes entered`)), 4_000),
        ),
      ]);
      return [makeMockTask(lane, taskId, 0.05)];
    };

    const s1 = vi.spyOn(sonarLane, 'runSonarRemediationLane').mockImplementation(() => enterAndWait('sonar-remediation', 'b-sonar'));
    const s2 = vi.spyOn(flakyLane, 'runFlakyCoverageLane').mockImplementation(() => enterAndWait('flaky-coverage', 'b-flaky'));
    const s3 = vi.spyOn(depLane, 'runDepCveUpgradeLane').mockImplementation(() => enterAndWait('dep-cve-upgrade', 'b-deps'));
    const s4 = vi.spyOn(issueLane, 'runIssueToPrLane').mockImplementation(() => enterAndWait('issue-to-pr', 'b-issues'));

    try {
      const bundle = await runNightShift({
        repoRoot: tempDir,
        targetDir: path.resolve('demo-target'),
        mode: 'demo',
        executionMode: 'parallel',
        shiftId: 'shift-barrier-4',
        checkpointDir,
        logPath,
      });
      expect(entered).toBe(4);
      expect(bundle.state.status).toBe('completed');
      expect(bundle.executedStepCounts).toEqual({
        'lane-sonar': 1,
        'lane-flaky': 1,
        'lane-deps': 1,
        'lane-issues': 1,
      });
    } finally {
      s1.mockRestore();
      s2.mockRestore();
      s3.mockRestore();
      s4.mockRestore();
    }
  }, 15_000);

  it('resumes a parallel out-of-order mid-superstep failed checkpoint with ZERO repeated lanes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-par-resume-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    const seed = await runNightShift({
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      executionMode: 'parallel',
      shiftId: 'shift-par-seed',
      checkpointDir,
      logPath,
    });
    const superstep0 = seed.checkpoints.find((cp) => cp.superstep === 0);
    expect(superstep0).toBeDefined();
    const startStep = seed.steps.find((s) => s.nodeId === 'start');
    const sonarStep = seed.steps.find((s) => s.nodeId === 'lane-sonar');
    const depsStep = seed.steps.find((s) => s.nodeId === 'lane-deps');
    expect(startStep && sonarStep && depsStep).toBeTruthy();

    const fingerprint = (superstep0 as { readonly graphFingerprint?: string }).graphFingerprint;
    const partialCp = {
      id: 'partial_par_out_of_order',
      phase: 'failed' as const,
      superstep: 1,
      createdAt: new Date().toISOString(),
      completedNodeIds: ['start', 'lane-sonar', 'lane-deps'],
      scheduledNodeIds: ['start', 'lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues'],
      matchedEdgeIds: [
        ...superstep0!.matchedEdgeIds,
        'lane-sonar-verifier-gate',
        'lane-deps-verifier-gate',
      ],
      nextNodeIds: [],
      state: {
        input: { shiftId: 'shift-par-crashed', mode: 'demo', executionMode: 'parallel' },
        nodes: {
          start: startStep!.output ?? null,
          'lane-sonar': sonarStep!.output ?? null,
          'lane-deps': depsStep!.output ?? null,
        },
        steps: [startStep!, sonarStep!, depsStep!],
      },
      ...(fingerprint ? { graphFingerprint: fingerprint } : {}),
    };

    const crashId = 'shift-par-crashed';
    savePersistedShift(checkpointDir, {
      shiftId: crashId,
      state: {
        ...seed.state,
        shiftId: crashId,
        executionMode: 'parallel',
        status: 'crashed',
        completedSteps: ['lane-sonar', 'lane-deps'],
        tasks: seed.state.tasks.filter(
          (t) => t.lane === 'sonar-remediation' || t.lane === 'dep-cve-upgrade',
        ),
      },
      latestCheckpoint: partialCp,
      checkpoints: [superstep0!],
      steps: [startStep!, sonarStep!, depsStep!],
      executedStepCounts: { 'lane-sonar': 1, 'lane-deps': 1 },
    });

    const resumed = await resumeNightShift(crashId, {
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      checkpointDir,
      logPath,
    });

    expect(resumed.state.status).toBe('completed');
    expect(resumed.state.executionMode).toBe('parallel');
    expect(resumed.executedStepCounts).toEqual({
      'lane-sonar': 1,
      'lane-deps': 1,
      'lane-flaky': 1,
      'lane-issues': 1,
    });
    expect(resumed.state.skippedOnResumeSteps).toEqual(['lane-sonar', 'lane-deps']);
  }, 25_000);

  it('resumes from an earlier sequential Omega superstep checkpoint with ZERO repeated finished lanes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-resume-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    // Run a complete sequential shift first so we can extract the exact Omega checkpoint right after lane-flaky
    const full = await runNightShift({
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      executionMode: 'sequential',
      shiftId: 'shift-resume-seed',
      checkpointDir,
      logPath,
    });

    const midCheckpoint = full.checkpoints.find(
      (cp) => cp.completedNodeIds.includes('lane-flaky') && !cp.completedNodeIds.includes('lane-deps'),
    );
    expect(midCheckpoint).toBeDefined();

    // Persist simulated crashed state right after lane-flaky
    const simulatedCrashId = 'shift-crashed-mid';
    const partialTasks = full.state.tasks.filter(
      (t) => t.lane === 'sonar-remediation' || t.lane === 'flaky-coverage',
    );
    savePersistedShift(checkpointDir, {
      shiftId: simulatedCrashId,
      state: {
        ...full.state,
        shiftId: simulatedCrashId,
        status: 'crashed',
        completedSteps: ['lane-sonar', 'lane-flaky'],
        tasks: partialTasks,
      },
      latestCheckpoint: midCheckpoint,
      checkpoints: full.checkpoints.slice(0, full.checkpoints.indexOf(midCheckpoint!) + 1),
      steps: full.steps.filter((s) => midCheckpoint!.completedNodeIds.includes(s.nodeId)),
      executedStepCounts: { 'lane-sonar': 1, 'lane-flaky': 1 },
    });

    const loaded = loadPersistedShift(checkpointDir, simulatedCrashId);
    expect(loaded?.state.status).toBe('crashed');

    const resumed = await resumeNightShift(simulatedCrashId, {
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      checkpointDir,
      logPath,
    });

    expect(resumed.state.status).toBe('completed');
    expect(resumed.executedStepCounts['lane-sonar']).toBe(1);
    expect(resumed.executedStepCounts['lane-flaky']).toBe(1);
    expect(resumed.executedStepCounts['lane-deps']).toBe(1);
    expect(resumed.executedStepCounts['lane-issues']).toBe(1);
    expect(resumed.state.skippedOnResumeSteps).toEqual(['lane-sonar', 'lane-flaky']);
  }, 20_000);

  it('constructs the Scout -> Solver -> Verifier Omega team and preserves shift memory across restarts', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-team-'));
    const memoryPath = path.join(tempDir, 'memory.json');
    const ksPath = path.join(tempDir, 'TEAM_KILL_SWITCH');
    const bundle1 = createNightShiftTeam({ memoryPath, killSwitchPath: ksPath });

    expect(bundle1.team.id).toBe('night-shift-crew');
    await bundle1.recordShiftLearning({
      lane: 'sonar-remediation',
      taskId: 't-mem-1',
      summary: 'Replaced MD5 with SHA-256 cleanly',
      outcome: 'passed',
    });

    // Re-instantiating team (e.g., on crash resume) must append instead of wiping prior learnings
    const bundle2 = createNightShiftTeam({ memoryPath, killSwitchPath: ksPath });
    await Promise.all([
      bundle2.recordShiftLearning({
        lane: 'flaky-coverage',
        taskId: 't-mem-2',
        summary: 'Stabilized scheduler spec',
        outcome: 'passed',
      }),
      bundle2.recordShiftLearning({
        lane: 'dep-cve-upgrade',
        taskId: 't-mem-3',
        summary: 'Checked esbuild CVE',
        outcome: 'passed',
      }),
      bundle2.recordShiftLearning({
        lane: 'issue-to-pr',
        taskId: 't-mem-4',
        summary: 'Fixed issue #101',
        outcome: 'passed',
      }),
    ]);
    const stored = JSON.parse(fs.readFileSync(memoryPath, 'utf8')) as { records: { taskId: string }[] };
    expect(stored.records.map((r) => r.taskId)).toEqual(['t-mem-1', 't-mem-2', 't-mem-3', 't-mem-4']);
  });

  it('enforces config.authority.maxBudgetUsd and configured killSwitchPath at runtime', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-budget-ks-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');
    const customKs = path.join(tempDir, 'CUSTOM_KILL_SWITCH');
    const baseCfg = loadConfig();

    const lowBudgetConfigPath = path.join(tempDir, 'low-budget.config.json');
    fs.writeFileSync(
      lowBudgetConfigPath,
      JSON.stringify({
        ...baseCfg,
        authority: {
          ...baseCfg.authority,
          maxBudgetUsd: 0.2,
          killSwitchPath: customKs,
        },
      }),
      'utf8',
    );

    const budgetRun = await runNightShift({
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      shiftId: 'shift-budget-cap',
      configPath: lowBudgetConfigPath,
      checkpointDir,
      logPath,
      cleanupWorktrees: true,
    });

    expect(budgetRun.executedStepCounts['lane-sonar']).toBe(1);
    // The next reservation would bring $0.14 to $0.25, above the $0.20 cap.
    expect(budgetRun.state.totalCostUsd).toBeLessThanOrEqual(0.2);
    expect(budgetRun.executedStepCounts['lane-flaky']).toBeUndefined();
    expect(budgetRun.executedStepCounts['lane-deps']).toBeUndefined();
    expect(budgetRun.executedStepCounts['lane-issues']).toBeUndefined();
    const budgetEntries = new ShiftLogger(logPath).readEntries();
    expect(budgetEntries.some((e) => e.event === 'budget_cap_reached')).toBe(true);

    // Arm custom configured killSwitchPath — shift must halt immediately with 0 lanes executed
    setKillSwitch(true, 'custom kill switch test', customKs);
    try {
      const halted = await runNightShift({
        repoRoot: tempDir,
        targetDir: path.resolve('demo-target'),
        mode: 'demo',
        shiftId: 'shift-ks-halted',
        configPath: lowBudgetConfigPath,
        checkpointDir,
        logPath,
      });
      expect(halted.state.status).toBe('halted_kill_switch');
      expect(halted.state.killSwitchActive).toBe(true);
      expect(Object.keys(halted.executedStepCounts)).toHaveLength(0);
    } finally {
      setKillSwitch(false, 'cleanup', customKs);
    }

    // Disabled lane in config must be skipped cleanly
    const disabledLaneConfigPath = path.join(tempDir, 'disabled-lane.config.json');
    fs.writeFileSync(
      disabledLaneConfigPath,
      JSON.stringify({
        ...baseCfg,
        authority: { ...baseCfg.authority, killSwitchPath: customKs },
        lanes: {
          ...baseCfg.lanes,
          'dep-cve-upgrade': { ...baseCfg.lanes['dep-cve-upgrade'], enabled: false },
          'issue-to-pr': { ...baseCfg.lanes['issue-to-pr'], enabled: false },
        },
      }),
      'utf8',
    );
    const partialRun = await runNightShift({
      repoRoot: tempDir,
      targetDir: path.resolve('demo-target'),
      mode: 'demo',
      shiftId: 'shift-disabled-lanes',
      configPath: disabledLaneConfigPath,
      checkpointDir,
      logPath,
      cleanupWorktrees: true,
    });
    expect(partialRun.state.status).toBe('completed');
    expect(partialRun.executedStepCounts['lane-sonar']).toBe(1);
    expect(partialRun.executedStepCounts['lane-flaky']).toBe(1);
    expect(partialRun.executedStepCounts['lane-deps']).toBeUndefined();
    expect(partialRun.executedStepCounts['lane-issues']).toBeUndefined();
  }, 25_000);

  it('resolves executionMode precedence and persists partial parallel crash checkpoints on crashAfterStep', async () => {
    const baseCfg = loadConfig();
    const cfgNoMode = {
      ...baseCfg,
      authority: { ...baseCfg.authority, executionMode: undefined, maxConcurrentLanes: 1 },
    };
    expect(resolveExecutionMode({ executionMode: 'sequential' }, baseCfg)).toBe('sequential');
    expect(resolveExecutionMode({}, cfgNoMode)).toBe('sequential');
    expect(resolveExecutionMode({ maxConcurrentLanes: 4 }, cfgNoMode)).toBe('parallel');
    expect(resolveExecutionMode({}, baseCfg)).toBe('parallel');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-par-crash-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    const s1 = vi.spyOn(sonarLane, 'runSonarRemediationLane').mockResolvedValue([
      makeMockTask('sonar-remediation', 'c-sonar', 0.05),
    ]);
    const s2 = vi.spyOn(flakyLane, 'runFlakyCoverageLane').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([makeMockTask('flaky-coverage', 'c-flaky', 0.05)]), 250)),
    );
    const s3 = vi.spyOn(depLane, 'runDepCveUpgradeLane').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([makeMockTask('dep-cve-upgrade', 'c-deps', 0.05)]), 250)),
    );
    const s4 = vi.spyOn(issueLane, 'runIssueToPrLane').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([makeMockTask('issue-to-pr', 'c-issues', 0.05)]), 250)),
    );
    let snapshotAtExit: ReturnType<typeof loadPersistedShift>;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      snapshotAtExit = loadPersistedShift(checkpointDir, 'shift-par-crash-inject');
      throw new Error(`SIMULATED_EXIT_${String(code)}`);
    }) as never);

    try {
      await expect(
        runNightShift({
          repoRoot: tempDir,
          targetDir: path.resolve('demo-target'),
          mode: 'demo',
          executionMode: 'parallel',
          shiftId: 'shift-par-crash-inject',
          checkpointDir,
          logPath,
          crashAfterStep: 'lane-sonar',
        }),
      ).rejects.toThrow();

      expect(exitSpy).toHaveBeenCalledWith(137);
      expect(snapshotAtExit?.state.status).toBe('crashed');
      expect(snapshotAtExit?.latestCheckpoint?.phase).toBe('failed');
      expect(snapshotAtExit?.latestCheckpoint?.completedNodeIds).toContain('lane-sonar');
      expect(snapshotAtExit?.latestCheckpoint?.completedNodeIds).not.toContain('lane-flaky');
    } finally {
      exitSpy.mockRestore();
      s1.mockRestore();
      s2.mockRestore();
      s3.mockRestore();
      s4.mockRestore();
    }
  }, 15_000);
});
