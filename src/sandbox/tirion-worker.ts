import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  type SubagentSessionRecord,
  type SubagentSessionReplay,
} from '@future-agi/omega-core';
import { evaluateGuardrailHook, resolveKillSwitchPath } from '../hooks/guardrails.js';
import { captureOracle, verifyOracle, type OracleReceipt, type OracleSnapshot } from '../hooks/oracle.js';
import {
  createTirionHooksConfig,
  readHookAuditEntries,
} from '../hooks/tirion-hook-bridge.js';
import type { HookInterception } from '../types.js';

export interface TirionWorkerOptions {
  readonly worktreePath: string;
  readonly taskPrompt: string;
  readonly lane: string;
  readonly taskId: string;
  readonly mode?: 'live' | 'demo';
  readonly tirionCommand?: string;
  readonly timeoutMs?: number;
  readonly stripParentSecrets?: boolean;
  readonly sessionStorePath?: string;
  readonly allowlistEnvs?: readonly string[];
  readonly demoScript?: string;
  readonly killSwitchPath?: string;
  readonly hookAuditPath?: string;
  readonly logPath?: string;
  readonly permissionMode?: 'auto-approve-ask' | 'allow-and-record' | 'fail-on-ask';
}

export interface TirionWorkerResult {
  readonly sessionId: string;
  readonly status: SubagentSessionRecord['status'];
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly exitCode: number;
  readonly replay: SubagentSessionReplay;
  readonly strippedEnvKeys: readonly string[];
  readonly hookInterceptions: readonly HookInterception[];
  readonly hookBridgeActive: boolean;
  readonly oracle?: OracleReceipt;
}

const DEFAULT_ALLOWLIST = [
  'CI',
  'NODE_ENV',
  'SONAR_HOST_URL',
  'SONAR_PROJECT_KEY',
  'SONAR_ORGANIZATION',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
];

