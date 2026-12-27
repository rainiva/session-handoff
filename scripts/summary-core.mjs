// Pure, zero-I/O, one-way leaf module for deterministic v3.2+ summary analysis and rendering.
// Imported only by scripts/lib/summary.mjs & scripts/lib/contract.mjs (never imports compact-watch.cjs or CLI modules).

export const MAX_DIRTY_HASH_FILES_LIMIT = 300;
export const MAX_SUMMARY_COMMITS = 100;
export const MAX_SUMMARY_FILES = 50;
export const MAX_SUMMARY_COMMANDS = 24;
export const MAX_HOP_SEC2_CHARS = 600;
export const MAX_SUMMARY_INTENT_BYTES = 3072;

const DOCS_BASENAME_RE = /^(?:README|CHANGELOG|LICENSE|LICENCE|CONTRIBUTING|AGENTS|CLAUDE|SKILL)(?:\.(?:md|markdown|rst|adoc))?$/i;
const DOCS_EXT_RE = /\.(?:md|markdown)$/i;

const EXPLICIT_COMMIT_REF_RE =
  /(?<![0-9a-zA-Z_])(?:commit|提交|sha)\s*[:：=]?\s*`?([0-9a-f]{7,40})`?(?![0-9a-fA-FxX_/#-]|(?:\.(?!\.))[A-Za-z0-9])/gi;
const CONTEXT_BRACKET_RE = /`([^`\r\n]+)`|\(([^()\r\n]+)\)|（([^（）\r\n]+)）/g;
const CONTEXT_HEX_TOKEN_RE =
  /(?<![0-9a-fA-FxX_/#-])(?<!\.[A-Za-z0-9])([0-9a-f]{7,40})(?![0-9a-fA-FxX_/#-])(?!(?:\.(?!\.))[A-Za-z0-9])/gi;

export function truncateUtf8Safe(str, maxBytes) {
  const s = String(str || '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const ellipsisBytes = Buffer.byteLength('…', 'utf8');
  const limit = Math.max(0, maxBytes - ellipsisBytes);
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  // Balance/strip dangling inline backtick so truncated excerpts never corrupt outer Markdown.
  const tickCount = (out.match(/`/g) || []).length;
  if (tickCount % 2 === 1) {
    const lastTick = out.lastIndexOf('`');
    if (lastTick !== -1) out = out.slice(0, lastTick).trimEnd();
  }
  return `${out.trimEnd()}…`;
}

function unquoteGitPath(raw) {
  const t = String(raw || '').trim();
  const unq = t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : t;
  return unq.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function extractPorcelainBothPaths(line) {
  const raw = String(line || '').slice(3).trim();
  if (!raw) return [];
  const arrow = raw.indexOf(' -> ');
  if (arrow !== -1) {
    const left = unquoteGitPath(raw.slice(0, arrow));
    const right = unquoteGitPath(raw.slice(arrow + 4));
    return [...new Set([left, right].filter(Boolean))];
  }
  const single = unquoteGitPath(raw);
  return single ? [single] : [];
}

export function isDocsOnlyPath(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.endsWith('/')) return false;
  if (DOCS_EXT_RE.test(norm)) return true;
  const slash = norm.lastIndexOf('/');
  const base = slash === -1 ? norm : norm.slice(slash + 1);
  return DOCS_BASENAME_RE.test(base);
}

export function parseNumstatOutput(stdout, maxFiles = MAX_SUMMARY_FILES) {
  const parsed = [];
  let insertions = 0;
  let deletions = 0;
  let binaryFiles = 0;

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const a = parts[0].trim();
    const b = parts[1].trim();
    const filePath = unquoteGitPath(parts.slice(2).join('\t'));
    if (!filePath) continue;
    const binary = a === '-' || b === '-';
    const ins = binary ? 0 : Number.parseInt(a, 10) || 0;
    const del = binary ? 0 : Number.parseInt(b, 10) || 0;
    if (binary) binaryFiles += 1;
    else {
      insertions += ins;
      deletions += del;
    }
    parsed.push({ path: filePath, insertions: ins, deletions: del, binary });
  }

  parsed.sort((x, y) => {
    const cx = x.binary ? -1 : x.insertions + x.deletions;
    const cy = y.binary ? -1 : y.insertions + y.deletions;
    if (cy !== cx) return cy - cx;
    return x.path.localeCompare(y.path);
  });

  const cap = Math.max(0, maxFiles);
  const files = parsed.slice(0, cap);
  return {
    filesChanged: parsed.length,
    insertions,
    deletions,
    binaryFiles,
    files,
    omittedFilesCount: Math.max(0, parsed.length - files.length),
  };
}

