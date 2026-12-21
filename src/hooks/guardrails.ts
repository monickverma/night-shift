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
    const realBase = fs.realpathSync(current);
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

function checkGitPushSafety(action: string): GuardrailResult | undefined {
  const pushArgs = extractGitPushArgs(tokenizeCommand(action));
  if (!pushArgs) {
    return undefined;
  }

  const hasForceFlag = pushArgs.some((arg) => {
    const lower = arg.toLowerCase();
    return (
      FORCE_PUSH_FLAGS.has(lower) ||
      lower.startsWith('--force-with-lease=') ||
      lower.startsWith('--force-if-includes=') ||
      arg.startsWith('+') ||
      arg.startsWith(':')
    );
  });
  if (hasForceFlag) {
    return block(
      'NO_MAIN_PUSH',
      'Force-pushing, deleting refs, or pushing all branches is forbidden during unattended overnight shifts.',
      'Commit incrementally and push safely to nightshift/<lane>/<taskId>, then open a draft PR.',
    );
  }

  const positional = pushArgs.filter((arg) => !arg.startsWith('-'));
  let hasSafeNightshiftTarget = false;

  for (const arg of positional) {
    const colonIdx = arg.indexOf(':');
    const targetRef = normalizeGitRef(colonIdx === -1 ? arg : arg.slice(colonIdx + 1));
    if (PROTECTED_BRANCH_NAMES.has(targetRef)) {
      return block(
        'NO_MAIN_PUSH',
        'Pushing directly to main/master or a non-nightshift branch is prohibited.',
        'Push only to a nightshift/<lane>/<taskId> branch and open a draft PR for morning human review.',
      );
    }
    if (targetRef.startsWith('nightshift/')) {
      hasSafeNightshiftTarget = true;
    }
  }

  if (!hasSafeNightshiftTarget) {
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

  if (
    isDestructiveFsAction(action) &&
    (!context.inWorktree || targetsPathOutsideWorktree(tokenizeCommand(action)))
  ) {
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
