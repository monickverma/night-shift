import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SonarIssue } from '../src/sonar/client.js';
import { buildRegressionCheck, triageIssues } from '../src/sonar/triage.js';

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
});
