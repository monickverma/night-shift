import { describe, expect, it } from 'vitest';
import {
  isVagueIssueBody,
  matchesIssuePr,
  sanitizeIssueBody,
} from '../src/workflows/lanes/issue-to-pr.js';

describe('issue ambiguity, sanitization, and PR matching helpers', () => {
  it('flags empty or vague issue bodies and accepts clear specs', () => {
    expect(isVagueIssueBody('')).toBe(true);
    expect(isVagueIssueBody('please improve this area soon')).toBe(true);
    expect(
      isVagueIssueBody('Acceptance criteria: throw RangeError when discountPercent < 0 or > 100 and round to 2 decimals.'),
    ).toBe(false);
  });

  it('strips null bytes and truncates oversized issue bodies', () => {
    const res = sanitizeIssueBody(`hello\0world ${'x'.repeat(2500)}`);
    expect(res.truncated).toBe(true);
    expect(res.raw).not.toContain('\0');
    expect(res.raw.length).toBe(2000);
  });

  it('matches exact issue PRs without confusing issue-2 with issue-20', () => {
    expect(matchesIssuePr({ title: '[Night Shift] Fix #2: billing', headRefName: 'nightshift/issue-to-pr/issue-2' }, 2)).toBe(true);
    expect(matchesIssuePr({ title: '[Night Shift] Fix #2: billing', headRefName: 'nightshift/issue-to-pr/issue-2-abc123' }, 2)).toBe(true);
    expect(matchesIssuePr({ title: '[Night Shift] Fix #20: other', headRefName: 'nightshift/issue-to-pr/issue-20' }, 2)).toBe(false);
    expect(matchesIssuePr({ title: 'Unrelated change issue-21', headRefName: 'feat/issue-21' }, 2)).toBe(false);
  });
});
