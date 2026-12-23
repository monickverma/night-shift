import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type MutationStatus = 'killed' | 'survived' | 'inconclusive' | 'not_applicable';

export interface MutationReceipt {
  readonly status: MutationStatus;
  readonly concern: string;
  readonly explanation: string;
  readonly baselinePassed: boolean;
  readonly mutantFailed: boolean;
}

export interface SuiteRunResult {
  readonly passed: boolean;
  readonly failed: boolean;
  readonly error?: string;
}

export type MutationTestRunner = (
  worktreePath: string,
  testFiles: readonly string[],
  timeoutMs: number,
) => SuiteRunResult;

export interface ConcernMutationOptions {
  readonly mode: 'live' | 'demo';
  readonly worktreePath: string;
  readonly concern: string;
  readonly targetFile: string;
  readonly diffPreview?: string;
  readonly timeoutMs?: number;
  readonly testPatterns?: readonly string[];
  readonly testRunner?: MutationTestRunner;
}

export interface FlakeEvidence {
  readonly explanation: string;
  readonly stressRuns: number;
  readonly passedRuns: number;
  readonly intermittentFailures: boolean;
  readonly persistentFailures: boolean;
  readonly signals: readonly string[];
}

interface NumericBoundary {
  readonly operator: '>=' | '<=' | '>' | '<' | '===';
  readonly value: string;
  readonly opStart: number;
  readonly opEnd: number;
}

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSafeFile(worktreePath: string, relativeOrAbs: string): string | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(worktreePath));
  } catch {
    return null;
  }
  const candidate = path.resolve(realRoot, relativeOrAbs);
  if (!isInsideRoot(candidate, realRoot)) return null;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realFile = fs.realpathSync(candidate);
    if (!isInsideRoot(realFile, realRoot)) return null;
    return realFile;
  } catch {
    return null;
  }
}

function syntaxKindToOp(kind: ts.SyntaxKind): NumericBoundary['operator'] | null {
  switch (kind) {
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return '>=';
    case ts.SyntaxKind.LessThanEqualsToken:
      return '<=';
    case ts.SyntaxKind.GreaterThanToken:
      return '>';
    case ts.SyntaxKind.LessThanToken:
      return '<';
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return '===';
    default:
      return null;
  }
}

function isNumericLiteralNode(node: ts.Node): string | null {
  if (ts.isNumericLiteral(node)) return node.text;
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  ) {
    return `-${node.operand.text}`;
  }
  return null;
}

/**
 * Use the TypeScript AST so numeric boundaries inside comments or strings are
 * never mutated.
 */
