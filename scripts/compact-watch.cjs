#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(PLUGIN_ROOT, 'config.json');
const STATE_FILENAME = '.session-handoff-state.json';
const LEDGER_FILENAME = 'plan-ledger.md';
const LARGE_ZERO_COMPACTION_CACHE_BYTES = 512 * 1024;
const MID_TURN_WRITE_DELTA_BYTES = 512 * 1024;
const LEDGER_MAX_INJECT_BYTES = 32 * 1024;
const PINNED_NOTES_MAX_BYTES = 6 * 1024;
const HEADER_SNIFF_BYTES = 512;
const INITIAL_TAIL_WINDOW_BYTES = 16 * 1024;
const MAX_TAIL_WINDOW_BYTES = 4 * 1024 * 1024;
const MAX_SHORT_CMD_LEN = 64;

const MUTE_PATTERN =
  /^(?:静音交接|停止交接提醒|关闭交接提醒|别再提醒(?:交接)?|不要再?提醒(?:交接)?|不再提醒(?:交接)?|本(?:会话|窗口)(?:不要|不用|不再)(?:提醒)?交接|mute\s+handoff|silence\s+handoff)$/i;
const DIRECT_HANDOFF_PATTERN =
  /^(?:(?:先|去|帮我|请)?(?:开始|执行|做个?|写|生成)?交接(?:文档)?(?:[，,\s]*(?:并|然后)?(?:一键)?(?:开|切|进|换)(?:新)?窗(?:口)?)?|把当前进度整理成交接文档.*)$/i;
const CHECKBOX_LINE_RE = /^(\s*)(?:[-*+]|\d+\.)\s+\[([ xX~/-])\](?:\s+(.*)|\s*)$/;
const PLAIN_LIST_LINE_RE = /^(\s*)(?:[-*+]|\d+\.)\s+\S/;
const LINK_ONLY_LIST_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+\[[^\]]+\]\([^)]+\)\s*$/;
const HEADING_LINE_RE = /^(#{1,6})\s+(.+?)\s*$/;
const BLOCKQUOTE_LINE_RE = /^\s*>\s*\S/;
const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;
const PINNED_SECTION_RE = /(?:关键)?拍板|排雷|红线|决策|pinned|pitfalls/i;
const WAVE_HEADING_PREFIX_RE = /^(?:wave|波次|阶段|phase|slice|切片|第[一二三四五六七八九十\d]+[波阶片])/i;

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  remindCard: true,
  threshold: 3,
  remindEvery: 2,
  preCompactionTokens: 380000,
  pinLatestOnLaunch: true,
  archiveOldOnLaunch: false,
});

const toPosixPath = (p) => String(p || '').replace(/\\/g, '/');
const toFileUri = (p) => {
  const posix = toPosixPath(path.resolve(String(p || '')));
  return posix.startsWith('/') ? `file://${posix}` : `file:///${posix}`;
};
const normalizeComparePath = (p) => {
  if (typeof p !== 'string' || !p.trim()) return '';
  const posix = toPosixPath(path.resolve(p.trim())).replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
};
const parseBoolEnv = (raw) => !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
const parsePositiveInt = (val, fallback, allowZero) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  return (allowZero ? i < 0 : i < 1) ? fallback : i;
};

function readRangeSync(filePath, offset, length) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const n = fs.readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const hasNonEmptyEnv = (env, key) => env[key] !== undefined && String(env[key]).trim() !== '';

function loadConfig(configPath = DEFAULT_CONFIG_PATH, env = process.env) {
  let cfg = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object') cfg = parsed;
    }
  } catch {}
  return {
    enabled: hasNonEmptyEnv(env, 'SESSION_HANDOFF_ENABLED') ? parseBoolEnv(env.SESSION_HANDOFF_ENABLED) : cfg.enabled !== false,
    remindCard: hasNonEmptyEnv(env, 'SESSION_HANDOFF_REMIND_CARD') ? parseBoolEnv(env.SESSION_HANDOFF_REMIND_CARD) : cfg.remindCard !== false,
    threshold: parsePositiveInt(env.SESSION_HANDOFF_THRESHOLD ?? cfg.threshold, DEFAULT_CONFIG.threshold, false),
    remindEvery: parsePositiveInt(env.SESSION_HANDOFF_REMIND_EVERY ?? cfg.remindEvery, DEFAULT_CONFIG.remindEvery, true),
    preCompactionTokens: parsePositiveInt(
      env.SESSION_HANDOFF_PRE_COMPACTION_TOKENS ?? cfg.preCompactionTokens,
      DEFAULT_CONFIG.preCompactionTokens,
      true,
    ),
    pinLatestOnLaunch: hasNonEmptyEnv(env, 'SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH')
      ? parseBoolEnv(env.SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH)
      : cfg.pinLatestOnLaunch !== false,
    archiveOldOnLaunch: hasNonEmptyEnv(env, 'SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH')
      ? parseBoolEnv(env.SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH)
      : cfg.archiveOldOnLaunch === true,
  };
}

function resolveTranscriptPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (path.basename(trimmed) === 'transcript_full.jsonl') {
    const compactSibling = path.join(path.dirname(trimmed), 'transcript.jsonl');
    if (fs.existsSync(compactSibling)) return compactSibling;
  }
  return trimmed;
}

function deriveArtifactDirFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()) {
    return payload.artifactDirectoryPath.trim();
  }
  const transcriptPath = resolveTranscriptPath(payload.transcriptPath);
  if (!transcriptPath) return '';
  const logsDir = path.dirname(path.resolve(transcriptPath));
  const sysGenDir = path.dirname(logsDir);
  if (path.basename(logsDir) === 'logs' && path.basename(sysGenDir) === '.system_generated') {
    return path.dirname(sysGenDir);
  }
  return '';
}

