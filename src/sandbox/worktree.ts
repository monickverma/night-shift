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

function sanitizeSegment(value: string): string {
  return value.replace(SAFE_SEGMENT, '-').replace(/^-+|-+$/g, '') || 'task';
}

function runGit(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], {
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

export function createWorktree(
  lane: string,
  taskId: string,
  options: WorktreeOptions = {},
): WorktreeInfo {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const worktreeBase = path.resolve(repoRoot, options.worktreeRoot ?? path.join('.nightshift', 'worktrees'));
  const prefix = options.branchPrefix ?? 'nightshift/';

  const safeLane = sanitizeSegment(lane);
  const safeTask = sanitizeSegment(taskId);
  const branch = `${prefix}${safeLane}/${safeTask}`;
  const worktreePath = path.join(worktreeBase, `${safeLane}-${safeTask}`);

  fs.mkdirSync(worktreeBase, { recursive: true });
  if (fs.existsSync(worktreePath)) {
    removeWorktree(lane, taskId, options);
  }

  const baseRef = resolveBaseRef(repoRoot);
  runGit(['worktree', 'add', '-B', branch, worktreePath, baseRef], repoRoot);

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

  try {
    runGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
  } catch {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
    try {
      runGit(['worktree', 'prune'], repoRoot);
    } catch {
      // Non-fatal cleanup
    }
  }
}

export function listWorktrees(repoRoot = process.cwd()): string[] {
  const output = runGit(['worktree', 'list', '--porcelain'], path.resolve(repoRoot));
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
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
}): { readonly created: boolean; readonly prUrl: string; readonly command: string } {
  const pushCommand = `git push -u origin ${input.branch}`;
  const guard = evaluateGuardrailHook(pushCommand, {
    inWorktree: true,
    worktreeRoot: input.worktreePath,
    targetPath: input.worktreePath,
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

  runGit(['push', '-u', 'origin', input.branch], input.worktreePath);
  const prUrl = execFileSync(
    'gh',
    ['pr', 'create', '--draft', '--head', input.branch, '--title', input.title, '--body', input.body],
    { cwd: input.worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

  return {
    created: true,
    prUrl,
    command: pushCommand,
  };
}
