import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateGuardrailHook } from '../hooks/guardrails.js';
import { isProtectedPath, isTestFilePath } from '../hooks/oracle.js';
import {
  cleanupWorktreeKernel,
  type CleanupWorktreeDecision,
} from '../verification/verified-kernel.js';

export interface WorktreeInfo {
  readonly lane: string;
  readonly taskId: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseRef: string;
}

export interface WorktreeOptions {
  readonly repoRoot?: string;
  readonly worktreeRoot?: string;
  readonly branchPrefix?: string;
}

const SAFE_SEGMENT = /[^a-zA-Z0-9._-]/g;

const SYSTEM_BINARY_CANDIDATES: Record<'git' | 'gh', readonly string[]> = {
  git:
    process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'],
  gh:
    process.platform === 'win32'
      ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
      : ['/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'],
};

export function resolveSystemBinary(name: 'git' | 'gh'): string {
  for (const candidate of SYSTEM_BINARY_CANDIDATES[name]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Required system binary "${name}" was not found in standard system directories.`);
}

function trimEdgeChars(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && (input[start] === '-' || input[start] === '.')) {
    start += 1;
  }
  while (end > start && (input[end - 1] === '-' || input[end - 1] === '.')) {
    end -= 1;
  }
  return input.slice(start, end);
}

function sanitizeSegment(value: string): string {
  let cleaned = value.replace(SAFE_SEGMENT, '-');
  while (cleaned.includes('..')) {
    cleaned = cleaned.replaceAll('..', '-');
  }
  return trimEdgeChars(cleaned) || 'task';
}

export function assertStrictlyInsideWorktreeBase(candidatePath: string, worktreeBase: string): void {
  const resolvedBase = path.resolve(worktreeBase);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Safety violation: worktree path "${resolvedCandidate}" is not strictly inside "${resolvedBase}".`,
    );
  }
  if (fs.existsSync(resolvedCandidate)) {
    const lstat = fs.lstatSync(resolvedCandidate);
    if (lstat.isSymbolicLink()) {
      throw new Error(
        `Safety violation: refusing to mutate symlinked worktree path "${resolvedCandidate}".`,
      );
    }
    if (fs.existsSync(resolvedBase)) {
      const realRel = path.relative(fs.realpathSync(resolvedBase), fs.realpathSync(resolvedCandidate));
      if (realRel === '' || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        throw new Error(
          `Safety violation: canonical worktree path escapes "${resolvedBase}".`,
        );
      }
    }
  }
}

export interface WorktreeEntry {
  readonly path: string;
  readonly branch?: string;
  readonly locked: boolean;
}

export function listWorktreeEntries(repoRoot = process.cwd()): WorktreeEntry[] {
  const output = runGit(['worktree', 'list', '--porcelain'], path.resolve(repoRoot));
  const entries: WorktreeEntry[] = [];
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  let currentLocked = false;

  const flush = (): void => {
    if (currentPath) {
      entries.push({ path: currentPath, branch: currentBranch, locked: currentLocked });
    }
    currentPath = undefined;
    currentBranch = undefined;
    currentLocked = false;
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
    } else if (line.startsWith('worktree ')) {
      flush();
      currentPath = line.slice('worktree '.length).trim();
    } else if (line.startsWith('branch ')) {
      currentBranch = line.slice('branch '.length).trim();
    } else if (line === 'locked' || line.startsWith('locked ')) {
      currentLocked = true;
    }
  }
  flush();
  return entries;
}

const RETRYABLE_GIT_LOCK_RE =
  /index\.lock|config\.lock|packed-refs\.lock|Unable to create '.*\.lock'|File exists|Permission denied|being used by another process/i;

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function getErrorOutput(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const stderr = (err as { stderr?: string | Buffer }).stderr;
  const stderrText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
  return `${err.message}\n${stderrText}`;
}

