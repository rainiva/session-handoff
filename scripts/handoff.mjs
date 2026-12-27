#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  MAX_DIRTY_HASH_FILES_LIMIT,
  MAX_SUMMARY_COMMITS,
  MAX_SUMMARY_FILES,
  MAX_SUMMARY_COMMANDS,
  MAX_HOP_SEC2_CHARS,
  MAX_SUMMARY_INTENT_BYTES,
  extractPorcelainBothPaths,
  parseNumstatOutput,
  extractLedgerCommitRefs,
  extractSection2Summary,
  buildUserIntentHighlights,
  aggregateCrossHopVerification,
  buildEvidenceBoundaries,
  renderSummaryMarkdown,
} from './summary-core.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('./compact-watch.cjs');

const { toPosixPath, normalizeComparePath, toFileUri } = compactWatch;

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CONTRACT_START = '<!-- HANDOFF_CONTRACT_START';
const CONTRACT_END = 'HANDOFF_CONTRACT_END -->';
const GIT_TIMEOUT_MS = 15000;
const MAX_GIT_BUFFER = 16 * 1024 * 1024;
const MAX_DIRTY_HASH_BYTES = 256 * 1024;
const MAX_USER_EXCERPT_CHARS = 480;
const MAX_SUBSTANTIVE_USER_TURNS = 14;
const MAX_USER_TIMELINE_BYTES = 8 * 1024;
const MAX_CMD_EVIDENCE_ITEMS = 12;
const MAX_CMD_EVIDENCE_BYTES = 4 * 1024;
const MAX_CMD_TAIL_CHARS = 160;
const MAX_LINEAGE_HOPS = 8;
const MAX_SUMMARY_HOPS = 64;

const BOOLEAN_FLAGS = new Set([
  'dry-run', 'allow-no-project', 'off', 'force', 'no-adopt', 'skip-preflight', 'allow-todo', 'allow-unignored', 'help',
  'no-baton', 'no-pin', 'archive-old', 'no-archive-old', 'archive-self', 'apply', 'all-projects',
]);
const GIT_COMMIT_CMD_RE = /\bgit(?:\.exe)?\b(?:\s+(?:-[Cc]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+commit\b/i;
const GIT_COMMIT_OUT_RE = /^\[[^\]]+?\s+(?:\(root-commit\)\s+)?([0-9a-f]{7,64})\]\s+\S/gm;
const HANDOFF_HOP_PREFIX_RE = /^([▶✓])#(\d+)\s+(.*)$/;
const LEGACY_HANDOFF_PREFIX_RE = /^(?:\[交接\]|\[已交接(?:#(\d+))?\])\s+(.*)$/;
const SLUG_LIKE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CLEANUP_SUMMARY_SEED_RE = /请接管上一窗口(?:的未完成工作)?[（(](?:源会话：)?conversation:\/\/([a-f0-9-]{8,})/i;
const MAX_CLEANUP_PAGES = 10;
const LOW_SIGNAL_ACK_RE =
  /^(?:批准|可以|好|好的|确认|继续|行|收到|通过|同意|明白|没问题|ok|okay|yes|y|lgtm|go|proceed|continue|\d{1,2}|[a-dA-D]|选\s*[a-dA-D1-4]|用\s*[1-4](?:[,，、\s]+[1-4])*|方案\s*[a-dA-D1-4]|就按这个(?:吧)?|按这个来(?:吧)?)$/i;
const READONLY_SINGLE_CMD_RE =
  /^(?:Get-ChildItem|Get-Content|Select-String|Get-Command|Get-Item|Test-Path|ls|dir|cat|head|tail|pwd|echo|Write-Output|rg|grep|findstr|where|which|git\s+(?:status|log|diff|show|branch|rev-parse|worktree\s+list|cat-file|check-ignore))\b/i;
const ACTIVE_VERIFY_TOKEN_RE =
  /\b(?:test|check|hvigor|pytest|unittest|npm|pnpm|yarn|cargo|cmake|ctest|gradle|mvn|go\s+test|vitest|jest|eslint|tsc|clang|msvc|run_device_gates|lock3_visual_gate|design-tokens)\b/i;

const sha256File = (absPath) => createHash('sha256').update(readFileSync(absPath)).digest('hex');

function safeRealpath(p) {
  const abs = resolve(String(p || ''));
  try {
    return realpathSync(abs);
  } catch {
    let cur = abs;
    const suffix = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      suffix.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...suffix);
      } catch {}
    }
  }
}

function resolveInvokedScriptPath() {
  if (process.argv[1]) {
    try {
      if (normalizeComparePath(safeRealpath(process.argv[1])) === normalizeComparePath(safeRealpath(SCRIPT_PATH))) {
        return resolve(process.argv[1]);
      }
    } catch {}
  }
  return SCRIPT_PATH;
}

function requireNonBooleanFlags(flags, names) {
  for (const name of names) {
    if (typeof flags[name] === 'boolean') {
      throw new Error(`Flag "--${name}" requires a string value (got bare boolean flag).`);
    }
  }
}

function runGit(cwd, args, options = {}) {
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

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      const k = token.slice(2, eq);
      const v = token.slice(eq + 1);
      flags[k] = BOOLEAN_FLAGS.has(k) ? !['', '0', 'false', 'no', 'off'].includes(v.trim().toLowerCase()) : v;
    } else {
      const k = token.slice(2);
      if (BOOLEAN_FLAGS.has(k)) flags[k] = true;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    }
  }
  return { command: positional[0] || 'help', positional: positional.slice(1), flags };
}

