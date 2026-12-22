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

  it('blocks split-flag rm, PowerShell aliases, refspec main/force pushes, and traversal/symlink escapes', () => {
    const destructiveVariants = [
      'rm -r -f /tmp/prod',
      'rm --recursive --force /tmp/prod',
      'ri -r -fo C:\\temp',
      'Remove-Item -Recurse -Force C:\\temp',
      'del /q /s C:\\temp',
      'rd /s /q C:\\temp',
    ];
    for (const cmd of destructiveVariants) {
      const res = evaluateGuardrailHook(cmd, { inWorktree: false, killSwitchPath: tempKillSwitch });
      expect(res.allowed, cmd).toBe(false);
      expect(res.ruleId, cmd).toBe('NO_DESTRUCTIVE_FS');
    }

    // Root/parent recursive delete must be blocked even when inWorktree is true
    const rootDelete = evaluateGuardrailHook('rm -rf /', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(rootDelete.allowed).toBe(false);
    expect(rootDelete.ruleId).toBe('NO_DESTRUCTIVE_FS');

    const pushBypasses = [
      'git push -u origin main',
      'git push origin HEAD:main',
      'git push origin nightshift/sonar/t1:main',
      'git push origin nightshift/sonar/t1:refs/heads/master',
      'git push origin +nightshift/sonar/t1',
      'git push --force-with-lease=main:abc origin nightshift/sonar/t1',
      'git -C . push origin main',
      'git push origin :nightshift/sonar/t1',
    ];
    for (const cmd of pushBypasses) {
      const res = evaluateGuardrailHook(cmd, { inWorktree: true, killSwitchPath: tempKillSwitch });
      expect(res.allowed, cmd).toBe(false);
      expect(res.ruleId, cmd).toBe('NO_MAIN_PUSH');
    }

    const safeRefspec = evaluateGuardrailHook('git push origin HEAD:nightshift/sonar/t1', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(safeRefspec.allowed).toBe(true);

    const secretVariants = [
      'cat .env.production',
      'cat<.env',
      'cat ~/.ssh/id_ed25519',
      'cat secrets.json',
      'cat .npmrc',
    ];
    for (const cmd of secretVariants) {
      const res = evaluateGuardrailHook(cmd, { inWorktree: true, killSwitchPath: tempKillSwitch });
      expect(res.allowed, cmd).toBe(false);
      expect(res.ruleId, cmd).toBe('NO_SECRET_ACCESS');
    }

    const truncateSql = evaluateGuardrailHook('psql -c "TRUNCATE users;"', {
      inWorktree: true,
      killSwitchPath: tempKillSwitch,
    });
    expect(truncateSql.allowed).toBe(false);
    expect(truncateSql.ruleId).toBe('NO_DB_DESTROY');

    const wtRoot = path.join(tempDir, 'wt-confinement');
    const outsideDir = path.join(tempDir, 'outside-target');
    fs.mkdirSync(wtRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const relEscape = evaluateGuardrailHook('edit file', {
      inWorktree: true,
      worktreeRoot: wtRoot,
      targetPath: '../outside-target/secret.ts',
      killSwitchPath: tempKillSwitch,
    });
    expect(relEscape.allowed).toBe(false);
    expect(relEscape.ruleId).toBe('WORKTREE_CONFINEMENT');

    const relSafe = evaluateGuardrailHook('edit file', {
      inWorktree: true,
      worktreeRoot: wtRoot,
      targetPath: 'src/auth.ts',
      killSwitchPath: tempKillSwitch,
    });
    expect(relSafe.allowed).toBe(true);

    const linkPath = path.join(wtRoot, 'escape-link');
    if (!fs.existsSync(linkPath)) {
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const symlinkEscape = evaluateGuardrailHook('edit file', {
      inWorktree: true,
      worktreeRoot: wtRoot,
      targetPath: path.join(linkPath, 'file.ts'),
      killSwitchPath: tempKillSwitch,
    });
    expect(symlinkEscape.allowed).toBe(false);
    expect(symlinkEscape.ruleId).toBe('WORKTREE_CONFINEMENT');

    // Direct worktree path inside root with inWorktree omitted remains allowed
    const insideExplicit = evaluateGuardrailHook('git status', {
      worktreeRoot: wtRoot,
      targetPath: 'src/index.ts',
      killSwitchPath: tempKillSwitch,
    });
    expect(insideExplicit.allowed).toBe(true);
  });
});