function resolveLedgerPath(payload) {
  const dir = deriveArtifactDirFromPayload(payload);
  return dir ? path.join(dir, 'scratch', LEDGER_FILENAME) : '';
}

function resolveStatePath(payload) {
  const dir = deriveArtifactDirFromPayload(payload);
  if (dir) return path.join(dir, 'scratch', STATE_FILENAME);
  const key = createHash('sha256').update(String(payload?.conversationId || payload?.transcriptPath || 'default')).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `agy-session-handoff-${key}.json`);
}

// Verified across 303 real transcripts (226 subagents + 77 main): 0 false negatives, 0 false positives.
function isSubagentTranscript(transcriptPath) {
  try {
    const slice = readRangeSync(transcriptPath, 0, HEADER_SNIFF_BYTES);
    if (!slice.length) return false;
    const head = slice.toString('utf8');
    const nl = head.indexOf('\n');
    const line0 = nl === -1 ? head : head.slice(0, nl);
    const typeM = line0.match(/"type"\s*:\s*"([^"]+)"/);
    if (!typeM || typeM[1] !== 'SYSTEM_MESSAGE') return false;
    const srcM = line0.match(/"source"\s*:\s*"([^"]+)"/);
    return Boolean(srcM && srcM[1] === 'SYSTEM');
  } catch {
    return false;
  }
}

function readLastJsonlEntry(transcriptPath, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return null;
  let win = INITIAL_TAIL_WINDOW_BYTES;
  try {
    while (true) {
      const readSize = Math.min(fileSize, win);
      const start = fileSize - readSize;
      const buf = readRangeSync(transcriptPath, start, readSize);
      if (!buf.length) return null;
      let end = buf.length;
      while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d || buf[end - 1] === 0x20 || buf[end - 1] === 0x09)) end -= 1;
      if (end === 0) return null;
      const prevNl = buf.lastIndexOf(0x0a, end - 1);
      if (prevNl !== -1 || start === 0) {
        try {
          const parsed = JSON.parse(buf.subarray(prevNl === -1 ? 0 : prevNl + 1, end).toString('utf8'));
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch {
          return null;
        }
      }
      if (win >= MAX_TAIL_WINDOW_BYTES) return null;
      win = Math.min(win * 2, MAX_TAIL_WINDOW_BYTES);
    }
  } catch {
    return null;
  }
}

function isTurnEndEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'PLANNER_RESPONSE') return false;
  if (entry.status !== undefined && entry.status !== 'DONE') return false;
  return !(Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0);
}

function parseEntryTimestampMs(entry) {
  if (!entry || typeof entry.created_at !== 'string') return null;
  const ts = Date.parse(entry.created_at);
  return Number.isFinite(ts) ? ts : null;
}

function scanCompactionsIncremental(transcriptPath, startOffset, baseCount, fileSize, baseCheckpointMs = null) {
  let offset = typeof startOffset === 'number' && startOffset >= 0 ? startOffset : 0;
  let count = typeof baseCount === 'number' && baseCount >= 0 ? baseCount : 0;
  let lastCheckpointMs = typeof baseCheckpointMs === 'number' && Number.isFinite(baseCheckpointMs) ? baseCheckpointMs : null;
  let truncated = false;

  if (fileSize < offset) {
    offset = 0;
    count = 0;
    lastCheckpointMs = null;
    truncated = true;
  }
  const delta = fileSize - offset;
  if (delta <= 0) return { compactions: count, nextOffset: offset, browserCheckpointSeen: false, lastCheckpointMs, truncated };

  const slice = readRangeSync(transcriptPath, offset, delta);
  if (!slice.length) return { compactions: count, nextOffset: offset, browserCheckpointSeen: false, lastCheckpointMs, truncated };

  const processCheckpoint = (entry) => {
    if (!entry || entry.type !== 'CHECKPOINT') return false;
    if (typeof entry.content === 'string' && entry.content.startsWith('# Browser Session Checkpoint')) return true;
    count += 1;
    const ts = parseEntryTimestampMs(entry);
    if (ts !== null) lastCheckpointMs = ts;
    return false;
  };

  const lastNl = slice.lastIndexOf(0x0a);
  if (lastNl === -1) {
    try {
      const entry = JSON.parse(slice.toString('utf8'));
      if (entry && typeof entry === 'object') {
        const browserCheckpointSeen = processCheckpoint(entry);
        return { compactions: count, nextOffset: offset + slice.length, browserCheckpointSeen, lastCheckpointMs, truncated };
      }
    } catch {}
    return { compactions: count, nextOffset: offset, browserCheckpointSeen: false, lastCheckpointMs, truncated };
  }

  const consumable = lastNl + 1;
  const chunkText = slice.toString('utf8', 0, consumable);
  let browserCheckpointSeen = false;
  for (let start = 0; start < chunkText.length; ) {
    const end = chunkText.indexOf('\n', start);
    const nextStart = end === -1 ? chunkText.length : end + 1;
    const line = chunkText.slice(start, end === -1 ? chunkText.length : end);
    start = nextStart;
    if (!line.includes('"CHECKPOINT"')) continue;
    try {
      if (processCheckpoint(JSON.parse(line))) browserCheckpointSeen = true;
    } catch {}
  }
  return { compactions: count, nextOffset: offset + consumable, browserCheckpointSeen, lastCheckpointMs, truncated };
}

function countCompactions(transcriptPath) {
  return scanCompactionsIncremental(transcriptPath, 0, 0, fs.statSync(transcriptPath).size, null).compactions;
}

