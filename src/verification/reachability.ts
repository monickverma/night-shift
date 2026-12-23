import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VexReceipt {
  readonly packageName: string;
  readonly advisory: string;
  readonly status: 'affected' | 'under_investigation' | 'not_affected';
  readonly evidence: string[];
  readonly justification: string;
  readonly digest: string;
}

interface LockPackageEntry {
  readonly version?: string;
  readonly resolved?: string;
  readonly integrity?: string;
}

interface PackageLockV2V3 {
  readonly lockfileVersion?: number;
  readonly packages?: Record<string, LockPackageEntry>;
}

const MAX_FILE_BYTES = 1_048_576; // 1 MB cap per file
const MAX_SOURCE_FILES = 2_000;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readCappedNoSymlink(filePath: string): { readonly content: string | null; readonly incomplete: boolean } {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return { content: null, incomplete: true };
    if (!stat.isFile()) return { content: null, incomplete: true };
    if (stat.size > MAX_FILE_BYTES) return { content: null, incomplete: true };
    return { content: fs.readFileSync(filePath, 'utf8'), incomplete: false };
  } catch {
    return { content: null, incomplete: true };
  }
}

function walkSourceFiles(
  dir: string,
  results: string[],
): { readonly incomplete: boolean } {
  let incomplete = false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { incomplete: true };
  }
  for (const entry of entries) {
    if (results.length >= MAX_SOURCE_FILES) {
      return { incomplete: true };
    }
    if (entry.isSymbolicLink()) {
      incomplete = true;
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const sub = walkSourceFiles(full, results);
      if (sub.incomplete) incomplete = true;
    } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return { incomplete };
}

function lineReferencesPackage(line: string, packageName: string): boolean {
  const esc = escapeRegex(packageName);
  return (
    new RegExp(`\\bimport\\s+['"]${esc}['"]`).test(line) ||
    new RegExp(`\\bimport\\b[^;]*?\\bfrom\\s*['"]${esc}['"]`).test(line) ||
    new RegExp(`\\bimport\\s*\\(\\s*['"]${esc}['"]\\s*\\)`).test(line) ||
    new RegExp(`\\bexport\\b[^;]*?\\bfrom\\s*['"]${esc}['"]`).test(line) ||
    new RegExp(`\\brequire\\s*\\(\\s*['"]${esc}['"]\\s*\\)`).test(line)
  );
}

function findSourceReferences(
  root: string,
  packageName: string,
): { readonly evidence: string[]; readonly incomplete: boolean } {
  const evidence: string[] = [];
  const srcDir = path.join(root, 'src');
  if (!fs.existsSync(srcDir)) {
    return { evidence, incomplete: false };
  }
  try {
    const stat = fs.lstatSync(srcDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { evidence, incomplete: true };
    }
  } catch {
    return { evidence, incomplete: true };
  }

  const files: string[] = [];
  const walkRes = walkSourceFiles(srcDir, files);
  let incomplete = walkRes.incomplete;

  for (const file of files) {
    const readRes = readCappedNoSymlink(file);
    if (readRes.incomplete || readRes.content === null) {
      incomplete = true;
      continue;
    }
    const lines = readRes.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lineReferencesPackage(lines[i], packageName)) {
        const rel = path.relative(root, file).replaceAll('\\', '/');
        evidence.push(`${rel}:${i + 1}`);
      }
    }
  }
  return { evidence, incomplete };
}

function loadPackageLock(
  root: string,
): { readonly lock: PackageLockV2V3 | null; readonly error?: string } {
  const lockPath = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    return { lock: null, error: 'lock: package-lock.json missing' };
  }
  const readRes = readCappedNoSymlink(lockPath);
  if (readRes.incomplete || readRes.content === null) {
    return { lock: null, error: 'lock: package-lock.json unreadable, symlinked, or exceeds size cap' };
  }
  try {
    const parsed = JSON.parse(readRes.content) as unknown;
    if (!isPlainObject(parsed)) {
      return { lock: null, error: 'lock: package-lock.json root is not an object' };
    }
    return { lock: parsed as PackageLockV2V3 };
  } catch {
    return { lock: null, error: 'lock: package-lock.json is malformed JSON' };
  }
}

function findLockMatches(
  packages: Record<string, LockPackageEntry>,
  packageName: string,
): Array<{ readonly key: string; readonly entry: LockPackageEntry }> {
  const matches: Array<{ readonly key: string; readonly entry: LockPackageEntry }> = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || !isPlainObject(entry)) continue;
    const marker = 'node_modules/';
    const lastIdx = key.lastIndexOf(marker);
    if (lastIdx === -1) continue;
    const pkgAtLeaf = key.slice(lastIdx + marker.length);
    if (pkgAtLeaf === packageName) {
      matches.push({ key, entry });
    }
  }
  return matches.sort((a, b) => a.key.localeCompare(b.key));
}

