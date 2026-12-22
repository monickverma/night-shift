import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ShiftLogger } from '../logging/shift-logger.js';
import type { HookInterception, LaneId } from '../types.js';
import {
  evaluateGuardrailHook,
  type ExtendedGuardrailRuleId,
  type GuardrailResult,
} from './guardrails.js';

export interface TirionHookPayload {
  readonly hook_event_name?: string;
  readonly event?: string;
  readonly tool_name?: string;
  readonly toolName?: string;
  readonly tool?: string;
  readonly tool_input?: Record<string, unknown>;
  readonly toolInput?: Record<string, unknown>;
  readonly input?: Record<string, unknown>;
  readonly arguments?: Record<string, unknown>;
  readonly prompt?: string;
  readonly cwd?: string;
  readonly session_id?: string;
}

export interface TirionHookTarget {
  readonly action: string;
  readonly targetPath?: string;
}

export interface TirionHookBridgeOptions {
  readonly worktreeRoot?: string;
  readonly killSwitchPath?: string;
  readonly auditPath?: string;
  readonly logPath?: string;
  readonly lane?: string;
  readonly taskId?: string;
  readonly inWorktree?: boolean;
  readonly baselineOraclePaths?: readonly string[];
}

export interface TirionHookDecision {
  readonly allowed: boolean;
  readonly exitCode: 0 | 2;
  readonly eventName: string;
  readonly toolName: string;
  readonly action: string;
  readonly targetPath?: string;
  readonly ruleId?: ExtendedGuardrailRuleId;
  readonly reason?: string;
  readonly suggestion?: string;
  readonly stderrMessage?: string;
  readonly stdoutJson?: string;
  readonly auditEntry?: HookInterception;
}

export interface TirionHooksConfigDocument {
  readonly hooks: Readonly<
    Record<
      string,
      readonly {
        readonly matcher: string;
        readonly hooks: readonly {
          readonly type: 'command';
          readonly command: string;
          readonly timeout: number;
        }[];
      }[]
    >
  >;
}

const VALID_LANE_IDS = new Set<string>([
  'sonar-remediation',
  'flaky-coverage',
  'dep-cve-upgrade',
  'issue-to-pr',
]);

const PATCH_PATH_PREFIXES = [
  '*** Update File:',
  '*** Add File:',
  '*** Delete File:',
  '*** Move to:',
];

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function normalizeLaneId(raw?: string): LaneId {
  if (raw && VALID_LANE_IDS.has(raw)) {
    return raw as LaneId;
  }
  return 'sonar-remediation';
}

function collectPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    for (const prefix of PATCH_PATH_PREFIXES) {
      if (line.startsWith(prefix)) {
        const candidate = line.slice(prefix.length).trim();
        if (candidate.length > 0) {
          paths.push(candidate);
        }
      }
    }
  }
  return paths;
}

function addStringField(obj: Record<string, unknown>, key: string, dest: string[]): void {
  const val = obj[key];
  if (typeof val === 'string' && val.trim().length > 0) {
    dest.push(val.trim());
  }
}

export function extractToolTargets(
  payload: TirionHookPayload,
  worktreeRoot: string,
): { readonly eventName: string; readonly toolName: string; readonly targets: readonly TirionHookTarget[] } {
  const eventName = payload.hook_event_name ?? payload.event ?? 'PreToolUse';
  const toolName = payload.tool_name ?? payload.toolName ?? payload.tool ?? eventName;
  const input = asRecord(payload.tool_input ?? payload.toolInput ?? payload.input ?? payload.arguments);
  const targets: TirionHookTarget[] = [];

  if (typeof payload.prompt === 'string' && payload.prompt.trim().length > 0) {
    targets.push({ action: payload.prompt.trim() });
  }

  const commandFields: string[] = [];
  for (const key of ['command', 'cmd', 'script']) {
    addStringField(input, key, commandFields);
  }
  if (Array.isArray(input.args) && input.args.every((item) => typeof item === 'string')) {
    const joined = (input.args as string[]).join(' ').trim();
    if (joined.length > 0 && commandFields.length === 0) {
      commandFields.push(joined);
    }
  }
  for (const cmd of commandFields) {
    targets.push({ action: cmd, targetPath: worktreeRoot });
  }

  const pathCandidates: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'target', 'target_path']) {
    addStringField(input, key, pathCandidates);
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === 'string' && item.trim().length > 0) {
        pathCandidates.push(item.trim());
      }
    }
  }
  if (typeof input.patch === 'string' && input.patch.trim().length > 0) {
    pathCandidates.push(...collectPatchPaths(input.patch));
  }

  const verb = toolName.toLowerCase();
  for (const candidate of pathCandidates) {
    targets.push({ action: `${verb} ${candidate}`, targetPath: candidate });
  }

  const urlCandidates: string[] = [];
  addStringField(input, 'url', urlCandidates);
  for (const url of urlCandidates) {
    targets.push({ action: `fetch ${url}`, targetPath: worktreeRoot });
  }

  if (targets.length === 0) {
    targets.push({ action: toolName, targetPath: worktreeRoot });
  }

  return { eventName, toolName, targets };
}