function truncateUtf8ByChars(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

function sliceLinesWithinBytes(lines, maxBytes) {
  const kept = [];
  let used = 0;
  let truncated = false;
  for (const line of lines) {
    const b = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (used + b <= maxBytes) {
      kept.push(line);
      used += b;
    } else {
      if (kept.length === 0 && maxBytes > 16) kept.push(`${truncateUtf8ByChars(line, maxBytes - 4)}…`);
      truncated = true;
      break;
    }
  }
  return { text: kept.join('\n'), truncated, keptCount: kept.length };
}

const computeIndentWidth = (ws) => {
  let w = 0;
  for (const ch of ws) w += ch === '\t' ? 2 : 1;
  return w;
};

function collectClosedFencedLines(lines) {
  const fenced = new Array(lines.length).fill(false);
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(FENCE_LINE_RE);
    if (!m) continue;
    const marker = m[1];
    if (marker[0] === '`' && lines[i].slice(m[0].length).includes('`')) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const cm = lines[j].match(FENCE_LINE_RE);
      if (cm && cm[1][0] === marker[0] && cm[1].length >= marker.length && !lines[j].slice(cm[0].length).trim()) {
        for (let k = i; k <= j; k += 1) fenced[k] = true;
        i = j;
        break;
      }
    }
  }
  return fenced;
}

const isPinnedHeadingCandidate = (level, name) =>
  level >= 2 && !WAVE_HEADING_PREFIX_RE.test(name) && PINNED_SECTION_RE.test(name);

const makeSection = (headingLine, name, pinnedCandidate, pinnedLevel = 0) => ({
  headingLine,
  name,
  pinnedCandidate,
  pinnedLevel,
  rawBodyLines: [],
  notes: [],
  openItems: [],
  doneItems: [],
  droppedItems: [],
  todoCount: 0,
  inProgressCount: 0,
  doneCount: 0,
  droppedCount: 0,
  unmarkedCount: 0,
});

function formatPinnedNotes(pinnedSections, maxBytes) {
  if (!pinnedSections.length || maxBytes <= 0) return { text: '', truncated: false };
  const all = [];
  pinnedSections.forEach((sec, idx) => {
    if (idx > 0) all.push('');
    if (sec.headingLine) all.push(sec.headingLine);
    all.push(...sec.rawBodyLines);
  });
  const joined = all.join('\n').trim();
  if (!joined) return { text: '', truncated: false };
  if (Buffer.byteLength(joined, 'utf8') <= maxBytes) return { text: joined, truncated: false };
  const suffix = '\n...（置顶拍板与排雷超限已截断，详见完整 plan-ledger.md）';
  const sliced = sliceLinesWithinBytes(all, Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8')));
  let text = `${sliced.text}${suffix}`.trim();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) text = truncateUtf8ByChars(text, maxBytes);
  return { text, truncated: true };
}

function makeLedgerResult(sha256, fields = {}) {
  return {
    totalCount: 0,
    openCount: 0,
    todoCount: 0,
    inProgressCount: 0,
    doneCount: 0,
    droppedCount: 0,
    unmarkedCount: 0,
    unparsedFallback: false,
    hasOpenWork: false,
    truncated: false,
    omittedOpenCount: 0,
    pinnedNotesText: '',
    pinnedTruncated: false,
    sections: [],
    summaryLine: '',
    sectionSummaryLine: '',
    renderedBody: '',
    sha256,
    ...fields,
  };
}