function runGit(args: readonly string[], cwd: string, indexFile?: string): string {
  const gitExecutable = resolveSystemBinary('git');
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return execFileSync(gitExecutable, [...args], {
        cwd,
        ...(indexFile ? { env: { ...process.env, GIT_INDEX_FILE: indexFile } } : {}),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (err) {
      if (attempt < maxAttempts && RETRYABLE_GIT_LOCK_RE.test(getErrorOutput(err))) {
        sleepSync(25 * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`git ${args.join(' ')} failed after ${maxAttempts} retries.`);
}

function removeDirWithRetry(targetPath: string): void {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY';
      if (attempt < maxAttempts && retryable) {
        sleepSync(25 * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }
  }
}

export function resolveBaseRef(repoRoot: string): string {
  for (const ref of ['origin/main', 'main', 'HEAD']) {
    try {
      runGit(['rev-parse', '--verify', ref], repoRoot);
      return ref;
    } catch {
      // Try next candidate ref
    }
  }
  return 'HEAD';
}

function checkWorktreeCollisions(repoRoot: string, branch: string, worktreePath: string): void {
  const targetRef = `refs/heads/${branch}`;
  const resolvedTarget = path.resolve(worktreePath);
  const activeEntries = listWorktreeEntries(repoRoot);

  for (const entry of activeEntries) {
    const entryPath = path.resolve(entry.path);
    if (entry.branch === targetRef && entryPath !== resolvedTarget) {
      throw new Error(
        `Worktree branch collision: "${branch}" is already checked out in "${entry.path}".`,
      );
    }
    if (entryPath === resolvedTarget && entry.locked) {
      throw new Error(
        `Worktree collision: "${worktreePath}" is locked by another active worker.`,
      );
    }
  }
}

export function createWorktree(
  lane: string,
  taskId: string,
  options: WorktreeOptions = {},
): WorktreeInfo {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const worktreeBase = path.resolve(repoRoot, options.worktreeRoot ?? path.join('.nightshift', 'worktrees'));
  const prefix = options.branchPrefix ?? 'nightshift/';
  if (!prefix.startsWith('nightshift/')) {
    throw new Error('Safety violation: worktree branchPrefix must start with "nightshift/".');
  }

  const safeLane = sanitizeSegment(lane);
  const safeTask = sanitizeSegment(taskId);
  const branch = `${prefix}${safeLane}/${safeTask}`;
  const worktreePath = path.join(worktreeBase, `${safeLane}-${safeTask}`);
  assertStrictlyInsideWorktreeBase(worktreePath, worktreeBase);

  fs.mkdirSync(worktreeBase, { recursive: true });
  checkWorktreeCollisions(repoRoot, branch, worktreePath);

  if (fs.existsSync(worktreePath)) {
    removeWorktree(lane, taskId, options);
  }

  const baseRef = resolveBaseRef(repoRoot);
  const lockReason = `nightshift:${safeLane}/${safeTask}`;
  try {
    runGit(['worktree', 'add', '--lock', '--reason', lockReason, '-B', branch, worktreePath, baseRef], repoRoot);
  } catch (err) {
    if (/unknown option.*lock/i.test(getErrorOutput(err))) {
      runGit(['worktree', 'add', '-B', branch, worktreePath, baseRef], repoRoot);
      try {
        runGit(['worktree', 'lock', '--reason', lockReason, worktreePath], repoRoot);
      } catch {
        // Non-fatal if git version lacks lock reason support
      }
    } else {
      throw err;
    }
  }

  const parentNodeModules = path.join(repoRoot, 'node_modules');
  const worktreeNodeModules = path.join(worktreePath, 'node_modules');
  if (fs.existsSync(parentNodeModules) && !fs.existsSync(worktreeNodeModules)) {
    try {
      fs.symlinkSync(parentNodeModules, worktreeNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Non-fatal: verify-tests falls back to parent repo's vitest entry.
    }
  }

  return {
    lane: safeLane,
    taskId: safeTask,
    branch,
    worktreePath,
    baseRef,
  };
}

export function evaluateSharedWorktreeCleanup(
  worktreePath: string,
  repoRoot = process.cwd(),
): CleanupWorktreeDecision {
  const resolvedTarget = path.resolve(worktreePath);
  let otherLockedCount = 0;
  try {
    const entries = listWorktreeEntries(repoRoot);
    for (const entry of entries) {
      if (path.resolve(entry.path) !== resolvedTarget && entry.locked) {
        otherLockedCount += 1;
      }
    }
  } catch {
    // Default conservatively if worktree list fails
  }
  return cleanupWorktreeKernel({
    heldByLaneA: true,
    heldByLaneB: otherLockedCount > 0,
    otherRefs: otherLockedCount > 1 ? otherLockedCount - 1 : 0,
  });
}

export function removeWorktree(
  lane: string,
  taskId: string,
  options: WorktreeOptions = {},
): void {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const worktreeBase = path.resolve(repoRoot, options.worktreeRoot ?? path.join('.nightshift', 'worktrees'));
  const safeLane = sanitizeSegment(lane);
  const safeTask = sanitizeSegment(taskId);
  const worktreePath = path.join(worktreeBase, `${safeLane}-${safeTask}`);
  assertStrictlyInsideWorktreeBase(worktreePath, worktreeBase);

  // Unlink worktree node_modules junction/symlink before removal so the parent repo is never touched.
  const worktreeNodeModules = path.join(worktreePath, 'node_modules');
  try {
    if (fs.lstatSync(worktreeNodeModules).isSymbolicLink()) {
      fs.unlinkSync(worktreeNodeModules);
    }
  } catch {
    // Missing node_modules link — proceed with normal cleanup.
  }

  try {
    runGit(['worktree', 'unlock', worktreePath], repoRoot);
  } catch {
    // Worktree may already be unlocked or unregistered
  }

  try {
    runGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
  } catch {
    assertStrictlyInsideWorktreeBase(worktreePath, worktreeBase);
    if (fs.existsSync(worktreePath)) {
      removeDirWithRetry(worktreePath);
    }
    try {
      const cleanup = evaluateSharedWorktreeCleanup(worktreePath, repoRoot);
      // Theorem 3 (cleanupWorktreeKernel): only prune when no other locked lane holds a ref.
      if (cleanup.freed) {
        runGit(['worktree', 'prune'], repoRoot);
      }
    } catch {
      // Non-fatal cleanup
    }
  }
}

export function listWorktrees(repoRoot = process.cwd()): string[] {
  return listWorktreeEntries(repoRoot).map((entry) => entry.path);
}

export function getWorktreeDiff(worktreePath: string): string {
  try {
    return runGit(['diff'], path.resolve(worktreePath));
  } catch {
    return '';
  }
}

const REVIEW_DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--full-index'];

/** Include commits, staged edits and new files without changing the worker's index. */
export function getReviewDiff(worktreePath: string): string {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-review-'));
  const index = path.join(temp, 'index');
  try {
    const base = resolveBaseRef(worktreePath);
    runGit(['read-tree', 'HEAD'], worktreePath, index);
    runGit(['add', '-A', '--', '.'], worktreePath, index);
    return runGit(['diff', '--cached', ...REVIEW_DIFF_FLAGS, base, '--'], worktreePath, index);
  } catch {
    // An empty diff always fails independent review.
    return '';
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function extractDiffPaths(diff: string): string[] {
  const paths = new Set<string>();
  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(diff)) !== null) {
    paths.add(m[1]);
    paths.add(m[2]);
  }
  const aRe = /^--- a\/(.+)$/gm;
  while ((m = aRe.exec(diff)) !== null) paths.add(m[1]);
  const bRe = /^\+\+\+ b\/(.+)$/gm;
  while ((m = bRe.exec(diff)) !== null) paths.add(m[1]);
  return [...paths];
}

function isNewTestFileInDiff(diff: string, filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  if (!normalized.startsWith('tests/') || !isTestFilePath(normalized)) return false;
  const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const newFileRe = new RegExp(`^diff --git a\\/${escaped} b\\/${escaped}\\r?\\nnew file mode`, 'm');
  return newFileRe.test(diff);
}

export function openDraftPr(input: {
  readonly reviewedDiff?: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly dryRun?: boolean;
  readonly killSwitchPath?: string;
}): { readonly created: boolean; readonly prUrl: string; readonly command: string } {
  const pushCommand = `git push -u origin ${input.branch}`;
  const guard = evaluateGuardrailHook(pushCommand, {
    inWorktree: true,
    worktreeRoot: input.worktreePath,
    targetPath: input.worktreePath,
    killSwitchPath: input.killSwitchPath,
  });
  if (!guard.allowed) {
    throw new Error(`Guardrail blocked PR push (${guard.ruleId}): ${guard.reason}`);
  }

  if (input.reviewedDiff) {
    const alteredProtected = extractDiffPaths(input.reviewedDiff)
      .filter((p) => isProtectedPath(p, input.worktreePath))
      .filter((p) => !isNewTestFileInDiff(input.reviewedDiff!, p));
    if (alteredProtected.length > 0) {
      throw new Error(
        `Oracle guard blocked publication: protected files modified in diff — ${alteredProtected.join(', ')}`,
      );
    }
  }

  if (input.dryRun) {
    return {
      created: false,
      prUrl: `https://github.com/monickverma/night-shift/pull/draft-${sanitizeSegment(input.branch)}`,
      command: `${pushCommand} && gh pr create --draft --head ${input.branch}`,
    };
  }

  if (input.reviewedDiff !== undefined &&
      (!input.reviewedDiff || runGit(['branch', '--show-current'], input.worktreePath) !== input.branch ||
       getReviewDiff(input.worktreePath) !== input.reviewedDiff)) {
    throw new Error('Refusing to publish a branch or patch that changed after review.');
  }
  const statusOut = runGit(['status', '--porcelain'], input.worktreePath);
  if (statusOut.length > 0) {
    runGit(['add', '-A'], input.worktreePath);
    runGit(['commit', '-m', input.title], input.worktreePath);
  }

  const baseRef = resolveBaseRef(input.worktreePath);
  const aheadCount = Number(runGit(['rev-list', '--count', `${baseRef}..HEAD`], input.worktreePath) || '0');
  if (aheadCount === 0) {
    return {
      created: false,
      prUrl: '',
      command: 'no-op (worktree already matches main)',
    };
  }

  if (input.reviewedDiff !== undefined &&
      runGit(['diff', ...REVIEW_DIFF_FLAGS, baseRef, 'HEAD', '--'], input.worktreePath) !== input.reviewedDiff) {
    throw new Error('Committed changes differ from the independently reviewed patch.');
  }
  runGit(['push', '-u', 'origin', input.branch], input.worktreePath);
  const ghExecutable = resolveSystemBinary('gh');
  const prUrl = execFileSync(
    ghExecutable,
    ['pr', 'create', '--draft', '--head', input.branch, '--title', input.title, '--body', input.body],
    { cwd: input.worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

  return {
    created: true,
    prUrl,
    command: pushCommand,
  };
}