export function extractLedgerCommitRefs(ledgerParsed) {
  if (!ledgerParsed || !Array.isArray(ledgerParsed.sections)) return [];
  const seen = new Set();
  const refs = [];

  const addRef = (rawSha, itemPreview) => {
    const sha = String(rawSha || '').toLowerCase();
    if (sha.length < 7 || sha.length > 40 || seen.has(sha)) return;
    seen.add(sha);
    refs.push({ sha, itemPreview });
  };

  for (const sec of ledgerParsed.sections) {
    for (const itemText of Array.isArray(sec.doneItems) ? sec.doneItems : []) {
      const text = String(itemText || '');
      const preview = truncateUtf8Safe(text.replace(/\s+/g, ' ').trim(), 120);

      EXPLICIT_COMMIT_REF_RE.lastIndex = 0;
      for (const m of text.matchAll(EXPLICIT_COMMIT_REF_RE)) {
        // Reject explicit token if immediately part of a longer hex/UUID/path (>40 chars handled by lookahead).
        addRef(m[1], preview);
      }

      CONTEXT_BRACKET_RE.lastIndex = 0;
      for (const bm of text.matchAll(CONTEXT_BRACKET_RE)) {
        const inner = bm[1] ?? bm[2] ?? bm[3] ?? '';
        if (!inner) continue;
        CONTEXT_HEX_TOKEN_RE.lastIndex = 0;
        for (const tm of inner.matchAll(CONTEXT_HEX_TOKEN_RE)) {
          const tok = tm[1];
          // Require both at least one digit and one hex letter a-f to eliminate pure dates (20261227) & words (defaced).
          if (/[0-9]/.test(tok) && /[a-f]/i.test(tok)) addRef(tok, preview);
        }
      }
    }
  }
  return refs;
}