const SHIM_TOOLS = ['git', 'rm', 'cat'] as const;

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function findFirstExisting(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

function resolveRealToolPaths(): Record<(typeof SHIM_TOOLS)[number], string> {
  if (process.platform === 'win32') {
    return {
      git: findFirstExisting([
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'C:\\Program Files\\Git\\bin\\git.exe',
      ]),
      rm: findFirstExisting(['C:\\Program Files\\Git\\usr\\bin\\rm.exe']),
      cat: findFirstExisting(['C:\\Program Files\\Git\\usr\\bin\\cat.exe']),
    };
  }
  return {
    git: findFirstExisting(['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']),
    rm: findFirstExisting(['/bin/rm', '/usr/bin/rm']),
    cat: findFirstExisting(['/bin/cat', '/usr/bin/cat']),
  };
}

function resolveHookBridgeEntry(repoRoot: string): {
  readonly scriptArgs: readonly string[];
  readonly cmdLine: string;
} {
  const distEntry = path.join(repoRoot, 'dist', 'hooks', 'tirion-hook-bridge.js');
  if (fs.existsSync(distEntry)) {
    const posixDist = toPosixPath(distEntry);
    return {
      scriptArgs: [distEntry],
      cmdLine: `"${toPosixPath(process.execPath)}" "${posixDist}"`,
    };
  }
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const srcEntry = path.join(repoRoot, 'src', 'hooks', 'tirion-hook-bridge.ts');
  return {
    scriptArgs: [tsxCli, srcEntry],
    cmdLine: `"${toPosixPath(process.execPath)}" "${toPosixPath(tsxCli)}" "${toPosixPath(srcEntry)}"`,
  };
}

function buildPosixShimScript(tool: (typeof SHIM_TOOLS)[number], scriptArgs: readonly string[]): string {
  const quotedNode = `"${toPosixPath(process.execPath)}"`;
  const quotedArgs = scriptArgs.map((arg) => `"${toPosixPath(arg)}"`).join(' ');
  const realVar = `$NIGHTSHIFT_REAL_${tool.toUpperCase()}_SH`;
  return [
    '#!/bin/sh',
    `${quotedNode} ${quotedArgs} --shim ${tool} -- "$@" || exit 2`,
    `if [ -z "${realVar}" ] || [ ! -x "${realVar}" ]; then`,
    `  echo "[NIGHTSHIFT SHIM] Underlying binary for ${tool} not available." >&2`,
    '  exit 127',
    'fi',
    `exec "${realVar}" "$@"`,
    '',
  ].join('\n');
}

function buildCmdShimScript(tool: (typeof SHIM_TOOLS)[number], scriptArgs: readonly string[]): string {
  const quotedNode = `"${process.execPath}"`;
  const quotedArgs = scriptArgs.map((arg) => `"${arg}"`).join(' ');
  const realVar = `%NIGHTSHIFT_REAL_${tool.toUpperCase()}%`;
  return [
    '@echo off',
    `${quotedNode} ${quotedArgs} --shim ${tool} -- %*`,
    'if errorlevel 1 exit /b 2',
    `if "${realVar}"=="" (`,
    `  echo [NIGHTSHIFT SHIM] Underlying binary for ${tool} not available. 1>&2`,
    '  exit /b 127',
    ')',
    `"${realVar}" %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

interface SandboxedHookRuntime {
  readonly tempDir: string;
  readonly shimDir: string;
  readonly hooksConfigPath: string;
  readonly auditPath: string;
  readonly ownsAuditPath: boolean;
  readonly envOverrides: Record<string, string>;
}

function buildMinimalSafePath(shimDir: string): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const nodeDir = path.dirname(process.execPath);
  const dirs =
    process.platform === 'win32'
      ? [
          shimDir,
          nodeDir,
          path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32'),
          'C:\\Program Files\\Git\\cmd',
          'C:\\Program Files\\Git\\usr\\bin',
        ]
      : [shimDir, nodeDir, '/usr/local/bin', '/usr/bin', '/bin'];
  return dirs.filter((d) => d.length > 0 && fs.existsSync(d)).join(sep);
}

function prepareSandboxedHookRuntime(options: {
  readonly worktreePath: string;
  readonly killSwitchPath?: string;
  readonly hookAuditPath?: string;
  readonly logPath?: string;
  readonly lane: string;
  readonly taskId: string;
}): SandboxedHookRuntime {
  const repoRoot = process.cwd();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-tirion-hooks-'));
  const shimDir = path.join(tempDir, 'bin');
  fs.mkdirSync(shimDir, { recursive: true });

  const { scriptArgs, cmdLine } = resolveHookBridgeEntry(repoRoot);
  const realTools = resolveRealToolPaths();

  for (const tool of SHIM_TOOLS) {
    const posixPath = path.join(shimDir, tool);
    fs.writeFileSync(posixPath, buildPosixShimScript(tool, scriptArgs), { encoding: 'utf8', mode: 0o755 });
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(shimDir, `${tool}.cmd`),
        buildCmdShimScript(tool, scriptArgs),
        'utf8',
      );
    }
  }

  const hooksConfig = createTirionHooksConfig({ command: cmdLine, timeoutSec: 10 });
  const hooksConfigPath = path.join(tempDir, 'hooks.json');
  fs.writeFileSync(hooksConfigPath, JSON.stringify(hooksConfig, null, 2), 'utf8');

  const ownsAuditPath = !options.hookAuditPath;
  const auditPath = path.resolve(
    options.hookAuditPath ?? path.join(tempDir, 'hook-audit.jsonl'),
  );

  const envOverrides: Record<string, string> = {
    PATH: buildMinimalSafePath(shimDir),
    NIGHTSHIFT_WORKTREE_ROOT: options.worktreePath,
    NIGHTSHIFT_KILL_SWITCH_PATH: resolveKillSwitchPath(options.killSwitchPath),
    NIGHTSHIFT_HOOK_AUDIT_PATH: auditPath,
    NIGHTSHIFT_LANE: options.lane,
    NIGHTSHIFT_TASK_ID: options.taskId,
    NIGHTSHIFT_REAL_GIT: realTools.git,
    NIGHTSHIFT_REAL_GIT_SH: toPosixPath(realTools.git),
    NIGHTSHIFT_REAL_RM: realTools.rm,
    NIGHTSHIFT_REAL_RM_SH: toPosixPath(realTools.rm),
    NIGHTSHIFT_REAL_CAT: realTools.cat,
    NIGHTSHIFT_REAL_CAT_SH: toPosixPath(realTools.cat),
  };

  if (options.logPath) {
    envOverrides.NIGHTSHIFT_LOG_PATH = path.resolve(options.logPath);
  }
  if (process.platform === 'win32') {
    envOverrides.COMSPEC = process.env.COMSPEC ?? path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'cmd.exe');
    envOverrides.PATHEXT = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  }

  return {
    tempDir,
    shimDir,
    hooksConfigPath,
    auditPath,
    ownsAuditPath,
    envOverrides,
  };
}

export function resolveTirionExecutable(configuredCommand: string): string {
  if (process.platform === 'win32' && configuredCommand === 'tirion' && process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, 'Programs', 'tirion', 'tirion.exe');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return configuredCommand;
}

export function buildSanitizedEnv(
  allowlist: readonly string[] = DEFAULT_ALLOWLIST,
  stripParentSecrets = true,
): { readonly env: Record<string, string>; readonly strippedKeys: string[] } {
  const safeEnv: Record<string, string> = {};
  const strippedKeys: string[] = [];
  const isWin = process.platform === 'win32';
  const normalizedAllowlist = new Set(isWin ? allowlist.map((k) => k.toUpperCase()) : allowlist);

  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') {
      continue;
    }
    const lookupKey = isWin ? key.toUpperCase() : key;
    if (!stripParentSecrets || normalizedAllowlist.has(lookupKey)) {
      safeEnv[key] = value;
    } else {
      strippedKeys.push(key);
    }
  }
  return { env: safeEnv, strippedKeys };
}

export function buildTirionLiveArgs(options: {
  readonly hooksConfigPath: string;
  readonly taskPrompt: string;
  readonly permissionMode?: 'auto-approve-ask' | 'allow-and-record' | 'fail-on-ask';
}): string[] {
  return [
    '--hooks-config',
    options.hooksConfigPath,
    '--prompt',
    options.taskPrompt,
    '--allow-network',
    '--prompt-permission-mode',
    options.permissionMode ?? 'allow-and-record',
    '--format',
    'text',
  ];
}

export async function runTirionInSandbox(options: TirionWorkerOptions): Promise<TirionWorkerResult> {
  const worktreePath = path.resolve(options.worktreePath);
  const mode = options.mode ?? 'live';
  const timeoutMs = options.timeoutMs ?? 120_000;
  const tirionCmd = options.tirionCommand ?? 'tirion';

  const guard = evaluateGuardrailHook(options.taskPrompt, {
    inWorktree: true,
    worktreeRoot: worktreePath,
    targetPath: worktreePath,
    killSwitchPath: options.killSwitchPath,
  });
  if (!guard.allowed) {
    throw new Error(`Guardrail refused Tirion task (${guard.ruleId}): ${guard.reason} ${guard.suggestion ?? ''}`);
  }

  const { env: baseEnv, strippedKeys } = buildSanitizedEnv(
    options.allowlistEnvs ?? DEFAULT_ALLOWLIST,
    options.stripParentSecrets ?? true,
  );
  const hookRuntime = prepareSandboxedHookRuntime({
    worktreePath,
    killSwitchPath: options.killSwitchPath,
    hookAuditPath: options.hookAuditPath,
    logPath: options.logPath,
    lane: options.lane,
    taskId: options.taskId,
  });
  const baselineSnapshot: OracleSnapshot | undefined =
    mode === 'live' ? captureOracle(worktreePath) : undefined;
  let oracleBaselineFile: string | undefined;
  if (baselineSnapshot) {
    oracleBaselineFile = path.join(hookRuntime.tempDir, 'oracle-baseline.json');
    fs.writeFileSync(oracleBaselineFile, JSON.stringify(baselineSnapshot.entries), 'utf8');
  }
  const safeEnv: Record<string, string> = {
    ...baseEnv,
    ...hookRuntime.envOverrides,
    ...(oracleBaselineFile ? { NIGHTSHIFT_ORACLE_BASELINE: oracleBaselineFile } : {}),
  };

  const sandbox = new LocalSandbox({
    mode: 'local',
    root: worktreePath,
    inheritEnv: false,
    env: safeEnv,
    timeoutMs,
  });

  const storeFile = path.resolve(
    options.sessionStorePath ?? path.join(process.cwd(), '.omega', 'checkpoints', 'subagent-sessions.json'),
  );
  const store = new FileSubagentSessionStore(storeFile);
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs });
  const supervisor = new SubagentSupervisor({
    runner,
    store,
    supervisorId: `nightshift-${options.lane}-${options.taskId}-${crypto.randomBytes(3).toString('hex')}`,
    maxConcurrent: 4,
    maxDepth: 2,
  });

  const command = mode === 'demo' ? process.execPath : resolveTirionExecutable(tirionCmd);
  const args =
    mode === 'demo'
      ? [
          '-e',
          options.demoScript ??
            `console.log(JSON.stringify({ worker: "tirion-sandbox-demo", lane: ${JSON.stringify(options.lane)}, taskId: ${JSON.stringify(options.taskId)}, status: "patched" }));`,
        ]
      : buildTirionLiveArgs({
          hooksConfigPath: hookRuntime.hooksConfigPath,
          taskPrompt: options.taskPrompt,
          permissionMode: options.permissionMode,
        });

  const profile = createShellSubagentProfile({
    id: `tirion-${options.lane}-${options.taskId}`,
    name: `Tirion Worker (${options.lane})`,
    runtime: 'code-agent',
    command,
    args,
    cwd: worktreePath,
    env: safeEnv,
    timeoutMs,
    description: `Sandboxed Tirion worker for ${options.lane}/${options.taskId}`,
    metadata: {
      lane: options.lane,
      taskId: options.taskId,
      mode,
      hookBridgeActive: true,
    },
  });

  let hookInterceptions: HookInterception[] = [];
  try {
    const started = await supervisor.start({
      task: options.taskPrompt,
      profile,
      sandbox,
      cwd: worktreePath,
      timeoutMs,
      metadata: { lane: options.lane, taskId: options.taskId, mode, hookBridgeActive: true },
    });
    const completed = await supervisor.wait(started.id);
    const replay = createSubagentSessionReplay(completed);
    hookInterceptions = readHookAuditEntries(hookRuntime.auditPath);

    let oracleReceipt: OracleReceipt | undefined;
    if (mode === 'live' && baselineSnapshot) {
      oracleReceipt = verifyOracle(worktreePath, baselineSnapshot);
      if (!oracleReceipt.ok) {
        const violationSummary = oracleReceipt.violations.join('; ').slice(0, 400);
        const interception: HookInterception = {
          id: `oracle-${Date.now().toString(36)}`,
          timestamp: new Date().toISOString(),
          lane: (
            ['sonar-remediation', 'flaky-coverage', 'dep-cve-upgrade', 'issue-to-pr'].includes(options.lane)
              ? options.lane
              : 'sonar-remediation'
          ) as HookInterception['lane'],
          taskId: options.taskId,
          command: 'postflight_oracle_verify',
          ruleId: 'IMMUTABLE_ORACLE_GUARD' as HookInterception['ruleId'],
          reason: `Protected files drifted during worker run: ${violationSummary}`,
          suggestion: 'Create new separate test files instead of modifying existing tests, hooks, verification, or configs.',
          selfCorrected: false,
        };
        return {
          sessionId: completed.id,
          status: 'failed',
          stdout: completed.result?.stdout ?? '',
          stderr: `[NIGHTSHIFT ORACLE VIOLATION] Protected files were altered during worker run: ${violationSummary}`,
          durationMs: completed.result?.durationMs ?? 0,
          exitCode: 2,
          replay,
          strippedEnvKeys: strippedKeys,
          hookInterceptions: [...hookInterceptions, interception],
          hookBridgeActive: true,
          oracle: oracleReceipt,
        };
      }
    }

    return {
      sessionId: completed.id,
      status: completed.status,
      stdout: completed.result?.stdout ?? '',
      stderr: completed.result?.stderr ?? '',
      durationMs: completed.result?.durationMs ?? 0,
      exitCode: completed.result?.exitCode ?? (completed.status === 'succeeded' ? 0 : 1),
      replay,
      strippedEnvKeys: strippedKeys,
      hookInterceptions,
      hookBridgeActive: true,
      ...(oracleReceipt ? { oracle: oracleReceipt } : {}),
    };
  } finally {
    supervisor.dispose();
    await sandbox.dispose();
    fs.rmSync(hookRuntime.tempDir, { recursive: true, force: true });
  }
}
