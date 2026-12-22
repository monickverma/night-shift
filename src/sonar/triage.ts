import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { SonarIssue } from './client.js';

export interface TriageReceipt {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly line: number;
  readonly verdict: 'TRUE_POSITIVE' | 'FALSE_POSITIVE' | 'NEEDS_REVIEW';
  readonly evidence: string;
}

export interface RegressionCheck {
  readonly round: number;
  readonly remaining: number;
  readonly newWarnings: number;
  readonly passed: boolean;
  readonly source: 'local-analyzer' | 'sonarcloud-api';
}

const KNOWN_RULES = new Set([
  'typescript:S1523',
  'typescript:S4790',
  'typescript:S1440',
]);

const RULE_PATTERNS: Readonly<Record<string, RegExp>> = {
  'typescript:S1523': /\beval\s*\(|\bnew\s+Function\s*\(/,
  'typescript:S4790': /\bcreateHash\(\s*['"]md5['"]\s*\)/i,
  'typescript:S1440': /(?<![=!])==(?!=)/,
};

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveComponentPath(root: string, component: string): string | null {
  const normalizedRoot = path.resolve(root);
  let clean = component;
  const colonIdx = component.indexOf(':');
  if (colonIdx > 0) {
    const prefix = component.slice(0, colonIdx);
    if (!/^[A-Za-z]$/.test(prefix)) {
      clean = component.slice(colonIdx + 1);
    }
  }
  if (clean.trim().length === 0) return null;

  const resolved = path.resolve(normalizedRoot, clean);
  if (!isInsideRoot(resolved, normalizedRoot)) return null;

  let realRoot: string;
  let realPath: string;
  try {
    realRoot = fs.realpathSync(normalizedRoot);
    realPath = fs.realpathSync(resolved);
  } catch {
    return null;
  }
  if (!isInsideRoot(realPath, realRoot)) return null;
  return realPath;
}

interface TokenSpan {
  readonly start: number;
  readonly end: number;
  readonly isCommentOrString: boolean;
}

/**
 * Tokenize TypeScript/JavaScript source with the compiler scanner and test
 * where each regex match on the target line begins/ends:
 * - Matches contained entirely inside a comment or string/template literal
 *   are FALSE_POSITIVE candidates (never auto-suppressed).
 * - Matches starting in active code (including calls like `createHash("md5")`)
 *   are TRUE_POSITIVE.
 */
function classifyLineMatches(
  source: string,
  targetLine1Based: number,
  pattern: RegExp,
): { readonly inCode: boolean; readonly inTrivia: boolean; readonly triviaKind: 'comment' | 'string/template literal' } {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') lineStarts.push(i + 1);
  }
  const lineStart = lineStarts[targetLine1Based - 1] ?? 0;
  const rawLineEnd =
    targetLine1Based < lineStarts.length ? lineStarts[targetLine1Based] : source.length;
  const lineText = source.slice(lineStart, rawLineEnd).replace(/\r?\n$/, '');

  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    /* skipTrivia */ false,
    ts.LanguageVariant.Standard,
    source,
  );

  const spans: TokenSpan[] = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    if (end > lineStart && start < rawLineEnd) {
      const isCommentOrString =
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia ||
        token === ts.SyntaxKind.StringLiteral ||
        token === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
        token === ts.SyntaxKind.TemplateHead ||
        token === ts.SyntaxKind.TemplateMiddle ||
        token === ts.SyntaxKind.TemplateTail;
      spans.push({
        start: Math.max(start, lineStart) - lineStart,
        end: Math.min(end, rawLineEnd) - lineStart,
        isCommentOrString,
      });
    } else if (start >= rawLineEnd) {
      break;
    }
    token = scanner.scan();
  }

  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalRe = new RegExp(pattern.source, flags);
  let inCode = false;
  let inTrivia = false;
  let sawComment = false;
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(lineText)) !== null) {
    const mStart = match.index;
    const mEnd = mStart + match[0].length;
    const enclosing = spans.find(
      (s) => s.isCommentOrString && s.start <= mStart && s.end >= mEnd,
    );
    if (enclosing) {
      inTrivia = true;
      const snippet = lineText.slice(enclosing.start, enclosing.end);
      if (snippet.startsWith('//') || snippet.startsWith('/*') || /^\s*\*/.test(snippet)) {
        sawComment = true;
      }
    } else {
      inCode = true;
    }
    if (match[0].length === 0) globalRe.lastIndex += 1;
  }

  return {
    inCode,
    inTrivia,
    triviaKind: sawComment ? 'comment' : 'string/template literal',
  };
}

