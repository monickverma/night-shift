import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, loadDotEnv, resolveLiveModelProvider, validateConfig } from '../src/config.js';

const SAVED_ENV = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OMEGA_LIVE_MODEL: process.env.OMEGA_LIVE_MODEL,
  NIGHTSHIFT_DOTENV_TEST: process.env.NIGHTSHIFT_DOTENV_TEST,
};

afterEach(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('config', () => {
  it('loads and validates nightshift.config.json cleanly', () => {
    const cfg = loadConfig();
    expect(cfg.projectName).toBe('night-shift');
    expect(cfg.authority.allowAutoMerge).toBe(false);
    expect(cfg.authority.openDraftPrOnly).toBe(true);
    expect(cfg.authority.executionMode).toBe('parallel');
    expect(cfg.authority.maxConcurrentLanes).toBe(4);
    expect(cfg.authority.targetBranchPrefix).toBe('nightshift/');
    expect(cfg.dashboard.port).toBe(4310);
  });

  it('rejects unsafe auto-merge or invalid config objects', () => {
    expect(() => validateConfig(null)).toThrow(/expected an object/i);
    expect(() => validateConfig({})).toThrow(/missing projectName/i);
    const cfg = loadConfig();
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, allowAutoMerge: true } }),
    ).toThrow(/allowAutoMerge/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, openDraftPrOnly: false } }),
    ).toThrow(/openDraftPrOnly/i);
    expect(() =>
      validateConfig({
        ...cfg,
        authority: { ...cfg.authority, executionMode: 'chaos' as 'parallel' },
      }),
    ).toThrow(/executionMode/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, maxConcurrentLanes: 0 } }),
    ).toThrow(/maxConcurrentLanes/i);
    expect(() =>
      validateConfig({
        ...cfg,
        browserVerify: { enabled: true, timeoutMs: 0 },
      }),
    ).toThrow(/browserVerify\.timeoutMs/i);
    expect(() =>
      validateConfig({
        ...cfg,
        browserVerify: { enabled: true, viewport: { width: 0, height: 800 } },
      }),
    ).toThrow(/browserVerify\.viewport/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, targetBranchPrefix: 'main/' } }),
    ).toThrow(/targetBranchPrefix/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, maxBudgetUsd: 0 } }),
    ).toThrow(/maxBudgetUsd/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, maxBudgetUsd: Number.NaN } }),
    ).toThrow(/maxBudgetUsd/i);
    expect(() =>
      validateConfig({ ...cfg, authority: { ...cfg.authority, maxIterationsPerTask: 0 } }),
    ).toThrow(/maxIterationsPerTask/i);
    expect(() =>
      validateConfig({
        ...cfg,
        reporting: { ...cfg.reporting, delivery: { enabled: true, timeoutMs: -1 } },
      }),
    ).toThrow(/timeoutMs/i);
    expect(() =>
      validateConfig({
        ...cfg,
        reporting: {
          ...cfg.reporting,
          delivery: { enabled: true, email: { enabled: true, smtpPort: 70000 } },
        },
      }),
    ).toThrow(/smtpPort/i);
    expect(() =>
      validateConfig({
        ...cfg,
        reporting: {
          ...cfg.reporting,
          delivery: {
            enabled: true,
            email: { enabled: true, provider: 'carrier-pigeon' as 'auto' },
          },
        },
      }),
    ).toThrow(/provider/i);
  });

  it('loads .env files cleanly without overriding existing env vars', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-env-'));
    expect(loadDotEnv(path.join(dir, 'missing.env'))).toBe(0);

    const envFile = path.join(dir, '.env');
    fs.writeFileSync(
      envFile,
      '# comment line\n\ninvalidline\n  NIGHTSHIFT_DOTENV_TEST="hello-world"\n',
      'utf8',
    );
    delete process.env.NIGHTSHIFT_DOTENV_TEST;
    expect(loadDotEnv(envFile)).toBe(1);
    expect(process.env.NIGHTSHIFT_DOTENV_TEST).toBe('hello-world');
    expect(loadDotEnv(envFile)).toBe(0);
  });

  it('resolves live model providers for Gemini, OpenRouter, OpenAI, and demo fallback', () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENAI_API_KEY;

    expect(resolveLiveModelProvider('demo').modelId).toBe('echo');
    expect(resolveLiveModelProvider('live').modelId).toBe('echo');

    process.env.OPENAI_API_KEY = 'test-openai';
    expect(resolveLiveModelProvider('live').modelId).toBe('live-llm');
    expect(resolveLiveModelProvider('live').providers).toHaveLength(1);

    process.env.OPENROUTER_API_KEY = 'test-openrouter';
    expect(resolveLiveModelProvider('live').modelId).toBe('live-llm');

    process.env.GEMINI_API_KEY = 'test-gemini';
    expect(resolveLiveModelProvider('live').modelId).toBe('live-llm');
  });
});