function resolveContextPaths(flags = {}, env = process.env) {
  const cwd = resolve(String(flags.cwd || process.cwd()));
  const conversationId = String(flags['conversation-id'] || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  const projectId = String(flags['project-id'] || env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
  const appDataDir = String(flags['app-data-dir'] || env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity')).trim();

  let artifactDir = flags['artifact-dir'] ? resolve(String(flags['artifact-dir'])) : null;
  if (!artifactDir && conversationId && appDataDir) {
    const cand = join(appDataDir, 'brain', conversationId);
    if (existsSync(cand)) artifactDir = resolve(cand);
  }
  let transcriptPath = flags.transcript ? resolve(String(flags.transcript)) : null;
  if (!transcriptPath && artifactDir) {
    for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const p = join(artifactDir, '.system_generated', 'logs', name);
      if (existsSync(p)) {
        transcriptPath = p;
        break;
      }
    }
  }
  if (transcriptPath) {
    transcriptPath = compactWatch.resolveTranscriptPath(transcriptPath);
    if (!artifactDir) {
      const derived = compactWatch.deriveArtifactDirFromPayload({ transcriptPath });
      if (derived) artifactDir = resolve(derived);
    }
  }
  return { cwd, conversationId, projectId, appDataDir, artifactDir, transcriptPath };
}

function extractPorcelainPath(line) {
  const raw = String(line || '').slice(3).trim();
  const arrow = raw.indexOf(' -> ');
  const p = (arrow !== -1 ? raw.slice(arrow + 4) : raw).trim();
  return p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : p;
}

function collectGitSnapshot(cwd, options = {}) {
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

function unwrapToolArg(val) {
  if (typeof val !== 'string') return '';
  const t = val.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const u = JSON.parse(t);
      if (typeof u === 'string') return u;
    } catch {}
  }
  return val;
}

const parseIsoMs = (raw) => {
  if (typeof raw !== 'string') return null;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : null;
};

function cleanUserPromptExcerpt(raw, maxLen = MAX_USER_EXCERPT_CHARS) {
  let s = String(raw || '');
  const meta = s.indexOf('<ADDITIONAL_METADATA>');
  if (meta !== -1) s = s.slice(0, meta);
  s = s.replace(/<\/?USER_REQUEST>/g, '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

const isLowSignalUserTurn = (excerpt) => {
  const c = String(excerpt || '').trim().replace(/[。！!.?？]+$/, '');
  return !c || LOW_SIGNAL_ACK_RE.test(c) || compactWatch.isDirectHandoffCommand(c) || compactWatch.isMuteCommand(c);
};

function parseHandoffTitle(rawTitle, knownSlug = null, lineageRootTitle = null) {
  const clean = String(rawTitle || '').trim();
  if (!clean) return { kind: 'plain', hop: null, slug: null, baseTitle: '' };

  const hopM = clean.match(HANDOFF_HOP_PREFIX_RE);
  if (hopM) {
    const kind = hopM[1] === '▶' ? 'active' : 'handed_off';
    const hop = Number(hopM[2]);
    const rest = hopM[3].trim();
    if (hop === 0) return { kind, hop: 0, slug: null, baseTitle: rest };
    if (lineageRootTitle && rest === lineageRootTitle) {
      return { kind, hop, slug: null, baseTitle: lineageRootTitle };
    }
    if (lineageRootTitle && rest.endsWith(` · ${lineageRootTitle}`)) {
      const slug = rest.slice(0, rest.length - (` · ${lineageRootTitle}`).length).trim() || null;
      return { kind, hop, slug, baseTitle: lineageRootTitle };
    }
    const sep = rest.indexOf(' · ');
    if (sep !== -1) {
      const left = rest.slice(0, sep).trim();
      const right = rest.slice(sep + 3).trim();
      if (right && ((knownSlug && left === knownSlug) || SLUG_LIKE_RE.test(left))) {
        return { kind, hop, slug: left, baseTitle: right };
      }
    }
    return { kind, hop, slug: null, baseTitle: rest };
  }

  const legM = clean.match(LEGACY_HANDOFF_PREFIX_RE);
  if (legM) {
    const hop = legM[1] ? Number(legM[1]) : null;
    const rest = legM[2].trim();
    if (lineageRootTitle && rest.startsWith(`${lineageRootTitle} · `)) {
      const slug = rest.slice(lineageRootTitle.length + 3).trim() || null;
      return { kind: 'legacy', hop, slug, baseTitle: lineageRootTitle };
    }
    const sep = rest.lastIndexOf(' · ');
    if (sep !== -1) {
      const left = rest.slice(0, sep).trim();
      const right = rest.slice(sep + 3).trim();
      if (left && ((knownSlug && right === knownSlug) || SLUG_LIKE_RE.test(right))) {
        return { kind: 'legacy', hop, slug: right, baseTitle: left };
      }
    }
    return { kind: 'legacy', hop, slug: null, baseTitle: rest };
  }

  return { kind: 'plain', hop: null, slug: null, baseTitle: clean };
}

function formatActiveHandoffTitle({ nextHop, slug, baseTitle, explicitTitle }) {
  const exp = String(explicitTitle || '').trim();
  if (exp) {
    if (/^▶#\d+\s+\S/.test(exp)) return exp.replace(/^(▶#\d+\s+)(?:\[交接\]\s+)+/, '$1');
    const stripped = exp.replace(/^(?:(?:[▶✓]#\d+|\[交接\]|\[已交接(?:#\d+)?\])\s+)+/, '').trim();
    return `▶#${nextHop} ${stripped || 'Handoff continuation'}`;
  }
  const cleanBase = String(baseTitle || '').trim();
  const cleanSlug = String(slug || '').trim();
  if (cleanSlug && cleanBase) return `▶#${nextHop} ${cleanSlug} · ${cleanBase}`;
  if (cleanSlug) return `▶#${nextHop} ${cleanSlug}`;
  return `▶#${nextHop} ${cleanBase || 'Handoff continuation'}`;
}

function formatHandedOffSourceTitle(liveAnnTitle, { currentHop, knownSlug = null, lineageRootTitle = null }) {
  const clean = String(liveAnnTitle || '').trim();
  if (!clean) return null;
  const p = parseHandoffTitle(clean, knownSlug, lineageRootTitle);
  if (p.kind === 'handed_off') return clean;
  if (p.kind === 'active') return clean.replace(/^▶/, '✓');
  if (p.kind === 'legacy') {
    const h = p.hop ?? currentHop;
    return p.slug ? `✓#${h} ${p.slug} · ${p.baseTitle}` : `✓#${h} ${p.baseTitle}`;
  }
  return `✓#${currentHop} ${p.baseTitle}`;
}

function extractParentHandoffFromTurn0(rawContent) {
  const text = String(rawContent || '');
  if (!/首步硬门禁|首步接班|请接管上一窗口(?:的未完成工作|[（(])|handoff\.mjs"?\s+(?:verify|resume)\s+"/.test(text)) return null;
  const pathM = text.match(/handoff\.mjs"?\s+(?:verify|resume)\s+"([^"]+)"/) || text.match(/完整阅读交接文档：`([^`]+)`/);
  const convM = text.match(/conversation:\/\/([a-zA-Z0-9-]+)/);
  if (!pathM && !convM) return null;
  return { parentHandoffPath: pathM ? toPosixPath(pathM[1]) : null, parentConversationId: convM ? convM[1] : null };
}

function resolveHandoffLineage(firstTurnRaw) {
  const det = extractParentHandoffFromTurn0(firstTurnRaw);
  if (!det) return null;
  const lineage = {
    hop: 1,
    parentHandoffPath: det.parentHandoffPath,
    parentConversationId: det.parentConversationId,
    parentHeadSha: null,
    rootHeadSha: null,
    rootConversationId: det.parentConversationId,
    rootGoal: null,
    rootTitle: null,
    ancestors: det.parentHandoffPath ? [det.parentHandoffPath] : [],
  };
  if (det.parentHandoffPath && existsSync(det.parentHandoffPath)) {
    try {
      const parentMd = readFileSync(det.parentHandoffPath, 'utf8');
      const pc = parseHandoffContract(parentMd);
      lineage.parentHeadSha = pc.workspace?.headSha || null;
      if (pc.lineage && typeof pc.lineage === 'object') {
        lineage.hop = (Number(pc.lineage.hop) || 1) + 1;
        lineage.rootConversationId = pc.lineage.rootConversationId || pc.source?.conversationId || lineage.rootConversationId;
        lineage.rootHeadSha = pc.lineage.rootHeadSha || pc.workspace?.headSha || null;
        lineage.rootGoal = pc.lineage.rootGoal || null;
        lineage.rootTitle = pc.lineage.rootTitle || pc.source?.baseTitle || null;
        lineage.ancestors = [...(Array.isArray(pc.lineage.ancestors) ? pc.lineage.ancestors : []), det.parentHandoffPath].slice(-MAX_LINEAGE_HOPS);
      } else {
        lineage.rootConversationId = pc.source?.conversationId || lineage.rootConversationId;
        lineage.rootHeadSha = pc.workspace?.headSha || null;
        lineage.rootGoal = pc.source?.rootGoal || (parentMd.match(/^- `\[step 0\]` (.+)$/m)?.[1]?.trim() ?? null);
        lineage.rootTitle = pc.source?.baseTitle || (pc.source?.title ? parseHandoffTitle(pc.source.title, pc.source.slug || null).baseTitle : null) || null;
      }
    } catch {}
  }
  return lineage;
}

// Fast O(1) sniff of first USER_INPUT line so `runCollect` avoids parsing a multi-MB transcript twice.
function peekParentHeadShaFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    let start = 0;
    for (let checked = 0; checked < 20 && start < raw.length; checked += 1) {
      const end = raw.indexOf('\n', start);
      const line = raw.slice(start, end === -1 ? raw.length : end);
      start = end === -1 ? raw.length : end + 1;
      if (!line.includes('"USER_INPUT"')) continue;
      const entry = JSON.parse(line);
      if (entry?.type === 'USER_INPUT') return resolveHandoffLineage(entry.content)?.parentHeadSha || null;
    }
  } catch {}
  return null;
}

const PURE_GIT_STAGE_OR_COMMIT_RE = /^(?:git\s+(?:add|stage|commit|status|diff|log)\b[^;&|]*(?:\s*(?:&&|;)\s*)?)+$/i;

function stripQuotedLiterals(cmd) {
  return String(cmd || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function classifyPureGitStageOrCommit(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean || /(?:\$\(|`)/.test(clean)) return null;
  const stripped = stripQuotedLiterals(clean);
  if (ACTIVE_VERIFY_TOKEN_RE.test(stripped) || !PURE_GIT_STAGE_OR_COMMIT_RE.test(stripped)) return null;
  return /\bgit\s+commit\b/i.test(stripped) ? 'commit' : /\bgit\s+(?:add|stage)\b/i.test(stripped) ? 'stage' : null;
}

function isReadOnlyCommand(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean || /handoff\.mjs/i.test(clean)) return true;
  if (ACTIVE_VERIFY_TOKEN_RE.test(clean)) return false;
  if (/[;&|]/.test(clean) && !/^(?:Get-ChildItem|Get-Content|Select-String|rg|grep)\b/i.test(clean)) return false;
  return READONLY_SINGLE_CMD_RE.test(clean);
}

function extractLastMeaningfulLine(text) {
  const beforeLog = String(text || '').split(/\r?\nLog:\s+file:\/\//)[0];
  const lines = beforeLog
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^(?:Created At:|Completed At:|Duration:|Command output:|Command exited with code|<truncated|\.\.\.|No output from the command|The following is a <SYSTEM_MESSAGE>|<\/?SYSTEM_MESSAGE>|The tool's output was truncated|Here is a preview with the middle)/i.test(
          l,
        ),
    );
  const last = lines[lines.length - 1] || '';
  return last.length > MAX_CMD_TAIL_CHARS ? `${last.slice(0, MAX_CMD_TAIL_CHARS - 1)}…` : last;
}

function indexFullTranscriptCheckpoints(compactPath) {
  if (!compactPath) return { fullPath: null, checkpoints: [] };
  const fullPath = basename(compactPath) === 'transcript_full.jsonl' ? compactPath : join(dirname(compactPath), 'transcript_full.jsonl');
  if (!existsSync(fullPath)) return { fullPath: null, checkpoints: [] };
  try {
    const lines = readFileSync(fullPath, 'utf8').split('\n');
    const checkpoints = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || !line.includes('"CHECKPOINT"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type === 'CHECKPOINT' && !(typeof e.content === 'string' && e.content.startsWith('# Browser Session Checkpoint'))) {
          checkpoints.push({
            index: checkpoints.length + 1,
            step: e.step_index ?? null,
            fullLine: i + 1,
            sizeKB: Number((Buffer.byteLength(line, 'utf8') / 1024).toFixed(1)),
            at: e.created_at ?? null,
          });
        }
      } catch {}
    }
    return { fullPath: toPosixPath(fullPath), checkpoints };
  } catch {
    return { fullPath: toPosixPath(fullPath), checkpoints: [] };
  }
}

function filterGitIgnoredPaths(repoRoot, relPaths) {
  if (!repoRoot || !relPaths.length) return new Set();
  const res = runGit(repoRoot, ['check-ignore', '--stdin'], { input: `${[...new Set(relPaths)].join('\n')}\n` });
  return new Set((res.stdout || '').split(/\r?\n/).map((l) => toPosixPath(l.trim())).filter(Boolean));
}

export function extractTranscriptProvenance(transcriptPath, gitContext = null, options = {}) {
  const includeFullCheckpointIndex = options.includeFullCheckpointIndex !== false;
  const includeAllCommands = Boolean(options.includeAllCommands);
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return {
      available: false,
      transcriptPath: transcriptPath ? toPosixPath(transcriptPath) : null,
      fullTranscriptPath: null,
      sizeBytes: 0,
      model: null,
      compactions: 0,
      checkpointSteps: [],
      checkpointIndex: [],
      userRequests: [],
      totalUserRequests: 0,
      filteredAckCount: 0,
      rootGoal: null,
      lineage: null,
      commandEvidence: [],
      ...(includeAllCommands ? { allCommands: [] } : {}),
      transcriptCommitShas: [],
      trackedWriteCount: 0,
      recoveredFailures: [],
      recentErrors: [],
      isSubagent: false,
      health: { liveTokens: 0, liveTokensK: 0, approxCompactionLimitK: 512, totalSteps: 0, substantiveUserTurns: 0, friction: { hotEditedFiles: [], recentFailures: 0, thrashing: false } },
    };
  }

  const stat = statSync(transcriptPath);
  const entries = [];
  for (const l of readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      const obj = JSON.parse(l);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {}
  }

  // Map background task-<step> -> LAST terminal SYSTEM_MESSAGE body (supports bundled [Message] blocks; anchored to prevent stdout spoofing).
  const bgTaskTerminal = new Map();
  for (const e of entries) {
    if (e.type !== 'SYSTEM_MESSAGE' || typeof e.content !== 'string') continue;
    const segments = e.content.split(/(?=^\[Message\]\s+timestamp=)/m);
    for (const seg of segments) {
      const m =
        seg.match(/^\[Message\]\s+[^\r\n]*?\bcontent=Task id "[^"]*\/task-(\d+)"\s+(finished|was canceled)[^\r\n]*(?:\r?\n)?/i) ||
        seg.match(/^\s*Task id "[^"]*\/task-(\d+)"\s+(finished|was canceled)[^\r\n]*(?:\r?\n)?/i);
      if (!m) continue;
      const body = seg.slice(m[0].length).replace(/\r?\n?<\/SYSTEM_MESSAGE>\s*$/i, '');
      bgTaskTerminal.set(m[1], { kind: m[2].toLowerCase().includes('cancel') ? 'CANCELED' : 'FINISHED', content: body });
    }
  }

  let model = null;
  let compactions = 0;
  let firstUserRaw = null;
  let isSubagent = false;
  let liveTokens = 0;
  let maxStep = 0;
  const checkpointSteps = [];
  const allUserRequests = [];
  const allErrors = [];
  const rawCommands = [];
  const selfCommits = [];
  const transcriptCommitShaSet = new Set();
  const rawRepoWrites = [];
  const editCountsByPath = new Map();
  const repoRoot = gitContext?.isGitRepo && gitContext?.repoRoot ? gitContext.repoRoot : null;
  const gitIgnoreRoot = gitContext?.gitIgnoreRoot || repoRoot;
  const normRoot = repoRoot ? normalizeComparePath(repoRoot) : '';

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (typeof e.step_index === 'number' && e.step_index > maxStep) maxStep = e.step_index;
    if (i === 0 && e.type === 'SYSTEM_MESSAGE' && e.source === 'SYSTEM') isSubagent = true;

    if (e.type === 'PLANNER_RESPONSE') {
      if (typeof e.model === 'string' && e.model.trim()) model = e.model.trim();
      const tok = (Number(e.input_tokens) || 0) + (Number(e.cache_read_tokens) || 0);
      if (tok > 0) liveTokens = tok;
      if (e.status === 'DONE' && Array.isArray(e.tool_calls)) {
        for (let k = 0; k < e.tool_calls.length; k += 1) {
          const tc = e.tool_calls[k];
          const paired = entries[i + 1 + k]?.type === 'GENERIC' ? entries[i + 1 + k] : null;
          if (tc.name === 'edit_file' || tc.name === 'write_file') {
            const pRaw = unwrapToolArg(tc.args?.Path || '');
            if (pRaw) {
              let displayRel = toPosixPath(pRaw);
              if (repoRoot && normalizeComparePath(pRaw).startsWith(`${normRoot}/`)) {
                const rel = toPosixPath(relative(repoRoot, pRaw));
                if (rel && !rel.startsWith('..')) {
                  displayRel = rel;
                  rawRepoWrites.push({ step: e.step_index ?? i, rel });
                }
              }
              editCountsByPath.set(displayRel, (editCountsByPath.get(displayRel) || 0) + 1);
            }
          } else if (tc.name === 'run_command' && paired) {
            const cmd = unwrapToolArg(tc.args?.CommandLine || '').replace(/\s+/g, ' ').trim();
            const summary = unwrapToolArg(tc.args?.toolSummary || '').replace(/\s+/g, ' ').trim();
            if (!cmd || isReadOnlyCommand(cmd)) continue;
            const gContent = String(paired.content || '');
            let exitCode = typeof paired.exit_code === 'number' ? paired.exit_code : null;
            let status = exitCode === 0 ? 'PASS' : exitCode !== null ? 'FAIL' : 'UNKNOWN';
            let tail = extractLastMeaningfulLine(gContent);
            let rawOut = gContent;

            if (exitCode === null) {
              const bgM = gContent.match(/background task with task id:\s*[^\s]+\/task-(\d+)/i);
              if (bgM) {
                tail = '';
                rawOut = '';
                const term = bgTaskTerminal.get(bgM[1]);
                if (!term) status = 'RUNNING';
                else if (term.kind === 'CANCELED') status = 'CANCELED';
                else {
                  rawOut = term.content;
                  const cm = term.content.match(/Command exited with code\s+(-?\d+)/i);
                  if (cm) {
                    exitCode = Number(cm[1]);
                    status = exitCode === 0 ? 'PASS' : 'FAIL';
                  }
                  tail = extractLastMeaningfulLine(term.content);
                }
              } else {
                const cm = gContent.match(/Command exited with code\s+(-?\d+)/i);
                if (cm) {
                  exitCode = Number(cm[1]);
                  status = exitCode === 0 ? 'PASS' : 'FAIL';
                }
              }
            }
            const startStep = e.step_index ?? i;
            const startMs = parseIsoMs(e.created_at) ?? parseIsoMs(paired.created_at);
            if ((status === 'PASS' || status === 'FAIL') && rawOut && GIT_COMMIT_CMD_RE.test(stripQuotedLiterals(cmd))) {
              GIT_COMMIT_OUT_RE.lastIndex = 0;
              for (const cm of rawOut.matchAll(GIT_COMMIT_OUT_RE)) {
                transcriptCommitShaSet.add(cm[1].toLowerCase());
              }
            }
            const gitKind = classifyPureGitStageOrCommit(cmd);
            if (gitKind === 'commit') {
              if (status === 'PASS') {
                const endMs = parseIsoMs(paired.created_at) ?? startMs;
                if (endMs !== null) selfCommits.push({ step: startStep, ms: endMs });
              }
              continue;
            }
            if (gitKind === 'stage') continue;
            rawCommands.push({
              startStep,
              startMs,
              summary: summary || cmd.slice(0, 72),
              cmd: cmd.length > 140 ? `${cmd.slice(0, 139)}…` : cmd,
              cmdKey: cmd.toLowerCase(),
              dedupKey: (summary || cmd.slice(0, 96)).toLowerCase(),
              exitCode,
              status,
              tail,
            });
          }
        }
      }
    } else if (e.type === 'CHECKPOINT') {
      if (typeof e.content === 'string' && e.content.startsWith('# Browser Session Checkpoint')) continue;
      compactions += 1;
      checkpointSteps.push(e.step_index ?? null);
    } else if (e.type === 'USER_INPUT') {
      if (firstUserRaw === null) firstUserRaw = e.content;
      const excerpt = cleanUserPromptExcerpt(e.content);
      if (excerpt) allUserRequests.push({ step: e.step_index ?? null, at: e.created_at ?? null, excerpt, lowSignal: isLowSignalUserTurn(excerpt) });
    } else if (e.type === 'ERROR_MESSAGE') {
      let rawErr = e.error ?? e.message ?? e.content ?? '';
      if (rawErr && typeof rawErr === 'object') rawErr = rawErr.message || rawErr.error || JSON.stringify(rawErr);
      const base = String(rawErr || '').replace(/\s+/g, ' ').trim();
      const code = e.error_code != null ? ` (code=${e.error_code})` : '';
      const combined = `${base || (code ? 'ERROR' : '')}${code}`;
      if (combined) allErrors.push({ step: e.step_index ?? null, excerpt: combined.length > 200 ? `${combined.slice(0, 199)}…` : combined });
    }
  }

  const ignoredSet = filterGitIgnoredPaths(gitIgnoreRoot, rawRepoWrites.map((w) => w.rel));
  const trackedWrites = rawRepoWrites.filter((w) => !ignoredSet.has(w.rel));

  const firstFail = new Map();
  const recovered = new Map();
  const latestByKey = new Map();
  for (const c of rawCommands) {
    latestByKey.delete(c.dedupKey);
    latestByKey.set(c.dedupKey, c);
    if (c.status === 'FAIL') {
      if (!firstFail.has(c.dedupKey)) firstFail.set(c.dedupKey, c);
      recovered.delete(c.dedupKey);
    } else if (c.status === 'PASS' && firstFail.has(c.dedupKey) && c.startStep > firstFail.get(c.dedupKey).startStep) {
      recovered.delete(c.dedupKey);
      recovered.set(c.dedupKey, { failStep: firstFail.get(c.dedupKey).startStep, passStep: c.startStep, label: c.summary });
    }
  }

  const annotateCommandStale = (c) => {
    const staleReasons = [];
    // Use `>=` so a parallel `edit_file` in the exact same step conservatively marks the command STALE.
    const hasEditAfter = trackedWrites.some((w) => w.step >= c.startStep);
    if (hasEditAfter) staleReasons.push('edit_after_start');
    if (c.startMs !== null && gitContext?.maxDirtyMtimeMs && gitContext.maxDirtyMtimeMs > c.startMs + 2000) staleReasons.push('dirty_mtime_newer');
    if (c.startMs !== null && gitContext?.headCommitTsMs && gitContext.headCommitTsMs > c.startMs + 2000) {
      // Do NOT falsely flag `[STALE]` when HEAD is simply THIS session's own pure `git commit` right after passing tests (0 edits & 0 intermediate/same-step shell commands).
      const isCleanSelfCommit =
        !hasEditAfter &&
        selfCommits.some(
          (sc) =>
            sc.step > c.startStep &&
            Math.abs(gitContext.headCommitTsMs - sc.ms) <= 15000 &&
            !rawCommands.some((other) => other.startStep > c.startStep && other.startStep <= sc.step),
        );
      if (!isCleanSelfCommit) staleReasons.push('head_commit_newer');
    }
    return { step: c.startStep, startStep: c.startStep, summary: c.summary, cmd: c.cmd, cmdKey: c.cmdKey, status: c.status, exitCode: c.exitCode, tail: c.tail, stale: staleReasons.length > 0, staleReasons };
  };

  const recentCmds = [...latestByKey.values()].slice(-MAX_CMD_EVIDENCE_ITEMS).map(annotateCommandStale);
  const allCommands = includeAllCommands ? rawCommands.map(annotateCommandStale) : undefined;

  const commandEvidence = [];
  let cmdBytes = 0;
  for (let i = recentCmds.length - 1; i >= 0; i -= 1) {
    const approx = Buffer.byteLength(`${recentCmds[i].summary} ${recentCmds[i].cmd} ${recentCmds[i].tail}`, 'utf8') + 48;
    if (commandEvidence.length === 0 || cmdBytes + approx <= MAX_CMD_EVIDENCE_BYTES) {
      commandEvidence.unshift(recentCmds[i]);
      cmdBytes += approx;
    } else break;
  }

  const lineage = firstUserRaw ? resolveHandoffLineage(firstUserRaw) : null;
  const rootGoal = lineage ? lineage.rootGoal || null : allUserRequests[0]?.excerpt || null;
  const substantive = [];
  let filteredAckCount = 0;
  for (const t of allUserRequests.slice(1)) (t.lowSignal ? (filteredAckCount += 1) : substantive.push(t));

  const selected = [];
  if (lineage) {
    if (lineage.rootGoal) selected.push({ step: null, tag: 'root @ hop 0', excerpt: lineage.rootGoal });
  } else if (allUserRequests[0]) {
    selected.push(allUserRequests[0]);
  }

  let omitted = Math.max(0, substantive.length - MAX_SUBSTANTIVE_USER_TURNS);
  const tailWindow = substantive.slice(-MAX_SUBSTANTIVE_USER_TURNS);
  let usedBytes = selected.reduce((a, r) => a + Buffer.byteLength(r.excerpt, 'utf8') + 24, 0);
  const keptTail = [];
  for (let i = tailWindow.length - 1; i >= 0; i -= 1) {
    const b = Buffer.byteLength(tailWindow[i].excerpt, 'utf8') + 24;
    if (keptTail.length === 0 || usedBytes + b <= MAX_USER_TIMELINE_BYTES) {
      keptTail.unshift(tailWindow[i]);
      usedBytes += b;
    } else omitted += 1;
  }
  if (omitted > 0 || filteredAckCount > 0) {
    const notes = [omitted > 0 && `中间省略 ${omitted} 条较早实质诉求`, filteredAckCount > 0 && `已自动折叠 ${filteredAckCount} 条短确认/交接控制词`].filter(Boolean);
    selected.push({ step: null, tag: '...', excerpt: `...（${notes.join('，')}；完整原话见源 transcript.jsonl）...` });
  }
  selected.push(...keptTail);

  const hotEditedFiles = [...editCountsByPath.entries()]
    .filter(([rel, count]) => !ignoredSet.has(rel) && count >= 4 && !/(?:^|\/)plan-ledger\.md$|\/\.gemini\/antigravity\/brain\//i.test(rel))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([filePath, edits]) => ({ path: filePath, edits }));
  const recentFailures = rawCommands.slice(-10).filter((c) => c.status === 'FAIL').length;
  const thrashing = hotEditedFiles.some((f) => f.edits >= 5) || recentFailures >= 3;

  const fullIndex = includeFullCheckpointIndex ? indexFullTranscriptCheckpoints(transcriptPath) : { fullPath: null, checkpoints: [] };
  return {
    available: true,
    transcriptPath: toPosixPath(transcriptPath),
    fullTranscriptPath: fullIndex.fullPath,
    sizeBytes: stat.size,
    model,
    compactions,
    checkpointSteps,
    checkpointIndex: fullIndex.checkpoints,
    userRequests: selected,
    totalUserRequests: allUserRequests.length,
    filteredAckCount,
    rootGoal,
    lineage,
    commandEvidence,
    ...(includeAllCommands ? { allCommands } : {}),
    transcriptCommitShas: [...transcriptCommitShaSet],
    trackedWriteCount: trackedWrites.length,
    recoveredFailures: [...recovered.values()].slice(-5),
    recentErrors: allErrors.slice(-3),
    isSubagent,
    health: {
      liveTokens,
      liveTokensK: Math.round(liveTokens / 1000),
      approxCompactionLimitK: 512,
      totalSteps: maxStep,
      substantiveUserTurns: substantive.length + (allUserRequests[0] && !lineage ? 1 : 0),
      friction: { hotEditedFiles, recentFailures, thrashing },
    },
  };
}

function listSessionArtifacts(artifactDir) {
  if (!artifactDir || !existsSync(artifactDir)) return [];
  try {
    return readdirSync(artifactDir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => toPosixPath(join(artifactDir, d.name))).sort();
  } catch {
    return [];
  }
}

const sanitizeSlug = (raw) =>
  typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) : '';

const formatTimestampLocal = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function resolveOutputPath(gitSnapshot, ctx, flags = {}, now = new Date()) {
  if (flags.out) {
    const target = resolve(String(flags.out));
    if (gitSnapshot.isGitRepo && gitSnapshot.repoRoot && !flags['allow-unignored']) {
      const rel = relative(safeRealpath(gitSnapshot.repoRoot), safeRealpath(target));
      if (rel && !rel.startsWith('..') && !isAbsolute(rel) && !runGit(gitSnapshot.repoRoot, ['check-ignore', '-q', toPosixPath(rel)]).ok) {
        throw new Error(`Refusing to write handoff to unignored repo path "${toPosixPath(rel)}". Choose a git-ignored path or pass --allow-unignored.`);
      }
    }
    return target;
  }
  const shortId = (ctx.conversationId || 'local').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'local';
  const slug = sanitizeSlug(flags.slug);
  const filename = `handoff-${formatTimestampLocal(now)}-${shortId}${slug ? `-${slug}` : ''}.md`;
  if (gitSnapshot.isGitRepo && gitSnapshot.repoRoot && runGit(gitSnapshot.repoRoot, ['check-ignore', '-q', 'local/handoff/probe.md']).ok) {
    return join(gitSnapshot.repoRoot, 'local', 'handoff', filename);
  }
  if (ctx.artifactDir) return join(ctx.artifactDir, 'scratch', filename);
  throw new Error('Unable to determine a git-ignored output path: pass --out <ignored-path> or --artifact-dir.');
}

async function callConversationService(method, body, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 10000) {
  const { ANTIGRAVITY_LS_ADDRESS: addr, ANTIGRAVITY_CSRF_TOKEN: csrf } = env;
  if (!addr || !csrf) throw new Error(`ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required to call ${method}.`);
  const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrf },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} failed with HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function fetchConversationMetadata(conversationId, env = process.env, fetchImpl = globalThis.fetch) {
  const { ANTIGRAVITY_LS_ADDRESS: addr, ANTIGRAVITY_CSRF_TOKEN: csrf } = env;
  if (!addr || !csrf || !conversationId || typeof fetchImpl !== 'function') return null;
  try {
    return await callConversationService('GetConversation', { conversationId }, env, fetchImpl, 3000);
  } catch {
    return null;
  }
}

function buildStartupPrompt(handoffPath, contract) {
  const resumeCmd = `node "${toPosixPath(resolveInvokedScriptPath())}" resume "${toPosixPath(handoffPath)}"`;
  const sourceLink = contract?.source?.conversationId ? `conversation://${contract.source.conversationId}` : '(local session)';
  return [
    `请接管上一窗口的未完成工作（源会话：${sourceLink}）。`,
    '',
    '### 首步接班（两步到位）',
    `1. 立即执行接班命令：\`${resumeCmd}\``,
    `   - 该命令核对仓库与分支安全、输出交接后新增提交/变动文件与目标文件保鲜告警${contract?.ledger ? '，并自动无损承接 `scratch/plan-ledger.md`' : ''}；`,
    '   - 仅返回 `STATUS: BLOCKED`（exit 2，错仓或切分支）时停下汇报；返回 `STATUS: OK` 吸收增量告警后继续。',
    `2. 完整阅读交接文档：\`${toPosixPath(handoffPath)}\``,
    '   - 若早期排雷缺背景，按文档一手 `CHECKPOINT` 行号坐标回读源 `transcript_full.jsonl` 原文，不要猜测；',
    '   - 检查第 2 节「待用户确认项」：有未拍板项先问我；无则直接按总账/下一步推进。',
  ].join('\n');
}

const makeCodeFence = (body) => '`'.repeat(Math.max(3, Math.max(0, ...(String(body || '').match(/`+/g) || []).map((s) => s.length)) + 1));

function renderHandoffMarkdown(contract, git, transcript, artifacts, ledgerInfo) {
  const lines = [
    CONTRACT_START,
    JSON.stringify(contract, null, 2),
    CONTRACT_END,
    '',
    `# 会话交接快照（${contract.createdAt}）`,
    '',
    '> 第 1 节由 `handoff.mjs collect` 确定性直采（含 Git 基线、日志实跑验证命令与 `[STALE]` 过期标记、一手 `CHECKPOINT` 坐标、置顶排雷与未完成总账）；旧窗口仅需精炼填写第 2 节（≤ 15 行）。',
    '',
    '## 1. 机器采集真源与验证证据（自动生成，禁手改）',
    '',
    `- **工作区路径**：\`${git.cwd}\`${git.isGitRepo ? (git.isWorktree ? `（独立 git worktree，共 ${git.worktreeCount} 个工作树）` : `（Git 主工作区，共 ${git.worktreeCount} 个工作树）`) : '（非 Git 目录）'}`,
  ];
  if (git.isGitRepo) {
    const up = git.upstream ? `（领先上游 ${git.upstream.ahead}，落后 ${git.upstream.behind}）` : '';
    lines.push(`- **分支与 HEAD**：\`${git.branch || '(detached)'}\` @ \`${git.headShort || '(no-commits)'}\`（完整 SHA：\`${git.headSha || 'null'}\`）${up}`);
    lines.push(`- **未提交改动状态**：${git.statusPorcelain.length === 0 ? '工作区干净（0 项）' : `共 ${git.statusPorcelain.length} 项`}`);
  }
  lines.push(`- **源会话溯源**：${contract.source.conversationId ? `[source](conversation://${contract.source.conversationId})` : '未知'} | 模型：\`${contract.source.model || 'unknown'}\` | 压缩轮次：**${transcript.compactions}**`);
  if (contract.lineage) {
    const l = contract.lineage;
    lines.push(`- **多跳交接血缘**：第 **${l.hop}** 跳 | 根会话：${l.rootConversationId ? `[root](conversation://${l.rootConversationId})` : '未知'} | 上一跳：${l.parentHandoffPath ? `[${basename(l.parentHandoffPath)}](${toFileUri(l.parentHandoffPath)})` : '未知'}`);
  }
  if (transcript.transcriptPath) {
    lines.push(`- **原始无损日志**：[${basename(transcript.transcriptPath)}](${toFileUri(transcript.transcriptPath)})（${(transcript.sizeBytes / 1024).toFixed(1)} KB）`);
  }
  if (transcript.fullTranscriptPath && transcript.checkpointIndex.length > 0) {
    const coords = transcript.checkpointIndex.map((c) => `CP#${c.index}@L${c.fullLine}(step ${c.step ?? '?'}, ${c.sizeKB}KB)`).join(' | ');
    lines.push(`- **一手 CHECKPOINT 坐标**：[${basename(transcript.fullTranscriptPath)}](${toFileUri(transcript.fullTranscriptPath)}) → ${coords}`);
  }
  if (artifacts.length > 0) lines.push(`- **本会话关联 Artifact**：${artifacts.map((a) => `[${basename(a)}](${toFileUri(a)})`).join('、')}`);

  if (git.branchCommits.length > 0) {
    const label = git.branchCommitBase ? `本分支自上一跳 \`${git.branchCommitBase.slice(0, 7)}\` 以来的提交` : '本分支近期提交';
    lines.push('', `### ${label}`, '```text', ...git.branchCommits, '```');
  }
  if (git.statusPorcelain.length > 0) lines.push('', '### 未提交清单（`git status --porcelain=v1 -uall`）', '```text', ...git.statusPorcelain, '```');
  if (git.diffStat) lines.push('', '### 已跟踪改动统计（`git diff --stat HEAD`）', '```text', git.diffStat, '```');
  if (transcript.commandEvidence.length > 0) {
    lines.push('', '### 实跑命令与验证证据（直出 `transcript.jsonl`，含自动过期检测）');
    for (const c of transcript.commandEvidence) {
      const tag = c.exitCode !== null ? `${c.status}(exit ${c.exitCode})` : c.status;
      lines.push(`- \`[step ${c.step}]\` \`${tag}\`${c.stale ? ' **[STALE: 启动后代码有改动，未复验]**' : ''} ${c.summary}${c.tail ? ` → \`${c.tail.replace(/`/g, "'")}\`` : ''}`);
    }
  }
  if (transcript.recoveredFailures.length > 0) {
    lines.push('', '### 踩坑→修通线索（失败后跑绿的命令步骤）');
    for (const r of transcript.recoveredFailures) lines.push(`- \`step ${r.failStep} (FAIL) → step ${r.passStep} (PASS)\`：${r.label}`);
  }
  if (transcript.userRequests.length > 0) {
    lines.push('', `### 原始用户诉求时间线（直出 \`transcript.jsonl\`，共 ${transcript.totalUserRequests} 条，已去噪）`);
    for (const req of transcript.userRequests) lines.push(`- \`[${req.tag || (req.step !== null ? `step ${req.step}` : '...')}]\` ${req.excerpt}`);
  }
  if (transcript.recentErrors.length > 0) {
    lines.push('', '### 最近错误事件（`ERROR_MESSAGE`）');
    for (const err of transcript.recentErrors) lines.push(`- \`[step ${err.step}]\` ${err.excerpt}`);
  }

  if (ledgerInfo?.exists && ledgerInfo.parsed) {
    const p = ledgerInfo.parsed;
    const hasPinned = Boolean(p.pinnedNotesText);
    const hasTasks = p.totalCount > 0 || (p.unmarkedCount || 0) > 0 || p.unparsedFallback;
    if (hasPinned) {
      const fence = makeCodeFence(p.pinnedNotesText);
      lines.push('', '### 置顶关键拍板与排雷（直出 `plan-ledger.md`，永久跨窗保留）', `- **源总账文件**：[${basename(ledgerInfo.path)}](${toFileUri(ledgerInfo.path)})`, '', `${fence}markdown`, p.pinnedNotesText, fence);
    }
    if (hasTasks) {
      lines.push('', '### 未完成任务总账（直出 `plan-ledger.md`，已完成波次已折叠）');
      if (!hasPinned) lines.push(`- **源总账文件**：[${basename(ledgerInfo.path)}](${toFileUri(ledgerInfo.path)})`);
      lines.push(`- ${p.summaryLine}`);
      if (p.sectionSummaryLine) lines.push(`- ${p.sectionSummaryLine}`);
      const doneWaves = (p.sections || []).filter((s) => s.openCount === 0 && (s.unmarkedCount || 0) === 0 && s.totalCount > 0);
      if (doneWaves.length > 0) lines.push(`- **已完结波次汇总**：${doneWaves.map((s) => `${s.name}(${s.doneCount}/${s.totalCount})`).join(' | ')}`);
      if (p.hasOpenWork && p.renderedBody) {
        const body = hasPinned && p.renderedBody.includes(p.pinnedNotesText) ? p.renderedBody.replace(p.pinnedNotesText, '').replace(/\n{3,}/g, '\n\n').trim() : p.renderedBody;
        if (body) {
          const fence = makeCodeFence(body);
          lines.push('', `${fence}markdown`, body, fence);
        }
      } else {
        lines.push('- 所有任务条目均已勾销（`[x]` / `[~]`），无残留未完成项。');
      }
    }
  }

  lines.push(
    '', '---', '',
    '## 2. 收尾补充与待用户确认项（由 Agent 精炼填写，≤ 15 行；重度压缩且无排雷时须先回读上方 CHECKPOINT）', '',
    '- **当前目标与下一步（附关键文件路径/符号）**：<!-- TODO -->',
    '- **人工补充排雷 / 未覆盖边界（仅补第 1 节未体现的；无则写「无」）**：<!-- TODO -->',
    '- **活体后台任务 / 子代理收口状态**：<!-- TODO：明确写 0 运行中，或列出需处理的进程 -->',
    '- **待用户确认项**：<!-- TODO：无则明确写「无」 -->', '',
  );
  return lines.join('\n');
}

export function parseHandoffContract(markdownText) {
  const s = markdownText.indexOf(CONTRACT_START);
  const e = markdownText.indexOf(CONTRACT_END);
  if (s === -1 || e === -1 || e <= s) throw new Error('Missing or malformed HANDOFF_CONTRACT block in handoff document.');
  const parsed = JSON.parse(markdownText.slice(s + CONTRACT_START.length, e).trim());
  if (!parsed || typeof parsed !== 'object' || (parsed.schemaVersion !== 2 && parsed.schemaVersion !== 3)) {
    throw new Error(`Unsupported or invalid handoff contract schemaVersion: ${parsed?.schemaVersion}`);
  }
  return parsed;
}

function splitHandoffAtSection2(md) {
  const m = md.match(/\r?\n---\r?\n\r?\n## 2\.\s+/) || md.match(/\r?\n---\r?\n## 2\.\s+/) || md.match(/^## 2\.\s+/m);
  if (!m || typeof m.index !== 'number') return { sec1: md, bodyAfterSec1: md };
  const idx2 = m.index + m[0].indexOf('## 2.');
  return { sec1: md.slice(0, m.index), bodyAfterSec1: md.slice(idx2) };
}

function extractSection1LedgerFallback(md) {
  const { sec1 } = splitHandoffAtSection2(md);
  const parts = [];
  for (const heading of ['### 置顶关键拍板与排雷', '### 未完成任务总账']) {
    const startRe = new RegExp(`(?:^|\\r?\\n)${heading}(?:（|\\r?\\n|$)`);
    const hm = startRe.exec(sec1);
    if (!hm) continue;
    const afterHeading = sec1.slice(hm.index + hm[0].length);
    const openFence = afterHeading.match(/\r?\n(`{3,})markdown\r?\n/);
    if (!openFence || typeof openFence.index !== 'number') continue;
    // Refuse to cross into a subsequent top-level `### ` section before opening fence.
    if (/\r?\n### /.test(afterHeading.slice(0, openFence.index))) continue;
    const rest = afterHeading.slice(openFence.index + openFence[0].length);
    const closeM = new RegExp(`\\r?\\n${openFence[1]}(?:\\r?\\n|$)`).exec(rest);
    if (closeM && rest.slice(0, closeM.index).trim()) {
      parts.push(rest.slice(0, closeM.index).trimEnd());
    }
  }
  return parts.length ? `${parts.join('\n\n')}\n` : '';
}

export function extractReferencedRepoFiles(md, repoRoot) {
  if (!repoRoot) return [];
  const scope = `${splitHandoffAtSection2(md).bodyAfterSec1}\n${extractSection1LedgerFallback(md)}`;
  const found = new Set();
  for (const m of scope.matchAll(/`([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?:(?::\d+(?:-\d+)?)|#[A-Za-z0-9_.$]+)?`/g)) {
    const c = m[1];
    if (!c.startsWith('http') && !c.startsWith('file:') && c !== 'plan-ledger.md' && c.includes('/') && !isAbsolute(c)) found.add(c);
  }
  const normRoot = normalizeComparePath(repoRoot);
  for (const m of scope.matchAll(/\]\((file:\/\/\/[^)\s]+)\)/g)) {
    let rawUri = m[1].replace(/#.*$/, '').replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:\//.test(rawUri)) rawUri = rawUri.slice(1);
    try { rawUri = decodeURIComponent(rawUri); } catch {}
    if (normalizeComparePath(rawUri).startsWith(`${normRoot}/`)) {
      const rel = toPosixPath(relative(repoRoot, rawUri));
      if (rel && !rel.startsWith('..')) found.add(rel);
    }
  }
  return [...found];
}

function readSessionLedger(ctx, parseOpts = {}) {
  const ledgerPath = compactWatch.resolveLedgerPath({ artifactDirectoryPath: ctx.artifactDir || '', transcriptPath: ctx.transcriptPath || '' });
  if (!ledgerPath || !existsSync(ledgerPath)) return { exists: false, path: ledgerPath ? toPosixPath(resolve(ledgerPath)) : null, parsed: null };
  try {
    return { exists: true, path: toPosixPath(resolve(ledgerPath)), parsed: compactWatch.parsePlanLedger(readFileSync(ledgerPath, 'utf8'), { ledgerPath, ...parseOpts }) };
  } catch {
    return { exists: false, path: toPosixPath(resolve(ledgerPath)), parsed: null };
  }
}

function buildNextStatePreservingSameTranscript(prev, ctx, updates) {
  const nextTranscript = ctx.transcriptPath ? resolve(ctx.transcriptPath) : prev?.transcriptPath ?? null;
  const same = Boolean(prev?.transcriptPath && nextTranscript && normalizeComparePath(prev.transcriptPath) === normalizeComparePath(nextTranscript));
  const base = same ? { ...prev } : { conversationId: prev?.conversationId ?? null, muted: Boolean(prev?.muted) };
  return { ...base, conversationId: ctx.conversationId ?? base.conversationId ?? null, transcriptPath: nextTranscript, ...updates, updatedAt: new Date().toISOString() };
}

function advanceReminderWatermarkAfterCollect(ctx, transcript, ledgerInfo, env) {
  if (!ctx.transcriptPath) return;
  const config = compactWatch.loadConfig(undefined, env);
  const statePath = compactWatch.resolveStatePath({ artifactDirectoryPath: ctx.artifactDir || '', conversationId: ctx.conversationId || '', transcriptPath: ctx.transcriptPath });
  const prev = compactWatch.readState(statePath) || {};
  const same = Boolean(prev.transcriptPath && normalizeComparePath(prev.transcriptPath) === normalizeComparePath(ctx.transcriptPath));
  const updates = { pendingStopCheckAt: null };
  let changed = typeof prev.pendingStopCheckAt === 'number';
  if (transcript.compactions >= config.threshold && (!same || typeof prev.lastRemindedAt !== 'number' || prev.lastRemindedAt < transcript.compactions)) {
    updates.lastRemindedAt = transcript.compactions;
    changed = true;
  }
  if (
    transcript.compactions === 0 &&
    config.preCompactionTokens > 0 &&
    (transcript.health?.liveTokens || 0) >= config.preCompactionTokens &&
    (!same || !prev.preCompactionReminded)
  ) {
    updates.preCompactionReminded = true;
    changed = true;
  }
  if (ledgerInfo?.exists && transcript.compactions > 0 && (!same || !prev.ledgerSeen || typeof prev.lastLedgerInjectedCompactions !== 'number' || prev.lastLedgerInjectedCompactions < transcript.compactions)) {
    updates.ledgerSeen = true;
    updates.lastLedgerInjectedCompactions = transcript.compactions;
    changed = true;
  }
  if (changed) compactWatch.writeStateAtomic(statePath, buildNextStatePreservingSameTranscript(prev, ctx, updates));
}

export async function runCollect(flags = {}, env = process.env, deps = {}) {
  const ctx = resolveContextPaths(flags, env);
  const git = collectGitSnapshot(ctx.cwd, { baseHeadSha: peekParentHeadShaFromTranscript(ctx.transcriptPath) });
  if (git.isGitRepo && git.gitErrors.length > 0) {
    throw new Error(`Refusing to create handoff with incomplete Git snapshot: ${git.gitErrors.join('; ')}`);
  }
  const transcript = extractTranscriptProvenance(ctx.transcriptPath, git);
  const artifacts = listSessionArtifacts(ctx.artifactDir);
  const ledgerInfo = readSessionLedger(ctx);
  const convInfo = await fetchConversationMetadata(ctx.conversationId, env, deps.fetch);
  const slug = sanitizeSlug(flags.slug) || null;
  const annTitle = String(convInfo?.annotations?.title || '').trim();
  const sumTitle = String(convInfo?.state?.summary || '').trim();
  const safeSummaryTitle = sumTitle && sumTitle.length <= 120 && !CLEANUP_SUMMARY_SEED_RE.test(sumTitle) ? sumTitle : '';
  const sourceTitle = annTitle || safeSummaryTitle || null;
  const parsedSourceTitle = parseHandoffTitle(sourceTitle, slug, transcript.lineage?.rootTitle || null);

  const contract = {
    schemaVersion: 3,
    createdAt: (deps.now ?? new Date()).toISOString(),
    source: {
      conversationId: ctx.conversationId,
      transcriptPath: transcript.transcriptPath,
      fullTranscriptPath: transcript.fullTranscriptPath,
      model: String(flags.model || transcript.model || '').trim() || null,
      projectId: convInfo?.metadata?.projectId || ctx.projectId || null,
      environmentId: convInfo?.metadata?.environmentId || null,
      title: sourceTitle,
      baseTitle: parsedSourceTitle.baseTitle || null,
      slug,
      rootGoal: transcript.rootGoal,
      compactions: transcript.compactions,
      checkpointSteps: transcript.checkpointSteps,
      checkpointIndex: transcript.checkpointIndex,
    },
    workspace: {
      cwd: git.cwd,
      isGitRepo: git.isGitRepo,
      repoRoot: git.repoRoot,
      gitCommonDir: git.gitCommonDir,
      isWorktree: git.isWorktree,
      branch: git.branch,
      headSha: git.headSha,
      statusPorcelain: git.statusPorcelain,
      dirtyFileHashes: git.dirtyFileHashes,
    },
    evidence: {
      commandsCount: transcript.commandEvidence.length,
      staleCount: transcript.commandEvidence.filter((c) => c.stale).length,
      recoveredFailureCount: transcript.recoveredFailures.length,
    },
  };
  if (transcript.lineage) contract.lineage = transcript.lineage;
  if (ledgerInfo.exists && ledgerInfo.parsed && (ledgerInfo.parsed.totalCount > 0 || ledgerInfo.parsed.unmarkedCount > 0 || ledgerInfo.parsed.unparsedFallback || ledgerInfo.parsed.pinnedNotesText)) {
    const p = ledgerInfo.parsed;
    contract.ledger = {
      sourcePath: ledgerInfo.path,
      totalCount: p.totalCount,
      openCount: p.openCount,
      inProgressCount: p.inProgressCount,
      doneCount: p.doneCount,
      droppedCount: p.droppedCount,
      unmarkedCount: p.unmarkedCount || 0,
      unparsedFallback: p.unparsedFallback,
      hasPinnedNotes: Boolean(p.pinnedNotesText),
      sha256: p.sha256,
    };
  }

  const outPath = resolveOutputPath(git, ctx, flags, deps.now ?? new Date());
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderHandoffMarkdown(contract, git, transcript, artifacts, ledgerInfo), 'utf8');
  advanceReminderWatermarkAfterCollect(ctx, transcript, ledgerInfo, env);

  let gitCleanAfterWrite = true;
  if (git.isGitRepo && git.repoRoot) {
    const after = runGit(git.repoRoot, ['status', '--porcelain=v1', '-uall']);
    gitCleanAfterWrite = after.ok && JSON.stringify(after.stdout.split(/\r?\n/).filter(Boolean).sort()) === JSON.stringify(git.statusPorcelain);
  }
  return { handoffPath: toPosixPath(outPath), handoffUri: toFileUri(outPath), gitCleanAfterWrite, contract, startupPrompt: buildStartupPrompt(outPath, contract) };
}

export function inspectHandoffBaseline(handoffPath, flags = {}, options = {}) {
  const absPath = resolve(String(handoffPath || ''));
  const blocked = (blockers, extra = {}) => ({
    ok: false, status: 'BLOCKED', handoffPath: toPosixPath(absPath), blockers, warnings: [], unfilledTodos: 0, contract: null, md: '', incremental: null, staleTargets: [], staleTargetDiffStat: '', ...extra,
  });
  if (!existsSync(absPath)) return blocked([`Handoff file not found: ${toPosixPath(absPath)}`]);

  const md = readFileSync(absPath, 'utf8');
  const contract = parseHandoffContract(md);
  // Default strictly to process.cwd() so `resume` verifies the ACTUAL receiving window directory (never silently checking old contract cwd).
  const checkCwd = resolve(String(flags.cwd || (options.fallbackToContractCwd ? contract.workspace?.cwd : null) || process.cwd()));
  const current = collectGitSnapshot(checkCwd);
  const expected = contract.workspace || {};
  const warnings = [];
  const blockers = [];
  const unfilledTodos = (splitHandoffAtSection2(md).bodyAfterSec1.match(/<!--\s*TODO/g) || []).length;

  if (current.isGitRepo && current.gitErrors.length > 0) {
    return blocked(current.gitErrors.map((e) => `Git check failed: ${e}`), { contract, md, unfilledTodos });
  }
  if (expected.isGitRepo) {
    if (!current.isGitRepo) blockers.push(`Current directory is not a Git repository (expected repoRoot: ${expected.repoRoot}).`);
    else {
      const expId = expected.gitCommonDir || expected.repoRoot;
      const curId = expected.gitCommonDir ? current.gitCommonDir : current.repoRoot;
      if (expId && curId && normalizeComparePath(curId) !== normalizeComparePath(expId)) {
        blockers.push(`Repository mismatch: expected "${expected.repoRoot}", got "${current.repoRoot}".`);
      }
      if (expected.branch && current.branch !== expected.branch) blockers.push(`Branch switched: expected "${expected.branch}", got "${current.branch}".`);
    }
  } else if (expected.cwd && normalizeComparePath(checkCwd) !== normalizeComparePath(expected.cwd)) {
    warnings.push(`Working directory differs from handoff cwd: expected "${expected.cwd}", got "${toPosixPath(checkCwd)}".`);
  }

  const expSummary = { repoRoot: expected.repoRoot, branch: expected.branch, headSha: expected.headSha };
  const curSummary = { repoRoot: current.repoRoot, branch: current.branch, headSha: current.headSha, dirtyCount: current.statusPorcelain.length };
  if (blockers.length > 0) return blocked(blockers, { warnings, unfilledTodos, contract, md, expected: expSummary, current: curSummary });

  let historyRewritten = false;
  let newCommits = [];
  let committedChangedFiles = [];
  let addedDirty = [];
  let removedDirty = [];
  let contentChangedDirty = [];

  if (expected.isGitRepo && current.isGitRepo) {
    if (expected.headSha && current.headSha && current.headSha !== expected.headSha) {
      if (!runGit(current.repoRoot, ['cat-file', '-e', `${expected.headSha}^{commit}`]).ok) {
        historyRewritten = true;
        warnings.push(`HISTORY_REWRITTEN: handoff commit ${expected.headSha.slice(0, 10)} no longer exists in object store.`);
      } else {
        const lr = runGit(current.repoRoot, ['rev-list', '--left-right', '--count', `${expected.headSha}...HEAD`]);
        const behind = lr.ok ? Number(lr.stdout.trim().split(/\s+/)[0]) : 0;
        if (behind > 0) {
          historyRewritten = true;
          warnings.push(`HISTORY_REWRITTEN: branch diverged/rewritten since ${expected.headSha.slice(0, 10)} (behind=${behind}).`);
        }
        const logRes = runGit(current.repoRoot, ['log', '--oneline', '-n', '20', `${expected.headSha}..HEAD`]);
        if (logRes.ok) newCommits = logRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const diffNames = runGit(current.repoRoot, ['diff', '--name-only', expected.headSha, 'HEAD']);
        if (diffNames.ok) committedChangedFiles = diffNames.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      }
    }
    const expPaths = new Set((expected.statusPorcelain || []).map(extractPorcelainPath));
    const curPaths = new Set((current.statusPorcelain || []).map(extractPorcelainPath));
    addedDirty = [...curPaths].filter((p) => !expPaths.has(p)).sort();
    removedDirty = [...expPaths].filter((p) => !curPaths.has(p)).sort();
    const expHashes = expected.dirtyFileHashes && typeof expected.dirtyFileHashes === 'object' ? expected.dirtyFileHashes : null;
    if (expHashes) {
      contentChangedDirty = [...curPaths].filter((rel) => expPaths.has(rel) && expHashes[rel] && current.dirtyFileHashes[rel] && expHashes[rel] !== current.dirtyFileHashes[rel]).sort();
    }
  }

  const changedSet = new Set([...committedChangedFiles, ...addedDirty, ...removedDirty, ...contentChangedDirty]);
  const refs = extractReferencedRepoFiles(md, current.repoRoot || checkCwd);
  const staleTargets = refs.length ? refs.filter((f) => changedSet.has(f)).sort() : [...new Set([...contentChangedDirty, ...removedDirty])].sort();

  let staleTargetDiffStat = '';
  if (staleTargets.length && current.isGitRepo && current.repoRoot) {
    const statRes = runGit(current.repoRoot, ['diff', '--stat', expected.headSha && !historyRewritten ? expected.headSha : 'HEAD', '--', ...staleTargets]);
    if (statRes.ok) staleTargetDiffStat = statRes.stdout.trim();
    warnings.push(`Target/referenced files changed since handoff: [${staleTargets.join(', ')}]`);
  }
  if (unfilledTodos > 0) warnings.push(`Handoff document still contains ${unfilledTodos} unfilled TODO placeholder(s).`);

  return {
    ok: true,
    status: 'OK',
    handoffPath: toPosixPath(absPath),
    blockers: [],
    warnings,
    unfilledTodos,
    contract,
    md,
    expected: expSummary,
    current: curSummary,
    incremental: {
      headAdvanced: Boolean(expected.headSha && current.headSha && expected.headSha !== current.headSha),
      historyRewritten,
      newCommits,
      committedChangedFiles,
      addedDirty,
      removedDirty,
      contentChangedDirty,
    },
    staleTargets,
    staleTargetDiffStat,
  };
}

function adoptLedgerForResume(md, contract, flags, env) {
  if (!contract.ledger) return { status: 'NO_LEDGER', adopted: false, targetPath: null, source: null };
  const ctx = resolveContextPaths(flags, env);
  const target = compactWatch.resolveLedgerPath({ artifactDirectoryPath: ctx.artifactDir || '', transcriptPath: ctx.transcriptPath || '' });
  if (!target) return { status: 'SKIPPED_NO_TARGET', adopted: false, targetPath: null, source: null };

  const srcPath = contract.ledger.sourcePath ? resolve(contract.ledger.sourcePath) : '';
  const hasSrc = Boolean(srcPath && existsSync(srcPath));
  const content = hasSrc ? readFileSync(srcPath, 'utf8') : extractSection1LedgerFallback(md);
  const source = hasSrc ? 'source_file' : 'handoff_section1_fallback';
  if (!content.trim()) throw new Error('Could not locate plan ledger content in sourcePath or handoff Section 1.');

  if (srcPath && normalizeComparePath(target) === normalizeComparePath(srcPath)) {
    return { status: 'SAME_SESSION', adopted: false, targetPath: toPosixPath(resolve(target)), source };
  }
  if (existsSync(target)) {
    if (readFileSync(target, 'utf8') === content) return { status: 'ALREADY_ADOPTED', adopted: true, targetPath: toPosixPath(resolve(target)), source };
    if (!flags.force) throw new Error(`Target plan ledger already exists with different content: "${toPosixPath(target)}". Pass --force to overwrite.`);
  }

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  if (ctx.transcriptPath && existsSync(ctx.transcriptPath)) {
    const statePath = compactWatch.resolveStatePath({ artifactDirectoryPath: ctx.artifactDir || '', conversationId: ctx.conversationId || '', transcriptPath: ctx.transcriptPath });
    compactWatch.writeStateAtomic(
      statePath,
      buildNextStatePreservingSameTranscript(compactWatch.readState(statePath) || {}, ctx, {
        ledgerSeen: true,
        lastLedgerInjectedCompactions: compactWatch.countCompactions(ctx.transcriptPath),
        pendingStopCheckAt: null,
      }),
    );
  }
  const p = compactWatch.parsePlanLedger(content, { ledgerPath: target });
  return { status: 'ADOPTED', adopted: true, targetPath: toPosixPath(resolve(target)), source, openCount: p.openCount, unmarkedCount: p.unmarkedCount || 0, hasPinnedNotes: Boolean(p.pinnedNotesText), doneCount: p.doneCount, droppedCount: p.droppedCount };
}

export function runResume(handoffPath, flags = {}, env = process.env) {
  const ins = inspectHandoffBaseline(handoffPath, flags, { fallbackToContractCwd: false });
  if (!ins.ok) {
    return { ok: false, status: ins.status, handoffPath: ins.handoffPath, blockers: ins.blockers, warnings: ins.warnings, expected: ins.expected, current: ins.current, ledgerAdoption: null };
  }
  const ledgerAdoption = flags['no-adopt'] ? { status: 'SKIPPED_BY_FLAG', adopted: false, targetPath: null, source: null } : adoptLedgerForResume(ins.md, ins.contract, flags, env);
  return {
    ok: true, status: 'OK', handoffPath: ins.handoffPath, schemaVersion: ins.contract.schemaVersion,
    expected: ins.expected, current: ins.current, incremental: ins.incremental,
    staleTargets: ins.staleTargets, staleTargetDiffStat: ins.staleTargetDiffStat, warnings: ins.warnings, unfilledTodos: ins.unfilledTodos, ledgerAdoption,
  };
}

export async function runLaunch(handoffPath, flags = {}, env = process.env, deps = {}) {
  const absPath = resolve(String(handoffPath || ''));
  if (!existsSync(absPath)) throw new Error(`Handoff file not found: ${toPosixPath(absPath)}`);

  let contract;
  if (!flags['skip-preflight']) {
    const pre = inspectHandoffBaseline(absPath, { cwd: flags.cwd }, { fallbackToContractCwd: true });
    if (!pre.ok) throw new Error(`Refusing to launch handoff (${pre.status}): ${pre.blockers.join(' | ')} (fix blocker or pass --skip-preflight)`);
    if (pre.unfilledTodos > 0 && !flags['allow-todo']) throw new Error(`Refusing to launch handoff with ${pre.unfilledTodos} unfilled TODO placeholder(s). Fill Section 2 first or pass --allow-todo.`);
    contract = pre.contract;
  } else {
    contract = parseHandoffContract(readFileSync(absPath, 'utf8'));
  }

  const config = compactWatch.loadConfig(undefined, env);
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  // Strictly bind baton-pass & source metadata lookup to contract.source.conversationId (never fall back to env.ANTIGRAVITY_CONVERSATION_ID for source mutations).
  const sourceConvId = String(contract.source?.conversationId || '').trim() || null;
  const sourceConvInfo = sourceConvId ? await fetchConversationMetadata(sourceConvId, env, fetchImpl) : null;
  const convInfo = sourceConvInfo || (env.ANTIGRAVITY_CONVERSATION_ID ? await fetchConversationMetadata(env.ANTIGRAVITY_CONVERSATION_ID, env, fetchImpl) : null);

  const model = String(flags.model || contract.source?.model || '').trim();
  if (!model) throw new Error('Refusing to launch conversation without an explicit model ID (ConversationService defaults to "flash"). Pass --model <id>.');

  const projectId = String(flags['project-id'] || sourceConvInfo?.metadata?.projectId || contract.source?.projectId || convInfo?.metadata?.projectId || env.ANTIGRAVITY_PROJECT_ID || '').trim();
  if (!projectId && !flags['allow-no-project']) throw new Error('Refusing to launch conversation without projectId. Pass --project-id <id> or --allow-no-project.');
  const environmentId = String(flags['environment-id'] || sourceConvInfo?.metadata?.environmentId || contract.source?.environmentId || convInfo?.metadata?.environmentId || '').trim();
  const promptText = flags['prompt-file'] ? readFileSync(resolve(String(flags['prompt-file'])), 'utf8').trim() : buildStartupPrompt(absPath, contract);

  const liveAnnTitle = String(sourceConvInfo?.annotations?.title || '').trim() || null;
  const refTitle = liveAnnTitle || String(contract.source?.title || '').trim() || null;
  const slug = String(contract.source?.slug || '').trim();
  const lineageRootTitle = contract.lineage?.rootTitle || null;
  const parsedRef = parseHandoffTitle(refTitle, slug || null, lineageRootTitle);
  const currentHop = Math.max(Number(contract.lineage?.hop) || 0, parsedRef.hop ?? 0);
  const nextHop = currentHop + 1;
  const baseTitle = parsedRef.baseTitle || String(contract.source?.baseTitle || '').trim();
  const title = formatActiveHandoffTitle({ nextHop, slug, baseTitle, explicitTitle: flags.title });

  const rootId = String(contract.lineage?.rootConversationId || sourceConvId || '').trim() || null;
  const tags = rootId ? ['handoff', `handoff-root:${rootId}`] : ['handoff'];
  const requestBody = { title, model, tags, prompt: [{ text: promptText }] };
  if (projectId) requestBody.projectId = projectId;
  if (environmentId && projectId) requestBody.environmentId = environmentId;

  const skipBaton = Boolean(flags['no-baton']);
  const shouldPinNew = !skipBaton && !flags['no-pin'] && config.pinLatestOnLaunch;
  const shouldArchiveOld = !skipBaton && (flags['archive-old'] !== undefined ? Boolean(flags['archive-old']) : flags['no-archive-old'] ? false : config.archiveOldOnLaunch);
  const groupId = !skipBaton ? String(sourceConvInfo?.annotations?.conversationGroupId || '').trim() || null : null;
  const newAnnotations = {
    ...(shouldPinNew ? { pinned: true } : {}),
    ...(groupId ? { conversationGroupId: groupId } : {}),
  };
  const oldRenamedTitle = !skipBaton ? formatHandedOffSourceTitle(liveAnnTitle, { currentHop, knownSlug: slug || null, lineageRootTitle }) : null;
  const rawOldAnnotations =
    !skipBaton && sourceConvId
      ? {
          ...(oldRenamedTitle ? { title: oldRenamedTitle } : {}),
          ...(shouldPinNew || shouldArchiveOld ? { pinned: false } : {}),
          ...(shouldArchiveOld ? { archived: true } : {}),
        }
      : null;
  const oldAnnotations = rawOldAnnotations && Object.keys(rawOldAnnotations).length ? rawOldAnnotations : null;
  const batonPassPlan = {
    enabled: !skipBaton,
    sourceConversationId: sourceConvId,
    newAnnotations: Object.keys(newAnnotations).length ? newAnnotations : null,
    oldAnnotations,
  };

  if (flags['dry-run']) {
    return {
      dryRun: true,
      endpoint: `http://${env.ANTIGRAVITY_LS_ADDRESS || '<ANTIGRAVITY_LS_ADDRESS>'}/product.v1.ConversationService/CreateConversation`,
      requestBody,
      batonPassPlan,
    };
  }

  const data = await callConversationService('CreateConversation', requestBody, env, fetchImpl, 10000);
  const newId = data?.conversation?.id || data?.id || null;

  const batonPass = { enabled: !skipBaton, newUpdated: false, oldUpdated: false, oldArchived: false, warnings: [] };
  if (!skipBaton && newId) {
    let pinNewFailed = false;
    if (Object.keys(newAnnotations).length > 0) {
      try {
        await callConversationService('UpdateConversation', { conversationId: newId, annotations: newAnnotations }, env, fetchImpl, 5000);
        batonPass.newUpdated = true;
      } catch (err) {
        if (shouldPinNew) pinNewFailed = true;
        batonPass.warnings.push(`Failed to update new window (${newId}): ${err.message}`);
      }
    }
    if (!sourceConvId) {
      batonPass.warnings.push('Skipped source window baton pass: contract.source.conversationId is missing.');
    } else if (sourceConvId !== newId && oldAnnotations) {
      const effOldAnnotations = { ...oldAnnotations };
      if (pinNewFailed) {
        if (effOldAnnotations.archived) {
          delete effOldAnnotations.archived;
          batonPass.warnings.push('Skipped archiving source conversation because pinning new window failed.');
        }
        if (effOldAnnotations.pinned === false) {
          delete effOldAnnotations.pinned;
          batonPass.warnings.push('Skipped unpinning source conversation because pinning new window failed.');
        }
      }
      if (Object.keys(effOldAnnotations).length > 0) {
        try {
          await callConversationService('UpdateConversation', { conversationId: sourceConvId, annotations: effOldAnnotations }, env, fetchImpl, 5000);
          batonPass.oldUpdated = true;
          batonPass.oldArchived = Boolean(effOldAnnotations.archived);
        } catch (err) {
          batonPass.warnings.push(`Failed to update source window (${sourceConvId}): ${err.message}`);
        }
      }
    }
  }

  return {
    dryRun: false,
    conversationId: newId,
    conversationLink: newId ? `conversation://${newId}` : null,
    title,
    model,
    projectId: projectId || null,
    environmentId: environmentId || null,
    batonPass,
    response: data,
  };
}

function getConversationTags(c) {
  return [...(Array.isArray(c?.metadata?.tags) ? c.metadata.tags : []), ...(Array.isArray(c?.annotations?.tags) ? c.annotations.tags : [])];
}

function getConversationRootTag(c) {
  for (const t of getConversationTags(c)) {
    if (typeof t === 'string' && t.startsWith('handoff-root:')) {
      const id = t.slice('handoff-root:'.length).trim();
      if (id) return id;
    }
  }
  return null;
}

function getConversationDisplayTitle(c) {
  return String(c?.annotations?.title || c?.state?.summary || '').trim();
}

function extractSummaryConversationRef(c) {
  const sum = String(c?.state?.summary || '');
  const m =
    sum.match(CLEANUP_SUMMARY_SEED_RE) ||
    sum.match(/(?:源会话[：:]|首步(?:硬门禁|接班)[\s\S]{0,80})\s*conversation:\/\/([a-f0-9-]{8,})/i);
  return m ? m[1].toLowerCase() : null;
}

function isCleanupSeedCandidate(c) {
  const tags = getConversationTags(c);
  if (tags.includes('handoff') || Boolean(getConversationRootTag(c))) return true;
  const title = getConversationDisplayTitle(c);
  if (HANDOFF_HOP_PREFIX_RE.test(title) || LEGACY_HANDOFF_PREFIX_RE.test(title)) return true;
  return CLEANUP_SUMMARY_SEED_RE.test(String(c?.state?.summary || ''));
}

async function listProjectConversations({ projectId, allProjects }, env, fetchImpl) {
  const allConvs = [];
  const seenIds = new Set();
  const seenTokens = new Set();
  const warnings = [];
  let pageToken = '';
  let truncated = false;

  for (let page = 0; page < MAX_CLEANUP_PAGES; page += 1) {
    const reqBody = { pageSize: 100, includeArchived: false };
    if (projectId && !allProjects) reqBody.projectId = projectId;
    if (pageToken) reqBody.pageToken = pageToken;
    const resp = await callConversationService('ListConversations', reqBody, env, fetchImpl, 10000);
    for (const c of Array.isArray(resp?.conversations) ? resp.conversations : []) {
      if (!c?.id || seenIds.has(c.id)) continue;
      if (projectId && !allProjects && c?.metadata?.projectId !== projectId) continue;
      if (c?.annotations?.archived === true) continue;
      seenIds.add(c.id);
      allConvs.push(c);
    }
    const nextToken = String(resp?.nextPageToken || '').trim();
    if (!nextToken) break;
    if (seenTokens.has(nextToken)) {
      warnings.push('Stopped ListConversations pagination on repeated nextPageToken.');
      break;
    }
    seenTokens.add(nextToken);
    if (page === MAX_CLEANUP_PAGES - 1) {
      truncated = true;
      warnings.push(`Reached pagination cap (${MAX_CLEANUP_PAGES} pages); older conversations may not be included.`);
      break;
    }
    pageToken = nextToken;
  }

  return { allConvs, truncated, warnings };
}

function discoverHandoffChains(allConvs, currentConvId, extraWarnings = []) {
  const warnings = [...extraWarnings];
  const byId = new Map(allConvs.map((c) => [c.id, c]));
  const candidateIds = new Set(allConvs.filter(isCleanupSeedCandidate).map((c) => c.id));
  const ufParent = new Map();
  const find = (x) => {
    if (!ufParent.has(x)) ufParent.set(x, x);
    let r = x;
    while (ufParent.get(r) !== r) r = ufParent.get(r);
    let cur = x;
    while (ufParent.get(cur) !== r) {
      const nxt = ufParent.get(cur);
      ufParent.set(cur, r);
      cur = nxt;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) ufParent.set(ra, rb);
  };

  const hasSuccessor = new Set();

  // Edge A: exact `handoff-root:<rootId>` tag linking + exact Hop-0 root inclusion (`p.id === rootId`).
  const byRootTag = new Map();
  for (const cid of [...candidateIds]) {
    const rootId = getConversationRootTag(byId.get(cid));
    if (!rootId) continue;
    if (!byRootTag.has(rootId)) byRootTag.set(rootId, []);
    byRootTag.get(rootId).push(cid);
    if (byId.has(rootId) && rootId !== cid) {
      candidateIds.add(rootId);
      union(cid, rootId);
      hasSuccessor.add(rootId);
    }
  }
  for (const ids of byRootTag.values()) {
    for (let i = 1; i < ids.length; i += 1) union(ids[0], ids[i]);
  }

  // Edge B: iterative ancestor discovery via unique `conversation://<prefix>` parent reference in state.summary.
  const expanded = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const cid of [...candidateIds]) {
      if (expanded.has(cid)) continue;
      expanded.add(cid);
      const prefix = extractSummaryConversationRef(byId.get(cid));
      if (!prefix) continue;
      const matches = allConvs.filter((p) => p.id !== cid && p.id.toLowerCase().startsWith(prefix));
      if (matches.length !== 1) continue;
      const parent = matches[0];
      if (!candidateIds.has(parent.id)) {
        candidateIds.add(parent.id);
        grew = true;
      }
      union(cid, parent.id);
      hasSuccessor.add(parent.id);
    }
  }

  // Edge C (strictly restricted fallback): only unlinked singletons WITHOUT `handoff-root:`, explicit parent ref, or `handoff-done`.
  const preGroups = new Map();
  for (const cid of candidateIds) {
    const root = find(cid);
    if (!preGroups.has(root)) preGroups.set(root, []);
    preGroups.get(root).push(cid);
  }
  const edgeCBuckets = new Map();
  for (const members of preGroups.values()) {
    if (members.length !== 1) continue;
    const cid = members[0];
    const conv = byId.get(cid);
    if (getConversationRootTag(conv) || Boolean(extractSummaryConversationRef(conv))) continue;
    if (getConversationTags(conv).includes('handoff-done')) continue;
    const base = parseHandoffTitle(getConversationDisplayTitle(conv)).baseTitle.trim().toLowerCase();
    if (base.length < 4 || base === 'handoff continuation') continue;
    const key = `${conv.metadata?.projectId || ''}::${base}`;
    if (!edgeCBuckets.has(key)) edgeCBuckets.set(key, []);
    edgeCBuckets.get(key).push(cid);
  }
  const edgeCJoinedRoots = new Set();
  for (const ids of edgeCBuckets.values()) {
    if (ids.length < 2) continue;
    for (let i = 1; i < ids.length; i += 1) union(ids[0], ids[i]);
    edgeCJoinedRoots.add(find(ids[0]));
  }

  const finalGroups = new Map();
  for (const cid of candidateIds) {
    const root = find(cid);
    if (!finalGroups.has(root)) finalGroups.set(root, []);
    finalGroups.get(root).push(cid);
  }

  const scoreHead = (c) => {
    const noSucc = hasSuccessor.has(c.id) ? 0 : 1;
    const p = parseHandoffTitle(getConversationDisplayTitle(c));
    const isDone = getConversationTags(c).includes('handoff-done');
    const activeScore = p.kind === 'active' ? 3 : isDone ? 2 : p.kind === 'handed_off' ? 0 : 1;
    const hopScore = p.hop ?? -1;
    const ts = Date.parse(c?.state?.updateTime || '') || 0;
    return [noSucc, activeScore, hopScore, ts];
  };
  const compareHead = (a, b) => {
    const sa = scoreHead(a);
    const sb = scoreHead(b);
    for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return sb[i] - sa[i];
    return 0;
  };

  const chains = [];
  const toArchive = [];
  for (const [root, ids] of finalGroups.entries()) {
    const members = ids.map((id) => byId.get(id)).sort(compareHead);
    const edgeCOnly = edgeCJoinedRoots.has(root);
    const baseLabel = parseHandoffTitle(getConversationDisplayTitle(members[0])).baseTitle || getConversationDisplayTitle(members[0]) || members[0].id;
    const keep = [];
    const archive = [];

    if (members.length < 2) {
      keep.push({ id: members[0].id, title: getConversationDisplayTitle(members[0]), reason: 'singleton' });
    } else {
      const unlinkedActiveHeads = members.filter((c) => !hasSuccessor.has(c.id) && parseHandoffTitle(getConversationDisplayTitle(c)).kind === 'active');
      if (edgeCOnly && unlinkedActiveHeads.length >= 2) {
        warnings.push(`Skipped title-fallback chain "${baseLabel}": multiple active ▶# heads without lineage link.`);
        for (const c of members) keep.push({ id: c.id, title: getConversationDisplayTitle(c), reason: 'ambiguous_active_heads' });
      } else {
        const head = members[0];
        for (const c of members) {
          const title = getConversationDisplayTitle(c);
          const runState = c?.state?.runState || '';
          if (c.id === head.id) keep.push({ id: c.id, title, reason: 'chain_head' });
          else if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') keep.push({ id: c.id, title, reason: 'running' });
          else if (currentConvId && c.id === currentConvId) keep.push({ id: c.id, title, reason: 'current_session' });
          else if (c?.annotations?.starred === true) keep.push({ id: c.id, title, reason: 'starred' });
          else {
            const item = { id: c.id, title, updateTime: c?.state?.updateTime || null, pinned: Boolean(c?.annotations?.pinned) };
            archive.push(item);
            toArchive.push(item);
          }
        }
      }
    }
    chains.push({ label: baseLabel, size: members.length, keep, archive, memberIds: members.map((m) => m.id) });
  }

  return { candidateCount: candidateIds.size, warnings, chains, toArchive };
}

export async function runCleanup(flags = {}, env = process.env, deps = {}) {
  const allProjects = Boolean(flags['all-projects']);
  const projectId = String(flags['project-id'] || env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
  if (!projectId && !allProjects) {
    throw new Error('Refusing to run cleanup across all projects without projectId. Pass --project-id <id> or --all-projects.');
  }
  const apply = Boolean(flags.apply);
  const currentConvId = String(flags['conversation-id'] || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const { allConvs, truncated, warnings: listWarnings } = await listProjectConversations({ projectId, allProjects }, env, fetchImpl);
  const { candidateCount, warnings, chains, toArchive } = discoverHandoffChains(allConvs, currentConvId, listWarnings);

  const archived = [];
  const failed = [];
  if (apply) {
    for (const item of toArchive) {
      try {
        await callConversationService('UpdateConversation', { conversationId: item.id, annotations: { archived: true, pinned: false } }, env, fetchImpl, 5000);
        archived.push(item.id);
      } catch (err) {
        failed.push({ id: item.id, title: item.title, error: err.message });
      }
    }
  }

  return {
    ok: failed.length === 0,
    dryRun: !apply,
    scope: allProjects ? 'all_projects' : projectId,
    scannedCount: allConvs.length,
    candidateCount,
    truncated,
    warnings,
    chains: chains.map(({ label, size, keep, archive }) => ({ label, size, keep, archive })),
    toArchive,
    archived,
    failed,
  };
}

function verifyGitCommitRefs(repoRoot, rawShas, headRef = 'HEAD') {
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

function parseGitLogEntries(stdout) {
  const out = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const parts = raw.split('\x1f');
    if (parts.length < 4) continue;
    out.push({ sha: parts[0], shortSha: parts[1], committedAt: parts[2], subject: parts.slice(3).join('\x1f') });
  }
  return out;
}

function walkHandoffChain(ctx, currentTranscript, flags) {
  const chainGaps = [];
  const ancestorEntries = [];
  const visited = new Set();
  let chainReachedRoot = true;
  let cursor = null;
  let attachCurrentHop = true;
  let currentContractMeta = null;

  if (flags.handoff) {
    const absH = resolve(String(flags.handoff));
    if (!existsSync(absH)) throw new Error(`Handoff file not found: ${toPosixPath(absH)}`);
    const md = readFileSync(absH, 'utf8');
    const hc = parseHandoffContract(md);
    const sameTranscript = Boolean(
      hc.source?.transcriptPath &&
        ctx.transcriptPath &&
        normalizeComparePath(safeRealpath(hc.source.transcriptPath)) === normalizeComparePath(safeRealpath(ctx.transcriptPath)),
    );
    const sameConv = Boolean(hc.source?.conversationId && ctx.conversationId && hc.source.conversationId === ctx.conversationId);

    if (sameTranscript || sameConv) {
      currentContractMeta = { path: toPosixPath(absH), contract: hc, section2Summary: extractSection2Summary(md, MAX_HOP_SEC2_CHARS) };
      visited.add(normalizeComparePath(safeRealpath(absH)));
      cursor = hc.lineage?.parentHandoffPath || null;
      if (!cursor && hc.lineage) {
        chainReachedRoot = false;
        chainGaps.push(`Handoff "${toPosixPath(absH)}" has lineage hop ${hc.lineage.hop} but missing parentHandoffPath.`);
      }
    } else {
      cursor = absH;
      if (!ctx.transcriptPath) attachCurrentHop = false;
    }
  } else {
    cursor = currentTranscript.lineage?.parentHandoffPath || null;
    if (!cursor && currentTranscript.lineage) {
      chainReachedRoot = false;
      chainGaps.push('Current session has handoff lineage in Turn 0 but missing parentHandoffPath.');
    }
  }

  for (let depth = 0; depth < MAX_SUMMARY_HOPS && cursor; depth += 1) {
    const normKey = normalizeComparePath(safeRealpath(cursor));
    if (visited.has(normKey)) {
      chainReachedRoot = false;
      chainGaps.push(`Cycle detected in handoff chain at "${toPosixPath(cursor)}".`);
      break;
    }
    visited.add(normKey);

    if (!existsSync(cursor)) {
      chainReachedRoot = false;
      chainGaps.push(`Missing ancestor handoff file: "${toPosixPath(cursor)}".`);
      break;
    }
    let md;
    let contract;
    try {
      md = readFileSync(cursor, 'utf8');
      contract = parseHandoffContract(md);
    } catch (err) {
      chainReachedRoot = false;
      chainGaps.push(`Unreadable ancestor handoff "${toPosixPath(cursor)}": ${err.message}`);
      break;
    }

    ancestorEntries.push({
      handoffPath: toPosixPath(resolve(cursor)),
      contract,
      section2Summary: extractSection2Summary(md, MAX_HOP_SEC2_CHARS),
    });

    if (!contract.lineage) {
      cursor = null;
      break;
    }
    const nextParent = contract.lineage.parentHandoffPath || null;
    if (!nextParent) {
      chainReachedRoot = false;
      chainGaps.push(`Ancestor handoff "${toPosixPath(cursor)}" (hop ${contract.lineage.hop}) has no parentHandoffPath.`);
      cursor = null;
      break;
    }
    if (depth === MAX_SUMMARY_HOPS - 1) {
      chainReachedRoot = false;
      chainGaps.push(`Reached MAX_SUMMARY_HOPS (${MAX_SUMMARY_HOPS}) cap; earlier ancestor handoffs were not traversed.`);
      break;
    }
    cursor = nextParent;
  }

  ancestorEntries.reverse();
  return { ancestorEntries, currentContractMeta, attachCurrentHop, chainReachedRoot, chainGaps };
}

export function runSummary(flags = {}, env = process.env) {
  requireNonBooleanFlags(flags, ['since', 'handoff', 'cwd', 'out', 'format', 'artifact-dir', 'transcript', 'conversation-id', 'project-id']);
  const format = String(flags.format || 'json').trim().toLowerCase();
  if (format !== 'json' && format !== 'md') {
    throw new Error(`Unsupported --format "${format}". Expected "json" or "md".`);
  }

  const ctx = resolveContextPaths(flags, env);
  const finalGit = collectGitSnapshot(ctx.cwd);
  if (finalGit.isGitRepo && finalGit.gitErrors.length > 0) {
    throw new Error(`Refusing to generate summary with incomplete Git snapshot: ${finalGit.gitErrors.join('; ')}`);
  }

  const currentTranscript = extractTranscriptProvenance(ctx.transcriptPath, finalGit, {
    includeFullCheckpointIndex: false,
    includeAllCommands: true,
  });
  const warnings = [];
  if (currentTranscript.isSubagent) {
    warnings.push('Running summary inside a subagent context; invoke from the main session for complete chain/ledger results.');
  }

  const chainWalk = walkHandoffChain(ctx, currentTranscript, flags);
  const chainGaps = [...chainWalk.chainGaps];
  const hops = [];

  for (let i = 0; i < chainWalk.ancestorEntries.length; i += 1) {
    const ae = chainWalk.ancestorEntries[i];
    const c = ae.contract;
    const hopTranscriptPath = c.source?.transcriptPath || null;
    let hopProv = null;
    if (hopTranscriptPath && existsSync(hopTranscriptPath)) {
      let hopHeadCommitTsMs = null;
      if (c.workspace?.headSha && finalGit.isGitRepo && finalGit.repoRoot) {
        const ct = runGit(finalGit.repoRoot, ['log', '-1', '--format=%ct', c.workspace.headSha]);
        const sec = ct.ok ? Number(ct.stdout.trim()) : NaN;
        if (Number.isFinite(sec) && sec > 0) hopHeadCommitTsMs = sec * 1000;
      }
      const hopGitCtx = c.workspace?.isGitRepo
        ? {
            isGitRepo: true,
            repoRoot: c.workspace.repoRoot || finalGit.repoRoot,
            gitIgnoreRoot: finalGit.isGitRepo ? finalGit.repoRoot : c.workspace.repoRoot,
            headCommitTsMs: hopHeadCommitTsMs,
            maxDirtyMtimeMs: null,
          }
        : null;
      hopProv = extractTranscriptProvenance(hopTranscriptPath, hopGitCtx, {
        includeFullCheckpointIndex: false,
        includeAllCommands: true,
      });
    } else if (hopTranscriptPath) {
      chainGaps.push(`Missing transcript for ancestor hop ${c.lineage?.hop ?? i}: "${hopTranscriptPath}".`);
    }

    hops.push({
      hopIndex: hops.length,
      hop: Number.isFinite(Number(c.lineage?.hop)) ? Number(c.lineage.hop) : i,
      isCurrent: false,
      conversationId: c.source?.conversationId || null,
      slug: c.source?.slug || null,
      title: c.source?.title || null,
      baseTitle: c.source?.baseTitle || null,
      createdAt: c.createdAt || null,
      handoffPath: ae.handoffPath,
      transcriptPath: hopTranscriptPath,
      transcriptAvailable: Boolean(hopProv?.available),
      headSha: c.workspace?.headSha || null,
      branch: c.workspace?.branch || null,
      statusPorcelain: Array.isArray(c.workspace?.statusPorcelain) ? c.workspace.statusPorcelain : [],
      dirtyFileHashes: c.workspace?.dirtyFileHashes && typeof c.workspace.dirtyFileHashes === 'object' ? c.workspace.dirtyFileHashes : null,
      compactions: c.source?.compactions ?? hopProv?.compactions ?? 0,
      section2Summary: ae.section2Summary,
      userRequests: hopProv?.userRequests || [],
      commands: hopProv?.allCommands || [],
      trackedWriteCount: hopProv?.trackedWriteCount ?? 0,
      transcriptCommitShas: hopProv?.transcriptCommitShas || [],
      contract: c,
    });
  }

  if (chainWalk.attachCurrentHop) {
    const cm = chainWalk.currentContractMeta;
    const curHopNum =
      cm && Number.isFinite(Number(cm.contract?.lineage?.hop))
        ? Number(cm.contract.lineage.hop)
        : currentTranscript.lineage?.hop ?? (hops.length > 0 ? hops[hops.length - 1].hop + 1 : 0);
    hops.push({
      hopIndex: hops.length,
      hop: curHopNum,
      isCurrent: true,
      conversationId: ctx.conversationId || cm?.contract?.source?.conversationId || null,
      slug: cm?.contract?.source?.slug || null,
      title: cm?.contract?.source?.title || null,
      baseTitle: cm?.contract?.source?.baseTitle || null,
      createdAt: new Date().toISOString(),
      handoffPath: cm?.path || null,
      transcriptPath: currentTranscript.transcriptPath,
      transcriptAvailable: Boolean(currentTranscript.available),
      headSha: finalGit.headSha,
      branch: finalGit.branch,
      statusPorcelain: finalGit.statusPorcelain,
      dirtyFileHashes: finalGit.dirtyFileHashes,
      compactions: currentTranscript.compactions,
      section2Summary: cm?.section2Summary || '',
      userRequests: currentTranscript.userRequests,
      commands: currentTranscript.allCommands || [],
      trackedWriteCount: currentTranscript.trackedWriteCount ?? 0,
      transcriptCommitShas: currentTranscript.transcriptCommitShas || [],
      contract: cm?.contract || null,
    });
  }

  // Ledger reconciliation (with fallback to latest hop contract ledger.sourcePath when invoked in bare terminal without artifactDir).
  let ledgerInfo = readSessionLedger(ctx, { includeClosedItems: true });
  if (!ledgerInfo.exists) {
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const sp = hops[i].contract?.ledger?.sourcePath;
      if (sp && existsSync(sp)) {
        try {
          ledgerInfo = {
            exists: true,
            path: toPosixPath(resolve(sp)),
            parsed: compactWatch.parsePlanLedger(readFileSync(sp, 'utf8'), { ledgerPath: sp, includeClosedItems: true }),
          };
          break;
        } catch {}
      }
    }
  }

  const lp = ledgerInfo.parsed;
  let completionState = 'NO_LEDGER';
  if (ledgerInfo.exists && lp) {
    const isComplete = !lp.unparsedFallback && lp.totalCount > 0 && lp.openCount === 0 && lp.unmarkedCount === 0;
    completionState = isComplete ? 'COMPLETE' : 'INCOMPLETE';
  }

  const candidateLedgerRefs = ledgerInfo.exists && lp ? extractLedgerCommitRefs(lp) : [];
  const allTranscriptShas = hops.flatMap((h) => h.transcriptCommitShas || []);
  const verifiedRefMap =
    finalGit.isGitRepo && finalGit.headSha
      ? verifyGitCommitRefs(
          finalGit.repoRoot,
          [...allTranscriptShas, ...candidateLedgerRefs.map((r) => r.sha)],
          'HEAD',
        )
      : new Map();

  const verifiedCommitRefs = [];
  const phantomCommitRefs = [];
  if (finalGit.isGitRepo && finalGit.headSha) {
    for (const ref of candidateLedgerRefs) {
      const v = verifiedRefMap.get(ref.sha);
      if (v?.exists && v?.isAncestor) verifiedCommitRefs.push({ sha: ref.sha, fullSha: v.fullSha, itemPreview: ref.itemPreview });
      else phantomCommitRefs.push({ sha: ref.sha, reason: v?.exists ? 'not_ancestor_of_head' : 'not_found', itemPreview: ref.itemPreview });
    }
  }

  // Resolve 5-level Git base & range.
  const repoRoot = finalGit.isGitRepo ? finalGit.repoRoot : null;
  let baseSha = null;
  let baseIsEmptyTree = false;
  let emptyTreeSha = null;
  let baseSource = 'none';

  const earliestContract = chainWalk.ancestorEntries[0]?.contract || chainWalk.currentContractMeta?.contract || null;
  const hop0RawShas = hops[0]?.transcriptCommitShas || [];
  const hop0VerifiedCommits = [];
  if (repoRoot && finalGit.headSha && hop0RawShas.length > 0) {
    const hop0Upper = hops[0].headSha && verifyGitCommitRefs(repoRoot, [hops[0].headSha], 'HEAD').get(hops[0].headSha.toLowerCase())?.isAncestor ? hops[0].headSha : 'HEAD';
    const hop0Map = hop0Upper === 'HEAD' ? verifiedRefMap : verifyGitCommitRefs(repoRoot, hop0RawShas, hop0Upper);
    for (const raw of hop0RawShas) {
      const info = hop0Map.get(raw);
      if (info?.exists && info?.isAncestor) hop0VerifiedCommits.push(info.fullSha);
    }
  }

  if (flags.since) {
    if (!repoRoot || !finalGit.headSha) {
      throw new Error('Cannot resolve --since outside a Git repository with commits.');
    }
    const sinceArg = String(flags.since).trim();
    const rev = runGit(repoRoot, ['rev-parse', '--verify', `${sinceArg}^{commit}`]);
    if (!rev.ok || !rev.stdout.trim()) {
      throw new Error(`Invalid --since revision "${sinceArg}": not a valid commit.`);
    }
    const fullSince = rev.stdout.trim();
    if (!runGit(repoRoot, ['merge-base', '--is-ancestor', fullSince, 'HEAD']).ok) {
      throw new Error(`Invalid --since revision "${sinceArg}" (${fullSince.slice(0, 10)}): not an ancestor of HEAD.`);
    }
    baseSha = fullSince;
    baseSource = 'explicit_since';
  } else if (repoRoot && finalGit.headSha) {
    if (chainWalk.chainReachedRoot && hop0VerifiedCommits.length > 0) {
      const uniq = [...new Set(hop0VerifiedCommits)];
      let earliest = uniq[0];
      let maxDist = -1;
      for (const sha of uniq) {
        const cnt = runGit(repoRoot, ['rev-list', '--count', `${sha}..HEAD`]);
        const d = cnt.ok ? Number.parseInt(cnt.stdout.trim(), 10) : -1;
        if (Number.isFinite(d) && d > maxDist) {
          maxDist = d;
          earliest = sha;
        }
      }
      const parentRes = runGit(repoRoot, ['rev-parse', '--verify', `${earliest}^1`]);
      if (!parentRes.ok) {
        baseIsEmptyTree = true;
        const et = runGit(repoRoot, ['hash-object', '-t', 'tree', '--stdin'], { input: '' });
        emptyTreeSha = et.ok && et.stdout.trim() ? et.stdout.trim() : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
      } else {
        baseSha = parentRes.stdout.trim();
      }
      baseSource = hops.length === 1 ? 'current_session_first_commit_parent' : 'hop0_first_transcript_commit_parent';
    } else if (hops.length === 1 && hop0RawShas.length > 0) {
      baseSource = 'history_rewritten';
      warnings.push('transcript_commits_unreachable: commits logged in this session are no longer ancestors of HEAD.');
    } else if (earliestContract) {
      const anchor = !earliestContract.lineage
        ? { sha: earliestContract.workspace?.headSha || null, source: 'root_handoff_head' }
        : earliestContract.lineage.rootHeadSha
          ? { sha: earliestContract.lineage.rootHeadSha, source: 'root_handoff_head' }
          : earliestContract.workspace?.headSha
            ? { sha: earliestContract.workspace.headSha, source: 'earliest_readable_handoff_head' }
            : null;
      if (anchor?.sha) {
        const info = verifyGitCommitRefs(repoRoot, [anchor.sha], 'HEAD').get(anchor.sha.toLowerCase());
        if (info?.exists && info?.isAncestor) {
          baseSha = info.fullSha;
          baseSource = anchor.source;
          if (anchor.source === 'earliest_readable_handoff_head') {
            warnings.push(`Root handoff anchor unavailable; fell back to earliest readable hop HEAD (${info.fullSha.slice(0, 10)}).`);
          }
        } else {
          baseSource = 'history_rewritten';
        }
      }
    }
  }

  let totalCommitCount = 0;
  let commits = [];
  let netDiff = { filesChanged: 0, insertions: 0, deletions: 0, binaryFiles: 0, files: [], omittedFilesCount: 0 };
  let attributionMode = 'unattributed_full_range';
  let chainAuthoredCommits = [];
  let otherBranchCommits = [];
  let chainAuthoredFiles = [];
  const perHopCommits = [];

  if (repoRoot && finalGit.headSha && (baseSha || baseIsEmptyTree)) {
    const rangeArgs = baseIsEmptyTree ? ['HEAD'] : [`${baseSha}..HEAD`];
    const cntRes = runGit(repoRoot, ['rev-list', '--count', ...rangeArgs]);
    totalCommitCount = cntRes.ok ? Number.parseInt(cntRes.stdout.trim(), 10) || 0 : 0;

    const logRes = runGit(repoRoot, ['log', '-n', String(MAX_SUMMARY_COMMITS), '--format=%H%x1f%h%x1f%cI%x1f%s', ...rangeArgs]);
    if (logRes.ok) commits = parseGitLogEntries(logRes.stdout);

    const diffBase = baseIsEmptyTree ? emptyTreeSha : baseSha;
    const numstatRes = runGit(repoRoot, ['diff', '--numstat', '--no-renames', diffBase, 'HEAD']);
    if (numstatRes.ok) netDiff = parseNumstatOutput(numstatRes.stdout, MAX_SUMMARY_FILES);

    // U1: Shared-branch attribution split using canonical 40-hex SHAs from all hops' transcripts + verified ledger refs.
    const chainAuthoredShaSet = new Set();
    for (const raw of allTranscriptShas) {
      const v = verifiedRefMap.get(raw);
      if (v?.exists && v?.isAncestor && v.fullSha) chainAuthoredShaSet.add(v.fullSha);
    }
    for (const v of verifiedCommitRefs) {
      if (v.fullSha) chainAuthoredShaSet.add(v.fullSha);
    }

    for (const c of commits) {
      if (chainAuthoredShaSet.has(c.sha)) chainAuthoredCommits.push(c);
      else otherBranchCommits.push(c);
    }
    if (chainAuthoredCommits.length > 0) {
      attributionMode = 'split_by_chain_evidence';
      if (otherBranchCommits.length > 0) {
        const dt = runGit(
          repoRoot,
          ['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '--name-only', '-r', '--stdin'],
          { input: `${chainAuthoredCommits.map((c) => c.sha).join('\n')}\n` },
        );
        if (dt.ok) {
          chainAuthoredFiles = [...new Set(dt.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))].sort();
        }
      }
    } else {
      chainAuthoredCommits = [];
      otherBranchCommits = [];
      attributionMode = 'unattributed_full_range';
    }

    // Per-hop commit partitioning (short-circuit for single hop; monotonic non-rewinding for multi-hop).
    if (hops.length === 1) {
      perHopCommits.push({ hop: hops[0].hop, slug: hops[0].slug, commits, boundaryStatus: 'ok' });
    } else {
      const hopHeadRefs = verifyGitCommitRefs(repoRoot, hops.map((h) => h.headSha).filter(Boolean), 'HEAD');
      let prevBoundary = baseSha;
      let prevIsEmpty = baseIsEmptyTree;
      for (const h of hops) {
        const hv = h.headSha ? hopHeadRefs.get(h.headSha.toLowerCase()) : null;
        if (!hv?.exists || !hv?.isAncestor) {
          perHopCommits.push({ hop: h.hop, slug: h.slug, commits: [], boundaryStatus: 'rewritten_or_missing' });
          continue;
        }
        const hopFull = hv.fullSha;
        if (!prevIsEmpty && prevBoundary && hopFull !== prevBoundary && !runGit(repoRoot, ['merge-base', '--is-ancestor', prevBoundary, hopFull]).ok) {
          perHopCommits.push({ hop: h.hop, slug: h.slug, commits: [], boundaryStatus: 'before_since_baseline' });
          continue;
        }
        if (!prevIsEmpty && prevBoundary === hopFull) {
          perHopCommits.push({ hop: h.hop, slug: h.slug, commits: [], boundaryStatus: 'ok' });
          continue;
        }
        const hRange = prevIsEmpty ? [hopFull] : [`${prevBoundary}..${hopFull}`];
        const hLog = runGit(repoRoot, ['log', '-n', String(MAX_SUMMARY_COMMITS), '--format=%H%x1f%h%x1f%cI%x1f%s', ...hRange]);
        perHopCommits.push({ hop: h.hop, slug: h.slug, commits: hLog.ok ? parseGitLogEntries(hLog.stdout) : [], boundaryStatus: 'ok' });
        prevBoundary = hopFull;
        prevIsEmpty = false;
      }
    }
  }

  // U3 + D6: Cross-hop verification aggregation with per-hop changedFilesSinceHop (including old + new dirty porcelain both-sides).
  const hopStreams = hops.map((h) => {
    let changedFilesSinceHop = [];
    let changedFilesKnown = false;
    if (!h.isCurrent && repoRoot && finalGit.headSha && h.headSha) {
      const hv = verifyGitCommitRefs(repoRoot, [h.headSha], 'HEAD').get(h.headSha.toLowerCase());
      if (hv?.exists && hv?.isAncestor) {
        const diffRes = h.headSha === finalGit.headSha ? { ok: true, stdout: '' } : runGit(repoRoot, ['diff', '--name-only', hv.fullSha, 'HEAD']);
        if (diffRes.ok) {
          const fileSet = new Set(diffRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
          for (const line of h.statusPorcelain || []) {
            for (const p of extractPorcelainBothPaths(line)) fileSet.add(p);
          }
          for (const line of finalGit.statusPorcelain || []) {
            for (const p of extractPorcelainBothPaths(line)) fileSet.add(p);
          }
          changedFilesSinceHop = [...fileSet].sort();
          changedFilesKnown = true;
        }
      }
    }
    return {
      hopIndex: h.hopIndex,
      hop: h.hop,
      isCurrent: h.isCurrent,
      headSha: h.headSha,
      statusPorcelain: h.statusPorcelain,
      dirtyFileHashes: h.dirtyFileHashes,
      trackedWriteCount: h.trackedWriteCount,
      transcriptAvailable: h.transcriptAvailable,
      commands: h.commands,
      changedFilesSinceHop,
      changedFilesKnown,
    };
  });

  const verification = aggregateCrossHopVerification(hopStreams, finalGit, MAX_SUMMARY_COMMANDS);
  const intent = buildUserIntentHighlights(hops, MAX_SUMMARY_INTENT_BYTES);

  const rootTitle =
    earliestContract?.lineage?.rootTitle ||
    earliestContract?.source?.baseTitle ||
    currentTranscript.lineage?.rootTitle ||
    hops[0]?.baseTitle ||
    hops[0]?.title ||
    null;
  const rootGoal =
    earliestContract?.lineage?.rootGoal ||
    earliestContract?.source?.rootGoal ||
    currentTranscript.rootGoal ||
    null;
  const rootConversationId =
    earliestContract?.lineage?.rootConversationId ||
    earliestContract?.source?.conversationId ||
    currentTranscript.lineage?.rootConversationId ||
    hops[0]?.conversationId ||
    null;

  const summary = {
    ok: true,
    generatedAt: new Date().toISOString(),
    completionState,
    warnings,
    chain: {
      hopCount: hops.length,
      currentHop: hops.length ? hops[hops.length - 1].hop : 0,
      chainReachedRoot: chainWalk.chainReachedRoot,
      rootConversationId,
      rootTitle,
      rootGoal,
      chainGaps,
      userIntentHighlights: intent.items,
      userIntentTruncated: intent.truncated,
      hops: hops.map((h) => ({
        hop: h.hop,
        isCurrent: h.isCurrent,
        conversationId: h.conversationId,
        slug: h.slug,
        headSha: h.headSha,
        branch: h.branch,
        compactions: h.compactions,
        handoffPath: h.handoffPath,
        transcriptAvailable: h.transcriptAvailable,
        section2Summary: h.section2Summary,
      })),
    },
    git: {
      cwd: finalGit.cwd,
      isGitRepo: finalGit.isGitRepo,
      repoRoot: finalGit.repoRoot,
      branch: finalGit.branch,
      headSha: finalGit.headSha,
      headShort: finalGit.headShort,
      baseSha,
      baseIsEmptyTree,
      baseSource,
      totalCommitCount,
      commits,
      attributionMode,
      chainAuthoredCommits,
      otherBranchCommits,
      chainAuthoredFiles,
      perHopCommits,
      netDiff,
      uncommitted: {
        count: finalGit.statusPorcelain.length,
        statusPorcelain: finalGit.statusPorcelain,
        diffStat: finalGit.diffStat,
      },
    },
    ledger: {
      exists: ledgerInfo.exists,
      path: ledgerInfo.path,
      completionState,
      summaryLine: lp?.summaryLine || '',
      totalCount: lp?.totalCount ?? 0,
      doneCount: lp?.doneCount ?? 0,
      droppedCount: lp?.droppedCount ?? 0,
      openCount: lp?.openCount ?? 0,
      unmarkedCount: lp?.unmarkedCount ?? 0,
      unparsedFallback: Boolean(lp?.unparsedFallback),
      pinnedNotesText: lp?.pinnedNotesText || '',
      waves: (lp?.sections || []).map((s) => ({
        name: s.name,
        doneCount: s.doneCount,
        droppedCount: s.droppedCount,
        openCount: s.openCount,
        unmarkedCount: s.unmarkedCount,
        doneItems: s.doneItems || [],
        droppedItems: s.droppedItems || [],
        openItems: s.openItems || [],
      })),
      verifiedCommitRefs,
      phantomCommitRefs,
    },
    verification,
  };

  summary.evidenceBoundaries = buildEvidenceBoundaries(summary);
  summary.confidenceWarnings = summary.evidenceBoundaries.confidenceWarnings;
  summary.markdown = renderSummaryMarkdown(summary);

  if (flags.out) {
    const outPath = resolveOutputPath(finalGit, ctx, flags);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, summary.markdown, 'utf8');
    let gitCleanAfterWrite = true;
    if (finalGit.isGitRepo && finalGit.repoRoot) {
      const after = runGit(finalGit.repoRoot, ['status', '--porcelain=v1', '-uall']);
      gitCleanAfterWrite = after.ok && JSON.stringify(after.stdout.split(/\r?\n/).filter(Boolean).sort()) === JSON.stringify(finalGit.statusPorcelain);
    }
    summary.outPath = toPosixPath(outPath);
    summary.outUri = toFileUri(outPath);
    summary.gitCleanAfterWrite = gitCleanAfterWrite;
  }

  return summary;
}

export async function runFinish(flags = {}, env = process.env, deps = {}) {
  requireNonBooleanFlags(flags, ['conversation-id', 'project-id', 'cwd', 'artifact-dir', 'transcript']);
  const targetConvId = String(flags['conversation-id'] || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  if (!targetConvId) {
    throw new Error('Refusing to run finish without target conversationId. Run inside an active Antigravity session or pass --conversation-id <id>.');
  }

  const apply = Boolean(flags.apply);
  const force = Boolean(flags.force);
  const archiveOld = Boolean(flags['archive-old']);
  const archiveSelf = Boolean(flags['archive-self']);
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const ctx = resolveContextPaths(flags, env);
  const transcript = extractTranscriptProvenance(ctx.transcriptPath, null, { includeFullCheckpointIndex: false });
  if (!flags['conversation-id'] && transcript.isSubagent) {
    throw new Error('Refusing to run finish inside a subagent session. Invoke from the main session or pass --conversation-id <id>.');
  }

  // Strictly fetch live target conversation (never swallow errors via fetchConversationMetadata -> prevents tag wipe & RUNNING bypass).
  const targetConv = await callConversationService('GetConversation', { conversationId: targetConvId }, env, fetchImpl, 5000);

  const blockers = [];
  const warnings = [];

  // Gate #1: Plan ledger completeness
  const ledgerInfo = readSessionLedger(ctx);
  if (ledgerInfo.exists && ledgerInfo.parsed && (ledgerInfo.parsed.openCount > 0 || ledgerInfo.parsed.unmarkedCount > 0 || ledgerInfo.parsed.unparsedFallback)) {
    blockers.push(
      `Plan ledger still has unfinished items (open=${ledgerInfo.parsed.openCount}, unmarked=${ledgerInfo.parsed.unmarkedCount}, unparsedFallback=${Boolean(ledgerInfo.parsed.unparsedFallback)}). Resolve or pass --force.`,
    );
  }

  // Gate #2: Git working tree cleanliness (including git status failures)
  const git = collectGitSnapshot(ctx.cwd);
  if (git.isGitRepo && (git.gitErrors.length > 0 || git.statusPorcelain.length > 0)) {
    if (git.gitErrors.length > 0) blockers.push(`Git status check failed: ${git.gitErrors.join('; ')}`);
    if (git.statusPorcelain.length > 0) blockers.push(`Git working tree has ${git.statusPorcelain.length} uncommitted change(s). Commit/stash or pass --force.`);
  }

  // Gate #3: External active target guard (allow current session itself since running `finish` reports RUN_STATE_RUNNING on self)
  const runState = targetConv?.state?.runState || '';
  const callerConvId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  if ((runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') && targetConvId !== callerConvId) {
    blockers.push(`Target conversation "${targetConvId}" is currently ${runState}. Wait for it to finish or pass --force.`);
  }

  // Pre-validate `--archive-old` BEFORE any UpdateConversation call (never bypassable by `--force`).
  let oldToArchive = [];
  if (archiveOld) {
    const targetProj = String(targetConv?.metadata?.projectId || '').trim() || null;
    const flagProj = String(flags['project-id'] || '').trim() || null;
    if (flagProj && targetProj && flagProj !== targetProj) {
      throw new Error(`Refusing --archive-old: --project-id "${flagProj}" conflicts with target conversation projectId "${targetProj}".`);
    }
    const projectId = flagProj || targetProj || String(env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
    if (!projectId) {
      throw new Error('Refusing --archive-old without projectId. Pass --project-id <id>.');
    }
    const { allConvs, warnings: listWarnings } = await listProjectConversations({ projectId, allProjects: false }, env, fetchImpl);
    const discovered = discoverHandoffChains(allConvs, callerConvId, listWarnings);
    warnings.push(...discovered.warnings);
    const matchingChain = discovered.chains.find((ch) => ch.memberIds.includes(targetConvId));
    if (!matchingChain) {
      throw new Error(`Refusing --archive-old: target conversation "${targetConvId}" was not found in active project handoff chains.`);
    }
    const keepEntry = matchingChain.keep.find((k) => k.id === targetConvId);
    if (!keepEntry || (keepEntry.reason !== 'chain_head' && keepEntry.reason !== 'singleton')) {
      throw new Error(`Refusing --archive-old: target conversation "${targetConvId}" is not an unambiguous chain head (reason=${keepEntry?.reason || 'not_head'}).`);
    }
    oldToArchive = matchingChain.archive.filter((a) => a.id !== targetConvId);
  }

  if (blockers.length > 0 && !force) {
    return {
      ok: false,
      status: 'BLOCKED',
      dryRun: !apply,
      conversationId: targetConvId,
      ledgerChecked: ledgerInfo.exists,
      blockers,
      warnings,
      targetAnnotations: null,
      oldToArchive,
      applied: false,
      archivedOld: [],
      failed: [],
    };
  }

  // Scheme A closeout annotations: only rewrite title with `✓#K` for handoff conversations; preserve ordinary non-handoff titles.
  const liveAnnTitle = String(targetConv?.annotations?.title || '').trim() || null;
  const lineageRootTitle = transcript.lineage?.rootTitle || null;
  const parsedLive = parseHandoffTitle(liveAnnTitle, null, lineageRootTitle);
  const existingAllTags = getConversationTags(targetConv);
  const isHandoffConv =
    parsedLive.kind !== 'plain' ||
    existingAllTags.some((t) => t === 'handoff' || t.startsWith('handoff-root:')) ||
    Boolean(transcript.lineage) ||
    oldToArchive.length > 0;
  const currentHop = Math.max(0, Number(transcript.lineage?.hop) || 0, parsedLive.hop ?? 0);
  const closedTitle = isHandoffConv
    ? formatHandedOffSourceTitle(liveAnnTitle, { currentHop, knownSlug: parsedLive.slug, lineageRootTitle })
    : null;
  const existingAnnTags = Array.isArray(targetConv?.annotations?.tags)
    ? targetConv.annotations.tags.filter((t) => typeof t === 'string' && t.trim())
    : [];
  const nextTags = [...new Set([...existingAnnTags, 'handoff-done'])];
  const targetAnnotations = {
    ...(closedTitle ? { title: closedTitle } : {}),
    pinned: false,
    tags: nextTags,
    ...(archiveSelf ? { archived: true } : {}),
  };

  if (!apply) {
    return {
      ok: true,
      status: 'DRY_RUN',
      dryRun: true,
      conversationId: targetConvId,
      ledgerChecked: ledgerInfo.exists,
      blockers,
      warnings,
      targetAnnotations,
      oldToArchive,
      applied: false,
      archivedOld: [],
      failed: [],
    };
  }

  // Apply target update first; if it throws, abort immediately without archiving old windows (zero baton-drop).
  await callConversationService('UpdateConversation', { conversationId: targetConvId, annotations: targetAnnotations }, env, fetchImpl, 5000);

  // Clear one-shot Stop ticket ONLY on self closeout (never overwrite caller state when finishing an external targetConvId).
  if (ctx.transcriptPath && callerConvId && targetConvId === callerConvId) {
    try {
      const statePath = compactWatch.resolveStatePath({
        artifactDirectoryPath: ctx.artifactDir || '',
        conversationId: ctx.conversationId || '',
        transcriptPath: ctx.transcriptPath,
      });
      const prev = compactWatch.readState(statePath);
      if (prev && typeof prev.pendingStopCheckAt === 'number') {
        compactWatch.writeStateAtomic(statePath, buildNextStatePreservingSameTranscript(prev, ctx, { pendingStopCheckAt: null }));
      }
    } catch {}
  }

  const archivedOld = [];
  const failed = [];
  for (const item of oldToArchive) {
    try {
      await callConversationService('UpdateConversation', { conversationId: item.id, annotations: { archived: true, pinned: false } }, env, fetchImpl, 5000);
      archivedOld.push(item.id);
    } catch (err) {
      failed.push({ id: item.id, title: item.title, error: err.message });
    }
  }

  return {
    ok: failed.length === 0,
    status: failed.length === 0 ? 'FINISHED' : 'PARTIAL',
    dryRun: false,
    conversationId: targetConvId,
    ledgerChecked: ledgerInfo.exists,
    blockers,
    warnings,
    targetAnnotations,
    oldToArchive,
    applied: true,
    archivedOld,
    failed,
  };
}

export function runMute(flags = {}, env = process.env) {
  const ctx = resolveContextPaths(flags, env);
  const statePath = compactWatch.resolveStatePath({ artifactDirectoryPath: ctx.artifactDir || '', conversationId: ctx.conversationId || '', transcriptPath: ctx.transcriptPath || '' });
  const muted = !Boolean(flags.off);
  compactWatch.writeStateAtomic(statePath, buildNextStatePreservingSameTranscript(compactWatch.readState(statePath) || {}, ctx, { muted }));
  return { statePath: toPosixPath(statePath), conversationId: ctx.conversationId, muted };
}

export function runStatus(flags = {}, env = process.env) {
  const ctx = resolveContextPaths(flags, env);
  const config = compactWatch.loadConfig(undefined, env);
  const gitTop = runGit(ctx.cwd, ['rev-parse', '--show-toplevel']);
  const gitLite = gitTop.ok ? { isGitRepo: true, repoRoot: toPosixPath(resolve(gitTop.stdout.trim())) } : null;
  const transcript = extractTranscriptProvenance(ctx.transcriptPath, gitLite);
  const statePath = compactWatch.resolveStatePath({ artifactDirectoryPath: ctx.artifactDir || '', conversationId: ctx.conversationId || '', transcriptPath: ctx.transcriptPath || '' });
  const state = compactWatch.readState(statePath);
  const ledgerInfo = readSessionLedger(ctx);
  const p = ledgerInfo.parsed;
  const health = transcript.health;
  const approachingFirstCompaction =
    transcript.compactions === 0 && config.preCompactionTokens > 0 && health.liveTokens >= config.preCompactionTokens;
  const shouldRemindNow =
    compactWatch.shouldRemind(transcript.compactions, typeof state?.lastRemindedAt === 'number' ? state.lastRemindedAt : null, config) ||
    (approachingFirstCompaction && !state?.preCompactionReminded);
  const recommendation =
    transcript.compactions >= config.threshold
      ? 'RECOMMEND_HANDOFF'
      : approachingFirstCompaction
        ? 'APPROACHING_FIRST_COMPACTION'
        : health.friction.thrashing
          ? 'HIGH_FRICTION_CONSIDER_HANDOFF'
          : transcript.compactions >= Math.max(1, config.threshold - 1)
            ? 'APPROACHING_THRESHOLD'
            : 'HEALTHY';

  return {
    conversationId: ctx.conversationId,
    model: transcript.model,
    isSubagent: transcript.isSubagent,
    transcriptPath: transcript.transcriptPath,
    transcriptSizeKB: Number((transcript.sizeBytes / 1024).toFixed(1)),
    compactions: transcript.compactions,
    checkpointSteps: transcript.checkpointSteps,
    totalUserRequests: transcript.totalUserRequests,
    health,
    config,
    muted: Boolean(state?.muted),
    lastRemindedAt: state?.lastRemindedAt ?? null,
    preCompactionReminded: Boolean(state?.preCompactionReminded),
    pendingStopCheckAt: state?.pendingStopCheckAt ?? null,
    shouldTriggerNow: config.enabled && !state?.muted && !transcript.isSubagent && config.remindCard && shouldRemindNow,
    recommendation,
    ledger: {
      exists: ledgerInfo.exists, path: ledgerInfo.path,
      totalCount: p?.totalCount ?? 0, openCount: p?.openCount ?? 0, inProgressCount: p?.inProgressCount ?? 0, doneCount: p?.doneCount ?? 0, droppedCount: p?.droppedCount ?? 0,
      unmarkedCount: p?.unmarkedCount ?? 0, hasPinnedNotes: Boolean(p?.pinnedNotesText), unparsedFallback: Boolean(p?.unparsedFallback),
      lastLedgerInjectedCompactions: state?.lastLedgerInjectedCompactions ?? null,
    },
  };
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  try {
    if (command === 'collect') return void process.stdout.write(`${JSON.stringify(await runCollect(flags), null, 2)}\n`);
    if (command === 'resume') {
      if (!positional[0]) { process.stderr.write('Usage: handoff.mjs resume <handoff-file> [--cwd <dir>] [--artifact-dir <dir>] [--force] [--no-adopt]\n'); process.exitCode = 1; return; }
      const res = runResume(positional[0], flags);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exitCode = res.ok ? 0 : 2;
      return;
    }
    if (command === 'launch') {
      if (!positional[0]) { process.stderr.write('Usage: handoff.mjs launch <handoff-file> [--model <id>] [--title <str>] [--dry-run] [--skip-preflight] [--allow-todo] [--no-pin] [--archive-old] [--no-archive-old] [--no-baton]\n'); process.exitCode = 1; return; }
      return void process.stdout.write(`${JSON.stringify(await runLaunch(positional[0], flags), null, 2)}\n`);
    }
    if (command === 'cleanup') {
      const res = await runCleanup(flags);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (command === 'summary') {
      const res = runSummary(flags);
      if (String(flags.format || 'json').trim().toLowerCase() === 'md') {
        process.stdout.write(`${res.markdown}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      }
      return;
    }
    if (command === 'finish') {
      const res = await runFinish(flags);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = res.status === 'BLOCKED' ? 2 : 1;
      return;
    }
    if (command === 'mute') return void process.stdout.write(`${JSON.stringify(runMute(flags), null, 2)}\n`);
    if (command === 'status') return void process.stdout.write(`${JSON.stringify(runStatus(flags), null, 2)}\n`);
    if (command === 'prompt') {
      if (!positional[0]) { process.stderr.write('Usage: handoff.mjs prompt <handoff-file>\n'); process.exitCode = 1; return; }
      return void process.stdout.write(`${buildStartupPrompt(resolve(positional[0]), parseHandoffContract(readFileSync(resolve(positional[0]), 'utf8')))}\n`);
    }
    process.stdout.write('session-handoff deterministic CLI (v3.2)\nCommands:\n  collect [--cwd <dir>] [--slug <topic>] [--out <path>]\n  resume  <handoff-file> [--cwd <dir>] [--artifact-dir <dir>] [--force] [--no-adopt]\n  launch  <handoff-file> [--model <id>] [--title <str>] [--dry-run] [--skip-preflight] [--allow-todo] [--no-pin] [--archive-old] [--no-archive-old] [--no-baton]\n  summary [--since <rev>] [--handoff <path>] [--cwd <dir>] [--out <path>] [--format json|md] [--allow-unignored]\n  finish  [--apply] [--force] [--archive-old] [--archive-self] [--conversation-id <id>] [--project-id <id>]\n  cleanup [--apply] [--project-id <id>] [--all-projects]\n  prompt  <handoff-file>\n  status  [--transcript <path>] [--artifact-dir <dir>]\n  mute    [--off]\n');
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && normalizeComparePath(safeRealpath(process.argv[1])) === normalizeComparePath(safeRealpath(SCRIPT_PATH))) await main();