function triageOne(root: string, issue: SonarIssue): TriageReceipt {
  const base = {
    key: issue.key,
    rule: issue.rule,
    component: issue.component,
    line: issue.line,
  };

  if (!issue.key || !issue.rule || !issue.component || !Number.isInteger(issue.line) || issue.line < 1) {
    return {
      ...base,
      verdict: 'NEEDS_REVIEW',
      evidence: 'Malformed Sonar issue metadata; requires manual review.',
    };
  }

  if (!KNOWN_RULES.has(issue.rule)) {
    return {
      ...base,
      verdict: 'NEEDS_REVIEW',
      evidence: `Rule ${issue.rule} is not in the known-rule registry; requires manual classification.`,
    };
  }

  const filePath = resolveComponentPath(root, issue.component);
  if (!filePath) {
    return {
      ...base,
      verdict: 'NEEDS_REVIEW',
      evidence: `Cannot safely resolve component "${issue.component}" within repository root (path escape, symlink, or missing file).`,
    };
  }

  const pattern = RULE_PATTERNS[issue.rule];
  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {
      ...base,
      verdict: 'NEEDS_REVIEW',
      evidence: `Cannot read component "${issue.component}" for AST triage.`,
    };
  }

  const lines = source.split(/\r?\n/);
  const lineText = lines[issue.line - 1] ?? '';
  if (!pattern || !pattern.test(lineText)) {
    return {
      ...base,
      verdict: 'NEEDS_REVIEW',
      evidence: `Line ${issue.line} of "${issue.component}" does not match expected pattern for ${issue.rule}; line offset may be stale or already fixed.`,
    };
  }

  const classified = classifyLineMatches(source, issue.line, pattern);
  const snippet = lineText.trim().slice(0, 120);

  if (classified.inCode) {
    return {
      ...base,
      verdict: 'TRUE_POSITIVE',
      evidence: `Active code token match on line ${issue.line}: "${snippet}"${classified.inTrivia ? ' (also present in string/comment on same line)' : ''}`,
    };
  }

  if (classified.inTrivia) {
    return {
      ...base,
      verdict: 'FALSE_POSITIVE',
      evidence: `Pattern appears only inside ${classified.triviaKind} on line ${issue.line} (never executed): "${snippet}" — surface for manual review, do not auto-suppress.`,
    };
  }

  return {
    ...base,
    verdict: 'NEEDS_REVIEW',
    evidence: `Pattern matched raw text on line ${issue.line} without clear executable-token classification; requires manual review.`,
  };
}

export function triageIssues(
  root: string,
  issues: readonly SonarIssue[],
): TriageReceipt[] {
  const normalizedRoot = path.resolve(root);
  return issues.map((issue) => triageOne(normalizedRoot, issue));
}

export function buildRegressionCheck(params: {
  readonly round: number;
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly newWarnings: number;
  readonly source: 'local-analyzer' | 'sonarcloud-api';
}): RegressionCheck {
  const remaining = Math.max(0, params.afterCount);
  const newWarnings = Math.max(0, params.newWarnings);
  return {
    round: params.round,
    remaining,
    newWarnings,
    passed: remaining === 0 && newWarnings === 0,
    source: params.source,
  };
}
