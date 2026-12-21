import { describe, expect, it } from 'vitest';
import { loadConfig, validateConfig } from '../src/config.js';

describe('config', () => {
  it('loads and validates nightshift.config.json cleanly', () => {
    const cfg = loadConfig();
    expect(cfg.projectName).toBe('night-shift');
    expect(cfg.authority.allowAutoMerge).toBe(false);
    expect(cfg.authority.openDraftPrOnly).toBe(true);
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
      validateConfig({ ...cfg, authority: { ...cfg.authority, targetBranchPrefix: 'main/' } }),
    ).toThrow(/targetBranchPrefix/i);
  });
});
