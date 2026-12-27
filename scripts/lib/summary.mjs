import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import {
  aggregateCrossHopVerification,
  buildEvidenceBoundaries,
  buildUserIntentHighlights,
  extractLedgerCommitRefs,
  extractPorcelainBothPaths,
  MAX_SUMMARY_COMMANDS,
  MAX_SUMMARY_COMMITS,
  MAX_SUMMARY_FILES,
  MAX_SUMMARY_INTENT_BYTES,
  parseNumstatOutput,
  renderSummaryMarkdown,
} from '../summary-core.mjs';
import {
  collectGitSnapshot,
  parseGitLogEntries,
  runGit,
  verifyGitCommitRefs,
} from './git.mjs';
import {
  readSessionLedger,
  requireNonBooleanFlags,
  resolveContextPaths,
  resolveOutputPath,
  walkHandoffChain,
} from './contract.mjs';
import { extractTranscriptProvenance } from './transcript.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../compact-watch.cjs');
const { toPosixPath, toFileUri } = compactWatch;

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
  if (currentTranscript.schemaWarning) {
    warnings.push(currentTranscript.schemaWarning);
  }

  const chainWalk = walkHandoffChain(ctx, currentTranscript, flags);
  const chainGaps = [...chainWalk.chainGaps];
  const hops = [];

  // Batch ancestor hop HEAD commit timestamps in a single `git log --no-walk` instead of N subprocesses.
  const hopHeadTsBySha = new Map();
  if (finalGit.isGitRepo && finalGit.repoRoot) {
    const uniqueAncestorHeads = [
      ...new Set(
        chainWalk.ancestorEntries
          .map((ae) => String(ae.contract.workspace?.headSha || '').trim())
          .filter((sha) => /^[0-9a-f]{4,40}$/i.test(sha)),
      ),
    ];
    if (uniqueAncestorHeads.length > 0) {
      const tsRes = runGit(finalGit.repoRoot, ['log', '--no-walk', '--ignore-missing', '--format=%H %ct', ...uniqueAncestorHeads, '--']);
      if (tsRes.ok) {
        for (const line of tsRes.stdout.split(/\r?\n/)) {
          const [sha, secStr] = line.trim().split(/\s+/);
          const sec = Number(secStr);
          if (sha && Number.isFinite(sec) && sec > 0) hopHeadTsBySha.set(sha.toLowerCase(), sec * 1000);
        }
      }
    }
  }
  const resolveHopHeadTsMs = (rawSha) => {
    const key = String(rawSha || '').trim().toLowerCase();
    if (!key) return null;
    if (hopHeadTsBySha.has(key)) return hopHeadTsBySha.get(key);
    if (key.length < 40) {
      let matched = null;
      for (const [fullSha, ts] of hopHeadTsBySha.entries()) {
        if (fullSha.startsWith(key)) {
          if (matched !== null) return null;
          matched = ts;
        }
      }
      return matched;
    }
    return null;
  };

  for (let i = 0; i < chainWalk.ancestorEntries.length; i += 1) {
    const ae = chainWalk.ancestorEntries[i];
    const c = ae.contract;
    const hopTranscriptPath = c.source?.transcriptPath || null;
    let hopProv = null;
    if (hopTranscriptPath && existsSync(hopTranscriptPath)) {
      const hopHeadCommitTsMs = resolveHopHeadTsMs(c.workspace?.headSha);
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
      if (hopProv?.schemaWarning) warnings.push(`Hop #${c.lineage?.hop ?? i}: ${hopProv.schemaWarning}`);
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
      delegations: hopProv?.delegations || { subagents: 0, swarmCalls: 0 },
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
      delegations: currentTranscript.delegations || { subagents: 0, swarmCalls: 0 },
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

  const earliestContract = chainWalk.ancestorEntries[0]?.contract || chainWalk.currentContractMeta?.contract || null;
  const candidateLedgerRefs = ledgerInfo.exists && lp ? extractLedgerCommitRefs(lp) : [];
  const allTranscriptShas = hops.flatMap((h) => h.transcriptCommitShas || []);
  const allHeadRefQueries = [
    ...allTranscriptShas,
    ...candidateLedgerRefs.map((r) => r.sha),
    ...hops.map((h) => h.headSha).filter(Boolean),
    earliestContract?.lineage?.rootHeadSha,
    earliestContract?.workspace?.headSha,
  ].filter(Boolean);
  const verifiedRefMap =
    finalGit.isGitRepo && finalGit.headSha
      ? verifyGitCommitRefs(finalGit.repoRoot, allHeadRefQueries, 'HEAD')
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

  const hop0RawShas = hops[0]?.transcriptCommitShas || [];
  const hop0VerifiedCommits = [];
  if (repoRoot && finalGit.headSha && hop0RawShas.length > 0) {
    const hop0HeadInfo = hops[0].headSha ? verifiedRefMap.get(hops[0].headSha.toLowerCase()) : null;
    const hop0Upper = hop0HeadInfo?.isAncestor ? hops[0].headSha : 'HEAD';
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
        const info = verifiedRefMap.get(anchor.sha.toLowerCase());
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
      let prevBoundary = baseSha;
      let prevIsEmpty = baseIsEmptyTree;
      for (const h of hops) {
        const hv = h.headSha ? verifiedRefMap.get(h.headSha.toLowerCase()) : null;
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
      const hv = verifiedRefMap.get(h.headSha.toLowerCase());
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
  const delegations = hops.reduce(
    (acc, h) => ({
      subagents: acc.subagents + (h.delegations?.subagents || 0),
      swarmCalls: acc.swarmCalls + (h.delegations?.swarmCalls || 0),
    }),
    { subagents: 0, swarmCalls: 0 },
  );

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
      delegations,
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
