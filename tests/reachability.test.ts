import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assessDependency } from '../src/verification/reachability.js';

const tempDirs: string[] = [];

function makePkgDir(opts: {
  lock?: unknown;
  manifest?: unknown;
  files?: Record<string, string>;
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-vex-'));
  tempDirs.push(dir);
  if (opts.lock !== undefined) {
    const content = typeof opts.lock === 'string' ? opts.lock : JSON.stringify(opts.lock, null, 2);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), content, 'utf8');
  }
  if (opts.manifest !== undefined) {
    const content = typeof opts.manifest === 'string' ? opts.manifest : JSON.stringify(opts.manifest, null, 2);
    fs.writeFileSync(path.join(dir, 'package.json'), content, 'utf8');
  }
  for (const [rel, body] of Object.entries(opts.files ?? {})) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('reachability-first VEX dependency assessment', () => {
  it('marks direct dependency with lock + manifest + import as affected', () => {
    const root = makePkgDir({
      lock: {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app' },
          'node_modules/lodash': { version: '4.17.20', integrity: 'sha512-abc' },
        },
      },
      manifest: { dependencies: { lodash: '4.17.20' } },
      files: { 'src/index.ts': "import 'lodash';\nexport const ok = true;\n" },
    });
    const receipt = assessDependency(root, 'lodash', 'CVE-2021-23337');
    expect(receipt.status).toBe('affected');
    expect(receipt.evidence.some((e) => e.includes('src/index.ts:1'))).toBe(true);
    expect(receipt.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('matches nested scoped transitive dependencies without substring false positives', () => {
    const root = makePkgDir({
      lock: {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app' },
          'node_modules/parent/node_modules/@scope/util': { version: '1.2.3' },
          'node_modules/lodash-es': { version: '4.17.21' },
        },
      },
      manifest: { dependencies: {} },
      files: { 'src/a.ts': "export { helper } from '@scope/util';\n" },
    });
    expect(assessDependency(root, '@scope/util', 'GHSA-1').status).toBe('affected');
    expect(assessDependency(root, 'lodash', 'GHSA-2').status).toBe('not_affected');
  });

  it('returns under_investigation when present in lock but unreferenced in source/manifest', () => {
    const root = makePkgDir({
      lock: {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app' },
          'node_modules/transitive-pkg': { version: '2.0.0' },
        },
      },
      manifest: { dependencies: {} },
      files: { 'src/index.ts': 'export const x = 1;\n' },
    });
    expect(assessDependency(root, 'transitive-pkg', 'CVE-9').status).toBe('under_investigation');
  });

  it('never infers not_affected from incomplete lock, missing packages map, malformed manifest, or oversized source', () => {
    const missingLock = makePkgDir({ manifest: { dependencies: {} } });
    expect(assessDependency(missingLock, 'foo', 'CVE-1').status).toBe('under_investigation');

    const badLock = makePkgDir({ lock: '{not-json', manifest: { dependencies: {} } });
    expect(assessDependency(badLock, 'foo', 'CVE-2').status).toBe('under_investigation');

    const noPackages = makePkgDir({ lock: { lockfileVersion: 3 }, manifest: { dependencies: {} } });
    expect(assessDependency(noPackages, 'foo', 'CVE-3').status).toBe('under_investigation');

    const badManifest = makePkgDir({
      lock: { lockfileVersion: 3, packages: { '': {} } },
      manifest: '{broken',
    });
    expect(assessDependency(badManifest, 'foo', 'CVE-4').status).toBe('under_investigation');

    const hugeFile = makePkgDir({
      lock: { lockfileVersion: 3, packages: { '': {} } },
      manifest: { dependencies: {} },
      files: { 'src/big.ts': 'x'.repeat(1_100_000) },
    });
    expect(assessDependency(hugeFile, 'foo', 'CVE-5').status).toBe('under_investigation');
  });

  it('returns not_affected only when absent from complete lock, manifest, and source', () => {
    const root = makePkgDir({
      lock: {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app' },
          'node_modules/safe-pkg': { version: '1.0.0' },
        },
      },
      manifest: { dependencies: { 'safe-pkg': '1.0.0' } },
      files: { 'src/index.ts': "import { ok } from 'safe-pkg';\n" },
    });
    const r = assessDependency(root, 'absent-pkg', 'CVE-NONE');
    expect(r.status).toBe('not_affected');
    expect(r.digest).toBe(assessDependency(root, 'absent-pkg', 'CVE-NONE').digest);
  });
});
