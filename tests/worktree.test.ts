import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import {
  assertStrictlyInsideWorktreeBase,
  createWorktree,
  getWorktreeDiff,
  listWorktreeEntries,
  listWorktrees,
  openDraftPr,
  removeWorktree,
  resolveBaseRef,
  resolveSystemBinary,
} from '../src/sandbox/worktree.js';

describe('worktree manager', () => {
  it('resolves a valid base git ref and creates/removes an isolated nightshift worktree', () => {
    const baseRef = resolveBaseRef(process.cwd());
    expect(baseRef).toBeTruthy();
    expect(resolveSystemBinary('git')).toBeTruthy();

    const wt = createWorktree('---test-lane---', '---unit-01---');
    try {
      expect(wt.branch).toBe('nightshift/test-lane/unit-01');
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(listWorktrees().some((p) => p.includes('test-lane-unit-01'))).toBe(true);
      expect(typeof getWorktreeDiff(wt.worktreePath)).toBe('string');

      const noopPr = openDraftPr({
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        title: 'No changes',
        body: 'Should be a clean no-op when aheadCount is 0',
        dryRun: false,
      });
      expect(noopPr.created).toBe(false);
      expect(noopPr.command).toContain('no-op');
    } finally {
      removeWorktree('test-lane', 'unit-01');
    }
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
  }, 15_000);

  it('supports dry-run draft PR creation and blocks non-nightshift branch pushes', () => {
    const dry = openDraftPr({
      worktreePath: process.cwd(),
      branch: 'nightshift/sonar-remediation/task-1',
      title: 'Fix Sonar issue',
      body: 'Automated draft PR',
      dryRun: true,
    });
    expect(dry.created).toBe(false);
    expect(dry.prUrl).toContain('github.com');

    expect(() =>
      openDraftPr({
        worktreePath: process.cwd(),
        branch: 'main',
        title: 'Bad push',
        body: 'Should block',
        dryRun: true,
      }),
    ).toThrow(/NO_MAIN_PUSH/);
  });

  it('enforces strict worktreeBase containment, collision protection, and concurrent isolation', () => {
    const base = path.join(os.tmpdir(), 'nightshift-wt-base-check');
    expect(() => assertStrictlyInsideWorktreeBase(base, base)).toThrow(/Safety violation/);
    expect(() => assertStrictlyInsideWorktreeBase(path.dirname(base), base)).toThrow(/Safety violation/);
    expect(() => assertStrictlyInsideWorktreeBase(path.join(base, '..', 'escape'), base)).toThrow(/Safety violation/);

    expect(() =>
      createWorktree('lane', 't1', { branchPrefix: 'main/' }),
    ).toThrow(/branchPrefix/i);

    const wtA = createWorktree('conc-a', 'task-1');
    const wtB = createWorktree('conc-b', 'task-2');
    try {
      const entries = listWorktreeEntries();
      expect(entries.some((e) => path.resolve(e.path) === path.resolve(wtA.worktreePath) && e.locked)).toBe(true);
      expect(entries.some((e) => path.resolve(e.path) === path.resolve(wtB.worktreePath) && e.locked)).toBe(true);

      // Concurrent worker trying to overwrite an active locked worktree must fail instead of destroying it
      expect(() => createWorktree('conc-a', 'task-1')).toThrow(/collision/i);

      // Removing wtA must leave wtB completely intact and locked
      removeWorktree('conc-a', 'task-1');
      expect(fs.existsSync(wtA.worktreePath)).toBe(false);
      expect(fs.existsSync(wtB.worktreePath)).toBe(true);
      expect(listWorktrees().some((p) => path.resolve(p) === path.resolve(wtB.worktreePath))).toBe(true);
    } finally {
      removeWorktree('conc-a', 'task-1');
      removeWorktree('conc-b', 'task-2');
    }

    const ksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-pr-ks-'));
    const ksPath = path.join(ksDir, 'KILL_SWITCH');
    setKillSwitch(true, 'test-pr-block', ksPath);
    try {
      expect(() =>
        openDraftPr({
          worktreePath: process.cwd(),
          branch: 'nightshift/sonar-remediation/task-1',
          title: 'Blocked by kill switch',
          body: 'Should halt',
          dryRun: true,
          killSwitchPath: ksPath,
        }),
      ).toThrow(/KILL_SWITCH_ACTIVE/);
    } finally {
      setKillSwitch(false, 'cleanup', ksPath);
    }
  }, 20_000);

  it('supports concurrent Promise.all worktree creation and cleanup with atomic locks', async () => {
    const specs = [
      { lane: 'par-sonar', taskId: 't1' },
      { lane: 'par-flaky', taskId: 't2' },
      { lane: 'par-deps', taskId: 't3' },
      { lane: 'par-issues', taskId: 't4' },
    ];
    const created = await Promise.all(specs.map((s) => Promise.resolve().then(() => createWorktree(s.lane, s.taskId))));
    try {
      const entries = listWorktreeEntries();
      for (const wt of created) {
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(entries.some((e) => path.resolve(e.path) === path.resolve(wt.worktreePath) && e.locked)).toBe(true);
      }
    } finally {
      await Promise.all(specs.map((s) => Promise.resolve().then(() => removeWorktree(s.lane, s.taskId))));
    }
    for (const wt of created) {
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
    }
  }, 25_000);
});
