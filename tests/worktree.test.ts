import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createWorktree,
  getWorktreeDiff,
  listWorktrees,
  openDraftPr,
  removeWorktree,
  resolveBaseRef,
} from '../src/sandbox/worktree.js';

describe('worktree manager', () => {
  it('resolves a valid base git ref and creates/removes an isolated nightshift worktree', () => {
    const baseRef = resolveBaseRef(process.cwd());
    expect(baseRef).toBeTruthy();

    const wt = createWorktree('test-lane', 'unit-01');
    try {
      expect(wt.branch).toBe('nightshift/test-lane/unit-01');
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(listWorktrees().some((p) => p.includes('test-lane-unit-01'))).toBe(true);
      expect(typeof getWorktreeDiff(wt.worktreePath)).toBe('string');
    } finally {
      removeWorktree('test-lane', 'unit-01');
    }
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
  });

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
});
