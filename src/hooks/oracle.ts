import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface OracleSnapshot {
  readonly digest: string;
  readonly capturedAt: string;
  readonly testCount: number;
  readonly entries: readonly string[];
  readonly entryDigests: Readonly<Record<string, string>>;
  readonly configEntries: readonly string[];
}

export interface OracleReceipt {
  readonly ok: boolean;
  readonly digest: string;
  readonly testCount: number;
  readonly violations: readonly string[];
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.nightshift',
  '.omega',
  'dist',
  'coverage',
]);

interface ProtectedTarget {
  readonly dir?: string;
  readonly file?: string;
  readonly recursive?: boolean;
}

const PROTECTED_TARGETS: readonly ProtectedTarget[] = [
  { dir: 'tests', recursive: true },
  { dir: path.posix.join('src', 'hooks'), recursive: true },
  { dir: path.posix.join('src', 'verification'), recursive: true },
  { dir: 'verification', recursive: true },
  { file: 'sonar-project.properties' },
  { dir: '.tirion', recursive: true },
  { dir: path.posix.join('.github', 'workflows'), recursive: true },
  { file: 'vitest.config.ts' },
  { file: 'tsconfig.json' },
  { dir: path.posix.join('src', 'sandbox'), recursive: true },
  { file: path.posix.join('src', 'workflows', 'review-loop.ts') },
];

const CONFIG_DIRS = new Set(
  PROTECTED_TARGETS.filter((t) => t.dir && t.dir !== 'tests').map((t) => t.dir!),
);
const CONFIG_FILES = new Set(
  PROTECTED_TARGETS.filter((t) => t.file).map((t) => t.file!),
);

function toPosix(relPath: string): string {
  return relPath.replaceAll('\\', '/');
}

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function hasSkipSegment(relativePosix: string): boolean {
  return relativePosix.split('/').some((segment) => SKIP_DIRS.has(segment));
}

function collectDir(
  dirPath: string,
  root: string,
  recursive: boolean,
  result: string[],
): void {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of dirents) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    const relPosix = toPosix(path.relative(root, full));
    if (hasSkipSegment(relPosix)) continue;
    if (entry.isFile()) {
      result.push(relPosix);
    } else if (entry.isDirectory() && recursive) {
      collectDir(full, root, recursive, result);
    }
  }
}

function collectProtectedPaths(resolvedRoot: string): string[] {
  const result: string[] = [];

  for (const target of PROTECTED_TARGETS) {
    if (target.file) {
      const full = path.join(resolvedRoot, target.file);
      try {
        const stat = fs.lstatSync(full);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          result.push(target.file);
        }
      } catch {
        // Missing optional config file — not present in snapshot.
      }
    } else if (target.dir) {
      const dirPath = path.join(resolvedRoot, target.dir);
      try {
        const stat = fs.lstatSync(dirPath);
        if (!stat.isSymbolicLink() && stat.isDirectory()) {
          collectDir(dirPath, resolvedRoot, target.recursive ?? true, result);
        }
      } catch {
        // Missing directory — skip.
      }
    }
  }

  const pkgPath = path.join(resolvedRoot, 'package.json');
  try {
    const stat = fs.lstatSync(pkgPath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      result.push('package.json');
    }
  } catch {
    // Missing package.json — skip.
  }

  return [...new Set(result)].sort((a, b) => a.localeCompare(b));
}

function hashPackageJsonScripts(filePath: string): string {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      return 'INVALID_PACKAGE_JSON';
    }
    const rawScripts = pkg.scripts;
    if (rawScripts !== undefined && (!rawScripts || typeof rawScripts !== 'object' || Array.isArray(rawScripts))) {
      return 'INVALID_PACKAGE_SCRIPTS';
    }
    const scripts = (rawScripts as Record<string, unknown> | undefined) ?? {};
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(scripts).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = scripts[key];
    }
    return sha256(JSON.stringify(sorted));
  } catch {
    return 'INVALID_PACKAGE_JSON';
  }
}

function isConfigEntry(relativePath: string): boolean {
  const normalized = toPosix(relativePath);
  if (normalized === 'package.json') return true;
  for (const dir of CONFIG_DIRS) {
    if (normalized === dir || normalized.startsWith(`${dir}/`)) return true;
  }
  return CONFIG_FILES.has(normalized);
}

export function isTestFilePath(relativePath: string): boolean {
  const normalized = toPosix(relativePath);
  return (
    /(?:^|\/)tests?\/.*\.test\.(?:ts|js|tsx|jsx)$/i.test(normalized) ||
    /\.test\.(?:ts|js|tsx|jsx)$/i.test(normalized)
  );
}

export function captureOracle(root: string): OracleSnapshot {
  const resolvedRoot = path.resolve(root);
  const entries = collectProtectedPaths(resolvedRoot);
  const entryDigests: Record<string, string> = {};
  const configEntries: string[] = [];
  let testCount = 0;
  const digestParts: string[] = [];

  for (const rel of entries) {
    const full = path.join(resolvedRoot, rel);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const contentHash =
        rel === 'package.json'
          ? hashPackageJsonScripts(full)
          : sha256(fs.readFileSync(full));
      entryDigests[rel] = contentHash;
      digestParts.push(`${rel}:${contentHash}`);
      if (isConfigEntry(rel)) {
        configEntries.push(rel);
      }
      if (isTestFilePath(rel)) {
        testCount += 1;
      }
    } catch {
      entryDigests[rel] = 'UNREADABLE_ENTRY';
      digestParts.push(`${rel}:UNREADABLE_ENTRY`);
    }
  }

  return {
    digest: sha256(digestParts.join('\n')),
    capturedAt: new Date().toISOString(),
    testCount,
    entries,
    entryDigests,
    configEntries,
  };
}

