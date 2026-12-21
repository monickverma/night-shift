import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
  });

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
  });

  it('constructs the Scout -> Solver -> Verifier Omega team and persists shift memory', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-team-'));
    const memoryPath = path.join(tempDir, 'memory.json');
    const bundle = createNightShiftTeam({ memoryPath });

    expect(bundle.team.id).toBe('night-shift-crew');
    await bundle.recordShiftLearning({
      lane: 'sonar-remediation',
      taskId: 't-mem-1',
      summary: 'Replaced MD5 with SHA-256 cleanly',
      outcome: 'passed',
    });
    expect(fs.existsSync(memoryPath)).toBe(true);
  });
});
