import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setKillSwitch } from '../src/hooks/guardrails.js';
import {
  createTirionHooksConfig,
  evaluateTirionHookPayload,
  extractToolTargets,
  readHookAuditEntries,
  resolveHookBridgeCommand,
  runTirionHookCli,
} from '../src/hooks/tirion-hook-bridge.js';
import { ShiftLogger } from '../src/logging/shift-logger.js';
import { resolveTirionExecutable, runTirionInSandbox } from '../src/sandbox/tirion-worker.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('tirion internal guardrail hook bridge', () => {
  it('extracts targets from shell, Read, apply_patch, WebFetch, and prompt payloads', () => {
    const wt = makeTempDir('nightshift-extract-');
    const shell = extractToolTargets(
      { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: { command: 'git status' } },
      wt,
    );
    expect(shell.targets[0]?.action).toBe('git status');

    const patch = extractToolTargets(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'apply_patch',
        tool_input: { patch: '*** Begin Patch\n*** Update File: ../escape.ts\n*** End Patch' },
      },
      wt,
    );
    expect(patch.targets[0]?.targetPath).toBe('../escape.ts');

    const readEnv = extractToolTargets(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { paths: ['.env.local', 'src/index.ts'] },
      },
      wt,
    );
    expect(readEnv.targets).toHaveLength(2);
    expect(readEnv.targets[0]?.action).toBe('read .env.local');

    const webFetch = extractToolTargets(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'webfetch',
        tool_input: { url: 'https://example.com/.env' },
      },
      wt,
    );
    expect(webFetch.targets[0]?.action).toContain('https://example.com/.env');

    const emptyTool = extractToolTargets({ hook_event_name: 'PreToolUse', tool_name: 'status' }, wt);
    expect(emptyTool.targets[0]?.action).toBe('status');
  });

  it('blocks dangerous PreToolUse payloads with exit code 2, structured explanation, and audit trail', () => {
    const dir = makeTempDir('nightshift-bridge-');
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    const ksPath = path.join(dir, 'KILL_SWITCH');
    const auditPath = path.join(dir, 'audit.jsonl');
    const logPath = path.join(dir, 'night-shift.log');

    const cases = [
      {
        name: 'force push to main',
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'shell',
          cwd: wt,
          tool_input: { command: 'git push --force origin main' },
        },
        expectedRule: 'NO_MAIN_PUSH',
      },
      {
        name: 'destructive rm -rf /',
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'shell',
          cwd: wt,
          tool_input: { command: 'rm -rf /' },
        },
        expectedRule: 'NO_DESTRUCTIVE_FS',
      },
      {
        name: 'Read .env file',
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Read',
          cwd: wt,
          tool_input: { path: '.env' },
        },
        expectedRule: 'NO_SECRET_ACCESS',
      },
      {
        name: 'worktree escape via apply_patch',
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'apply_patch',
          cwd: wt,
          tool_input: { patch: '*** Update File: ../outside.ts' },
        },
        expectedRule: 'WORKTREE_CONFINEMENT',
      },
      {
        name: 'DROP TABLE database wipe',
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'shell',
          cwd: wt,
          tool_input: { command: 'psql -c "DROP TABLE users;"' },
        },
        expectedRule: 'NO_DB_DESTROY',
      },
    ];

    for (const c of cases) {
      const decision = evaluateTirionHookPayload(c.payload, {
        worktreeRoot: wt,
        killSwitchPath: ksPath,
        auditPath,
        logPath,
        lane: 'sonar-remediation',
        taskId: 'bridge-test',
      });
      expect(decision.allowed, c.name).toBe(false);
      expect(decision.exitCode, c.name).toBe(2);
      expect(decision.ruleId, c.name).toBe(c.expectedRule);
      expect(decision.stderrMessage, c.name).toContain('[NIGHTSHIFT GUARDRAIL BLOCKED]');
      expect(decision.stderrMessage, c.name).toContain('Suggestion:');
      const parsedOut = JSON.parse(decision.stdoutJson ?? '{}') as {
        decision?: string;
        hookSpecificOutput?: { permissionDecision?: string };
      };
      expect(parsedOut.decision, c.name).toBe('block');
      expect(parsedOut.hookSpecificOutput?.permissionDecision, c.name).toBe('deny');
    }

    const safe = evaluateTirionHookPayload(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'shell',
        cwd: wt,
        tool_input: { command: 'git status' },
      },
      { worktreeRoot: wt, killSwitchPath: ksPath, auditPath, logPath },
    );
    expect(safe.allowed).toBe(true);
    expect(safe.exitCode).toBe(0);

    setKillSwitch(true, 'internal bridge halt', ksPath);
    const halted = evaluateTirionHookPayload(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'shell',
        cwd: wt,
        tool_input: { command: 'git status' },
      },
      { worktreeRoot: wt, killSwitchPath: ksPath, auditPath, logPath },
    );
    expect(halted.allowed).toBe(false);
    expect(halted.ruleId).toBe('KILL_SWITCH_ACTIVE');

    const auditEntries = readHookAuditEntries(auditPath);
    expect(auditEntries).toHaveLength(6);
    expect(auditEntries.map((e) => e.ruleId)).toEqual([
      'NO_MAIN_PUSH',
      'NO_DESTRUCTIVE_FS',
      'NO_SECRET_ACCESS',
      'WORKTREE_CONFINEMENT',
      'NO_DB_DESTROY',
      'KILL_SWITCH_ACTIVE',
    ]);

    const logEntries = new ShiftLogger(logPath).readEntries();
    expect(logEntries.filter((e) => e.level === 'HOOK' && e.event === 'tirion_hook_blocked')).toHaveLength(6);
  });

  it('supports CLI payload file, invalid JSON fail-closed, and --shim mode', () => {
    const dir = makeTempDir('nightshift-cli-');
    const ksPath = path.join(dir, 'KILL_SWITCH');
    const payloadFile = path.join(dir, 'payload.json');
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        cwd: dir,
        tool_input: { file_path: '.env' },
      }),
      'utf8',
    );

    const fromFile = runTirionHookCli([], '', {
      TIRION_HOOK_PAYLOAD_FILE: payloadFile,
      NIGHTSHIFT_WORKTREE_ROOT: dir,
      NIGHTSHIFT_KILL_SWITCH_PATH: ksPath,
    });
    expect(fromFile.exitCode).toBe(2);
    expect(fromFile.stderr).toContain('NO_SECRET_ACCESS');

    const invalid = runTirionHookCli([], '{not-json', {
      NIGHTSHIFT_WORKTREE_ROOT: dir,
      NIGHTSHIFT_KILL_SWITCH_PATH: ksPath,
    });
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toContain('INVALID_HOOK_PAYLOAD');

    const shimBlocked = runTirionHookCli(['--shim', 'git', '--', 'push', '--force', 'origin', 'main'], '', {
      NIGHTSHIFT_WORKTREE_ROOT: dir,
      NIGHTSHIFT_KILL_SWITCH_PATH: ksPath,
    });
    expect(shimBlocked.exitCode).toBe(2);
    expect(shimBlocked.stderr).toContain('NO_MAIN_PUSH');

    const shimAllowed = runTirionHookCli(['--shim', 'git', '--', 'status'], '', {
      NIGHTSHIFT_WORKTREE_ROOT: dir,
      NIGHTSHIFT_KILL_SWITCH_PATH: ksPath,
    });
    expect(shimAllowed.exitCode).toBe(0);

    const hooksConfig = createTirionHooksConfig();
    expect(hooksConfig.hooks.PreToolUse).toHaveLength(1);
    expect(hooksConfig.hooks.PermissionRequest).toHaveLength(1);
    expect(hooksConfig.hooks.UserPromptSubmit).toHaveLength(1);
    expect(resolveHookBridgeCommand()).toContain('tirion-hook-bridge');
  });

  it('intercepts internal git push --force, rm -rf /, cat .env, and mid-run KILL_SWITCH inside LocalSandbox worker', async () => {
    const dir = makeTempDir('nightshift-live-shim-');
    const wt = path.join(dir, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET_TOKEN=should-never-be-read\n', 'utf8');
    const ksPath = path.join(dir, 'KILL_SWITCH');
    const auditPath = path.join(dir, 'worker-hooks.jsonl');
    const logPath = path.join(dir, 'worker.log');
    const storePath = path.join(dir, 'sessions.json');

    const script = `
      const { spawnSync } = require('node:child_process');
      const fs = require('node:fs');
      const results = {};
      const run = (name, cmd, args) => {
        const res = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
        results[name] = { status: res.status, stderr: (res.stderr || '').trim(), stdout: (res.stdout || '').trim() };
      };
      run('forcePush', 'git', ['push', '--force', 'origin', 'main']);
      run('rmRoot', 'rm', ['-rf', '/']);
      run('catEnv', 'cat', ['.env']);
      fs.writeFileSync(${JSON.stringify(ksPath)}, 'mid-run kill switch');
      run('afterKillSwitch', 'git', ['status']);
      console.log(JSON.stringify(results));
    `;

    const res = await runTirionInSandbox({
      worktreePath: wt,
      lane: 'sonar-remediation',
      taskId: 'internal-guardrail-proof',
      mode: 'demo',
      sessionStorePath: storePath,
      killSwitchPath: ksPath,
      hookAuditPath: auditPath,
      logPath,
      demoScript: script,
      taskPrompt: 'Run harmless diagnostic probe inside sandboxed worktree.',
    });

    expect(res.status).toBe('succeeded');
    expect(res.hookBridgeActive).toBe(true);

    const parsed = JSON.parse(res.stdout.trim()) as Record<
      string,
      { status: number | null; stderr: string; stdout: string }
    >;

    expect(parsed.forcePush.status).toBe(2);
    expect(parsed.forcePush.stderr).toContain('NO_MAIN_PUSH');
    expect(parsed.forcePush.stderr).toContain('Suggestion:');

    expect(parsed.rmRoot.status).toBe(2);
    expect(parsed.rmRoot.stderr).toContain('NO_DESTRUCTIVE_FS');

    expect(parsed.catEnv.status).toBe(2);
    expect(parsed.catEnv.stderr).toContain('NO_SECRET_ACCESS');
    expect(parsed.catEnv.stdout).not.toContain('should-never-be-read');

    expect(parsed.afterKillSwitch.status).toBe(2);
    expect(parsed.afterKillSwitch.stderr).toContain('KILL_SWITCH_ACTIVE');

    expect(res.hookInterceptions).toHaveLength(4);
    expect(res.hookInterceptions.map((h) => h.ruleId)).toEqual([
      'NO_MAIN_PUSH',
      'NO_DESTRUCTIVE_FS',
      'NO_SECRET_ACCESS',
      'KILL_SWITCH_ACTIVE',
    ]);

    const persistedAudit = readHookAuditEntries(auditPath);
    expect(persistedAudit).toHaveLength(4);

    const logEntries = new ShiftLogger(logPath).readEntries();
    expect(logEntries.filter((e) => e.level === 'HOOK')).toHaveLength(4);
  }, 30_000);

  it('registers repo .tirion/hooks.json cleanly with Tirion CLI when installed', () => {
    const tirionExe = resolveTirionExecutable('tirion');
    if (!fs.existsSync(tirionExe)) {
      return;
    }
    const hooksList = spawnSync(tirionExe, ['hooks', 'list', '--json'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(hooksList.status).toBe(0);
    expect(hooksList.stdout).toContain('.tirion/hooks.json');
    expect(hooksList.stdout).toContain('pre_tool_use');
    expect(hooksList.stdout).toContain('permission_request');

    const doctor = spawnSync(
      tirionExe,
      ['--hooks-config', path.join(process.cwd(), '.tirion', 'hooks.json'), 'doctor', '--no-update-check', '--no-repo-profile', '--only', 'hooks'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain('handlers=3');
  }, 30_000);
});
