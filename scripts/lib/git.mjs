import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { MAX_DIRTY_HASH_FILES_LIMIT } from '../summary-core.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../compact-watch.cjs');
const { toPosixPath, normalizeComparePath } = compactWatch;

const GIT_TIMEOUT_MS = 15000;
const MAX_GIT_BUFFER = 16 * 1024 * 1024;
const MAX_DIRTY_HASH_BYTES = 256 * 1024;

const sha256File = (absPath) => createHash('sha256').update(readFileSync(absPath)).digest('hex');

export function runGit(cwd, args, options = {}) {
  try {
    const stdout = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? MAX_GIT_BUFFER,
      input: options.input,
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message || ''),
    };
  }
}

export function extractPorcelainPath(line) {
  const raw = String(line || '').slice(3).trim();
  const arrow = raw.indexOf(' -> ');
  const p = (arrow !== -1 ? raw.slice(arrow + 4) : raw).trim();
  return p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : p;
}

export function collectGitSnapshot(cwd, options = {}) {
  const topRes = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok) {
    return {
      isGitRepo: false,
      cwd: toPosixPath(resolve(cwd)),
      repoRoot: null,
      gitCommonDir: null,
      isWorktree: false,
      worktreeCount: 0,
      branch: null,
      headSha: null,
      headShort: null,
      headCommitTsMs: null,
      upstream: null,
      branchCommits: [],
      branchCommitBase: null,
      statusPorcelain: [],
      dirtyFileHashes: {},
      maxDirtyMtimeMs: null,
      diffStat: '',
      gitErrors: [],
    };
  }

  const gitErrors = [];
  const repoRoot = resolve(topRes.stdout.trim());
  const gitDirRes = runGit(repoRoot, ['rev-parse', '--git-dir']);
  const commonDirRes = runGit(repoRoot, ['rev-parse', '--git-common-dir']);
  const gitDirAbs = gitDirRes.ok ? resolve(repoRoot, gitDirRes.stdout.trim()) : join(repoRoot, '.git');
  const commonDirAbs = commonDirRes.ok ? resolve(repoRoot, commonDirRes.stdout.trim()) : gitDirAbs;
  const isWorktree = normalizeComparePath(gitDirAbs) !== normalizeComparePath(commonDirAbs);
  const wtRes = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  const worktreeCount = wtRes.ok ? wtRes.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length : 1;

  const branchRes = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headRes = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const headShortRes = runGit(repoRoot, ['rev-parse', '--short', 'HEAD']);
  const headSha = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;

  let headCommitTsMs = null;
  let upstream = null;
  let branchCommits = [];
  let branchCommitBase = null;
  if (headSha) {
    const ct = runGit(repoRoot, ['log', '-1', '--format=%ct']);
    const sec = ct.ok ? Number(ct.stdout.trim()) : NaN;
    if (Number.isFinite(sec) && sec > 0) headCommitTsMs = sec * 1000;

    const up = runGit(repoRoot, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
    if (up.ok) {
      const [behind, ahead] = up.stdout.trim().split(/\s+/).map(Number);
      if (Number.isFinite(behind) && Number.isFinite(ahead)) upstream = { behind, ahead };
    }
    const base = options.baseHeadSha;
    if (base && base !== headSha && runGit(repoRoot, ['merge-base', '--is-ancestor', base, 'HEAD']).ok) {
      const r = runGit(repoRoot, ['log', '-n', '20', '--oneline', `${base}..HEAD`]);
      if (r.ok) {
        branchCommits = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        branchCommitBase = base;
      }
    }
    if (!branchCommits.length) {
      const r = runGit(repoRoot, ['log', '-n', '8', '--oneline']);
      if (r.ok) branchCommits = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
  }

  const statusRes = runGit(repoRoot, ['status', '--porcelain=v1', '-uall']);
  if (!statusRes.ok) gitErrors.push(`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.status}`}`);
  const statusPorcelain = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean).sort() : [];
  const diffStatRes = runGit(repoRoot, ['diff', '--stat', headSha ? 'HEAD' : '--cached']);

  const dirtyFileHashes = {};
  let maxDirtyMtimeMs = null;
  for (let i = 0; i < Math.min(statusPorcelain.length, MAX_DIRTY_HASH_FILES_LIMIT); i += 1) {
    const rel = extractPorcelainPath(statusPorcelain[i]);
    try {
      const st = statSync(join(repoRoot, rel));
      if (st.isFile()) {
        if (maxDirtyMtimeMs === null || st.mtimeMs > maxDirtyMtimeMs) maxDirtyMtimeMs = st.mtimeMs;
        dirtyFileHashes[rel] = st.size <= MAX_DIRTY_HASH_BYTES ? `sha256:${sha256File(join(repoRoot, rel))}` : `large:${st.size}:${Math.floor(st.mtimeMs)}`;
      } else {
        dirtyFileHashes[rel] = 'dir';
      }
    } catch {
      dirtyFileHashes[rel] = 'deleted';
    }
  }

  return {
    isGitRepo: true,
    cwd: toPosixPath(resolve(cwd)),
    repoRoot: toPosixPath(repoRoot),
    gitCommonDir: toPosixPath(commonDirAbs),
    isWorktree,
    worktreeCount,
    branch: branchRes.ok ? branchRes.stdout.trim() : null,
    headSha,
    headShort: headSha && headShortRes.ok ? headShortRes.stdout.trim() : null,
    headCommitTsMs,
    upstream,
    branchCommits,
    branchCommitBase,
    statusPorcelain,
    dirtyFileHashes,
    maxDirtyMtimeMs,
    diffStat: diffStatRes.ok ? diffStatRes.stdout.trim() : '',
    gitErrors,
  };
}

export function filterGitIgnoredPaths(repoRoot, relPaths) {
  if (!repoRoot || !relPaths.length) return new Set();
  const res = runGit(repoRoot, ['check-ignore', '--stdin'], { input: `${[...new Set(relPaths)].join('\n')}\n` });
  return new Set((res.stdout || '').split(/\r?\n/).map((l) => toPosixPath(l.trim())).filter(Boolean));
}

export function verifyGitCommitRefs(repoRoot, rawShas, headRef = 'HEAD') {
  const results = new Map();
  if (!repoRoot) return results;
  const unique = [...new Set((Array.isArray(rawShas) ? rawShas : []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
  if (!unique.length) return results;

  const batch = runGit(repoRoot, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], { input: `${unique.join('\n')}\n` });
  const lines = batch.ok ? batch.stdout.split(/\r?\n/) : [];
  const ancestorCache = new Map();

  for (let i = 0; i < unique.length; i += 1) {
    const raw = unique[i];
    const line = String(lines[i] || '').trim();
    if (!line.startsWith('commit ')) {
      results.set(raw, { exists: false, fullSha: null, isAncestor: false });
      continue;
    }
    const fullSha = line.slice(7).trim();
    let isAncestor;
    if (ancestorCache.has(fullSha)) {
      isAncestor = ancestorCache.get(fullSha);
    } else {
      isAncestor = runGit(repoRoot, ['merge-base', '--is-ancestor', fullSha, headRef]).ok;
      ancestorCache.set(fullSha, isAncestor);
    }
    results.set(raw, { exists: true, fullSha, isAncestor });
  }
  return results;
}

export function parseGitLogEntries(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const parts = raw.split('\x1f');
    if (parts.length < 4) continue;
    out.push({ sha: parts[0], shortSha: parts[1], committedAt: parts[2], subject: parts.slice(3).join('\x1f') });
  }
  return out;
}
