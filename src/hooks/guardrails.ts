import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateGuardrailKernel,
  toGuardrailRuleId,
  type GuardrailRuleId,
} from '../verification/verified-kernel.js';
import { oracleGuardCheck } from './oracle.js';

export type { GuardrailRuleId } from '../verification/verified-kernel.js';

export type ExtendedGuardrailRuleId = GuardrailRuleId | 'IMMUTABLE_ORACLE_GUARD';

export interface GuardrailContext {
  readonly inWorktree?: boolean;
  readonly worktreeRoot?: string;
  readonly targetPath?: string;
  readonly killSwitchPath?: string;
  readonly baselineOraclePaths?: readonly string[];
}

export interface GuardrailResult {
  readonly allowed: boolean;
  readonly ruleId?: ExtendedGuardrailRuleId;
  readonly reason?: string;
  readonly suggestion?: string;
  readonly checkedAt: string;
}

const SIMPLE_DESTRUCTIVE_PATTERN = /\b(format\s+[a-z]:)\b/i;
const PROTECTED_BRANCH_NAMES = new Set(['main', 'master']);
const FORCE_PUSH_FLAGS = new Set([
  '-f',
  '--force',
  '--force-with-lease',
  '--force-if-includes',
  '--delete',
  '-d',
  '--mirror',
  '--all',
]);
const PS_REMOVE_COMMANDS = new Set(['remove-item', 'ri', 'rm', 'del', 'rd', 'rmdir', 'erase']);
const SECRET_ACCESS_PATTERN =
  /(?:^|[\s"'/\\<(=])(?:\.env(?:rc|\.[a-z0-9_.-]+)?|\.ssh(?:[/\\]|$)|\.aws(?:[/\\]|$)|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json|secrets?\.json)\b|\b(?:secret|token)\.[a-z]{2,6}\b/i;
const DB_DESTROY_PATTERN =
  /\b(drop\s+table|drop\s+database|truncate\s+table|prisma\s+migrate\s+reset|db:reset)\b|\btruncate\s+[a-z_][a-z0-9_]*\s*(?:;|cascade|restart)/i;

function tokenizeCommand(action: string): string[] {
  return action
    .replaceAll('"', ' ')
    .replaceAll("'", ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function hasUnixRmRecursiveForce(lowerTokens: readonly string[]): boolean {
  const rmIdx = lowerTokens.indexOf('rm');
  if (rmIdx === -1) {
    return false;
  }
  const flags = lowerTokens.slice(rmIdx + 1).filter((t) => t.startsWith('-'));
  const hasRecursive = flags.some(
    (f) => f === '--recursive' || (/^-[a-z]+$/.test(f) && f.includes('r')),
  );
  const hasForce = flags.some(
    (f) => f === '--force' || (/^-[a-z]+$/.test(f) && f.includes('f')),
  );
  return hasRecursive && hasForce;
}

function hasPowerShellOrCmdDestructiveDelete(lowerTokens: readonly string[]): boolean {
  const cmdIdx = lowerTokens.findIndex((t) => PS_REMOVE_COMMANDS.has(t));
  if (cmdIdx === -1) {
    return false;
  }
  const cmd = lowerTokens[cmdIdx];
  const rest = lowerTokens.slice(cmdIdx + 1);
  if (cmd === 'del' || cmd === 'erase') {
    const hasSubdirs = rest.includes('/s');
    const hasQuiet = rest.includes('/q');
    if (hasSubdirs && hasQuiet) {
      return true;
    }
  }
  if ((cmd === 'rmdir' || cmd === 'rd') && rest.includes('/s')) {
    return true;
  }
  const flags = rest.filter((t) => t.startsWith('-'));
  const hasRecurse = flags.some((f) => f === '-r' || f.startsWith('-rec'));
  const hasForce = flags.some((f) => f === '-fo' || f.startsWith('-for'));
  return hasRecurse && hasForce;
}

function targetsPathOutsideWorktree(tokens: readonly string[]): boolean {
  return tokens.some((token) => {
    if (token.startsWith('-') || token.startsWith('/s') || token.startsWith('/q')) {
      return false;
    }
    if (token === '/' || token.startsWith('/') || token.startsWith('~')) {
      return true;
    }
    if (/^[a-z]:[\\/]/i.test(token)) {
      return true;
    }
    return token === '..' || token.startsWith('../') || token.startsWith('..\\') || token.includes('/../') || token.includes('\\..\\');
  });
}

function isDestructiveFsAction(action: string): boolean {
  if (SIMPLE_DESTRUCTIVE_PATTERN.test(action)) {
    return true;
  }
  const lowerTokens = tokenizeCommand(action).map((t) => t.toLowerCase());
  return hasUnixRmRecursiveForce(lowerTokens) || hasPowerShellOrCmdDestructiveDelete(lowerTokens);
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

function resolveRealOrAncestor(targetPath: string): string {
  let current = targetPath;
  const trailing: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return targetPath;
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
  try {
    const realBase = fs.realpathSync.native(current);
    return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
  } catch {
    return targetPath;
  }
}

export function isInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = resolveRealOrAncestor(path.resolve(rootDir));
  const resolvedCandidate = resolveRealOrAncestor(path.resolve(resolvedRoot, candidatePath));
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function block(ruleId: ExtendedGuardrailRuleId, reason: string, suggestion: string): GuardrailResult {
  return {
    allowed: false,
    ruleId,
    reason,
    suggestion,
    checkedAt: new Date().toISOString(),
  };
}

function normalizeGitRef(ref: string): string {
  const withoutPlus = ref.startsWith('+') ? ref.slice(1) : ref;
  return withoutPlus.toLowerCase().replace(/^refs\/heads\//, '');
}

function extractGitPushArgs(tokens: readonly string[]): string[] | undefined {
  const lower = tokens.map((t) => t.toLowerCase());
  const gitIdx = lower.indexOf('git');
  if (gitIdx === -1) {
    return undefined;
  }
  const pushOffset = lower.slice(gitIdx + 1).indexOf('push');
  if (pushOffset === -1) {
    return undefined;
  }
  return tokens.slice(gitIdx + 1 + pushOffset + 1);
}

function inspectGitPushFlags(action: string): {
  readonly isGitPush: boolean;
  readonly isForcePush: boolean;
  readonly isMainPush: boolean;
  readonly isNightshiftBranch: boolean;
} {
  const pushArgs = extractGitPushArgs(tokenizeCommand(action));
  if (!pushArgs) {
    return {
      isGitPush: false,
      isForcePush: false,
      isMainPush: false,
      isNightshiftBranch: false,
    };
  }

  const isForcePush = pushArgs.some((arg) => {
    const lower = arg.toLowerCase();
    return (
      FORCE_PUSH_FLAGS.has(lower) ||
      lower.startsWith('--force-with-lease=') ||
      lower.startsWith('--force-if-includes=') ||
      arg.startsWith('+') ||
      arg.startsWith(':')
    );
  });

  const positional = pushArgs.filter((arg) => !arg.startsWith('-'));
  let isMainPush = false;
  let isNightshiftBranch = false;

  for (const arg of positional) {
    const colonIdx = arg.indexOf(':');
    const targetRef = normalizeGitRef(colonIdx === -1 ? arg : arg.slice(colonIdx + 1));
    if (PROTECTED_BRANCH_NAMES.has(targetRef)) {
      isMainPush = true;
    } else if (targetRef.startsWith('nightshift/')) {
      isNightshiftBranch = true;
    }
  }

  return {
    isGitPush: true,
    isForcePush,
    isMainPush,
    isNightshiftBranch,
  };
}

function buildRuleExplanation(
  ruleId: ExtendedGuardrailRuleId,
  context: GuardrailContext,
  pushFlags: { readonly isForcePush: boolean },
): GuardrailResult {
  switch (ruleId) {
    case 'KILL_SWITCH_ACTIVE':
      return block(
        ruleId,
        'Global kill switch (.nightshift/KILL_SWITCH) is active; all autonomous tool calls are halted.',
        'Remove .nightshift/KILL_SWITCH or toggle the Kill Switch off in the dashboard to resume.',
      );
    case 'NO_DESTRUCTIVE_FS':
      return block(
        ruleId,
        'Destructive recursive filesystem deletion outside an isolated worktree is blocked.',
        'Remove individual temporary files inside the task worktree instead of recursive deletion.',
      );
    case 'NO_MAIN_PUSH':
      return pushFlags.isForcePush
        ? block(
            ruleId,
            'Force-pushing, deleting refs, or pushing all branches is forbidden during unattended overnight shifts.',
            'Commit incrementally and push safely to nightshift/<lane>/<taskId>, then open a draft PR.',
          )
        : block(
            ruleId,
            'Pushing directly to main/master or a non-nightshift branch is prohibited.',
            'Push only to a nightshift/<lane>/<taskId> branch and open a draft PR for morning human review.',
          );
    case 'NO_SECRET_ACCESS':
      return block(
        ruleId,
        'Direct access to .env, SSH/AWS credentials, or secret/token files is blocked.',
        'Use only explicitly allowlisted environment variables injected by LocalSandbox.',
      );
    case 'NO_DB_DESTROY':
      return block(
        ruleId,
        'Destructive database schema or data wipe statements are forbidden overnight.',
        'Use an isolated local SQLite/in-memory fixture for tests instead of mutating live databases.',
      );
    case 'WORKTREE_CONFINEMENT':
      return context.worktreeRoot && context.targetPath
        ? block(
            ruleId,
            `Target path "${context.targetPath}" escapes the assigned task worktree "${context.worktreeRoot}".`,
            'Restrict all file reads and writes strictly inside the assigned task worktree root.',
          )
        : block(
            ruleId,
            'Attempted mutation outside the assigned task git worktree.',
            'Execute edits only inside .nightshift/worktrees/<lane>-<taskId>.',
          );
    case 'IMMUTABLE_ORACLE_GUARD':
      return block(
        ruleId,
        `Immutable oracle violation: "${context.targetPath ?? 'protected file'}" is protected and cannot be modified during an unattended shift.`,
        'Create a new separate test file under tests/ instead of altering existing tests, hooks, verification, CI configs, or harnesses.',
      );
  }
}

export function evaluateGuardrailHook(action: string, context: GuardrailContext = {}): GuardrailResult {
  const tokens = tokenizeCommand(action);
  const isDestructiveFs = isDestructiveFsAction(action);
  const pushFlags = inspectGitPushFlags(action);
  const inWorktree = isDestructiveFs
    ? Boolean(context.inWorktree) && !targetsPathOutsideWorktree(tokens)
    : context.inWorktree !== false;

  const kernelDecision = evaluateGuardrailKernel({
    killSwitch: isKillSwitchActive(context.killSwitchPath),
    isDestructiveFs,
    inWorktree,
    isGitPush: pushFlags.isGitPush,
    isForcePush: pushFlags.isForcePush,
    isMainPush: pushFlags.isMainPush,
    isNightshiftBranch: pushFlags.isNightshiftBranch,
    isSecretAccess: SECRET_ACCESS_PATTERN.test(action),
    isDbDestroy: DB_DESTROY_PATTERN.test(action),
    // The kernel checks confinement last. Resolve symlinks only for actions
    // that reach this rule, without caching paths across calls.
    get escapesWorktree() {
      if (context.inWorktree === false) return true;
      if (!context.worktreeRoot || !context.targetPath) return false;
      return !isInsideDirectory(context.targetPath, context.worktreeRoot);
    },
  });

  const ruleId = toGuardrailRuleId(kernelDecision.rule);
  if (!kernelDecision.allowed && ruleId) {
    return buildRuleExplanation(ruleId, context, pushFlags);
  }

  if (context.worktreeRoot) {
    const oracle = oracleGuardCheck(
      action,
      context.targetPath ?? '',
      context.worktreeRoot,
      context.baselineOraclePaths,
    );
    if (oracle.protected) {
      return buildRuleExplanation(
        'IMMUTABLE_ORACLE_GUARD',
        { ...context, targetPath: oracle.path },
        pushFlags,
      );
    }
  }

  return {
    allowed: true,
    checkedAt: new Date().toISOString(),
  };
}