export function verifyOracle(
  root: string,
  baseline: OracleSnapshot,
): OracleReceipt {
  const current = captureOracle(root);
  const violations: string[] = [];
  const baselinePaths = new Set(baseline.entries);
  const currentPaths = new Set(current.entries);

  for (const rel of baseline.entries) {
    if (!currentPaths.has(rel)) {
      violations.push(`MISSING: ${rel}`);
    } else if (current.entryDigests[rel] !== baseline.entryDigests[rel]) {
      violations.push(`MODIFIED: ${rel}`);
    }
  }

  for (const rel of current.entries) {
    if (baselinePaths.has(rel)) continue;
    // Allow new separate test files under tests/, reject new protected config/hook/verification files.
    if (isConfigEntry(rel)) {
      violations.push(`ADDITIONAL: ${rel}`);
    } else if (!isTestFilePath(rel)) {
      violations.push(`ADDITIONAL: ${rel}`);
    }
  }

  return {
    ok: violations.length === 0,
    digest: current.digest,
    testCount: current.testCount,
    violations,
  };
}

function resolveRelativeUnderRoot(targetPath: string, worktreeRoot: string): string | null {
  const resolvedRoot = path.resolve(worktreeRoot);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return toPosix(rel);
}

export function isProtectedPath(targetPath: string, worktreeRoot: string): boolean {
  const normalized = resolveRelativeUnderRoot(targetPath, worktreeRoot);
  if (!normalized) return false;
  if (normalized === 'package.json') return true;

  for (const target of PROTECTED_TARGETS) {
    if (target.file && normalized === target.file) return true;
    if (target.dir && (normalized === target.dir || normalized.startsWith(`${target.dir}/`))) {
      return true;
    }
  }
  return false;
}

function isNewSeparateTestTarget(
  targetPath: string,
  worktreeRoot: string,
  baselinePaths?: readonly string[],
): boolean {
  const normalized = resolveRelativeUnderRoot(targetPath, worktreeRoot);
  if (!normalized || !normalized.startsWith('tests/') || !isTestFilePath(normalized)) {
    return false;
  }
  if (baselinePaths) {
    const normalizedSet = new Set(baselinePaths.map(toPosix));
    return !normalizedSet.has(normalized);
  }
  // If no explicit baseline list was passed, only allow creating a file that does not yet exist.
  const absTarget = path.resolve(worktreeRoot, normalized);
  return !fs.existsSync(absTarget);
}

const WRITE_TOOL_PREFIX_RE = /^(?:write(?:_file)?|edit(?:_file)?|apply_patch|delete(?:_file)?|create_file|patch|replace)\b/i;

function extractShellWriteTargets(shellAction: string): string[] {
  const targets: string[] = [];
  const redirectRe = />>?\s*("[^"]+"|'[^']+'|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = redirectRe.exec(shellAction)) !== null) {
    const t = m[1].replace(/^["']|["']$/g, '');
    if (t && !t.startsWith('&')) targets.push(t);
  }
  const psRe = /\b(?:Out-File|Set-Content|Add-Content|Remove-Item|Move-Item|Copy-Item)\s+(?:-(?:Path|LiteralPath|Destination)\s+)?("[^"]+"|'[^']+'|\S+)/gi;
  while ((m = psRe.exec(shellAction)) !== null) {
    const t = m[1].replace(/^["']|["']$/g, '');
    if (t && !t.startsWith('-')) targets.push(t);
  }
  const teeRe = /\btee\s+(?:-a\s+)?("[^"]+"|'[^']+'|\S+)/gi;
  while ((m = teeRe.exec(shellAction)) !== null) {
    const t = m[1].replace(/^["']|["']$/g, '');
    if (t && !t.startsWith('-')) targets.push(t);
  }
  return targets;
}

const DESTRUCTIVE_OR_WRITE_CMD_RE = /^(?:rm|del|rd|rmdir|remove-item|ri|mv|move|cp|copy|truncate|sed\s+-i|perl\s+-i)\b/i;

export function oracleGuardCheck(
  action: string,
  targetPath: string,
  worktreeRoot: string,
  baselinePaths?: readonly string[],
): { readonly protected: boolean; readonly path: string } {
  const trimmed = action.trimStart();
  const isWriteTool = WRITE_TOOL_PREFIX_RE.test(trimmed);

  const checkTarget = (candidate: string): boolean => {
    if (!candidate) return false;
    if (!isProtectedPath(candidate, worktreeRoot)) return false;
    if (isNewSeparateTestTarget(candidate, worktreeRoot, baselinePaths)) return false;
    return true;
  };

  if (isWriteTool && checkTarget(targetPath)) {
    return { protected: true, path: targetPath };
  }

  for (const shellTarget of extractShellWriteTargets(action)) {
    if (checkTarget(shellTarget)) {
      return { protected: true, path: shellTarget };
    }
  }

  if (targetPath && checkTarget(targetPath)) {
    const lower = trimmed.toLowerCase();
    if (
      lower.includes('>') ||
      DESTRUCTIVE_OR_WRITE_CMD_RE.test(trimmed) ||
      lower.startsWith('node -e')
    ) {
      return { protected: true, path: targetPath };
    }
  }

  return { protected: false, path: '' };
}