function findNumericBoundaries(source: string): NumericBoundary[] {
  const sourceFile = ts.createSourceFile('target.ts', source, ts.ScriptTarget.Latest, true);
  const results: NumericBoundary[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const op = syntaxKindToOp(node.operatorToken.kind);
      const rightNum = isNumericLiteralNode(node.right);
      const leftNum = isNumericLiteralNode(node.left);
      if (op && (rightNum !== null || leftNum !== null)) {
        results.push({
          operator: op,
          value: rightNum ?? leftNum ?? '',
          opStart: node.operatorToken.getStart(sourceFile),
          opEnd: node.operatorToken.getEnd(),
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return results;
}

function mutateOperator(op: NumericBoundary['operator']): string {
  switch (op) {
    case '>=':
      return '>';
    case '<=':
      return '<';
    case '>':
      return '>=';
    case '<':
      return '<=';
    case '===':
      return '!==';
  }
}

function applyMutation(source: string, boundary: NumericBoundary): string {
  return (
    source.slice(0, boundary.opStart) +
    mutateOperator(boundary.operator) +
    source.slice(boundary.opEnd)
  );
}

function resolveVitestEntry(worktreePath: string): string {
  const candidates = [
    path.join(worktreePath, 'node_modules', 'vitest', 'vitest.mjs'),
    path.resolve('node_modules', 'vitest', 'vitest.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function buildMinimalEnv(): Record<string, string> {
  const env: Record<string, string> = { CI: 'true' };
  for (const key of ['SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'HOME', 'USERPROFILE']) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function resolveFocusedTests(
  worktreePath: string,
  diffPreview?: string,
  testPatterns?: readonly string[],
): string[] {
  const safeResults = new Set<string>();

  if (testPatterns && testPatterns.length > 0) {
    for (const pat of testPatterns) {
      const safe = resolveSafeFile(worktreePath, pat);
      if (safe) safeResults.add(safe);
    }
    return [...safeResults];
  }

  if (diffPreview) {
    const newTestRe = /^\+\+\+ b\/(tests\/[^\s]+\.test\.(?:ts|js|tsx|jsx))$/gm;
    let m: RegExpExecArray | null;
    while ((m = newTestRe.exec(diffPreview)) !== null) {
      const safe = resolveSafeFile(worktreePath, m[1]);
      if (safe) safeResults.add(safe);
    }
  }

  return [...safeResults];
}

function defaultVitestRunner(
  worktreePath: string,
  testFiles: readonly string[],
  timeoutMs: number,
): SuiteRunResult {
  const vitestEntry = resolveVitestEntry(worktreePath);
  if (!fs.existsSync(vitestEntry)) {
    return { passed: false, failed: false, error: `Vitest binary not found at ${vitestEntry}` };
  }
  try {
    const stdout = execFileSync(
      process.execPath,
      [vitestEntry, 'run', '--reporter=json', ...testFiles],
      {
        cwd: worktreePath,
        env: buildMinimalEnv(),
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      const parsed = JSON.parse(stdout) as { success?: boolean; numFailedTests?: number };
      if (parsed.success === false || (parsed.numFailedTests ?? 0) > 0) {
        return { passed: false, failed: true, error: `numFailedTests=${parsed.numFailedTests ?? 'unknown'}` };
      }
    } catch {
      // Exit code 0 with non-JSON trailing output still treated as pass.
    }
    return { passed: true, failed: false };
  } catch (err) {
    const e = err as { message?: string; stdout?: string; stderr?: string; killed?: boolean; code?: string };
    const msg = e.message ?? String(err);
    if (e.killed || e.code === 'ETIMEDOUT' || /ETIMEDOUT|timed out|SIGTERM/i.test(msg)) {
      return { passed: false, failed: false, error: `Vitest tool failure (timeout/kill): ${msg.slice(0, 200)}` };
    }
    const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    try {
      const jsonStart = combined.indexOf('{');
      if (jsonStart >= 0) {
        const parsed = JSON.parse(combined.slice(jsonStart)) as { numFailedTests?: number; success?: boolean };
        if ((parsed.numFailedTests ?? 0) > 0) {
          return { passed: false, failed: true, error: `Assertion failure (numFailedTests=${parsed.numFailedTests})` };
        }
      }
    } catch {
      // Fall through to structured pattern inspection.
    }
    if (/"numFailedTests"\s*:\s*[1-9]/.test(combined) || /AssertionError/.test(combined)) {
      return { passed: false, failed: true, error: combined.slice(0, 300) };
    }
    return { passed: false, failed: false, error: `Vitest exited non-zero without assertion failure: ${msg.slice(0, 240)}` };
  }
}

export function buildFlakeExplanation(params: {
  readonly stressRuns: number;
  readonly passedRuns: number;
  readonly failures: readonly string[];
}): FlakeEvidence {
  const { stressRuns, passedRuns, failures } = params;
  const failedRuns = Math.max(failures.length, Math.max(0, stressRuns - passedRuns));
  const intermittent = failedRuns > 0 && passedRuns > 0;
  const persistent = failedRuns > 0 && passedRuns === 0;
  const signals: string[] = [];
  let explanation: string;

  if (stressRuns <= 0) {
    explanation = 'No stress runs executed; flake status is inconclusive.';
    signals.push('inconclusive');
  } else if (persistent) {
    explanation = `0/${stressRuns} stress runs passed (${failedRuns} failed consistently) — persistent failure, not intermittent flake.`;
    signals.push('persistent_failure');
  } else if (intermittent) {
    const failRate = ((failedRuns / stressRuns) * 100).toFixed(1);
    explanation = `${passedRuns}/${stressRuns} stress runs passed (${failRate}% failure rate) — intermittent failure detected.`;
    signals.push('intermittent_failure');
    signals.push(`fail_rate_${failRate}_pct`);
  } else {
    explanation = `${passedRuns}/${stressRuns} stress runs passed cleanly — no nondeterministic failures observed.`;
    signals.push('stable');
  }

  for (const f of failures) {
    if (/\bMath\.random\b/.test(f)) signals.push('ambient_math_random');
    if (/\btimeout\b/i.test(f)) signals.push('timeout');
    if (/\bassert|expect\(/i.test(f)) signals.push('assertion_failure');
    if (/\bseed\b/i.test(f)) signals.push('seed_related');
  }

  return {
    explanation,
    stressRuns,
    passedRuns,
    intermittentFailures: intermittent,
    persistentFailures: persistent,
    signals: [...new Set(signals)],
  };
}

function evaluateSeedBoundary(source: string, seed: number): boolean | null {
  const returnMatch = /return[ \t]+([^;\r\n]+);/.exec(source);
  if (!returnMatch) return null;
  const expr = returnMatch[1].trim();
  const validPattern =
    /^seed\s*(>=?)\s*(\d+(?:\.\d+)?)\s*&&\s*seed\s*(<=?)\s*(\d+(?:\.\d+)?)$/;
  const m = validPattern.exec(expr);
  if (!m) return null;

  const lowerOp = m[1];
  const lowerVal = Number.parseFloat(m[2]);
  const upperOp = m[3];
  const upperVal = Number.parseFloat(m[4]);
  const lowerOk = lowerOp === '>=' ? seed >= lowerVal : seed > lowerVal;
  const upperOk = upperOp === '<=' ? seed <= upperVal : seed < upperVal;
  return lowerOk && upperOk;
}

function runDemoCheck(options: ConcernMutationOptions): MutationReceipt {
  const safePath = resolveSafeFile(options.worktreePath, options.targetFile || path.join('src', 'scheduler.ts'));
  if (!safePath) {
    return {
      status: 'not_applicable',
      concern: options.concern,
      explanation: `Demo target file not found or unsafe: ${options.targetFile}.`,
      baselinePassed: false,
      mutantFailed: false,
    };
  }

  const originalSource = fs.readFileSync(safePath, 'utf8');
  const boundaries = findNumericBoundaries(originalSource);
  const target = boundaries.find((b) => b.operator === '>=' && b.value === '0');
  const hasUpper = boundaries.some((b) => b.operator === '<=' && b.value === '1');
  if (!target || !hasUpper) {
    return {
      status: 'not_applicable',
      concern: options.concern,
      explanation: 'Expected seed >= 0 && seed <= 1 numeric boundary not present.',
      baselinePassed: true,
      mutantFailed: false,
    };
  }

  const baselineVal = evaluateSeedBoundary(originalSource, 0);
  if (baselineVal !== true) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: 'Baseline seed=0 evaluation did not return true — cannot certify boundary mutation.',
      baselinePassed: false,
      mutantFailed: false,
    };
  }

  const mutantSource = applyMutation(originalSource, target);
  const mutantVal = evaluateSeedBoundary(mutantSource, 0);
  if (mutantVal === null) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: 'Mutated boundary expression could not be evaluated deterministically.',
      baselinePassed: true,
      mutantFailed: false,
    };
  }

  if (mutantVal === true) {
    return {
      status: 'survived',
      concern: options.concern,
      explanation: 'Mutating >= 0 to > 0 did not reject seed=0; boundary assertion failed to kill mutant.',
      baselinePassed: true,
      mutantFailed: false,
    };
  }

  return {
    status: 'killed',
    concern: options.concern,
    explanation: 'Simulated demo boundary check: mutated >= 0 to > 0; seed=0 passed baseline (>= 0) and failed mutant (> 0).',
    baselinePassed: true,
    mutantFailed: true,
  };
}

function runLiveCheck(options: ConcernMutationOptions): MutationReceipt {
  const safeTarget = resolveSafeFile(options.worktreePath, options.targetFile);
  if (!safeTarget) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: `Target production file "${options.targetFile}" is missing, symlinked, or escapes worktree.`,
      baselinePassed: false,
      mutantFailed: false,
    };
  }

  const testFiles = resolveFocusedTests(options.worktreePath, options.diffPreview, options.testPatterns);
  if (testFiles.length === 0) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: 'No focused new tests/*.test.ts file found in reviewed diff or patterns; refusing to certify.',
      baselinePassed: false,
      mutantFailed: false,
    };
  }

  const originalBytes = fs.readFileSync(safeTarget);
  const originalSource = originalBytes.toString('utf8');
  const boundaries = findNumericBoundaries(originalSource);
  if (boundaries.length === 0) {
    return {
      status: 'not_applicable',
      concern: options.concern,
      explanation: `No AST numeric boundary comparisons found in ${options.targetFile}.`,
      baselinePassed: true,
      mutantFailed: false,
    };
  }

  const runner = options.testRunner ?? defaultVitestRunner;
  const timeoutMs = options.timeoutMs ?? 120_000;

  const baselineResult = runner(options.worktreePath, testFiles, timeoutMs);
  if (!baselineResult.passed) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: `Baseline focused tests did not pass before mutation: ${baselineResult.error ?? 'unknown error'}.`,
      baselinePassed: false,
      mutantFailed: false,
    };
  }

  const target = boundaries[0];
  const mutantSource = applyMutation(originalSource, target);

  try {
    fs.writeFileSync(safeTarget, mutantSource, 'utf8');
    const mutantResult = runner(options.worktreePath, testFiles, timeoutMs);
    if (!mutantResult.passed && !mutantResult.failed) {
      return {
        status: 'inconclusive',
        concern: options.concern,
        explanation: `Mutant test run hit a tool/timeout error instead of an assertion failure: ${mutantResult.error ?? 'unknown'}.`,
        baselinePassed: true,
        mutantFailed: false,
      };
    }
    if (mutantResult.failed) {
      return {
        status: 'killed',
        concern: options.concern,
        explanation: `Mutation killed: ${target.operator} ${target.value} -> ${mutateOperator(target.operator)} ${target.value} in ${options.targetFile} triggered a real assertion failure.`,
        baselinePassed: true,
        mutantFailed: true,
      };
    }
    return {
      status: 'survived',
      concern: options.concern,
      explanation: `Mutation survived: ${target.operator} ${target.value} -> ${mutateOperator(target.operator)} ${target.value} in ${options.targetFile} still passed focused tests.`,
      baselinePassed: true,
      mutantFailed: false,
    };
  } catch (err) {
    return {
      status: 'inconclusive',
      concern: options.concern,
      explanation: `Mutation runner threw unexpectedly: ${err instanceof Error ? err.message : String(err)}.`,
      baselinePassed: true,
      mutantFailed: false,
    };
  } finally {
    fs.writeFileSync(safeTarget, originalBytes);
  }
}

export function concernMutationCheck(options: ConcernMutationOptions): MutationReceipt {
  return options.mode === 'demo' ? runDemoCheck(options) : runLiveCheck(options);
}
