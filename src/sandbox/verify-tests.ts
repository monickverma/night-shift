import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildSanitizedEnv } from './tirion-worker.js';

export function runLiveVitestStressCheck(
  repoRoot: string,
  runs: number,
  runOne?: (entry: string, cwd: string) => void,
): {
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly lastError?: string;
} {
  const relativeEntry = path.join('node_modules', 'vitest', 'vitest.mjs');
  const localEntry = path.join(repoRoot, relativeEntry);
  const vitestEntry = fs.existsSync(localEntry) ? localEntry : path.resolve(relativeEntry);
  const invoke =
    runOne ??
    ((entry: string, cwd: string) => {
      execFileSync(process.execPath, [entry, 'run', '--reporter=dot'], {
        cwd,
        env: { ...buildSanitizedEnv(['SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'PATH']).env, CI: 'true' },
        timeout: 300_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    });

  let passedRuns = 0;
  let lastError: string | undefined;
  for (let i = 0; i < runs; i += 1) {
    try {
      invoke(vitestEntry, repoRoot);
      passedRuns += 1;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { totalRuns: runs, passedRuns, lastError };
}