function parsePlanLedger(rawText, options = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
  const clean = text.replace(/^\uFEFF/, '');
  const maxBytes = parsePositiveInt(options.maxBytes, LEDGER_MAX_INJECT_BYTES, false);
  const pinnedMaxBytes = parsePositiveInt(options.pinnedMaxBytes, PINNED_NOTES_MAX_BYTES, false);
  const includeClosedItems = Boolean(options.includeClosedItems);
  const lines = clean.split(/\r?\n/);
  const fencedMask = collectClosedFencedLines(lines);

  const globalNotes = [];
  let cur = makeSection(null, '(未分节)', false);
  const sections = [cur];
  let seenTaskOrHeading = false;
  let activeItem = null;

  for (let i = 0; i < lines.length; i += 1) {
    if (fencedMask[i]) {
      activeItem = null;
      continue;
    }
    const line = lines[i].trimEnd();
    if (!line.trim()) continue;

    const hm = line.match(HEADING_LINE_RE);
    if (hm) {
      activeItem = null;
      const level = hm[1].length;
      const name = hm[2].trim();
      // Keep deeper non-wave subheadings (e.g. `### 渲染层`) nested inside an active pinned section;
      // wave headings like `### Wave 1` exit the pinned section cleanly.
      if (cur.pinnedCandidate && level > cur.pinnedLevel && !WAVE_HEADING_PREFIX_RE.test(name)) {
        cur.rawBodyLines.push(line);
        continue;
      }
      const pinnedCand = isPinnedHeadingCandidate(level, name);
      if (level >= 2 && !pinnedCand) seenTaskOrHeading = true;
      cur = makeSection(line, name, pinnedCand, pinnedCand ? level : 0);
      sections.push(cur);
      continue;
    }

    if (cur.pinnedCandidate) {
      if (!CHECKBOX_LINE_RE.test(line)) {
        cur.rawBodyLines.push(line);
        continue;
      }
      seenTaskOrHeading = true;
      // If a checkbox appears under a nested `### ` subheading inside a pinned section,
      // split ONLY from that nested subheading into a task section so preceding pinned notes stay intact.
      let lastSubIdx = -1;
      for (let r = cur.rawBodyLines.length - 1; r >= 0; r -= 1) {
        if (HEADING_LINE_RE.test(cur.rawBodyLines[r])) {
          lastSubIdx = r;
          break;
        }
      }
      let replayLines;
      if (lastSubIdx !== -1) {
        const subHeadingLine = cur.rawBodyLines[lastSubIdx];
        const subHm = subHeadingLine.match(HEADING_LINE_RE);
        replayLines = cur.rawBodyLines.slice(lastSubIdx + 1);
        cur.rawBodyLines = cur.rawBodyLines.slice(0, lastSubIdx);
        cur = makeSection(subHeadingLine, subHm ? subHm[2].trim() : subHeadingLine, false, 0);
        sections.push(cur);
      } else {
        cur.pinnedCandidate = false;
        replayLines = cur.rawBodyLines;
        cur.rawBodyLines = [];
      }
      for (const prev of replayLines) {
        if (BLOCKQUOTE_LINE_RE.test(prev)) cur.notes.push(prev);
        else if (PLAIN_LIST_LINE_RE.test(prev) && !LINK_ONLY_LIST_LINE_RE.test(prev)) {
          cur.unmarkedCount += 1;
          cur.openItems.push({ lines: [prev], inProgress: false, unmarked: true });
        }
      }
    }

    const cb = line.match(CHECKBOX_LINE_RE);
    if (cb) {
      seenTaskOrHeading = true;
      const indent = computeIndentWidth(cb[1]);
      const mark = cb[2];
      if (mark === ' ' || mark === '-' || mark === '/') {
        const inProgress = mark !== ' ';
        if (inProgress) cur.inProgressCount += 1;
        else cur.todoCount += 1;
        const itemObj = { lines: [line], inProgress, unmarked: false };
        cur.openItems.push(itemObj);
        activeItem = { indent, itemObj };
      } else {
        const itemObj = includeClosedItems ? { lines: [line] } : null;
        if (mark === '~') {
          cur.droppedCount += 1;
          if (itemObj) cur.droppedItems.push(itemObj);
        } else {
          cur.doneCount += 1;
          if (itemObj) cur.doneItems.push(itemObj);
        }
        activeItem = { indent, itemObj };
      }
      continue;
    }

    const lineIndent = computeIndentWidth((line.match(/^(\s*)/) || ['', ''])[1]);
    if (activeItem && lineIndent > activeItem.indent) {
      if (activeItem.itemObj) activeItem.itemObj.lines.push(line);
      continue;
    }

    if (BLOCKQUOTE_LINE_RE.test(line)) {
      activeItem = null;
      const secTotal = cur.todoCount + cur.inProgressCount + cur.doneCount + cur.droppedCount + cur.unmarkedCount;
      (!seenTaskOrHeading && secTotal === 0 ? globalNotes : cur.notes).push(line);
      continue;
    }

    const plain = line.match(PLAIN_LIST_LINE_RE);
    if (seenTaskOrHeading && plain && !LINK_ONLY_LIST_LINE_RE.test(line)) {
      const itemObj = { lines: [line], inProgress: false, unmarked: true };
      cur.unmarkedCount += 1;
      cur.openItems.push(itemObj);
      activeItem = { indent: computeIndentWidth(plain[1]), itemObj };
      continue;
    }
    activeItem = null;
  }

  const pinnedFmt = formatPinnedNotes(
    sections.filter((s) => s.pinnedCandidate && s.rawBodyLines.length > 0),
    Math.min(pinnedMaxBytes, Math.max(256, maxBytes - 512)),
  );
  const pinnedNotesText = pinnedFmt.text;

  let todoCount = 0;
  let inProgressCount = 0;
  let doneCount = 0;
  let droppedCount = 0;
  let unmarkedCount = 0;
  const populated = [];

  for (const s of sections) {
    if (s.pinnedCandidate) continue;
    const openCount = s.todoCount + s.inProgressCount;
    const totalCount = openCount + s.doneCount + s.droppedCount;
    const effectiveOpen = openCount + s.unmarkedCount;
    const effectiveTotal = totalCount + s.unmarkedCount;
    todoCount += s.todoCount;
    inProgressCount += s.inProgressCount;
    doneCount += s.doneCount;
    droppedCount += s.droppedCount;
    unmarkedCount += s.unmarkedCount;
    if (effectiveTotal > 0) populated.push({ ...s, openCount, totalCount, effectiveOpen, effectiveTotal });
  }

  const openCount = todoCount + inProgressCount;
  const totalCount = openCount + doneCount + droppedCount;

  if (totalCount === 0 && unmarkedCount === 0 && !pinnedNotesText && clean.trim().length > 0) {
    const summaryLine = '[总账汇总] 未识别到标准 checkbox（`- [ ]` / `- [-]` / `- [x]` / `- [~]`），已按原文降级回注';
    const suffix = `\n...（原文超过 ${(maxBytes / 1024).toFixed(0)} KB 安全上限已截断，请读取完整文件并规范为标准 checkbox 索引）`;
    const bodyMax = Math.max(128, maxBytes - Buffer.byteLength(summaryLine, 'utf8') - 2);
    const fullClean = clean.trim();
    const over = Buffer.byteLength(fullClean, 'utf8') > bodyMax;
    let renderedBody = fullClean;
    if (over) {
      const sliced = sliceLinesWithinBytes(lines, Math.max(64, bodyMax - Buffer.byteLength(suffix, 'utf8')));
      renderedBody = `${sliced.text}${suffix}`.trim();
      if (Buffer.byteLength(renderedBody, 'utf8') > bodyMax) renderedBody = truncateUtf8ByChars(renderedBody, bodyMax);
    }
    return makeLedgerResult(sha256, { unparsedFallback: true, hasOpenWork: true, truncated: over, summaryLine, renderedBody });
  }

  const unmarkedTag = unmarkedCount > 0 ? ` | ⚠ 未标状态列表项 ${unmarkedCount}（请补标 [ ]/[x]）` : '';
  const summaryLine = `[总账汇总] 未完成 ${openCount}（进行中 ${inProgressCount}，待做 ${todoCount}）| 已完成 ${doneCount} | 已批准退场 ${droppedCount}${unmarkedTag}`;
  const summaryBytes = Buffer.byteLength(summaryLine, 'utf8');
  const named = populated.filter((s) => s.headingLine !== null);
  let sectionSummaryLine = '';
  if (named.length > 0) {
    const rawSec = `[各波剩余] ${named.map((s) => `${s.name}: ${s.effectiveOpen}/${s.effectiveTotal}`).join(' | ')}`;
    const secMax = Math.min(2048, Math.max(256, Math.floor(Math.max(0, maxBytes - summaryBytes) * 0.25)));
    sectionSummaryLine =
      Buffer.byteLength(rawSec, 'utf8') <= secMax
        ? rawSec
        : `${truncateUtf8ByChars(rawSec, Math.max(64, secMax - 24))}…（共 ${named.length} 节）`;
  }

  const sectionStats = populated.map((s) => {
    const stat = {
      name: s.name,
      headingLine: s.headingLine,
      openCount: s.openCount,
      inProgressCount: s.inProgressCount,
      doneCount: s.doneCount,
      droppedCount: s.droppedCount,
      unmarkedCount: s.unmarkedCount,
      totalCount: s.totalCount,
    };
    if (includeClosedItems) {
      stat.doneItems = s.doneItems.map((it) => it.lines.join('\n'));
      stat.droppedItems = s.droppedItems.map((it) => it.lines.join('\n'));
      stat.openItems = s.openItems.map((it) => ({
        text: it.lines.join('\n'),
        inProgress: Boolean(it.inProgress),
        unmarked: Boolean(it.unmarked),
      }));
    }
    return stat;
  });
  const baseFields = {
    totalCount,
    openCount,
    todoCount,
    inProgressCount,
    doneCount,
    droppedCount,
    unmarkedCount,
    pinnedNotesText,
    pinnedTruncated: pinnedFmt.truncated,
    sections: sectionStats,
    summaryLine,
    sectionSummaryLine,
  };

  if (openCount === 0 && unmarkedCount === 0) {
    return makeLedgerResult(sha256, { ...baseFields, hasOpenWork: false, truncated: pinnedFmt.truncated });
  }

  const openSections = populated.filter((s) => s.openItems.length > 0);
  const fullChunks = [
    globalNotes.join('\n'),
    pinnedNotesText,
    ...openSections.map((s) => [s.headingLine, ...s.notes, ...s.openItems.map((it) => it.lines.join('\n'))].filter(Boolean).join('\n')),
  ].filter(Boolean);
  const fullBody = fullChunks.join('\n\n');
  const headerBytes = summaryBytes + (sectionSummaryLine ? 1 + Buffer.byteLength(sectionSummaryLine, 'utf8') : 0) + 2;
  const bodyBudget = Math.max(256, maxBytes - headerBytes);

  if (Buffer.byteLength(fullBody, 'utf8') <= bodyBudget) {
    return makeLedgerResult(sha256, { ...baseFields, hasOpenWork: true, truncated: pinnedFmt.truncated, renderedBody: fullBody });
  }

  const tailReserve = Math.min(2048, Math.max(256, Math.floor(bodyBudget * 0.25)));
  const detailBudget = Math.max(128, bodyBudget - tailReserve - 4);
  const blocks = [];
  let usedBytes = 0;

  const pushBlock = (txt, cap) => {
    if (!txt) return;
    const avail = Math.min(cap ?? detailBudget - usedBytes, detailBudget - usedBytes);
    if (avail <= 32) return;
    const piece = Buffer.byteLength(txt, 'utf8') <= avail ? txt : truncateUtf8ByChars(txt, avail);
    blocks.push(piece);
    usedBytes += Buffer.byteLength(piece, 'utf8') + 2;
  };
  if (globalNotes.length) pushBlock(sliceLinesWithinBytes(globalNotes, Math.min(1024, Math.floor(detailBudget * 0.2))).text);
  if (pinnedNotesText) pushBlock(pinnedNotesText, Math.min(pinnedMaxBytes, Math.floor(detailBudget * 0.45)));

  const deferredInProgress = [];
  const omittedWaves = [];
  let omittedOpenCount = 0;
  let exhausted = false;

  for (const sec of openSections) {
    if (exhausted) {
      omittedOpenCount += sec.openItems.length;
      omittedWaves.push(`${sec.name}(余${sec.openItems.length})`);
      for (const it of sec.openItems) if (it.inProgress) deferredInProgress.push(`${it.lines[0]}  （${sec.name}）`);
      continue;
    }
    const secLines = [];
    let secBytes = 0;
    const tryAdd = (str) => {
      const b = Buffer.byteLength(str, 'utf8') + 1;
      if (usedBytes + secBytes + b > detailBudget) return false;
      secLines.push(str);
      secBytes += b;
      return true;
    };
    if (sec.headingLine) tryAdd(sec.headingLine);
    for (const n of sec.notes) tryAdd(n);
    let kept = 0;
    for (let idx = 0; idx < sec.openItems.length; idx += 1) {
      if (tryAdd(sec.openItems[idx].lines.join('\n'))) {
        kept += 1;
      } else {
        exhausted = true;
        const rem = sec.openItems.length - idx;
        omittedOpenCount += rem;
        omittedWaves.push(`${sec.name}(余${rem})`);
        for (let k = idx; k < sec.openItems.length; k += 1) {
          if (sec.openItems[k].inProgress) deferredInProgress.push(`${sec.openItems[k].lines[0]}  （${sec.name}）`);
        }
        break;
      }
    }
    if (kept > 0) {
      const block = secLines.join('\n');
      blocks.push(block);
      usedBytes += Buffer.byteLength(block, 'utf8') + 2;
    }
  }

  let remTail = Math.max(0, bodyBudget - Buffer.byteLength(blocks.join('\n\n'), 'utf8') - (blocks.length ? 2 : 0));
  const tailParts = [];
  if (deferredInProgress.length && remTail > 96) {
    const ipHeader = '### [优先保留：靠后波次进行中项]';
    const ipSlice = sliceLinesWithinBytes(deferredInProgress, Math.max(32, Math.floor(remTail * 0.55) - Buffer.byteLength(ipHeader, 'utf8') - 16));
    if (ipSlice.text) {
      const part = `${ipHeader}\n${ipSlice.text}`;
      tailParts.push(part);
      remTail -= Buffer.byteLength(part, 'utf8') + 2;
    }
  }
  if (omittedOpenCount > 0 && remTail > 48) {
    const omitLine = `### [超限折叠：共省略 ${omittedOpenCount} 项未完成条目，单次注入上限 ${(maxBytes / 1024).toFixed(0)} KB]\n- 省略波次：${omittedWaves.join('、')}（完整条目见 plan-ledger.md）`;
    tailParts.push(Buffer.byteLength(omitLine, 'utf8') <= remTail ? omitLine : truncateUtf8ByChars(omitLine, remTail));
  }

  let renderedBody = [...blocks, ...tailParts].filter(Boolean).join('\n\n');
  if (Buffer.byteLength(renderedBody, 'utf8') > bodyBudget) renderedBody = truncateUtf8ByChars(renderedBody, bodyBudget);
  return makeLedgerResult(sha256, { ...baseFields, hasOpenWork: true, truncated: true, omittedOpenCount, renderedBody });
}

