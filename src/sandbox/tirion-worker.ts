import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { evaluateGuardrailHook } from '../hooks/guardrails.js';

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

  const { env: safeEnv, strippedKeys } = buildSanitizedEnv(
    options.allowlistEnvs ?? DEFAULT_ALLOWLIST,
    options.stripParentSecrets ?? true,
  );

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
      : [
          '--prompt',
          options.taskPrompt,
          '--allow-network',
          '--prompt-permission-mode',
          'auto-approve-ask',
          '--format',
          'text',
        ];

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
    },
  });

  try {
    const started = await supervisor.start({
      task: options.taskPrompt,
      profile,
      sandbox,
      cwd: worktreePath,
      timeoutMs,
      metadata: { lane: options.lane, taskId: options.taskId, mode },
    });
    const completed = await supervisor.wait(started.id);
    const replay = createSubagentSessionReplay(completed);

    return {
      sessionId: completed.id,
      status: completed.status,
      stdout: completed.result?.stdout ?? '',
      stderr: completed.result?.stderr ?? '',
      durationMs: completed.result?.durationMs ?? 0,
      exitCode: completed.result?.exitCode ?? (completed.status === 'succeeded' ? 0 : 1),
      replay,
      strippedEnvKeys: strippedKeys,
    };
  } finally {
    supervisor.dispose();
    await sandbox.dispose();
  }
}
