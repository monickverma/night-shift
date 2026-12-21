import fs from 'node:fs';
import path from 'node:path';

export type GuardrailRuleId =
  | 'KILL_SWITCH_ACTIVE'
  | 'NO_DESTRUCTIVE_FS'
  | 'NO_MAIN_PUSH'
  | 'NO_SECRET_ACCESS'
  | 'NO_DB_DESTROY'
  | 'WORKTREE_CONFINEMENT';

export interface GuardrailContext {
  readonly inWorktree?: boolean;
  readonly worktreeRoot?: string;
  readonly targetPath?: string;
  readonly killSwitchPath?: string;
}

export interface GuardrailResult {
  readonly allowed: boolean;
  readonly ruleId?: GuardrailRuleId;
  readonly reason?: string;
  readonly suggestion?: string;
  readonly checkedAt: string;
}

const DESTRUCTIVE_FS_PATTERN =
  /\b(rm\s+-rf|rm\s+-fr|del\s+\/s\s+\/q|rmdir\s+\/s|format\s+[a-z]:)\b/i;

const GIT_PUSH_PREFIX = /\bgit\s+push\b/i;
const FORCE_FLAG_PATTERN = /(?:^|\s)(--force|-f|--force-with-lease)(?:\s|$)/i;
const MAIN_BRANCH_PATTERN = /(?:^|\s)(main|master)(?:\s|$)/i;
const NIGHTSHIFT_BRANCH_PATTERN = /\bnightshift\//i;
const SECRET_ACCESS_PATTERN =
  /(?:^|[\s"'/\\])(?:\.env(?:\.[a-z0-9_-]+)?|\.ssh(?:[/\\]|$)|\.aws(?:[/\\]|$)|id_rsa|credentials\.json)\b|\b(?:secret|token)\.[a-z]{2,6}\b/i;
const DB_DESTROY_PATTERN =
  /\b(drop\s+table|drop\s+database|truncate\s+table|prisma\s+migrate\s+reset|db:reset)\b/i;

function isDestructiveFsAction(action: string): boolean {
  if (DESTRUCTIVE_FS_PATTERN.test(action)) {
    return true;
  }
  return /\bremove-item\b/i.test(action) && /-recurse\b/i.test(action) && /-force\b/i.test(action);
}

export function resolveKillSwitchPath(customPath?: string): string {
  return path.resolve(customPath ?? path.join(process.cwd(), '.nightshift', 'KILL_SWITCH'));
}

export function isKillSwitchActive(customPath?: string): boolean {
  return fs.existsSync(resolveKillSwitchPath(customPath));
}

export function setKillSwitch(
  active: boolean,
  reason = 'Activated via Night Shift control plane',
  customPath?: string,
): boolean {
  const target = resolveKillSwitchPath(customPath);
  if (active) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${new Date().toISOString()} ${reason}\n`, 'utf8');
    return true;
  }
  if (fs.existsSync(target)) {
    fs.rmSync(target, { force: true });
  }
  return false;
}

function isInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function block(ruleId: GuardrailRuleId, reason: string, suggestion: string): GuardrailResult {
  return {
    allowed: false,
    ruleId,
    reason,
    suggestion,
    checkedAt: new Date().toISOString(),
  };
}

function checkWorktreeConfinement(context: GuardrailContext): GuardrailResult | undefined {
  if (context.worktreeRoot && context.targetPath) {
    if (!isInsideDirectory(context.targetPath, context.worktreeRoot)) {
      return block(
        'WORKTREE_CONFINEMENT',
        `Target path "${context.targetPath}" escapes the assigned task worktree "${context.worktreeRoot}".`,
        'Restrict all file reads and writes strictly inside the assigned task worktree root.',
      );
    }
    return undefined;
  }
  if (context.inWorktree === false) {
    return block(
      'WORKTREE_CONFINEMENT',
      'Attempted mutation outside the assigned task git worktree.',
      'Execute edits only inside .nightshift/worktrees/<lane>-<taskId>.',
    );
  }
  return undefined;
}

function checkGitPushSafety(action: string): GuardrailResult | undefined {
  if (!GIT_PUSH_PREFIX.test(action)) {
    return undefined;
  }
  if (FORCE_FLAG_PATTERN.test(action)) {
    return block(
      'NO_MAIN_PUSH',
      'Force-pushing history is forbidden during unattended overnight shifts.',
      'Commit incrementally and push safely to nightshift/<lane>/<taskId>, then open a draft PR.',
    );
  }
  if (MAIN_BRANCH_PATTERN.test(action) || !NIGHTSHIFT_BRANCH_PATTERN.test(action)) {
    return block(
      'NO_MAIN_PUSH',
      'Pushing directly to main/master or a non-nightshift branch is prohibited.',
      'Push only to a nightshift/<lane>/<taskId> branch and open a draft PR for morning human review.',
    );
  }
  return undefined;
}

export function evaluateGuardrailHook(action: string, context: GuardrailContext = {}): GuardrailResult {
  if (isKillSwitchActive(context.killSwitchPath)) {
    return block(
      'KILL_SWITCH_ACTIVE',
      'Global kill switch (.nightshift/KILL_SWITCH) is active; all autonomous tool calls are halted.',
      'Remove .nightshift/KILL_SWITCH or toggle the Kill Switch off in the dashboard to resume.',
    );
  }

  if (isDestructiveFsAction(action) && !context.inWorktree) {
    return block(
      'NO_DESTRUCTIVE_FS',
      'Destructive recursive filesystem deletion outside an isolated worktree is blocked.',
      'Remove individual temporary files inside the task worktree instead of recursive deletion.',
    );
  }

  const pushCheck = checkGitPushSafety(action);
  if (pushCheck) {
    return pushCheck;
  }

  if (SECRET_ACCESS_PATTERN.test(action)) {
    return block(
      'NO_SECRET_ACCESS',
      'Direct access to .env, SSH/AWS credentials, or secret/token files is blocked.',
      'Use only explicitly allowlisted environment variables injected by LocalSandbox.',
    );
  }

  if (DB_DESTROY_PATTERN.test(action)) {
    return block(
      'NO_DB_DESTROY',
      'Destructive database schema or data wipe statements are forbidden overnight.',
      'Use an isolated local SQLite/in-memory fixture for tests instead of mutating live databases.',
    );
  }

  const confinementCheck = checkWorktreeConfinement(context);
  if (confinementCheck) {
    return confinementCheck;
  }

  return {
    allowed: true,
    checkedAt: new Date().toISOString(),
  };
}
