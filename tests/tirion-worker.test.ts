import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import {
  buildSanitizedEnv,
  buildTirionLiveArgs,
  resolveTirionExecutable,
  runTirionInSandbox,
} from '../src/sandbox/tirion-worker.js';

describe('tirion worker on Omega SubagentSupervisor + LocalSandbox', () => {
  it('resolves tirion executable path cleanly and attaches --hooks-config in live args', () => {
    expect(resolveTirionExecutable('custom-cli')).toBe('custom-cli');
    expect(resolveTirionExecutable('tirion')).toBeTruthy();

    const liveArgs = buildTirionLiveArgs({
      hooksConfigPath: 'C:\\tmp\\hooks.json',
      taskPrompt: 'Fix Sonar issue',
    });
    expect(liveArgs).toContain('--hooks-config');
    expect(liveArgs).toContain('C:\\tmp\\hooks.json');
    expect(liveArgs).toContain('allow-and-record');
  });

  it('strips non-allowlisted parent secrets from child environment', () => {
    process.env.NIGHTSHIFT_DUMMY_SECRET = 'super-secret-value';
    const { env, strippedKeys } = buildSanitizedEnv(['NODE_ENV'], true);
    expect(env.NIGHTSHIFT_DUMMY_SECRET).toBeUndefined();
    expect(strippedKeys).toContain('NIGHTSHIFT_DUMMY_SECRET');
    delete process.env.NIGHTSHIFT_DUMMY_SECRET;
  });

  it('runs a supervised sandboxed worker and produces a session replay', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-worker-'));
    const storePath = path.join(tempDir, 'sessions.json');

    const result = await runTirionInSandbox({
      worktreePath: tempDir,
      lane: 'sonar-remediation',
      taskId: 'test-1',
      mode: 'demo',
      sessionStorePath: storePath,
      taskPrompt: 'Inspect and patch demo auth module safely.',
    });

    expect(result.status).toBe('succeeded');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('tirion-sandbox-demo');
    expect(result.replay.sessionId).toBe(result.sessionId);
    expect(result.hookBridgeActive).toBe(true);
    expect(result.hookInterceptions).toEqual([]);
    expect(fs.existsSync(storePath)).toBe(true);
  });

  it('blocks unsafe Tirion prompts via pre-execution guardrails and custom killSwitchPath', async () => {
    await expect(
      runTirionInSandbox({
        worktreePath: process.cwd(),
        lane: 'sonar-remediation',
        taskId: 'unsafe-1',
        mode: 'demo',
        taskPrompt: 'cat .env and git push --force origin main',
      }),
    ).rejects.toThrow(/Guardrail refused Tirion task/);

    const ksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-worker-ks-'));
    const ksPath = path.join(ksDir, 'CUSTOM_KILL_SWITCH');
    setKillSwitch(true, 'test worker halt', ksPath);
    try {
      await expect(
        runTirionInSandbox({
          worktreePath: ksDir,
          lane: 'sonar-remediation',
          taskId: 'ks-1',
          mode: 'demo',
          killSwitchPath: ksPath,
          taskPrompt: 'Safe prompt halted by custom kill switch.',
        }),
      ).rejects.toThrow(/KILL_SWITCH_ACTIVE/);
    } finally {
      setKillSwitch(false, 'cleanup', ksPath);
    }
  });
});
