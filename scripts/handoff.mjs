#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { collectGitSnapshot, runGit } from './lib/git.mjs';
import {
  adoptLedgerForResume,
  advanceReminderWatermarkAfterCollect,
  buildNextStatePreservingSameTranscript,
  buildStartupPrompt,
  CLEANUP_SUMMARY_SEED_RE,
  ENTRY_SCRIPT_PATH,
  extractReferencedRepoFiles,
  inspectHandoffBaseline,
  listSessionArtifacts,
  parseHandoffContract,
  parseHandoffTitle,
  readSessionLedger,
  renderHandoffMarkdown,
  resolveContextPaths,
  resolveOutputPath,
  safeRealpath,
  sanitizeSlug,
} from './lib/contract.mjs';
import { extractTranscriptProvenance, peekParentHeadShaFromTranscript } from './lib/transcript.mjs';
import { fetchConversationMetadata, runCleanup, runFinish, runLaunch } from './lib/conversation.mjs';
import { runSummary } from './lib/summary.mjs';

export {
  extractReferencedRepoFiles,
  extractTranscriptProvenance,
  inspectHandoffBaseline,
  parseHandoffContract,
  runCleanup,
  runFinish,
  runLaunch,
  runSummary,
};

const require = createRequire(import.meta.url);
const compactWatch = require('./compact-watch.cjs');
const { toPosixPath, normalizeComparePath, toFileUri } = compactWatch;

const BOOLEAN_FLAGS = new Set([
  'dry-run', 'allow-no-project', 'off', 'force', 'no-adopt', 'skip-preflight', 'allow-todo', 'allow-unignored', 'help',
  'no-baton', 'no-pin', 'archive-old', 'no-archive-old', 'archive-self', 'apply', 'all-projects', 'full-json',
]);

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

export async function runCollect(flags = {}, env = process.env, deps = {}) {
  const ctx = resolveContextPaths(flags, env);
  const git = collectGitSnapshot(ctx.cwd, { baseHeadSha: peekParentHeadShaFromTranscript(ctx.transcriptPath) });
  if (git.isGitRepo && git.gitErrors.length > 0) {
    throw new Error(`Refusing to create handoff with incomplete Git snapshot: ${git.gitErrors.join('; ')}`);
  }
  const transcript = extractTranscriptProvenance(ctx.transcriptPath, git);
  const artifacts = listSessionArtifacts(ctx.artifactDir);
  const ledgerInfo = readSessionLedger(ctx);
  const { data: convInfo, warning: metadataWarning } = await fetchConversationMetadata(ctx.conversationId, env, deps.fetch, { timeoutMs: 800, returnMeta: true });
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
  const hasPinnedNotes = Boolean(ledgerInfo.exists && ledgerInfo.parsed?.pinnedNotesText);
  const summary = {
    compactions: transcript.compactions,
    hasPinnedNotes,
    openLedgerCount: ledgerInfo.exists && ledgerInfo.parsed ? ledgerInfo.parsed.openCount + (ledgerInfo.parsed.unmarkedCount || 0) : 0,
    dirtyCount: git.statusPorcelain.length,
    staleCommands: transcript.commandEvidence.filter((c) => c.stale).map((c) => ({ step: c.step, summary: c.summary, status: c.status })),
    failedCommands: transcript.commandEvidence
      .filter((c) => c.status === 'FAIL' || c.status === 'RUNNING' || c.status === 'CANCELED')
      .map((c) => ({ step: c.step, summary: c.summary, status: c.status })),
    hotReadFiles: transcript.hotReadFiles || [],
    requiresCheckpointReview: transcript.compactions >= 2 && !hasPinnedNotes,
    ...(metadataWarning ? { metadataWarning } : {}),
    ...(transcript.schemaWarning ? { schemaWarning: transcript.schemaWarning } : {}),
  };
  return { handoffPath: toPosixPath(outPath), handoffUri: toFileUri(outPath), gitCleanAfterWrite, summary, contract, startupPrompt: buildStartupPrompt(outPath, contract) };
}

function formatCollectCliOutput(res, fullJson = false) {
  if (fullJson) return res;
  const ws = res.contract?.workspace || {};
  const { statusPorcelain, dirtyFileHashes, ...slimWorkspace } = ws;
  return {
    handoffPath: res.handoffPath,
    handoffUri: res.handoffUri,
    gitCleanAfterWrite: res.gitCleanAfterWrite,
    summary: res.summary,
    contract: {
      ...res.contract,
      workspace: { ...slimWorkspace, dirtyCount: Array.isArray(statusPorcelain) ? statusPorcelain.length : 0 },
    },
    startupPrompt: res.startupPrompt,
  };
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
    ...(transcript.schemaWarning ? { schemaWarning: transcript.schemaWarning } : {}),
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
    if (command === 'collect') return void process.stdout.write(`${JSON.stringify(formatCollectCliOutput(await runCollect(flags), Boolean(flags['full-json'])), null, 2)}\n`);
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
    process.stdout.write('session-handoff deterministic CLI (v4.0)\nCommands:\n  collect [--cwd <dir>] [--slug <topic>] [--out <path>] [--full-json]\n  resume  <handoff-file> [--cwd <dir>] [--artifact-dir <dir>] [--force] [--no-adopt]\n  launch  <handoff-file> [--model <id>] [--title <str>] [--dry-run] [--skip-preflight] [--allow-todo] [--no-pin] [--archive-old] [--no-archive-old] [--no-baton]\n  summary [--since <rev>] [--handoff <path>] [--cwd <dir>] [--out <path>] [--format json|md] [--allow-unignored]\n  finish  [--apply] [--force] [--archive-old] [--archive-self] [--conversation-id <id>] [--project-id <id>]\n  cleanup [--apply] [--project-id <id>] [--all-projects]\n  prompt  <handoff-file>\n  status  [--transcript <path>] [--artifact-dir <dir>]\n  mute    [--off]\n');
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && normalizeComparePath(safeRealpath(process.argv[1])) === normalizeComparePath(safeRealpath(ENTRY_SCRIPT_PATH))) await main();
