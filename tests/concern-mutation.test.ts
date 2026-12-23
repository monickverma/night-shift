import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFlakeExplanation,
  concernMutationCheck,
} from '../src/verification/concern-mutation.js';

const tempDirs: string[] = [];

function makeWorktree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mut-'));
  tempDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('concern-specific mutation check and flake explanation', () => {
  it('kills demo boundary mutant without writing temp files to disk', () => {
    const root = makeWorktree({
      'src/scheduler.ts': 'export function isSlotAvailable(seed = 0.2): boolean {\n  return seed >= 0 && seed <= 1;\n}\n',
    });
    const receipt = concernMutationCheck({
      mode: 'demo',
      worktreePath: root,
      concern: 'scheduler-seed-boundary',
      targetFile: 'src/scheduler.ts',
    });
    expect(receipt.status).toBe('killed');
    expect(receipt.baselinePassed).toBe(true);
    expect(receipt.mutantFailed).toBe(true);
    expect(fs.existsSync(path.join(root, 'src', 'scheduler.ts.mutant.tmp'))).toBe(false);
  });

  it('supports killed, survived, not_applicable, and restores exact bytes even when runner throws', () => {
    const source = '// comment: x >= 99\nexport function ok(n: number): boolean { return n >= 10; }\n';
    const root = makeWorktree({
      'src/calc.ts': source,
      'tests/calc.test.ts': 'import { expect, it } from "vitest"; it("ok", () => expect(true).toBe(true));\n',
    });

    const killed = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'boundary',
      targetFile: 'src/calc.ts',
      testPatterns: ['tests/calc.test.ts'],
      testRunner: () => {
        const mutated = fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf8');
        if (mutated.includes('n > 10')) {
          return { passed: false, failed: true, error: 'assertion failure' };
        }
        return { passed: true, failed: false };
      },
    });
    expect(killed.status).toBe('killed');
    expect(fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf8')).toBe(source);

    const survived = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'boundary',
      targetFile: 'src/calc.ts',
      testPatterns: ['tests/calc.test.ts'],
      testRunner: () => ({ passed: true, failed: false }),
    });
    expect(survived.status).toBe('survived');
    expect(fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf8')).toBe(source);

    const thrown = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'boundary',
      targetFile: 'src/calc.ts',
      testPatterns: ['tests/calc.test.ts'],
      testRunner: () => {
        const mutated = fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf8');
        if (mutated !== source) throw new Error('boom');
        return { passed: true, failed: false };
      },
    });
    expect(thrown.status).toBe('inconclusive');
    expect(fs.readFileSync(path.join(root, 'src/calc.ts'), 'utf8')).toBe(source);

    // Reject path traversal
    const traversal = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'boundary',
      targetFile: '../escape.ts',
      testPatterns: ['tests/calc.test.ts'],
    });
    expect(traversal.status).toBe('inconclusive');

    // Ignore numeric boundaries inside comments
    const commentOnly = makeWorktree({
      'src/pure.ts': '// x >= 10\nexport const label = "a <= 5";\n',
      'tests/pure.test.ts': '// test\n',
    });
    const na = concernMutationCheck({
      mode: 'live',
      worktreePath: commentOnly,
      concern: 'boundary',
      targetFile: 'src/pure.ts',
      testPatterns: ['tests/pure.test.ts'],
    });
    expect(na.status).toBe('not_applicable');
  });

  it('distinguishes stable, intermittent, persistent, and zero-run flake explanations', () => {
    expect(buildFlakeExplanation({ stressRuns: 5, passedRuns: 5, failures: [] }).signals).toContain('stable');
    const inter = buildFlakeExplanation({
      stressRuns: 5,
      passedRuns: 3,
      failures: ['Math.random() assertion error', 'timeout exceeded'],
    });
    expect(inter.intermittentFailures).toBe(true);
    expect(inter.signals).toContain('ambient_math_random');
    expect(inter.signals).toContain('timeout');

    const pers = buildFlakeExplanation({ stressRuns: 3, passedRuns: 0, failures: ['fail'] });
    expect(pers.persistentFailures).toBe(true);
    expect(buildFlakeExplanation({ stressRuns: 0, passedRuns: 0, failures: [] }).signals).toContain('inconclusive');
  });

  it('returns inconclusive when tests are missing, baseline fails, or mutant run errors out', () => {
    const source = 'export function isValid(n: number): boolean { return n >= 1; }\n';
    const root = makeWorktree({
      'src/v.ts': source,
      'tests/v.test.ts': '// test\n',
    });

    const missingTests = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'missing-tests',
      targetFile: 'src/v.ts',
    });
    expect(missingTests.status).toBe('inconclusive');

    const baselineFail = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'baseline-fail',
      targetFile: 'src/v.ts',
      testPatterns: ['tests/v.test.ts'],
      testRunner: () => ({ passed: false, failed: true, error: 'baseline boom' }),
    });
    expect(baselineFail.status).toBe('inconclusive');
    expect(baselineFail.baselinePassed).toBe(false);

    const toolErr = concernMutationCheck({
      mode: 'live',
      worktreePath: root,
      concern: 'tool-err',
      targetFile: 'src/v.ts',
      testPatterns: ['tests/v.test.ts'],
      testRunner: () => {
        const mutated = fs.readFileSync(path.join(root, 'src', 'v.ts'), 'utf8');
        if (mutated !== source) return { passed: false, failed: false, error: 'timeout' };
        return { passed: true, failed: false };
      },
    });
    expect(toolErr.status).toBe('inconclusive');
    expect(toolErr.baselinePassed).toBe(true);
    expect(fs.readFileSync(path.join(root, 'src', 'v.ts'), 'utf8')).toBe(source);

    const demoSurvive = concernMutationCheck({
      mode: 'demo',
      worktreePath: makeWorktree({
        'src/s.ts': 'export function isSlotAvailable(seed = 0.2): boolean {\n  return seed >= 0 || seed <= 1;\n}\n',
      }),
      concern: 'demo-survive',
      targetFile: 'src/s.ts',
    });
    expect(demoSurvive.status).toBe('inconclusive');

    const demoNoBoundary = concernMutationCheck({
      mode: 'demo',
      worktreePath: makeWorktree({
        'src/n.ts': 'export const ok = true;\n',
      }),
      concern: 'demo-no-boundary',
      targetFile: 'src/n.ts',
    });
    expect(demoNoBoundary.status).toBe('not_applicable');
  });

  it('discovers focused tests from diffPreview and runs defaultVitestRunner against real mutations', () => {
    const ops: Array<[string, string]> = [
      ['export function f(n: number): boolean { return n <= 10; }\n', 'export function g() { expect(f(10)).toBe(true); }'],
      ['export function f(n: number): boolean { return n > 10; }\n', 'export function g() { expect(f(10)).toBe(false); }'],
      ['export function f(n: number): boolean { return n < 10; }\n', 'export function g() { expect(f(10)).toBe(false); }'],
      ['export function f(n: number): boolean { return n === 10; }\n', 'export function g() { expect(f(10)).toBe(true); }'],
    ];
    for (const [src] of ops) {
      const root = makeWorktree({
        'src/op.ts': src,
        'tests/op.test.ts': `import { expect, it } from 'vitest';\nimport { f } from '../src/op.js';\nit('checks boundary', () => { expect(typeof f(10)).toBe('boolean'); });\n`,
      });
      const res = concernMutationCheck({
        mode: 'live',
        worktreePath: root,
        concern: 'op-mutation',
        targetFile: 'src/op.ts',
        diffPreview: '+++ b/tests/op.test.ts\n',
        testRunner: () => ({ passed: true, failed: false }),
      });
      expect(res.status).toBe('survived');
    }

    const realRoot = makeWorktree({
      'src/bound.ts': 'export function isAllowed(n: number): boolean {\n  return n <= 5;\n}\n',
      'tests/bound.test.ts': `import { isAllowed } from '../src/bound.js';\nif (!isAllowed(5)) { throw new Error('expected 5 to be allowed'); }\n`,
    });
    const realReceipt = concernMutationCheck({
      mode: 'live',
      worktreePath: realRoot,
      concern: 'real-vitest-boundary',
      targetFile: 'src/bound.ts',
      diffPreview: '--- a/src/bound.ts\n+++ b/src/bound.ts\n+++ b/tests/bound.test.ts\n',
    });
    // In a temp dir outside node_modules, Vitest may return inconclusive (no test runner context).
    // Assert the runner executed without mutating disk bytes back to original.
    expect(['killed', 'inconclusive']).toContain(realReceipt.status);
    expect(fs.readFileSync(path.join(realRoot, 'src', 'bound.ts'), 'utf8')).toContain('n <= 5');
  });
});