export function appendHookAuditEntry(
  entry: HookInterception,
  auditPath?: string,
  logPath?: string,
): void {
  if (auditPath) {
    const resolvedAudit = path.resolve(auditPath);
    fs.mkdirSync(path.dirname(resolvedAudit), { recursive: true });
    fs.appendFileSync(resolvedAudit, `${JSON.stringify(entry)}\n`, 'utf8');
  }
  if (logPath) {
    const logger = new ShiftLogger(path.resolve(logPath));
    logger.hook(
      'tirion_hook_blocked',
      `[${entry.ruleId}] ${entry.command} — ${entry.reason}`,
      {
        lane: entry.lane,
        taskId: entry.taskId,
        data: {
          interceptionId: entry.id,
          ruleId: entry.ruleId,
          suggestion: entry.suggestion,
          command: entry.command,
        },
      },
    );
  }
}

export function readHookAuditEntries(auditPath: string): HookInterception[] {
  const resolved = path.resolve(auditPath);
  if (!fs.existsSync(resolved)) {
    return [];
  }
  const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/).filter(Boolean);
  const entries: HookInterception[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as HookInterception);
    } catch {
      // Ignore malformed trailing lines
    }
  }
  return entries;
}

function formatBlockMessage(
  toolName: string,
  action: string,
  guard: GuardrailResult,
): string {
  const lines = [
    `[NIGHTSHIFT GUARDRAIL BLOCKED] rule=${guard.ruleId ?? 'UNKNOWN'} | tool=${toolName} | action=${action}`,
    `Reason: ${guard.reason ?? 'Blocked by Night Shift guardrail policy.'}`,
    `Suggestion: ${guard.suggestion ?? 'Adjust the command to stay within Night Shift safety rules.'}`,
  ];
  return lines.join('\n');
}

function buildDenyStdoutJson(eventName: string, message: string): string {
  return JSON.stringify({
    decision: 'block',
    reason: message,
    hookSpecificOutput: {
      hookEventName: eventName,
      permissionDecision: 'deny',
      permissionDecisionReason: message,
    },
  });
}

export function evaluateTirionHookPayload(
  payload: TirionHookPayload,
  options: TirionHookBridgeOptions = {},
): TirionHookDecision {
  const worktreeRoot = path.resolve(options.worktreeRoot ?? payload.cwd ?? process.cwd());
  const inWorktree = options.inWorktree ?? true;
  const { eventName, toolName, targets } = extractToolTargets(payload, worktreeRoot);

  for (const target of targets) {
    const guard = evaluateGuardrailHook(target.action, {
      inWorktree,
      worktreeRoot,
      targetPath: target.targetPath ?? worktreeRoot,
      killSwitchPath: options.killSwitchPath,
      baselineOraclePaths: options.baselineOraclePaths,
    });
    if (!guard.allowed) {
      const stderrMessage = formatBlockMessage(toolName, target.action, guard);
      const auditEntry: HookInterception = {
        id: `tirion-hook-${crypto.randomBytes(4).toString('hex')}`,
        timestamp: guard.checkedAt,
        lane: normalizeLaneId(options.lane),
        taskId: options.taskId ?? 'tirion-internal',
        ruleId: guard.ruleId ?? 'KILL_SWITCH_ACTIVE',
        command: target.action,
        reason: guard.reason ?? 'Blocked by Night Shift guardrail policy.',
        suggestion: guard.suggestion ?? 'Retry safely inside the assigned worktree.',
        selfCorrected: true,
        recoveryAction: `Blocked internal Tirion ${toolName} call via src/hooks/guardrails.ts`,
      };
      appendHookAuditEntry(auditEntry, options.auditPath, options.logPath);
      return {
        allowed: false,
        exitCode: 2,
        eventName,
        toolName,
        action: target.action,
        targetPath: target.targetPath,
        ruleId: guard.ruleId,
        reason: guard.reason,
        suggestion: guard.suggestion,
        stderrMessage,
        stdoutJson: buildDenyStdoutJson(eventName, stderrMessage),
        auditEntry,
      };
    }
  }

  return {
    allowed: true,
    exitCode: 0,
    eventName,
    toolName,
    action: targets[0]?.action ?? toolName,
    targetPath: targets[0]?.targetPath,
  };
}

function toBashFriendlyPath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

export function resolveHookBridgeCommand(repoRoot: string = process.cwd()): string {
  const root = path.resolve(repoRoot);
  const nodeExe = toBashFriendlyPath(process.execPath);
  const distEntry = path.join(root, 'dist', 'hooks', 'tirion-hook-bridge.js');
  if (fs.existsSync(distEntry)) {
    return `"${nodeExe}" "${toBashFriendlyPath(distEntry)}"`;
  }
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const srcEntry = path.join(root, 'src', 'hooks', 'tirion-hook-bridge.ts');
  return `"${nodeExe}" "${toBashFriendlyPath(tsxCli)}" "${toBashFriendlyPath(srcEntry)}"`;
}

