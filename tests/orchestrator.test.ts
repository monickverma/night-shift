import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import {
  loadPersistedShift,
  resumeNightShift,
  runNightShift,
  savePersistedShift,
} from '../src/workflows/orchestrator.js';
import { createNightShiftTeam } from '../src/workflows/team.js';

describe('Omega orchestrator, 4 lanes, team memory, and crash recovery', () => {
  it('runs all 4 lanes end-to-end in demo mode and persists Omega checkpoints & shift log', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-orch-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    const bundle = await runNightShift({
      mode: 'demo',
      shiftId: 'shift-test-full',
      checkpointDir,
      logPath,
      cleanupWorktrees: true,
    });

    expect(bundle.state.status).toBe('completed');
    expect(bundle.state.completedSteps).toEqual(['lane-sonar', 'lane-flaky', 'lane-deps', 'lane-issues']);
    expect(bundle.state.tasks.filter((t) => t.status === 'passed').length).toBeGreaterThanOrEqual(4);
    expect(bundle.state.tasks.some((t) => t.status === 'needs_human')).toBe(true);
    expect(bundle.state.tasks.some((t) => t.status === 'skipped')).toBe(true);
    expect(bundle.state.hookInterceptions.length).toBeGreaterThanOrEqual(2);
    expect(bundle.state.sonarAfter.qualityGate).toBe('OK');

    const logger = new ShiftLogger(logPath);
    const entries = logger.readEntries();
    expect(entries.some((e) => e.level === 'CHECKPOINT')).toBe(true);
    expect(entries.some((e) => e.level === 'HOOK')).toBe(true);
  }, 20_000);

  it('resumes from an earlier Omega superstep checkpoint with ZERO repeated finished lanes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-resume-'));
    const checkpointDir = path.join(tempDir, 'checkpoints');
    const logPath = path.join(tempDir, 'night-shift.log');

    // Run a complete shift first so we can extract the exact Omega checkpoint right after lane-flaky
    const full = await runNightShift({
      mode: 'demo',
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
    await bundle2.recordShiftLearning({
      lane: 'flaky-coverage',
      taskId: 't-mem-2',
      summary: 'Stabilized scheduler spec',
      outcome: 'passed',
    });
    const stored = JSON.parse(fs.readFileSync(memoryPath, 'utf8')) as { records: { taskId: string }[] };
    expect(stored.records.map((r) => r.taskId)).toEqual(['t-mem-1', 't-mem-2']);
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
      mode: 'demo',
      shiftId: 'shift-budget-cap',
      configPath: lowBudgetConfigPath,
      checkpointDir,
      logPath,
      cleanupWorktrees: true,
    });

    expect(budgetRun.executedStepCounts['lane-sonar']).toBe(1);
    expect(budgetRun.executedStepCounts['lane-flaky']).toBe(1);
    // Spend is $0.14 + $0.11 = $0.25 >= $0.20, so Lanes 3 & 4 must NOT launch
    expect(budgetRun.executedStepCounts['lane-deps']).toBeUndefined();
    expect(budgetRun.executedStepCounts['lane-issues']).toBeUndefined();
    const budgetEntries = new ShiftLogger(logPath).readEntries();
    expect(budgetEntries.some((e) => e.event === 'budget_cap_reached')).toBe(true);

    // Arm custom configured killSwitchPath — shift must halt immediately with 0 lanes executed
    setKillSwitch(true, 'custom kill switch test', customKs);
    try {
      const halted = await runNightShift({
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
});