export function extractSection2Summary(markdownText, maxChars = MAX_HOP_SEC2_CHARS) {
  const md = String(markdownText || '');
  const m = md.match(/\r?\n---\r?\n\r?\n## 2\.\s+/) || md.match(/\r?\n---\r?\n## 2\.\s+/) || md.match(/^## 2\.\s+/m);
  if (!m || typeof m.index !== 'number') return '';
  const idx2 = m.index + m[0].indexOf('## 2.');
  const rawBody = md.slice(idx2).replace(/^## 2\.[^\r\n]*(?:\r?\n|$)/, '');
  const kept = [];
  for (const rawLine of rawBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^<!--\s*TODO/i.test(line)) continue;
    const cleaned = line.replace(/<!--\s*TODO[\s\S]*?-->/gi, '').trim();
    // Skip bullet lines whose entire payload was a TODO placeholder (e.g., `- **...**：`).
    if (!cleaned || /^-\s+\*\*[^*]+\*\*[：:]\s*$/.test(cleaned)) continue;
    kept.push(cleaned);
  }
  if (!kept.length) return '';
  const joined = kept.join('\n');
  if (joined.length <= maxChars) return joined;
  return truncateUtf8Safe(joined, Buffer.byteLength(joined.slice(0, maxChars), 'utf8'));
}

export function buildUserIntentHighlights(hopEntries, maxBytes = MAX_SUMMARY_INTENT_BYTES) {
  const seen = new Set();
  const out = [];
  let used = 0;

  for (const h of Array.isArray(hopEntries) ? hopEntries : []) {
    for (const raw of Array.isArray(h.userRequests) ? h.userRequests : []) {
      const tag = String(raw?.tag || '').trim();
      const excerpt = String(raw?.excerpt || '').trim();
      if (!excerpt || tag === 'root @ hop 0' || tag === '...') continue;
      if (excerpt.startsWith('...（')) continue;
      const key = excerpt.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const item = { hop: h.hop ?? h.hopIndex, step: raw?.step ?? null, excerpt: truncateUtf8Safe(excerpt, 240) };
      const bytes = Buffer.byteLength(`Hop #${item.hop}: ${item.excerpt}`, 'utf8') + 16;
      if (out.length === 0 || used + bytes <= maxBytes) {
        out.push(item);
        used += bytes;
      } else {
        return { items: out, truncated: true };
      }
    }
  }
  return { items: out, truncated: false };
}

export function aggregateCrossHopVerification(hopStreams, finalGit, maxCommands = MAX_SUMMARY_COMMANDS) {
  const streams = Array.isArray(hopStreams) ? hopStreams : [];
  const finalPorcelain = Array.isArray(finalGit?.statusPorcelain) ? [...finalGit.statusPorcelain].sort() : [];
  const finalHashes = finalGit?.dirtyFileHashes && typeof finalGit.dirtyFileHashes === 'object' ? finalGit.dirtyFileHashes : {};
  const finalHeadSha = finalGit?.headSha || null;

  const firstFail = new Map();
  const recovered = new Map();
  const latestByCmdKey = new Map();
  let otherPassedCount = 0;

  for (let i = 0; i < streams.length; i += 1) {
    const hs = streams[i];
    const laterStreams = streams.slice(i + 1);
    const laterHopHasWrites = laterStreams.some((x) => (x.trackedWriteCount || 0) > 0);
    const laterHopTranscriptMissing = laterStreams.some((x) => !x.transcriptAvailable);

    const cmds = Array.isArray(hs.commands) ? [...hs.commands].sort((a, b) => (a.startStep ?? 0) - (b.startStep ?? 0)) : [];
    for (const c of cmds) {
      const cmdKey = String(c.cmdKey || c.cmd || '').trim().toLowerCase();
      if (!cmdKey) continue;
      const category = c.category === 'other' ? 'other' : 'verify';
      const status = c.status || 'UNKNOWN';
      if (category === 'other' && status === 'PASS') {
        otherPassedCount += 1;
        latestByCmdKey.delete(cmdKey);
        if (firstFail.has(cmdKey)) {
          const ff = firstFail.get(cmdKey);
          const curStep = c.startStep ?? c.step ?? null;
          const afterFail = hs.hopIndex > ff.hopIndex || (hs.hopIndex === ff.hopIndex && (curStep ?? 0) > (ff.step ?? 0));
          if (afterFail) {
            recovered.delete(cmdKey);
            recovered.set(cmdKey, {
              failHop: ff.hop,
              failStep: ff.step,
              passHop: hs.hop ?? hs.hopIndex,
              passStep: curStep,
              label: c.summary || c.cmd || cmdKey,
              cmd: c.cmd || cmdKey,
            });
          }
        }
        continue;
      }
      const entry = {
        hopIndex: hs.hopIndex,
        hop: hs.hop ?? hs.hopIndex,
        isCurrent: Boolean(hs.isCurrent),
        step: c.startStep ?? c.step ?? null,
        summary: c.summary || c.cmd || cmdKey,
        cmd: c.cmd || cmdKey,
        cmdKey,
        status,
        exitCode: c.exitCode ?? null,
        tail: c.tail || '',
        internalStale: Boolean(c.stale),
        internalStaleReasons: Array.isArray(c.staleReasons) ? [...c.staleReasons] : [],
        hopRef: hs,
        laterHopHasWrites,
        laterHopTranscriptMissing,
      };
      latestByCmdKey.delete(cmdKey);
      latestByCmdKey.set(cmdKey, entry);

      if (entry.status === 'FAIL') {
        if (!firstFail.has(cmdKey)) firstFail.set(cmdKey, entry);
        // Revoke any earlier recovery when a later hop fails again.
        recovered.delete(cmdKey);
      } else if (entry.status === 'PASS' && firstFail.has(cmdKey)) {
        const ff = firstFail.get(cmdKey);
        const afterFail = entry.hopIndex > ff.hopIndex || (entry.hopIndex === ff.hopIndex && (entry.step ?? 0) > (ff.step ?? 0));
        if (afterFail) {
          recovered.delete(cmdKey);
          recovered.set(cmdKey, {
            failHop: ff.hop,
            failStep: ff.step,
            passHop: entry.hop,
            passStep: entry.step,
            label: entry.summary,
            cmd: entry.cmd,
          });
        }
      }
    }
  }

  const allFailed = [];
  const allFresh = [];
  const allStale = [];

  for (const e of latestByCmdKey.values()) {
    const base = {
      hop: e.hop,
      step: e.step,
      summary: e.summary,
      cmd: e.cmd,
      status: e.status,
      exitCode: e.exitCode,
      tail: e.tail,
    };
    if (e.status !== 'PASS') {
      allFailed.push({ ...base, stale: e.internalStale, staleReasons: e.internalStaleReasons });
      continue;
    }

    if (e.isCurrent) {
      if (!e.internalStale) {
        allFresh.push(base);
      } else {
        allStale.push({
          ...base,
          staleReasons: e.internalStaleReasons,
          changedFilesSinceHop: [],
          changedFilesCount: 0,
          docsOnlyChange: false,
        });
      }
      continue;
    }

    const hs = e.hopRef;
    const hopPorcelain = Array.isArray(hs.statusPorcelain) ? [...hs.statusPorcelain].sort() : [];
    const bothClean = hopPorcelain.length === 0 && finalPorcelain.length === 0;
    const sameDirty =
      Boolean(hs.dirtyFileHashes && typeof hs.dirtyFileHashes === 'object') &&
      hopPorcelain.length <= MAX_DIRTY_HASH_FILES_LIMIT &&
      finalPorcelain.length <= MAX_DIRTY_HASH_FILES_LIMIT &&
      JSON.stringify(hopPorcelain) === JSON.stringify(finalPorcelain) &&
      JSON.stringify(hs.dirtyFileHashes) === JSON.stringify(finalHashes);
    const sameHead = Boolean(hs.headSha && finalHeadSha && hs.headSha === finalHeadSha);

    const reasons = [...e.internalStaleReasons];
    if (!sameHead) reasons.push('head_advanced_since_hop');
    if (!(bothClean || sameDirty)) reasons.push('working_tree_changed_since_hop');
    if (e.laterHopHasWrites) reasons.push('later_hop_tracked_writes');
    if (e.laterHopTranscriptMissing) reasons.push('later_hop_transcript_missing');

    if (reasons.length === 0) {
      allFresh.push(base);
    } else {
      const changedAll = Array.isArray(hs.changedFilesSinceHop) ? hs.changedFilesSinceHop : [];
      const docsOnlyChange = Boolean(
        !e.internalStale &&
          hs.changedFilesKnown === true &&
          !e.laterHopTranscriptMissing &&
          changedAll.length > 0 &&
          changedAll.every(isDocsOnlyPath),
      );
      allStale.push({
        ...base,
        staleReasons: [...new Set(reasons)],
        changedFilesSinceHop: changedAll.slice(0, 15),
        changedFilesCount: changedAll.length,
        docsOnlyChange,
      });
    }
  }

  // Output clipping priority: failedOrIncomplete > freshPass > newest stalePass (never drop FAIL before stale; guard against JS slice(-0)).
  const cap = Math.max(1, maxCommands);
  const takeTail = (arr, n) => (n > 0 ? arr.slice(-n) : []);
  const failedOrIncomplete = takeTail(allFailed, cap);
  let remaining = Math.max(0, cap - failedOrIncomplete.length);
  const freshPass = takeTail(allFresh, remaining);
  remaining = Math.max(0, remaining - freshPass.length);
  const stalePass = takeTail(allStale, remaining);

  const totalUnique = allFailed.length + allFresh.length + allStale.length;
  const keptTotal = failedOrIncomplete.length + freshPass.length + stalePass.length;
  return {
    freshPass,
    stalePass,
    failedOrIncomplete,
    recoveredFailures: [...recovered.values()].slice(-10),
    otherPassedCount,
    totalUniqueCommands: totalUnique,
    omittedCommandCount: Math.max(0, totalUnique - keptTotal),
  };
}

export function buildEvidenceBoundaries(summary) {
  const proven = [];
  const historical = [];
  const unverified = [];
  const warnings = [...(summary.warnings || [])];

  const git = summary.git || {};
  const ledger = summary.ledger || {};
  const ver = summary.verification || {};
  const chain = summary.chain || {};

  // 1. Proven at final state
  if (git.isGitRepo && git.headSha) {
    if (git.baseSource === 'explicit_since' || git.baseSource === 'hop0_first_transcript_commit_parent' || git.baseSource === 'current_session_first_commit_parent' || git.baseSource === 'root_handoff_head' || git.baseSource === 'earliest_readable_handoff_head') {
      const rangeLabel = git.baseIsEmptyTree ? `(root)..${git.headShort}` : `${String(git.baseSha || '').slice(0, 7)}..${git.headShort}`;
      proven.push(`Git 净变更 ${rangeLabel}（${git.totalCommitCount} 笔提交，${git.netDiff?.filesChanged ?? 0} 个文件，+${git.netDiff?.insertions ?? 0}/-${git.netDiff?.deletions ?? 0}）`);
    } else {
      proven.push(`当前 Git HEAD：${git.branch || '(detached)'} @ ${git.headShort}`);
    }
  }
  if (ver.freshPass?.length > 0) {
    proven.push(`当前末态实跑有效通过 ${ver.freshPass.length} 项：${ver.freshPass.slice(0, 4).map((c) => c.summary).join('、')}${ver.freshPass.length > 4 ? ' 等' : ''}`);
  }
  if (ledger.exists && ledger.completionState === 'COMPLETE') {
    proven.push(`plan-ledger.md 全部核销（已完成 ${ledger.doneCount}，退场 ${ledger.droppedCount}，未完成 0）`);
  }

  // 2. Historical / stale
  if (ver.stalePass?.length > 0) {
    const docsOnly = ver.stalePass.filter((c) => c.docsOnlyChange).length;
    const codeChanged = ver.stalePass.length - docsOnly;
    const parts = [];
    if (codeChanged > 0) parts.push(`${codeChanged} 项后续有代码或状态变动未复验`);
    if (docsOnly > 0) parts.push(`${docsOnly} 项仅后续有文档变更未复验`);
    historical.push(`历史曾通过但末态已过期 ${ver.stalePass.length} 项（${parts.join('，')}），禁止视作当前已验证`);
  }
  if (git.baseSource === 'hop0_first_transcript_commit_parent' || git.baseSource === 'current_session_first_commit_parent') {
    historical.push('Git 起点自首个日志实录提交推算；若该提交前存在手工终端提交，请用 --since <rev> 指定精确起点');
  } else if (git.baseSource === 'root_handoff_head') {
    historical.push('Git 起点为 Hop 0 交接基线，Hop 0 交接前的提交未纳入本 diff 范围（可用 --since <rev> 补齐）');
  } else if (git.baseSource === 'earliest_readable_handoff_head') {
    historical.push('由于早期交接文件缺失，Git 起点退回至最早可读交接跳，更早提交未纳入');
  }

  // 3. Unverified / incomplete / risks
  if (ver.failedOrIncomplete?.length > 0) {
    const msg = `存在 ${ver.failedOrIncomplete.length} 项失败或未完结命令（${ver.failedOrIncomplete.map((c) => `${c.summary}:${c.status}`).join('、')}）`;
    unverified.push(msg);
    warnings.push(msg);
  }
  if (ver.freshPass?.length === 0) {
    unverified.push('当前末态无有效 FRESH PASS 实跑验证记录');
  }
  if (git.uncommitted?.count > 0) {
    const msg = `工作区尚有 ${git.uncommitted.count} 项未提交改动（未计入已提交 diff）`;
    unverified.push(msg);
    warnings.push(msg);
  }
  if (ledger.exists && ledger.completionState === 'INCOMPLETE') {
    const msg =
      ledger.totalCount === 0 && ledger.unmarkedCount === 0 && !ledger.unparsedFallback
        ? '总账仅含置顶排雷（0 条任务条目），无可核销任务'
        : `总账尚未闭环：未完成 ${ledger.openCount} 项、未标状态 ${ledger.unmarkedCount} 项${ledger.unparsedFallback ? '（存在未规范格式）' : ''}`;
    unverified.push(msg);
    warnings.push(msg);
  } else if (!ledger.exists) {
    unverified.push('未检测到 plan-ledger.md（无形式化任务总账可核销）');
  }
  if (ledger.phantomCommitRefs?.length > 0) {
    const msg = `总账 [x] 条目中存在 ${ledger.phantomCommitRefs.length} 个幽灵/非祖先提交引用：${ledger.phantomCommitRefs.map((r) => r.sha).join(', ')}`;
    unverified.push(msg);
    warnings.push(msg);
  }
  if (git.otherBranchCommits?.length > 0 && git.attributionMode === 'split_by_chain_evidence') {
    const msg = `共享分支告警：区间内包含 ${git.otherBranchCommits.length} 笔未出现在本链日志/总账的同分支提交（并行窗口或手工提交），切勿将外部提交误归本任务`;
    unverified.push(msg);
    warnings.push(msg);
  }
  const delSub = chain.delegations?.subagents || 0;
  const delSwarm = chain.delegations?.swarmCalls || 0;
  if ((delSub > 0 || delSwarm > 0) && (git.otherBranchCommits?.length > 0 || ver.freshPass?.length === 0)) {
    const parts = [delSub > 0 && `子代理 ×${delSub}`, delSwarm > 0 && `Swarm ×${delSwarm}`].filter(Boolean);
    const msg = `多代理协作提示：本链曾派发 ${parts.join('、')}；其独立执行的提交、分支合并或验证命令不在主窗口日志中，请结合实际情况核对未归属提交与验证覆盖`;
    unverified.push(msg);
    warnings.push(msg);
  }
  if (git.baseSource === 'history_rewritten') {
    const msg = '检测到分支历史改写（rebase/amend），无法构造可信累计 git diff，请传 --since <rev>';
    unverified.push(msg);
    warnings.push(msg);
  }
  if (chain.chainGaps?.length > 0) {
    unverified.push(`交接链存在 ${chain.chainGaps.length} 处文件/日志缺口（详见 chainGaps）`);
  }
  if (!git.isGitRepo || !git.headSha) {
    unverified.push('非 Git 仓库或无提交历史，跳过 Git diff 与总账提交核验');
  }

  return {
    provenAtFinalState: proven.length ? proven : ['无已验证的末态代码/测试交付项'],
    historicalOrStale: historical.length ? historical : ['无过期或受限的历史范围项'],
    unverifiedOrIncomplete: unverified.length ? unverified : ['无明显未闭环或缺口项'],
    commitRefsVerified: Boolean(git.isGitRepo && git.headSha),
    confidenceWarnings: [...new Set(warnings)],
  };
}

export function renderSummaryMarkdown(summary) {
  const { chain, git, ledger, verification: ver, evidenceBoundaries: eb } = summary;
  const lines = [
    `# 全链路成果汇总（确定性证据报告 · ${summary.generatedAt}）`,
    '',
    `- **交接链概览**：共 **${chain.hopCount}** 跳（当前 \`#${chain.currentHop}\`）${chain.rootTitle ? ` | 主题：${chain.rootTitle}` : ''}${chain.rootConversationId ? ` | 根会话：\`${chain.rootConversationId}\`` : ''}`,
    `- **总账完结状态**：\`${ledger.completionState}\`${ledger.exists ? `（${ledger.summaryLine}）` : '（未建 plan-ledger.md）'}`,
  ];

  if (git.isGitRepo) {
    const rangeTxt = git.baseIsEmptyTree
      ? `(root)..${git.headShort || '(no-head)'}`
      : git.baseSha
        ? `${git.baseSha.slice(0, 7)}..${git.headShort || '(no-head)'}`
        : `HEAD@${git.headShort || '(no-commits)'}`;
    lines.push(`- **Git 基线与工作区**：分支 \`${git.branch || '(detached)'}\` | 范围 \`${rangeTxt}\`（来源：\`${git.baseSource}\`）| 未提交：${git.uncommitted.count === 0 ? '干净（0 项）' : `**${git.uncommitted.count} 项**`}`);
  } else {
    lines.push(`- **工作区**：\`${git.cwd}\`（非 Git 仓库）`);
  }

  if (eb.confidenceWarnings.length > 0) {
    lines.push('', '## ⚠ 可信度与风险告警');
    for (const w of eb.confidenceWarnings) lines.push(`- ${w}`);
  }

  lines.push('', '## 1. Git 实绩与变更统计');
  if (!git.isGitRepo || !git.headSha) {
    lines.push('- 当前目录无可用 Git 提交历史。');
  } else if (git.baseSource === 'history_rewritten' || git.baseSource === 'none') {
    lines.push(`- 无法自动确定可信累计提交范围（\`baseSource=${git.baseSource}\`）；如需精确累计统计请传入 \`--since <rev>\`。`);
  } else {
    const nd = git.netDiff;
    lines.push(`- **区间累计**：共 **${git.totalCommitCount}** 笔提交，净变动 **${nd.filesChanged}** 个文件（\`+${nd.insertions} / -${nd.deletions}\`${nd.binaryFiles > 0 ? `，含 ${nd.binaryFiles} 个二进制文件` : ''}）`);
    if (git.attributionMode === 'split_by_chain_evidence') {
      lines.push(`- **共享分支提交归属**：本链实录 **${git.chainAuthoredCommits.length}** 笔 | 同分支未归属/外部 **${git.otherBranchCommits.length}** 笔`);
    }
    if (git.commits.length > 0) {
      const shownLabel = git.totalCommitCount > git.commits.length ? `（展示最新 ${git.commits.length}/${git.totalCommitCount} 笔）` : '';
      lines.push('', `### 提交列表${shownLabel}`);
      if (git.attributionMode === 'split_by_chain_evidence' && git.otherBranchCommits.length > 0) {
        lines.push('**本链实录提交**：');
        for (const c of git.chainAuthoredCommits) lines.push(`- \`${c.shortSha}\` ${c.subject}`);
        lines.push('', '**同分支外部/未实录提交（注意区分，勿误算为本任务）**：');
        for (const c of git.otherBranchCommits) lines.push(`- \`${c.shortSha}\` ${c.subject}`);
      } else {
        for (const c of git.commits) lines.push(`- \`${c.shortSha}\` ${c.subject}`);
      }
    }
    if (git.chainAuthoredFiles?.length > 0 && git.otherBranchCommits?.length > 0) {
      lines.push('', `### 本链实录提交触达文件（共 ${git.chainAuthoredFiles.length} 个）`);
      for (const f of git.chainAuthoredFiles.slice(0, MAX_SUMMARY_FILES)) lines.push(`- \`${f}\``);
      if (git.chainAuthoredFiles.length > MAX_SUMMARY_FILES) lines.push(`- ...（其余 ${git.chainAuthoredFiles.length - MAX_SUMMARY_FILES} 个文件已省略）`);
    }
    if (nd.files.length > 0) {
      lines.push('', `### 区间净变动文件 Top ${nd.files.length}${nd.omittedFilesCount > 0 ? `（另有 ${nd.omittedFilesCount} 个省略）` : ''}`);
      for (const f of nd.files) {
        lines.push(`- \`${f.path}\`：${f.binary ? 'binary' : `+${f.insertions} / -${f.deletions}`}`);
      }
    }
    if (git.perHopCommits.length > 1) {
      lines.push('', '### 按跳次提交归因');
      for (const ph of git.perHopCommits) {
        const note = ph.boundaryStatus !== 'ok' ? ` [${ph.boundaryStatus}]` : '';
        lines.push(`- **Hop #${ph.hop}**${ph.slug ? ` (${ph.slug})` : ''}：${ph.commits.length} 笔提交${note}`);
      }
    }
  }
  if (git.uncommitted?.count > 0) {
    lines.push('', `### 未提交工作区改动（${git.uncommitted.count} 项，尚未提交）`, '```text', ...git.uncommitted.statusPorcelain.slice(0, 40), '```');
  }

  lines.push('', '## 2. 总账全量核销与关键排雷');
  if (!ledger.exists) {
    lines.push('- 未检测到 `plan-ledger.md`。');
  } else {
    lines.push(`- ${ledger.summaryLine}`);
    if (ledger.phantomCommitRefs.length > 0) {
      lines.push(`- **⚠ 幽灵/非祖先提交引用（${ledger.phantomCommitRefs.length}）**：${ledger.phantomCommitRefs.map((r) => `\`${r.sha}\``).join('、')}`);
    }
    for (const w of ledger.waves) {
      lines.push('', `### ${w.name}（完成 ${w.doneCount} | 退场 ${w.droppedCount} | 未完成 ${w.openCount + w.unmarkedCount}）`);
      for (const it of w.doneItems) lines.push(it);
      for (const it of w.droppedItems) lines.push(it);
      for (const it of w.openItems) lines.push(it.text);
    }
    if (ledger.pinnedNotesText) {
      lines.push('', '### 置顶关键拍板与排雷', ledger.pinnedNotesText);
    }
  }

  const sec2Hops = chain.hops.filter((h) => h.section2Summary);
  if (sec2Hops.length > 0 || chain.userIntentHighlights?.length > 0) {
    lines.push('', '## 3. 各跳收尾脉络与需求演进');
    for (const h of sec2Hops) {
      lines.push('', `### Hop #${h.hop}${h.slug ? ` (${h.slug})` : ''}`, h.section2Summary);
    }
    if (chain.userIntentHighlights?.length > 0) {
      lines.push('', '### 实质用户诉求亮点');
      for (const u of chain.userIntentHighlights) lines.push(`- \`[Hop #${u.hop}${u.step !== null ? ` step ${u.step}` : ''}]\` ${u.excerpt}`);
    }
  }

  lines.push('', '## 4. 全链路实跑验证证据（末态保鲜分级）');
  lines.push(`### 当前末态有效通过（FRESH PASS：${ver.freshPass.length} 项）`);
  if (ver.freshPass.length === 0) lines.push('- 无');
  else for (const c of ver.freshPass) lines.push(`- \`[Hop #${c.hop} step ${c.step}]\` \`PASS(exit ${c.exitCode ?? 0})\` ${c.summary}${c.tail ? ` → \`${c.tail.replace(/`/g, "'")}\`` : ''}`);

  lines.push('', `### 历史曾通过但末态已过期（STALE：${ver.stalePass.length} 项，禁止当作当前已验证）`);
  if (ver.stalePass.length === 0) lines.push('- 无');
  else {
    for (const c of ver.stalePass) {
      const kindTag = c.docsOnlyChange
        ? `**[STALE: 仅文档变更 (${c.changedFilesSinceHop.slice(0, 3).join(', ')})]**`
        : `**[STALE: ${c.staleReasons.join(', ')}${c.changedFilesSinceHop.length ? ` (${c.changedFilesSinceHop.slice(0, 3).join(', ')})` : ''}]**`;
      lines.push(`- \`[Hop #${c.hop} step ${c.step}]\` ${kindTag} ${c.summary}`);
    }
  }

  lines.push('', `### 失败或未完结（FAIL / INCOMPLETE：${ver.failedOrIncomplete.length} 项）`);
  if (ver.failedOrIncomplete.length === 0) lines.push('- 无');
  else for (const c of ver.failedOrIncomplete) lines.push(`- \`[Hop #${c.hop} step ${c.step}]\` \`${c.status}${c.exitCode !== null ? `(exit ${c.exitCode})` : ''}\` ${c.summary}${c.tail ? ` → \`${c.tail.replace(/`/g, "'")}\`` : ''}`);

  if (ver.omittedCommandCount > 0) lines.push('', `- *注：按 FAIL > FRESH > STALE 优先级裁剪，已省略 ${ver.omittedCommandCount} 条更早命令记录。*`);
  if (ver.recoveredFailures.length > 0) {
    lines.push('', '### 跨跳踩坑→修通记录');
    for (const r of ver.recoveredFailures) lines.push(`- \`Hop #${r.failHop} step ${r.failStep} (FAIL) → Hop #${r.passHop} step ${r.passStep} (PASS)\`：${r.label}`);
  }

  lines.push(
    '',
    '## 5. 证据边界（确定性机检结论，禁软化改写）',
    `- **已实跑证明**：${eb.provenAtFinalState.join('；')}`,
    `- **历史/受限范围**：${eb.historicalOrStale.join('；')}`,
    `- **未验证或未闭环边界**：${eb.unverifiedOrIncomplete.join('；')}`,
    '',
  );
  return lines.join('\n');
}
