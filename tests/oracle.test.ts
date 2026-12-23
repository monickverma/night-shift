import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateGuardrailHook } from '../src/hooks/guardrails.js';
import {
  captureOracle,
  isProtectedPath,
  oracleGuardCheck,
  verifyOracle,
} from '../src/hooks/oracle.js';
import { openDraftPr } from '../src/sandbox/worktree.js';

const tempDirs: string[] = [];

function makeFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-oracle-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'verification'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'sandbox'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'base.test.ts'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'hooks', 'guardrails.ts'), '// hook\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'vitest.config.ts'), 'export default {};\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'vitest run' } }, null, 2),
    'utf8',
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('immutable oracle guard', () => {
  it('detects modified, deleted, and newly added protected config files while allowing new test files', () => {
    const root = makeFixture();
    const baseline = captureOracle(root);
    expect(baseline.testCount).toBe(1);
    expect(verifyOracle(root, baseline).ok).toBe(true);

    // Version bump in package.json is allowed (scripts unchanged)
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { test: 'vitest run' } }, null, 2),
      'utf8',
    );
    expect(verifyOracle(root, baseline).ok).toBe(true);

    // Adding a new separate test file is allowed
    fs.writeFileSync(path.join(root, 'tests', 'new-repro.test.ts'), 'export const y = 2;\n', 'utf8');
    const afterNewTest = verifyOracle(root, baseline);
    expect(afterNewTest.ok).toBe(true);
    expect(afterNewTest.testCount).toBe(2);

    // Modifying package.json scripts fails
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { test: 'echo skip' } }, null, 2),
      'utf8',
    );
    expect(verifyOracle(root, baseline).violations).toContain('MODIFIED: package.json');

    // Deleting a baseline test fails
    fs.unlinkSync(path.join(root, 'tests', 'base.test.ts'));
    expect(verifyOracle(root, baseline).violations).toContain('MISSING: tests/base.test.ts');

    // Adding a new protected hook file fails
    fs.writeFileSync(path.join(root, 'src', 'hooks', 'evil.ts'), '// injected\n', 'utf8');
    expect(verifyOracle(root, baseline).violations).toContain('ADDITIONAL: src/hooks/evil.ts');
  });

  it('handles relative paths, allows reads & new tests, blocks baseline writes and shell redirects', () => {
    const root = makeFixture();
    const baseline = captureOracle(root);

    expect(isProtectedPath('tests/base.test.ts', root)).toBe(true);
    expect(isProtectedPath('src/app.ts', root)).toBe(false);

    // Read is allowed
    expect(oracleGuardCheck('read_file tests/base.test.ts', 'tests/base.test.ts', root, baseline.entries).protected).toBe(false);

    // Writing a new separate test file is allowed
    expect(
      evaluateGuardrailHook('write_file tests/new-case.test.ts', {
        inWorktree: true,
        worktreeRoot: root,
        targetPath: 'tests/new-case.test.ts',
        baselineOraclePaths: baseline.entries,
      }).allowed,
    ).toBe(true);

    // Editing baseline test is blocked
    const editBlocked = evaluateGuardrailHook('edit_file tests/base.test.ts', {
      inWorktree: true,
      worktreeRoot: root,
      targetPath: 'tests/base.test.ts',
      baselineOraclePaths: baseline.entries,
    });
    expect(editBlocked.allowed).toBe(false);
    expect(editBlocked.ruleId).toBe('IMMUTABLE_ORACLE_GUARD');

    // Shell redirect into vitest.config.ts is blocked even without explicit targetPath
    const shellBlocked = evaluateGuardrailHook('echo "bad" > vitest.config.ts', {
      inWorktree: true,
      worktreeRoot: root,
      baselineOraclePaths: baseline.entries,
    });
    expect(shellBlocked.allowed).toBe(false);
    expect(shellBlocked.ruleId).toBe('IMMUTABLE_ORACLE_GUARD');
  });

  it('blocks openDraftPr when reviewedDiff modifies protected files, permits new test files', () => {
    const root = makeFixture();
    const badDiff = [
      'diff --git a/tests/base.test.ts b/tests/base.test.ts',
      '--- a/tests/base.test.ts',
      '+++ b/tests/base.test.ts',
      '@@ -1 +1 @@',
      '-export const x = 1;',
      '+export const x = 999;',
    ].join('\n');
    expect(() =>
      openDraftPr({
        worktreePath: root,
        branch: 'nightshift/test/fix',
        title: 'Bad PR',
        body: 'Should fail',
        reviewedDiff: badDiff,
        dryRun: true,
      }),
    ).toThrow(/Oracle guard blocked publication/);

    const goodDiff = [
      'diff --git a/tests/added.test.ts b/tests/added.test.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/tests/added.test.ts',
      '@@ -0,0 +1 @@',
      '+export const added = true;',
    ].join('\n');
    const res = openDraftPr({
      worktreePath: root,
      branch: 'nightshift/test/fix',
      title: 'Good PR',
      body: 'Should pass',
      reviewedDiff: goodDiff,
      dryRun: true,
    });
    expect(res.prUrl).toContain('draft-');
  });
});