const shouldRemind = (compactions, lastRemindedAt, config) => {
  if (compactions < config.threshold) return false;
  if (lastRemindedAt === null || lastRemindedAt === undefined) return true;
  return config.remindEvery > 0 && compactions >= lastRemindedAt + config.remindEvery;
};

const matchShortCmd = (raw, re) => {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim().replace(/[。！!.?？]+$/, '');
  return Boolean(trimmed && trimmed.length <= MAX_SHORT_CMD_LEN && re.test(trimmed));
};
const isMuteCommand = (raw) => matchShortCmd(raw, MUTE_PATTERN);
const isDirectHandoffCommand = (raw) => matchShortCmd(raw, DIRECT_HANDOFF_PATTERN);

function readState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeStateAtomic(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf8');
    fs.renameSync(tmpPath, statePath);
  } catch {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
}

const buildUserOnlyNotice = (userMarkdown) => ({
  injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: userMarkdown } } }],
});

const formatTokenK = (tokens) => (tokens > 0 ? `${Math.round(tokens / 1000)}K` : '');

const buildReminderMarkdown = (compactions, config, liveTokens = 0, openLedgerCount = null) => {
  const cadence = config.remindEvery > 0 ? `（后续每新增 ${config.remindEvery} 轮压缩在回合结束时提醒一次）` : '（当前配置每会话仅提醒一次）';
  const metrics = [
    liveTokens > 0 && `当前水位约 **${formatTokenK(liveTokens)} tokens**`,
    typeof openLedgerCount === 'number' && openLedgerCount > 0 && `总账余 **${openLedgerCount} 项**`,
  ].filter(Boolean);
  const metricSuffix = metrics.length ? ` | ${metrics.join(' | ')}` : '';
  return [
    `> **长会话交接提醒**：当前窗口已发生 **${compactions} 轮上下文压缩**（阈值：${config.threshold} 轮）${metricSuffix}${cadence}。`,
    '> 回复 **「交接」** 自动采集基线与验证证据并生成新窗口交接方案；回复 **「静音交接」** 仅关闭当前窗口提醒。',
  ].join('\n');
};

