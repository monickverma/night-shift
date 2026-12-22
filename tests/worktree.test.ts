import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import {
  assertStrictlyInsideWorktreeBase,
  createWorktree,
  getReviewDiff,
  getWorktreeDiff,
  listWorktreeEntries,
  listWorktrees,
  openDraftPr,
  removeWorktree,
  resolveBaseRef,
  resolveSystemBinary,
} from '../src/sandbox/worktree.js';

describe('worktree manager', () => {
  // Exercise real Git locks without touching the user's branches, remotes,
  // worktree registry or any shift currently running in the checkout.
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-git-'));
  const options = { repoRoot };
  beforeAll(() => {
    const git = (...args: string[]) => execFileSync(resolveSystemBinary('git'), args, { cwd: repoRoot });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repoRoot, 'fixture.txt'), 'seed');
    git('add', 'fixture.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'seed');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }, 30_000);
  afterAll(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  it('reviews staged and new files without modifying the index and stops a changed patch before publication', () => {
    const wt = createWorktree('review', 'snapshot', options);
    try {
      const git = (...args: string[]) => execFileSync(resolveSystemBinary('git'), args, {
        cwd: wt.worktreePath, encoding: 'utf8',
      }).trim();
      fs.writeFileSync(path.join(wt.worktreePath, 'fixture.txt'), 'staged');
      git('add', 'fixture.txt');
      const added = path.join(wt.worktreePath, 'new.test.ts');
      fs.writeFileSync(added, 'it.skip("unsafe", () => {});');
      const before = git('status', '--porcelain');
      const reviewedDiff = getReviewDiff(wt.worktreePath);
      expect(reviewedDiff).toContain('+staged');
      expect(reviewedDiff).toContain('+it.skip');
      expect(git('status', '--porcelain')).toBe(before);
      fs.writeFileSync(added, 'changed after review');
      expect(() => openDraftPr({
        ...wt, reviewedDiff, title: 'Changed patch', body: 'Local regression test',
      })).toThrow(/changed after review/);
      expect(git('status', '--porcelain')).toBe(before);
    } finally {
      removeWorktree('review', 'snapshot', options);
    }
  }, 25_000);

  it('resolves a valid base git ref and creates/removes an isolated nightshift worktree', () => {
    const baseRef = resolveBaseRef(repoRoot);
    expect(baseRef).toBeTruthy();
    expect(resolveSystemBinary('git')).toBeTruthy();

    const wt = createWorktree('---test-lane---', '---unit-01---', options);
    try {
      expect(wt.branch).toBe('nightshift/test-lane/unit-01');
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(listWorktrees(repoRoot).some((p) => p.includes('test-lane-unit-01'))).toBe(true);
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
      removeWorktree('test-lane', 'unit-01', options);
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

    const wtA = createWorktree('conc-a', 'task-1', options);
    const wtB = createWorktree('conc-b', 'task-2', options);
    try {
      const entries = listWorktreeEntries(repoRoot);
      expect(entries.some((e) => path.resolve(e.path) === path.resolve(wtA.worktreePath) && e.locked)).toBe(true);
      expect(entries.some((e) => path.resolve(e.path) === path.resolve(wtB.worktreePath) && e.locked)).toBe(true);

      // Concurrent worker trying to overwrite an active locked worktree must fail instead of destroying it
      expect(() => createWorktree('conc-a', 'task-1', options)).toThrow(/collision/i);

      // Removing wtA must leave wtB completely intact and locked
      removeWorktree('conc-a', 'task-1', options);
      expect(fs.existsSync(wtA.worktreePath)).toBe(false);
      expect(fs.existsSync(wtB.worktreePath)).toBe(true);
      expect(listWorktrees(repoRoot).some((p) => path.resolve(p) === path.resolve(wtB.worktreePath))).toBe(true);
    } finally {
      removeWorktree('conc-b', 'task-2', options);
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
    const created = await Promise.all(specs.map((s) => Promise.resolve().then(() => createWorktree(s.lane, s.taskId, options))));
    try {
      const entries = listWorktreeEntries(repoRoot);
      for (const wt of created) {
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(entries.some((e) => path.resolve(e.path) === path.resolve(wt.worktreePath) && e.locked)).toBe(true);
      }
    } finally {
      await Promise.all(specs.map((s) => Promise.resolve().then(() => removeWorktree(s.lane, s.taskId, options))));
    }
    for (const wt of created) {
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
    }
  }, 25_000);
});
