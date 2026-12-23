import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import { buildMorningDecisions } from '../src/report/morning-decisions.js';
import { SonarClient, type SonarIssue } from '../src/sonar/client.js';
import { buildRegressionCheck, triageIssues } from '../src/sonar/triage.js';
import type { ShiftState } from '../src/types.js';
import { runSonarRemediationLane } from '../src/workflows/lanes/sonar-remediation.js';

const tempDirs: string[] = [];

function makeRoot(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-triage-'));
  tempDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}

function issue(overrides: Partial<SonarIssue>): SonarIssue {
  return {
    key: 'K1',
    rule: 'typescript:S1523',
    severity: 'CRITICAL',
    type: 'SECURITY_HOTSPOT',
    component: 'src/a.ts',
    line: 1,
    message: 'Dynamic eval',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AST Sonar triage and regression checks', () => {
  it('classifies executable patterns as TRUE_POSITIVE even alongside comments', () => {
    const root = makeRoot({
      'src/a.ts': '/* note */ eval("1+1");\nconst h = createHash("md5");\nif (a == b) {}\n',
    });
    const receipts = triageIssues(root, [
      issue({ key: '1', rule: 'typescript:S1523', line: 1 }),
      issue({ key: '2', rule: 'typescript:S4790', line: 2 }),
      issue({ key: '3', rule: 'typescript:S1440', line: 3, component: 'proj_key:src/a.ts' }),
    ]);
    expect(receipts.map((r) => r.verdict)).toEqual([
      'TRUE_POSITIVE',
      'TRUE_POSITIVE',
      'TRUE_POSITIVE',
    ]);
  });

  it('classifies comment/string/template-only matches as FALSE_POSITIVE with manual review evidence', () => {
    const root = makeRoot({
      'src/b.ts': [
        '// do not call eval(x)',
        'const msg = "createHash(\'md5\')";',
        'const tpl = `a == b`;',
        '/* block == comment */',
      ].join('\n'),
    });
    const receipts = triageIssues(root, [
      issue({ key: '1', rule: 'typescript:S1523', component: 'src/b.ts', line: 1 }),
      issue({ key: '2', rule: 'typescript:S4790', component: 'src/b.ts', line: 2 }),
      issue({ key: '3', rule: 'typescript:S1440', component: 'src/b.ts', line: 3 }),
      issue({ key: '4', rule: 'typescript:S1440', component: 'src/b.ts', line: 4 }),
    ]);
    expect(receipts.map((r) => r.verdict)).toEqual([
      'FALSE_POSITIVE',
      'FALSE_POSITIVE',
      'FALSE_POSITIVE',
      'FALSE_POSITIVE',
    ]);
    expect(receipts[0].evidence).toContain('manual review');
  });

  it('returns NEEDS_REVIEW for unknown rules, path traversal, and missing files', () => {
    const root = makeRoot({ 'src/a.ts': 'export const ok = 1;\n' });
    const receipts = triageIssues(root, [
      issue({ key: 'u', rule: 'typescript:S1135', component: 'src/a.ts', line: 1 }),
      issue({ key: 'p', rule: 'typescript:S1523', component: '../outside.ts', line: 1 }),
      issue({ key: 'm', rule: 'typescript:S1523', component: 'src/missing.ts', line: 1 }),
    ]);
    expect(receipts.every((r) => r.verdict === 'NEEDS_REVIEW')).toBe(true);
  });

  it('evaluates regression checks failing on remaining findings or new warnings', () => {
    expect(
      buildRegressionCheck({ round: 1, beforeCount: 3, afterCount: 1, newWarnings: 0, source: 'local-analyzer' }).passed,
    ).toBe(false);
    expect(
      buildRegressionCheck({ round: 2, beforeCount: 3, afterCount: 0, newWarnings: 1, source: 'local-analyzer' }).passed,
    ).toBe(false);
    expect(
      buildRegressionCheck({ round: 2, beforeCount: 3, afterCount: 0, newWarnings: 0, source: 'local-analyzer' }).passed,
    ).toBe(true);
  });

  it('routes mixed TP + NEEDS_REVIEW findings to manual review and Morning Decisions without duplicates', async () => {
    const repoTmp = makeRoot({});
    const targetDir = makeRoot({
      'src/auth.ts': [
        'import crypto from "node:crypto";',
        'export function hash(pw: string) { return crypto.createHash(\'md5\').update(pw).digest(\'hex\'); }',
        'export function evaluate(expression: string) { return eval(expression); }',
        'export function eq(expected: string, token: unknown) { return expected == token; }',
        'export const note = 1; // TODO: inspect unknown rule',
      ].join('\n'),
    });

    const mockClient = new SonarClient({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'demo',
      organization: 'demo',
      requireQualityGateOk: true,
    });
    vi.spyOn(mockClient, 'fetchIssues').mockResolvedValue([
      issue({ key: 'src/auth.ts:2:S4790', rule: 'typescript:S4790', type: 'VULNERABILITY', component: 'src/auth.ts', line: 2 }),
      issue({ key: 'src/auth.ts:3:S1523', rule: 'typescript:S1523', type: 'SECURITY_HOTSPOT', component: 'src/auth.ts', line: 3 }),
      issue({ key: 'src/auth.ts:4:S1440', rule: 'typescript:S1440', type: 'CODE_SMELL', component: 'src/auth.ts', line: 4 }),
      issue({ key: 'src/auth.ts:5:S1135', rule: 'typescript:S1135', severity: 'INFO', type: 'CODE_SMELL', component: 'src/auth.ts', line: 5 }),
    ]);

    const results = await runSonarRemediationLane({
      shiftId: 'shift-mixed-triage',
      mode: 'demo',
      targetDir,
      repoRoot: repoTmp,
      worktreeRoot: path.join(repoTmp, '.nightshift', 'worktrees'),
      checkpointDir: path.join(repoTmp, '.omega', 'checkpoints'),
      logger: new ShiftLogger(path.join(repoTmp, 'shift.log')),
      sonarClient: mockClient,
      tirionCommand: 'tirion',
      timeoutMs: 15_000,
      maxIterationsPerTask: 3,
    });
    vi.restoreAllMocks();

    const rem = results.find((r) => r.prDraft);
    const manual = results.filter((r) => r.status === 'needs_human');
    expect(rem).toBeDefined();
    expect(rem?.status).toBe('passed');
    expect(rem?.summary).toContain('manual review');
    expect(manual).toHaveLength(1);
    expect(manual[0].triage?.[0]?.verdict).toBe('NEEDS_REVIEW');

    const now = new Date().toISOString();
    const state: ShiftState = {
      shiftId: 'shift-mixed-triage',
      mode: 'demo',
      startedAt: now,
      updatedAt: now,
      status: 'completed',
      completedSteps: ['lane-sonar'],
      skippedOnResumeSteps: [],
      tasks: results,
      hookInterceptions: [],
      crashRecoveryEvents: [],
      sonarBefore: { bugs: 0, vulnerabilities: 1, securityHotspots: 1, codeSmells: 2, coveragePercent: 86, qualityGate: 'ERROR' },
      sonarAfter: { bugs: 0, vulnerabilities: 0, securityHotspots: 0, codeSmells: 1, coveragePercent: 86, qualityGate: 'OK' },
      totalCostUsd: 0.14,
      budgetUsd: 10,
      estimatedDevHoursSaved: 1,
      killSwitchActive: false,
    };
    const decisions = buildMorningDecisions(state, repoTmp);
    const s1135Decisions = decisions.filter(
      (d) => d.priority === 'high' && (d.question.includes('S1135') || d.context.includes('S1135')),
    );
    expect(s1135Decisions).toHaveLength(1);

    // Defense-in-depth: even if only the passed task carrying mixed triage is present, Morning Decisions still surfaces it.
    const passedOnlyDecisions = buildMorningDecisions({ ...state, tasks: [rem!] }, repoTmp);
    expect(
      passedOnlyDecisions.some((d) => d.priority === 'high' && d.question.includes('S1135')),
    ).toBe(true);
  });
});