function checkManifest(
  root: string,
  packageName: string,
): { readonly evidence: string[]; readonly incomplete: boolean } {
  const manifestPath = path.join(root, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    return { evidence: [], incomplete: true };
  }
  const readRes = readCappedNoSymlink(manifestPath);
  if (readRes.incomplete || readRes.content === null) {
    return { evidence: [], incomplete: true };
  }
  try {
    const manifest = JSON.parse(readRes.content) as unknown;
    if (!isPlainObject(manifest)) {
      return { evidence: [], incomplete: true };
    }
    const evidence: string[] = [];
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
      const deps = manifest[section];
      if (isPlainObject(deps) && packageName in deps) {
        evidence.push(`manifest: ${section}[${packageName}]: ${String(deps[packageName])}`);
      }
    }
    return { evidence, incomplete: false };
  } catch {
    return { evidence: [], incomplete: true };
  }
}

function computeDigest(
  packageName: string,
  lockfileVersion: number | undefined,
  lockMatches: ReadonlyArray<{ readonly key: string; readonly entry: LockPackageEntry }>,
): string {
  const hash = createHash('sha256');
  hash.update(`${packageName}|v${String(lockfileVersion ?? 'unknown')}`);
  for (const { key, entry } of lockMatches) {
    hash.update(`|${key}@${entry.version ?? 'unknown'}`);
    if (entry.integrity) hash.update(`|${entry.integrity}`);
  }
  return hash.digest('hex');
}

export function assessDependency(root: string, packageName: string, advisory: string): VexReceipt {
  const evidence: string[] = [];
  const warnings: string[] = [];

  const lockLoaded = loadPackageLock(root);
  if (!lockLoaded.lock) {
    const reason = lockLoaded.error ?? 'lock: package-lock.json missing or unparseable';
    return {
      packageName,
      advisory,
      status: 'under_investigation',
      evidence: [reason],
      justification:
        'Cannot prove component absence without a complete, readable package-lock.json (v2/v3).',
      digest: createHash('sha256').update(`${packageName}|no-lock`).digest('hex'),
    };
  }

  const lock = lockLoaded.lock;
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
    warnings.push(`lock: unsupported lockfileVersion ${String(lock.lockfileVersion)}; expected v2 or v3`);
  }
  if (!isPlainObject(lock.packages)) {
    warnings.push('lock: missing or invalid packages map in package-lock.json');
  }

  const lockMatches = isPlainObject(lock.packages)
    ? findLockMatches(lock.packages, packageName)
    : [];

  if (lockMatches.length > 0) {
    for (const { key, entry } of lockMatches) {
      const parts = [`lock: ${key}@${entry.version ?? 'unknown'}`];
      if (entry.integrity) parts.push(entry.integrity.slice(0, 40));
      evidence.push(parts.join(' '));
    }
  } else {
    evidence.push(`lock: no entry for "${packageName}" found in package-lock.json packages`);
  }

  const manifestRes = checkManifest(root, packageName);
  evidence.push(...manifestRes.evidence);
  if (manifestRes.incomplete) {
    warnings.push('manifest: package.json missing, malformed, or unreadable');
  }

  const sourceRes = findSourceReferences(root, packageName);
  evidence.push(...sourceRes.evidence);
  if (sourceRes.incomplete) {
    warnings.push('source: incomplete source scan (symlink, unreadable, oversize, or file cap reached)');
  }

  const inLock = lockMatches.length > 0;
  const inManifest = manifestRes.evidence.length > 0;
  const inSource = sourceRes.evidence.length > 0;
  const hasEvidence = inLock || inManifest || inSource;
  const digest = computeDigest(packageName, lock.lockfileVersion, lockMatches);

  if (inLock && (inSource || inManifest)) {
    const refs = [inSource ? 'source code' : '', inManifest ? 'manifest' : ''].filter(Boolean).join(' and ');
    return {
      packageName,
      advisory,
      status: 'affected',
      evidence,
      justification: `Package ${packageName} is present in package-lock.json and referenced in ${refs}.`,
      digest,
    };
  }

  if (!hasEvidence && warnings.length === 0) {
    return {
      packageName,
      advisory,
      status: 'not_affected',
      evidence,
      justification:
        `Package ${packageName} is absent from the complete package-lock.json (v${lock.lockfileVersion}), manifest, and scanned source files.`,
      digest,
    };
  }

  const reasons: string[] = [];
  if (inLock && !inSource && !inManifest) {
    reasons.push('present in lock file but not directly referenced in source or manifest (possible transitive or dynamic usage)');
  }
  if ((inSource || inManifest) && !inLock) {
    reasons.push('referenced in project but absent from lock file');
  }
  reasons.push(...warnings);
  if (reasons.length === 0) {
    reasons.push('incomplete evidence — cannot rule out reachability');
  }

  return {
    packageName,
    advisory,
    status: 'under_investigation',
    evidence,
    justification: reasons.join('; '),
    digest,
  };
}
