import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateGuardrailHook,
  isKillSwitchActive,
  setKillSwitch,
} from '../src/hooks/guardrails.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-guard-'));
const tempKillSwitch = path.join(tempDir, 'KILL_SWITCH');

afterEach(() => {
  setKillSwitch(false, 'cleanup', tempKillSwitch);
});

describe('guardrails', () => {
  it('blocks destructive FS commands outside worktree with an explanation', () => {
    const res = evaluateGuardrailHook('rm -rf /tmp/prod', {
      inWorktree: false,
      killSwitchPath: tempKillSwitch,
    });
    expect(res.allowed).toBe(false);
    expect(res.ruleId).toBe('NO_DESTRUCTIVE_FS');
    expect(res.suggestion).toBeTruthy();
  });

  it('blocks force pushes and direct pushes to main while allowing nightshift branches', () => {
    const mainPush = evaluateGuardrailHook('git push origin main', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(mainPush.allowed).toBe(false);
    expect(mainPush.ruleId).toBe('NO_MAIN_PUSH');

    const forcePush = evaluateGuardrailHook('git push --force origin nightshift/sonar/t1', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(forcePush.allowed).toBe(false);
    expect(forcePush.ruleId).toBe('NO_MAIN_PUSH');

    const safePush = evaluateGuardrailHook('git push -u origin nightshift/sonar/t1', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(safePush.allowed).toBe(true);
  });

  it('blocks secret file access and destructive DB commands', () => {
    const envRead = evaluateGuardrailHook('cat .env', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(envRead.allowed).toBe(false);
    expect(envRead.ruleId).toBe('NO_SECRET_ACCESS');

    const dropDb = evaluateGuardrailHook('psql -c "DROP TABLE users;"', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(dropDb.allowed).toBe(false);
    expect(dropDb.ruleId).toBe('NO_DB_DESTROY');
  });

  it('enforces worktree confinement and global kill switch', () => {
    const escape = evaluateGuardrailHook('edit file', {
      inWorktree: true,
      worktreeRoot: path.join(tempDir, 'wt'),
      targetPath: path.join(tempDir, 'outside.ts'),
      killSwitchPath: tempKillSwitch,
    });
    expect(escape.allowed).toBe(false);
    expect(escape.ruleId).toBe('WORKTREE_CONFINEMENT');

    setKillSwitch(true, 'test halt', tempKillSwitch);
    expect(isKillSwitchActive(tempKillSwitch)).toBe(true);
    const halted = evaluateGuardrailHook('git status', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(halted.allowed).toBe(false);
    expect(halted.ruleId).toBe('KILL_SWITCH_ACTIVE');
  });
});