const buildPreCompactionMarkdown = (liveTokens, liveStep, openLedgerCount = null) => {
  const extras = [
    typeof liveStep === 'number' && `已跑 ${liveStep} 步`,
    typeof openLedgerCount === 'number' && openLedgerCount > 0 && `总账余 ${openLedgerCount} 项`,
  ].filter(Boolean);
  const extraStr = extras.length ? `（${extras.join('，')}）` : '';
  return [
    `> **首次压缩前无损交接预告**：当前窗口上下文水位已达 **~${formatTokenK(liveTokens)} / ~512K tokens**${extraStr}，即将触发首次压缩（本预告每会话仅提示 1 次）。`,
    '> 若当前阶段刚好收尾，趁尚未发生有损压缩直接回复 **「交接」** 最干净；回复 **「静音交接」** 关闭本窗口提醒。',
  ].join('\n');
};

const buildLedgerEnvelopePrefix = (compactions, ledgerPath) =>
  [
    `[Session Handoff — 压缩防失忆：未完成任务总账与拍板排雷自动回注（第 ${compactions} 轮压缩）]`,
    `总账文件：${toPosixPath(path.resolve(ledgerPath))}`,
    '核销必读：',
    '1. 先对照当前压缩摘要与 `git log`/`git status` 核对以下未勾选项；若某项实际已完成仅漏勾选，先在总账补勾 `[x]`，严禁重复施工。',
    '2. 严禁静默跳过或缩水未完成波次；任何取消/延期须经用户明确批准后改为 `[~]` 并写明理由。',
  ].join('\n');

function buildLedgerSystemMessage(parsed, compactions, ledgerPath, maxBytes = LEDGER_MAX_INJECT_BYTES) {
  const parts = [buildLedgerEnvelopePrefix(compactions, ledgerPath), '', parsed.summaryLine];
  if (parsed.sectionSummaryLine) parts.push(parsed.sectionSummaryLine);
  if (parsed.renderedBody) parts.push('', parsed.renderedBody);
  const full = parts.join('\n');
  return Buffer.byteLength(full, 'utf8') <= maxBytes ? full : truncateUtf8ByChars(full, maxBytes);
}

