import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateGuardrailHook } from '../hooks/guardrails.js';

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

function runGit(args: readonly string[], cwd: string): string {
  const gitExecutable = resolveSystemBinary('git');
  return execFileSync(gitExecutable, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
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
  runGit(['worktree', 'add', '-B', branch, worktreePath, baseRef], repoRoot);
  try {
    runGit(['worktree', 'lock', '--reason', `nightshift:${safeLane}/${safeTask}`, worktreePath], repoRoot);
  } catch {
    // Non-fatal if git version lacks lock reason support
  }

  return {
    lane: safeLane,
    taskId: safeTask,
    branch,
    worktreePath,
    baseRef,
  };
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
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
    try {
      // Locked concurrent worktrees are preserved by git worktree prune
      runGit(['worktree', 'prune'], repoRoot);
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

export function openDraftPr(input: {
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

  if (input.dryRun) {
    return {
      created: false,
      prUrl: `https://github.com/monickverma/night-shift/pull/draft-${sanitizeSegment(input.branch)}`,
      command: `${pushCommand} && gh pr create --draft --head ${input.branch}`,
    };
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