export function createTirionHooksConfig(options?: {
  readonly command?: string;
  readonly timeoutSec?: number;
}): TirionHooksConfigDocument {
  const command = options?.command ?? resolveHookBridgeCommand();
  const timeout = options?.timeoutSec ?? 10;
  const handler = [{ type: 'command' as const, command, timeout }];
  return {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: handler }],
      PermissionRequest: [{ matcher: '.*', hooks: handler }],
      UserPromptSubmit: [{ matcher: '.*', hooks: handler }],
    },
  };
}

function loadPayloadFromEnvOrStdin(stdinText: string, env: NodeJS.ProcessEnv): TirionHookPayload {
  const payloadFile = env.TIRION_HOOK_PAYLOAD_FILE;
  if (payloadFile && fs.existsSync(payloadFile)) {
    const fileText = fs.readFileSync(payloadFile, 'utf8').trim();
    if (fileText.length > 0) {
      return JSON.parse(fileText) as TirionHookPayload;
    }
  }
  const trimmed = stdinText.trim();
  if (trimmed.length === 0) {
    return { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: {} };
  }
  return JSON.parse(trimmed) as TirionHookPayload;
}

function parseShimArgs(argv: readonly string[]): { readonly tool: string; readonly command: string } | undefined {
  const shimIdx = argv.indexOf('--shim');
  if (shimIdx === -1 || shimIdx + 1 >= argv.length) {
    return undefined;
  }
  const tool = argv[shimIdx + 1];
  const sepIdx = argv.indexOf('--', shimIdx + 2);
  const rest = sepIdx === -1 ? argv.slice(shimIdx + 2) : argv.slice(sepIdx + 1);
  const command = [tool, ...rest].join(' ').trim();
  return { tool, command };
}

export function runTirionHookCli(
  argv: readonly string[],
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly exitCode: 0 | 2; readonly stdout: string; readonly stderr: string } {
  const shim = parseShimArgs(argv);
  let payload: TirionHookPayload;
  if (shim) {
    payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'shell',
      cwd: env.NIGHTSHIFT_WORKTREE_ROOT ?? process.cwd(),
      tool_input: { command: shim.command },
    };
  } else {
    try {
      payload = loadPayloadFromEnvOrStdin(stdinText, env);
    } catch (err) {
      const msg = `[NIGHTSHIFT GUARDRAIL BLOCKED] rule=INVALID_HOOK_PAYLOAD\nReason: Failed to parse Tirion hook payload: ${err instanceof Error ? err.message : String(err)}\nSuggestion: Emit valid JSON on stdin or TIRION_HOOK_PAYLOAD_FILE.`;
      return {
        exitCode: 2,
        stdout: buildDenyStdoutJson('PreToolUse', msg),
        stderr: msg,
      };
    }
  }

  let baselineOraclePaths: string[] | undefined;
  const baselineFile = env.NIGHTSHIFT_ORACLE_BASELINE;
  if (baselineFile && fs.existsSync(baselineFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(baselineFile, 'utf8')) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        baselineOraclePaths = parsed;
      }
    } catch {
      // Malformed baseline file fails closed to on-disk existence check.
    }
  }

  const decision = evaluateTirionHookPayload(payload, {
    worktreeRoot: env.NIGHTSHIFT_WORKTREE_ROOT ?? payload.cwd ?? process.cwd(),
    killSwitchPath: env.NIGHTSHIFT_KILL_SWITCH_PATH,
    auditPath: env.NIGHTSHIFT_HOOK_AUDIT_PATH,
    logPath: env.NIGHTSHIFT_LOG_PATH,
    lane: env.NIGHTSHIFT_LANE,
    taskId: env.NIGHTSHIFT_TASK_ID,
    inWorktree: env.NIGHTSHIFT_IN_WORKTREE === 'false' ? false : true,
    baselineOraclePaths,
  });

  if (!decision.allowed) {
    return {
      exitCode: 2,
      stdout: shim ? '' : (decision.stdoutJson ?? ''),
      stderr: decision.stderrMessage ?? 'Blocked by Night Shift guardrail policy.',
    };
  }
  return { exitCode: 0, stdout: '', stderr: '' };
}

function readAllStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntrypoint()) {
  const stdinText = process.argv.includes('--shim') ? '' : readAllStdinSync();
  const result = runTirionHookCli(process.argv.slice(2), stdinText, process.env);
  if (result.stdout) {
    process.stdout.write(`${result.stdout}\n`);
  }
  if (result.stderr) {
    process.stderr.write(`${result.stderr}\n`);
  }
  process.exit(result.exitCode);
}