// Stop hook: zero transcript scan & zero ledger parse — consumes one-shot ticket armed by PostInvocation.
function evaluateStopHook(payload, transcriptPath, statePath) {
  const prev = readState(statePath);
  if (!prev || normalizeComparePath(prev.transcriptPath) !== normalizeComparePath(transcriptPath)) return {};
  if (typeof prev.pendingStopCheckAt !== 'number') return {};

  const pendingCompactions = prev.pendingStopCheckAt;
  writeStateAtomic(statePath, { ...prev, pendingStopCheckAt: null, updatedAt: new Date().toISOString() });

  if (payload.terminationReason === 'NO_TOOL_CALL' && payload.fullyIdle === true && payload.continuationActive !== true) {
    return {
      decision: 'continue',
      reason: `本轮尾步刚发生第 ${pendingCompactions} 轮上下文压缩，上方系统消息已回注未完成总账与关键拍板排雷。请先核对：若因压缩遗漏了可继续推进的波次，请立即续跑；若刚才回复已是在等待用户拍板/授权或确实需要停下，请简短确认即可结束。`,
    };
  }
  return {};
}

function evaluateHook(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return {};
  const config = options.config ?? loadConfig(options.configPath, options.env ?? process.env);
  if (!config.enabled) return {};

  const transcriptPath = resolveTranscriptPath(payload.transcriptPath);
  if (!transcriptPath || !fs.existsSync(transcriptPath) || isSubagentTranscript(transcriptPath)) return {};

  const statePath = options.statePath ?? resolveStatePath(payload);
  const hookEvent = payload.hookEventName || 'PostInvocation';
  if (hookEvent === 'Stop') return evaluateStopHook(payload, transcriptPath, statePath);
  if (hookEvent !== 'PostInvocation') return {};

  let stat;
  try { stat = fs.statSync(transcriptPath); } catch { return {}; }

  const lastEntry = readLastJsonlEntry(transcriptPath, stat.size);
  const isTurnEnd = isTurnEndEntry(lastEntry);
  const liveTokens = (Number(lastEntry?.input_tokens) || 0) + (Number(lastEntry?.cache_read_tokens) || 0);
  const liveStep = typeof lastEntry?.step_index === 'number' ? lastEntry.step_index : null;
  const ledgerPath = options.ledgerPath !== undefined ? options.ledgerPath : resolveLedgerPath(payload);
  const hasLedger = Boolean(ledgerPath && fs.existsSync(ledgerPath));
  if (!isTurnEnd && !hasLedger) return {};

  const prevState = readState(statePath);
  const prevMuted = Boolean(prevState?.muted);
  if (isTurnEnd && (prevMuted || !config.remindCard) && !hasLedger && !prevState?.ledgerSeen && typeof prevState?.pendingStopCheckAt !== 'number') {
    return {};
  }

  const sameFile = Boolean(prevState && normalizeComparePath(prevState.transcriptPath) === normalizeComparePath(transcriptPath));
  const startOffset = sameFile && typeof prevState.lastOffset === 'number' ? prevState.lastOffset : 0;
  const baseCount = sameFile && typeof prevState.lastCompactions === 'number' && typeof prevState.lastOffset === 'number' ? prevState.lastCompactions : 0;
  const baseCheckpointMs = sameFile && typeof prevState.lastCheckpointMs === 'number' ? prevState.lastCheckpointMs : null;

  let scan;
  if (sameFile && prevState.lastOffset === stat.size) {
    scan = { compactions: baseCount, nextOffset: stat.size, browserCheckpointSeen: false, lastCheckpointMs: baseCheckpointMs, truncated: false };
  } else {
    try { scan = scanCompactionsIncremental(transcriptPath, startOffset, baseCount, stat.size, baseCheckpointMs); } catch { return {}; }
  }
  if (scan.browserCheckpointSeen && scan.compactions === 0) return {};

  const compactions = scan.compactions;
  let lastRemindedAt = sameFile && typeof prevState?.lastRemindedAt === 'number' ? prevState.lastRemindedAt : null;
  let lastLedgerInjected = sameFile && typeof prevState?.lastLedgerInjectedCompactions === 'number' ? prevState.lastLedgerInjectedCompactions : null;
  let ledgerSeen = Boolean(sameFile && prevState?.ledgerSeen);
  const prevPreReminded = Boolean(sameFile && prevState?.preCompactionReminded);
  let nextPreReminded = scan.truncated ? false : prevPreReminded;

  if (scan.truncated || (lastRemindedAt !== null && compactions < lastRemindedAt)) lastRemindedAt = null;
  if (scan.truncated || (lastLedgerInjected !== null && compactions < lastLedgerInjected)) lastLedgerInjected = compactions;

  // Branch A: Compaction anti-amnesia ledger reinjection (always runs immediately so Stop/wakeup NEVER blind-runs).
  let ledgerInjected = false;
  let ledgerSystemText = '';
  let cachedOpenLedgerCount = null;
  if (hasLedger) {
    let shouldCheck = false;
    if (ledgerSeen) {
      shouldCheck = compactions > (lastLedgerInjected !== null ? lastLedgerInjected : baseCount);
    } else {
      ledgerSeen = true;
      if (compactions === 0 || (sameFile && compactions === baseCount)) {
        lastLedgerInjected = compactions;
      } else {
        let createdAfter = false;
        try {
          const st = fs.statSync(ledgerPath);
          const refMs = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? Math.min(st.birthtimeMs, st.mtimeMs) : st.mtimeMs;
          createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 1000;
        } catch {}
        if (createdAfter) lastLedgerInjected = compactions;
        else shouldCheck = true;
      }
    }
    if (shouldCheck) {
      const effMax = parsePositiveInt(options.ledgerMaxBytes, LEDGER_MAX_INJECT_BYTES, false);
      const innerMax = Math.max(512, effMax - Buffer.byteLength(buildLedgerEnvelopePrefix(compactions, ledgerPath), 'utf8') - 2);
      try {
        const parsed = parsePlanLedger(fs.readFileSync(ledgerPath, 'utf8'), { maxBytes: innerMax, ledgerPath });
        cachedOpenLedgerCount = parsed.openCount + (parsed.unmarkedCount || 0);
        if (parsed.hasOpenWork) {
          ledgerInjected = true;
          ledgerSystemText = buildLedgerSystemMessage(parsed, compactions, ledgerPath, effMax);
        }
        lastLedgerInjected = compactions;
      } catch {}
    }
  } else if (ledgerSeen || lastLedgerInjected !== null) {
    ledgerSeen = false;
    lastLedgerInjected = null;
  }

  // Branch B: Turn-end mute, direct handoff, Stop ticket handoff, pre-compaction 1-shot notice, and optional reminder card.
  let nextMuted = prevMuted;
  let nextRemindedAt = lastRemindedAt;
  let nextPendingStop = null;
  let muteMarkdown = '';
  let remindMarkdown = '';

  const readOpenLedgerCountForCard = () => {
    if (!hasLedger) return null;
    if (cachedOpenLedgerCount !== null) return cachedOpenLedgerCount;
    try {
      const p = parsePlanLedger(fs.readFileSync(ledgerPath, 'utf8'), { ledgerPath });
      return p.openCount + (p.unmarkedCount || 0);
    } catch {
      return null;
    }
  };

  if (isTurnEnd) {
    const cleanMute = String(payload.lastUserInput || '').trim().replace(/[。！!.?？]+$/, '');
    const userAskedMute = isMuteCommand(payload.lastUserInput);
    const shouldApplyMute =
      !prevMuted && userAskedMute && (lastRemindedAt !== null || prevPreReminded || /^静音交接$/i.test(cleanMute));
    const justHandedOff = isDirectHandoffCommand(payload.lastUserInput);
    const preThreshold = parsePositiveInt(config.preCompactionTokens, 0, true);
    const hitPreCompaction = compactions === 0 && !nextPreReminded && preThreshold > 0 && liveTokens >= preThreshold;

    if (shouldApplyMute) {
      nextMuted = true;
      muteMarkdown = '> **长会话交接提醒**：已为当前窗口静音，后续不再提醒（仅影响本会话；多波次总账压缩防失忆仍正常工作）。';
    } else if (ledgerInjected && !userAskedMute && !justHandedOff) {
      nextPendingStop = compactions;
    } else if (!prevMuted) {
      if (justHandedOff) {
        if (compactions >= config.threshold) nextRemindedAt = compactions;
        if (hitPreCompaction) nextPreReminded = true;
      } else if (!userAskedMute && config.remindCard) {
        if (shouldRemind(compactions, lastRemindedAt, config)) {
          nextRemindedAt = compactions;
          remindMarkdown = buildReminderMarkdown(compactions, config, liveTokens, readOpenLedgerCountForCard());
        } else if (hitPreCompaction) {
          nextPreReminded = true;
          remindMarkdown = buildPreCompactionMarkdown(liveTokens, liveStep, readOpenLedgerCountForCard());
        }
      }
    }
  }

  const nextState = {
    conversationId: payload.conversationId ?? prevState?.conversationId ?? null,
    transcriptPath,
    lastOffset: scan.nextOffset,
    lastSize: stat.size,
    lastCompactions: compactions,
    lastCheckpointMs: scan.lastCheckpointMs,
    lastRemindedAt: nextRemindedAt,
    preCompactionReminded: nextPreReminded,
    ledgerSeen,
    lastLedgerInjectedCompactions: lastLedgerInjected,
    pendingStopCheckAt: nextPendingStop,
    muted: nextMuted,
    updatedAt: new Date().toISOString(),
  };

  const important =
    ledgerInjected ||
    Boolean(remindMarkdown) ||
    Boolean(muteMarkdown) ||
    Boolean(scan.truncated) ||
    Boolean(prevState && !sameFile) ||
    compactions !== baseCount ||
    Boolean(prevState?.ledgerSeen) !== nextState.ledgerSeen ||
    (prevState?.lastLedgerInjectedCompactions ?? null) !== nextState.lastLedgerInjectedCompactions ||
    (prevState?.pendingStopCheckAt ?? null) !== nextState.pendingStopCheckAt ||
    (prevState?.lastRemindedAt ?? null) !== nextState.lastRemindedAt ||
    Boolean(prevState?.preCompactionReminded) !== nextState.preCompactionReminded ||
    prevMuted !== nextMuted;
  const stateChanged =
    !prevState ||
    important ||
    prevState.lastOffset !== nextState.lastOffset ||
    prevState.lastCheckpointMs !== nextState.lastCheckpointMs;
  const shouldPersist = isTurnEnd
    ? stateChanged && (important || Boolean(prevState) || compactions > 0 || stat.size >= LARGE_ZERO_COMPACTION_CACHE_BYTES)
    : stateChanged && (important || !prevState || scan.nextOffset - startOffset >= MID_TURN_WRITE_DELTA_BYTES);

  if (shouldPersist) writeStateAtomic(statePath, nextState);

  if (ledgerInjected) {
    const step = { systemMessage: ledgerSystemText };
    if (muteMarkdown) step.metadata = { user_markdown: muteMarkdown };
    return { injectSteps: [{ systemMessage: step }] };
  }
  if (muteMarkdown) return buildUserOnlyNotice(muteMarkdown);
  if (remindMarkdown) return buildUserOnlyNotice(remindMarkdown);
  return {};
}

function runCli() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    process.stdout.write(`${JSON.stringify(raw ? evaluateHook(JSON.parse(raw)) : {})}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

if (require.main === module) runCli();

module.exports = {
  LEDGER_MAX_INJECT_BYTES,
  PINNED_NOTES_MAX_BYTES,
  countCompactions,
  deriveArtifactDirFromPayload,
  evaluateHook,
  isDirectHandoffCommand,
  isMuteCommand,
  isTurnEndEntry,
  loadConfig,
  normalizeComparePath,
  parsePlanLedger,
  readLastJsonlEntry,
  readState,
  resolveLedgerPath,
  resolveStatePath,
  resolveTranscriptPath,
  shouldRemind,
  toFileUri,
  toPosixPath,
  writeStateAtomic,
};
