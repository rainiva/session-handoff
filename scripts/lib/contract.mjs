import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { extractSection2Summary, MAX_HOP_SEC2_CHARS } from '../summary-core.mjs';
import {
  collectGitSnapshot,
  extractPorcelainPath,
  runGit,
} from './git.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../compact-watch.cjs');
const { toPosixPath, normalizeComparePath, toFileUri } = compactWatch;

export const ENTRY_SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'handoff.mjs');
const CONTRACT_START = '<!-- HANDOFF_CONTRACT_START';
const CONTRACT_END = 'HANDOFF_CONTRACT_END -->';
export const MAX_LINEAGE_HOPS = 8;
const MAX_SUMMARY_HOPS = 64;
export const HANDOFF_HOP_PREFIX_RE = /^([▶✓])#(\d+)\s+(.*)$/;
export const LEGACY_HANDOFF_PREFIX_RE = /^(?:\[交接\]|\[已交接(?:#(\d+))?\])\s+(.*)$/;
const SLUG_LIKE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CLEANUP_SUMMARY_SEED_RE = /请接管上一窗口(?:的未完成工作)?[（(](?:源会话：)?conversation:\/\/([a-f0-9-]{8,})/i;

export function safeRealpath(p) {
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

export function requireNonBooleanFlags(flags, names) {
  for (const name of names) {
    if (typeof flags[name] === 'boolean') {
      throw new Error(`Flag "--${name}" requires a string value (got bare boolean flag).`);
    }
  }
}

const CLIENT_APP_DATA_DIRS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];

export function resolveContextPaths(flags = {}, env = process.env) {
  const cwd = resolve(String(flags.cwd || process.cwd()));
  const conversationId = String(flags['conversation-id'] || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  const projectId = String(flags['project-id'] || env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
  const explicitAppData = String(flags['app-data-dir'] || env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  let appDataDir = explicitAppData;
  if (!appDataDir) {
    const geminiRoot = join(homedir(), '.gemini');
    const candidates = CLIENT_APP_DATA_DIRS.map((name) => join(geminiRoot, name));
    if (conversationId) {
      appDataDir = candidates.find((dir) => existsSync(join(dir, 'brain', conversationId))) || '';
    }
    if (!appDataDir) {
      appDataDir = candidates.find((dir) => existsSync(dir)) || candidates[0];
    }
  }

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

function resolveInvokedScriptPath() {
  if (process.argv[1]) {
    try {
      if (normalizeComparePath(safeRealpath(process.argv[1])) === normalizeComparePath(safeRealpath(ENTRY_SCRIPT_PATH))) {
        return resolve(process.argv[1]);
      }
    } catch {}
  }
  return ENTRY_SCRIPT_PATH;
}

export function parseHandoffTitle(rawTitle, knownSlug = null, lineageRootTitle = null) {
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

export function formatActiveHandoffTitle({ nextHop, slug, baseTitle, explicitTitle }) {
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

export function formatHandedOffSourceTitle(liveAnnTitle, { currentHop, knownSlug = null, lineageRootTitle = null }) {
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

export function listSessionArtifacts(artifactDir) {
  if (!artifactDir || !existsSync(artifactDir)) return [];
  try {
    return readdirSync(artifactDir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => toPosixPath(join(artifactDir, d.name))).sort();
  } catch {
    return [];
  }
}

export const sanitizeSlug = (raw) =>
  typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) : '';

const formatTimestampLocal = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

export function resolveOutputPath(gitSnapshot, ctx, flags = {}, now = new Date()) {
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

export function buildStartupPrompt(handoffPath, contract) {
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

export function renderHandoffMarkdown(contract, git, transcript, artifacts, ledgerInfo) {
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
  if (Array.isArray(transcript.hotReadFiles) && transcript.hotReadFiles.length > 0) {
    lines.push('', `### 高频精读参考文件（未修改，Top ${transcript.hotReadFiles.length}，按不同回合去重）`);
    for (const f of transcript.hotReadFiles) {
      lines.push(`- \`${f.path}\`（跨 ${f.turns} 个回合精读，共 ${f.reads} 次 \`read_file\`）`);
    }
  }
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

export function readSessionLedger(ctx, parseOpts = {}) {
  const ledgerPath = compactWatch.resolveLedgerPath({ artifactDirectoryPath: ctx.artifactDir || '', transcriptPath: ctx.transcriptPath || '' });
  if (!ledgerPath || !existsSync(ledgerPath)) return { exists: false, path: ledgerPath ? toPosixPath(resolve(ledgerPath)) : null, parsed: null };
  try {
    return { exists: true, path: toPosixPath(resolve(ledgerPath)), parsed: compactWatch.parsePlanLedger(readFileSync(ledgerPath, 'utf8'), { ledgerPath, ...parseOpts }) };
  } catch {
    return { exists: false, path: toPosixPath(resolve(ledgerPath)), parsed: null };
  }
}

export function buildNextStatePreservingSameTranscript(prev, ctx, updates) {
  const nextTranscript = ctx.transcriptPath ? resolve(ctx.transcriptPath) : prev?.transcriptPath ?? null;
  const same = Boolean(prev?.transcriptPath && nextTranscript && normalizeComparePath(prev.transcriptPath) === normalizeComparePath(nextTranscript));
  const base = same ? { ...prev } : { conversationId: prev?.conversationId ?? null, muted: Boolean(prev?.muted) };
  return { ...base, conversationId: ctx.conversationId ?? base.conversationId ?? null, transcriptPath: nextTranscript, ...updates, updatedAt: new Date().toISOString() };
}

export function advanceReminderWatermarkAfterCollect(ctx, transcript, ledgerInfo, env) {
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

export function adoptLedgerForResume(md, contract, flags, env) {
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

export function walkHandoffChain(ctx, currentTranscript, flags) {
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
