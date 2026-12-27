import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { extractPorcelainBothPaths } from '../summary-core.mjs';
import { filterGitIgnoredPaths } from './git.mjs';
import { MAX_LINEAGE_HOPS, parseHandoffContract, parseHandoffTitle } from './contract.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../compact-watch.cjs');
const { toPosixPath, normalizeComparePath } = compactWatch;

const PEEK_HEAD_INITIAL_BYTES = 64 * 1024;
const PEEK_HEAD_MAX_BYTES = 512 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_CHECKPOINT_LINE_BYTES = 8 * 1024 * 1024;
const CHECKPOINT_NEEDLE = Buffer.from('"CHECKPOINT"', 'utf8');
const KNOWN_TRANSCRIPT_TYPES = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'CHECKPOINT',
  'SYSTEM_MESSAGE',
  'GENERIC',
  'ERROR_MESSAGE',
]);

const normalizeRepoRelKey = (rel) => {
  const norm = toPosixPath(String(rel || '').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
};

const MAX_USER_EXCERPT_CHARS = 480;
const MAX_SUBSTANTIVE_USER_TURNS = 14;
const MAX_USER_TIMELINE_BYTES = 8 * 1024;
const MAX_CMD_EVIDENCE_ITEMS = 12;
const MAX_CMD_EVIDENCE_BYTES = 4 * 1024;
const MAX_CMD_TAIL_CHARS = 160;

const GIT_COMMIT_CMD_RE = /\bgit(?:\.exe)?\b(?:\s+(?:-[Cc]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+commit\b/i;
const GIT_COMMIT_OUT_RE = /^\[[^\]]+?\s+(?:\(root-commit\)\s+)?([0-9a-f]{7,64})\]\s+\S/gm;
const LOW_SIGNAL_ACK_RE =
  /^(?:批准|可以|好|好的|确认|继续|行|收到|通过|同意|明白|没问题|ok|okay|yes|y|lgtm|go|proceed|continue|\d{1,2}|[a-dA-D]|选\s*[a-dA-D1-4]|用\s*[1-4](?:[,，、\s]+[1-4])*|方案\s*[a-dA-D1-4]|就按这个(?:吧)?|按这个来(?:吧)?)$/i;
const READONLY_SINGLE_CMD_RE =
  /^(?:Get-ChildItem|Get-Content|Select-String|Get-Command|Get-Item|Test-Path|ls|dir|cat|head|tail|pwd|echo|Write-Output|rg|grep|findstr|where|which|git\s+(?:status|log|diff|show|branch|rev-parse|worktree\s+list|cat-file|check-ignore))\b/i;
const VERIFY_COMMAND_RE =
  /(?:(?:^|[\s/\\"'`])test[_.-]|[_.-]test(?=[.\s"'`]|$)|\b(?:tests?|specs?|check|lint|typecheck|build|compile|verify|gate|bench|audit|hvigor|pytest|unittest|npm|pnpm|yarn|cargo|cmake|ctest|gradle|mvn|go\s+(?:test|vet|build)|vitest|jest|playwright|eslint|tsc|ruff|mypy|clang|msvc|dotnet|flutter|make|bazel)\b)/i;
const PURE_GIT_STAGE_OR_COMMIT_RE = /^(?:git\s+(?:add|stage|commit|status|diff|log)\b[^;&|]*(?:\s*(?:&&|;)\s*)?)+$/i;

function normalizeCommandKey(cmd) {
  const s = String(cmd || '').replace(/\s+/g, ' ').trim();
  // Strip leading directory-change shell prefixes (`cd ... &&`, `Set-Location ...;`) while preserving script & test args.
  const stripped = s.replace(/^(?:(?:cd(?:\s+\/d)?|pushd|Set-Location)\s+(?:"[^"]*"|'[^']*'|[^;&|]+)\s*(?:&&|;)\s*)+/i, '').trim();
  return (stripped || s).toLowerCase();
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

function readHeadSliceSync(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const size = statSync(filePath).size;
    const toRead = Math.min(size, maxBytes);
    if (toRead <= 0) return { buf: Buffer.alloc(0), eof: true, fileSize: size };
    const buf = Buffer.allocUnsafe(toRead);
    let total = 0;
    while (total < toRead) {
      const n = readSync(fd, buf, total, toRead - total, total);
      if (n <= 0) break;
      total += n;
    }
    return { buf: buf.subarray(0, total), eof: total >= size, fileSize: size };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

// Fast O(1) bounded head sniff of first USER_INPUT line so `runCollect` never loads a multi-MB transcript twice.
export function peekParentHeadShaFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    let win = PEEK_HEAD_INITIAL_BYTES;
    while (true) {
      const { buf, eof } = readHeadSliceSync(transcriptPath, win);
      if (!buf.length) return null;
      let start = 0;
      let completeLines = 0;
      while (completeLines < 20 && start < buf.length) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1 && !eof) break;
        const end = nl === -1 ? buf.length : nl;
        const lineBuf = buf.subarray(start, end);
        start = nl === -1 ? buf.length : nl + 1;
        completeLines += 1;
        if (!lineBuf.includes(Buffer.from('"USER_INPUT"', 'utf8'))) continue;
        try {
          const entry = JSON.parse(lineBuf.toString('utf8'));
          if (entry?.type === 'USER_INPUT') return resolveHandoffLineage(entry.content)?.parentHeadSha || null;
        } catch {}
      }
      if (eof || completeLines >= 20 || win >= PEEK_HEAD_MAX_BYTES) return null;
      win = PEEK_HEAD_MAX_BYTES;
    }
  } catch {}
  return null;
}

function stripQuotedLiterals(cmd) {
  return String(cmd || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function classifyPureGitStageOrCommit(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean || /(?:\$\(|`)/.test(clean)) return null;
  const stripped = stripQuotedLiterals(clean);
  if (!PURE_GIT_STAGE_OR_COMMIT_RE.test(stripped)) return null;
  return /\bgit\s+commit\b/i.test(stripped) ? 'commit' : /\bgit\s+(?:add|stage)\b/i.test(stripped) ? 'stage' : null;
}

function isReadOnlyCommand(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean || /handoff\.mjs/i.test(clean)) return true;
  if (/[<>`]|(?:\$\()/.test(clean)) return false;
  if (!/[;&|]/.test(clean) && READONLY_SINGLE_CMD_RE.test(clean)) return true;
  if (VERIFY_COMMAND_RE.test(clean)) return false;
  if (/[;&|]/.test(clean) && !/^(?:Get-ChildItem|Get-Content|Select-String|rg|grep)\b/i.test(clean)) return false;
  return READONLY_SINGLE_CMD_RE.test(clean);
}

function classifyCommandCategory(cmdKey) {
  return VERIFY_COMMAND_RE.test(String(cmdKey || '')) ? 'verify' : 'other';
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
  let fd;
  try {
    fd = openSync(fullPath, 'r');
    const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const checkpoints = [];
    let lineNo = 0;
    let lineChunks = [];
    let lineBytes = 0;
    let lineTooLarge = false;
    let lineMayHaveCheckpoint = false;
    let tailWindow = Buffer.alloc(0);

    const pushSegment = (seg) => {
      if (!seg.length) return;
      if (!lineMayHaveCheckpoint) {
        const probe = tailWindow.length ? Buffer.concat([tailWindow, seg]) : seg;
        if (probe.indexOf(CHECKPOINT_NEEDLE) !== -1) lineMayHaveCheckpoint = true;
        else {
          const keep = Math.min(CHECKPOINT_NEEDLE.length - 1, probe.length);
          tailWindow = Buffer.from(probe.subarray(probe.length - keep));
        }
      }
      lineBytes += seg.length;
      if (!lineTooLarge) {
        if (lineBytes <= MAX_CHECKPOINT_LINE_BYTES) {
          lineChunks.push(Buffer.from(seg));
        } else {
          lineTooLarge = true;
          lineChunks = [];
        }
      }
    };

    const flushLine = () => {
      lineNo += 1;
      if (lineBytes > 0 && lineMayHaveCheckpoint && !lineTooLarge) {
        const rawBuf = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
        const trimEnd = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0d ? rawBuf.length - 1 : rawBuf.length;
        const line = rawBuf.subarray(0, trimEnd).toString('utf8');
        try {
          const e = JSON.parse(line);
          if (e?.type === 'CHECKPOINT' && !(typeof e.content === 'string' && e.content.startsWith('# Browser Session Checkpoint'))) {
            checkpoints.push({
              index: checkpoints.length + 1,
              step: e.step_index ?? null,
              fullLine: lineNo,
              sizeKB: Number((trimEnd / 1024).toFixed(1)),
              at: e.created_at ?? null,
            });
          }
        } catch {}
      }
      lineChunks = [];
      lineBytes = 0;
      lineTooLarge = false;
      lineMayHaveCheckpoint = false;
      tailWindow = Buffer.alloc(0);
    };

    while (true) {
      const n = readSync(fd, chunkBuf, 0, STREAM_CHUNK_BYTES, null);
      if (n <= 0) break;
      let start = 0;
      while (start < n) {
        const nl = chunkBuf.indexOf(0x0a, start);
        if (nl === -1 || nl >= n) {
          pushSegment(chunkBuf.subarray(start, n));
          break;
        }
        pushSegment(chunkBuf.subarray(start, nl));
        flushLine();
        start = nl + 1;
      }
    }
    if (lineBytes > 0) flushLine();
    return { fullPath: toPosixPath(fullPath), checkpoints };
  } catch {
    return { fullPath: toPosixPath(fullPath), checkpoints: [] };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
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
      hotReadFiles: [],
      delegations: { subagents: 0, swarmCalls: 0 },
      schemaWarning: null,
      isSubagent: false,
      health: { liveTokens: 0, liveTokensK: 0, approxCompactionLimitK: 512, totalSteps: 0, substantiveUserTurns: 0, friction: { hotEditedFiles: [], recentFailures: 0, thrashing: false } },
    };
  }

  const stat = statSync(transcriptPath);
  const entries = [];
  let nonEmptyLines = 0;
  let knownTypeCount = 0;
  for (const l of readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    nonEmptyLines += 1;
    try {
      const obj = JSON.parse(l);
      if (obj && typeof obj === 'object') {
        entries.push(obj);
        if (typeof obj.type === 'string' && KNOWN_TRANSCRIPT_TYPES.has(obj.type)) knownTypeCount += 1;
      }
    } catch {}
  }
  const schemaWarning =
    nonEmptyLines > 0 && knownTypeCount === 0
      ? `Unrecognized transcript format (${nonEmptyLines} non-empty line(s), 0 known event types); host log schema may have changed.`
      : null;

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
  let subagentDispatchCount = 0;
  let swarmCallCount = 0;
  const checkpointSteps = [];
  const allUserRequests = [];
  const allErrors = [];
  const rawCommands = [];
  const selfCommits = [];
  const transcriptCommitShaSet = new Set();
  const rawRepoWrites = [];
  const editCountsByPath = new Map();
  const readTurnsByPath = new Map();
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
        const turnGenerics = [];
        const turnOutcomes = [];
        const turnGenericByStep = new Map();
        let hasInterleavedBeforeOutcome = false;
        for (let j = i + 1; j < entries.length; j += 1) {
          const next = entries[j];
          if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break;
          if (next.type === 'GENERIC') {
            turnGenerics.push(next);
            turnOutcomes.push(next);
            if (typeof next.step_index === 'number' && !turnGenericByStep.has(next.step_index)) {
              turnGenericByStep.set(next.step_index, next);
            }
          } else if (next.type === 'ERROR_MESSAGE') {
            turnOutcomes.push(next);
          } else if (turnOutcomes.length === 0) {
            hasInterleavedBeforeOutcome = true;
          }
        }
        const hasTurnStepBase = typeof e.step_index === 'number';
        const allStepsExact = hasTurnStepBase && e.tool_calls.every((_, idx) => turnGenericByStep.has(e.step_index + 1 + idx));
        for (let k = 0; k < e.tool_calls.length; k += 1) {
          const tc = e.tool_calls[k];
          const paired = allStepsExact
            ? turnGenericByStep.get(e.step_index + 1 + k)
            : turnGenerics.length === e.tool_calls.length
              ? turnGenerics[k]
              : turnOutcomes.length === e.tool_calls.length
                ? (turnOutcomes[k].type === 'GENERIC' ? turnOutcomes[k] : null)
                : hasTurnStepBase && !hasInterleavedBeforeOutcome
                  ? turnGenericByStep.get(e.step_index + 1 + k) || null
                  : null;
          if (tc.name === 'invoke_subagent') {
            subagentDispatchCount += 1;
          } else if (tc.name === 'swarm') {
            swarmCallCount += 1;
          } else if (tc.name === 'edit_file' || tc.name === 'write_file') {
            const pRaw = unwrapToolArg(tc.args?.Path || '').trim();
            if (pRaw) {
              let displayRel = toPosixPath(pRaw);
              if (repoRoot && isAbsolute(pRaw) && normalizeComparePath(pRaw).startsWith(`${normRoot}/`)) {
                const rel = toPosixPath(relative(repoRoot, pRaw));
                if (rel && !rel.startsWith('..')) {
                  displayRel = rel;
                  rawRepoWrites.push({ step: e.step_index ?? i, rel });
                }
              }
              editCountsByPath.set(displayRel, (editCountsByPath.get(displayRel) || 0) + 1);
            }
          } else if (tc.name === 'read_file') {
            const pRaw = unwrapToolArg(tc.args?.Path || '').trim();
            if (pRaw && repoRoot && isAbsolute(pRaw) && normalizeComparePath(pRaw).startsWith(`${normRoot}/`)) {
              const rel = toPosixPath(relative(repoRoot, pRaw));
              if (rel && !rel.startsWith('..') && !/(?:^|\/)plan-ledger\.md$|(?:^|\/)\.gemini\/antigravity\/brain\//i.test(rel)) {
                const normRel = normalizeRepoRelKey(rel);
                let rec = readTurnsByPath.get(normRel);
                if (!rec) {
                  rec = { rel, turns: new Set(), calls: 0 };
                  readTurnsByPath.set(normRel, rec);
                }
                rec.turns.add(i);
                rec.calls += 1;
              }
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
            const cmdKey = normalizeCommandKey(cmd);
            rawCommands.push({
              startStep,
              startMs,
              summary: summary || cmd.slice(0, 72),
              cmd: cmd.length > 140 ? `${cmd.slice(0, 139)}…` : cmd,
              cmdKey,
              category: classifyCommandCategory(cmdKey),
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

  const candidateIgnorePaths = [
    ...rawRepoWrites.map((w) => w.rel),
    ...[...readTurnsByPath.values()].map((r) => r.rel),
  ];
  const ignoredSet = filterGitIgnoredPaths(gitIgnoreRoot, candidateIgnorePaths);
  const trackedWrites = rawRepoWrites.filter((w) => !ignoredSet.has(w.rel));
  const editedOrDirtyNorm = new Set([
    ...rawRepoWrites.map((w) => normalizeRepoRelKey(w.rel)),
    ...(Array.isArray(gitContext?.statusPorcelain)
      ? gitContext.statusPorcelain.flatMap((l) => extractPorcelainBothPaths(l).map((p) => normalizeRepoRelKey(p)))
      : []),
  ]);
  const hotReadFiles = [...readTurnsByPath.entries()]
    .filter(([normRel, r]) => r.turns.size >= 2 && !ignoredSet.has(r.rel) && !editedOrDirtyNorm.has(normRel))
    .sort((a, b) => (b[1].turns.size - a[1].turns.size) || (b[1].calls - a[1].calls) || a[1].rel.localeCompare(b[1].rel))
    .slice(0, 5)
    .map(([, r]) => ({ path: r.rel, turns: r.turns.size, reads: r.calls }));

  const firstFail = new Map();
  const recovered = new Map();
  const latestByKey = new Map();
  for (const c of rawCommands) {
    const key = c.cmdKey;
    if (c.category === 'verify' || c.status !== 'PASS') {
      latestByKey.delete(key);
      latestByKey.set(key, c);
    } else {
      latestByKey.delete(key);
    }
    if (c.status === 'FAIL') {
      if (!firstFail.has(key)) firstFail.set(key, c);
      recovered.delete(key);
    } else if (c.status === 'PASS' && firstFail.has(key) && c.startStep > firstFail.get(key).startStep) {
      recovered.delete(key);
      recovered.set(key, { failStep: firstFail.get(key).startStep, passStep: c.startStep, label: c.summary });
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
    return { step: c.startStep, startStep: c.startStep, summary: c.summary, cmd: c.cmd, cmdKey: c.cmdKey, category: c.category, status: c.status, exitCode: c.exitCode, tail: c.tail, stale: staleReasons.length > 0, staleReasons };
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
    hotReadFiles,
    delegations: { subagents: subagentDispatchCount, swarmCalls: swarmCallCount },
    schemaWarning,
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
