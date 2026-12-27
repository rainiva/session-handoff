#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COPY_ITEMS = ['scripts', 'tests', 'config.json', 'hooks.json', 'plugin.json'];

// Production-only coverage floors (test files excluded via --test-coverage-include=scripts/*).
const COVERAGE_THRESHOLDS = Object.freeze({
  'scripts/compact-watch.cjs': { line: 96, branch: 90, funcs: 98 },
  'scripts/handoff.mjs': { line: 92, branch: 83, funcs: 95 },
  'scripts/summary-core.mjs': { line: 92, branch: 83, funcs: 95 },
});

const MUTANTS = Object.freeze([
  // compact-watch.cjs (M01..M09)
  {
    id: 'M01',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 1000;',
    replacement: 'createdAfter = true;',
    description: 'Disable first-time old-ledger anti-amnesia injection (createdAfter=true)',
  },
  {
    id: 'M02',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 1000;',
    replacement: 'createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 1300;',
    description: 'Drift +1000ms anti-echo upper bound to +1300ms',
  },
  {
    id: 'M03',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 1000;',
    replacement: 'createdAfter = scan.lastCheckpointMs !== null && refMs >= scan.lastCheckpointMs + 400;',
    description: 'Drift +1000ms anti-echo lower bound to +400ms',
  },
  {
    id: 'M04',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'if (justHandedOff) {',
    replacement: 'if (false && justHandedOff) {',
    description: 'Break direct-handoff reminder suppression & watermark advance',
  },
  {
    id: 'M05',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'return { injectSteps: [{ systemMessage: step }] };',
    replacement: 'return { injectSteps: [{ systemMessage: step }], illegalProtoKey: true };',
    description: 'Inject illegal protojson top-level key in PostInvocation ledger response',
  },
  {
    id: 'M06',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    testPattern: 'BFS',
    target: 'shouldCheck = compactions > (lastLedgerInjected !== null ? lastLedgerInjected : baseCount);',
    replacement: 'shouldCheck = true;',
    description: 'Always re-inject ledger without new compaction (must be killed by BFS iff invariant alone)',
  },
  {
    id: 'M07',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: "if (payload.terminationReason === 'NO_TOOL_CALL' && payload.fullyIdle === true && payload.continuationActive !== true) {",
    replacement: "if (payload.terminationReason === 'NO_TOOL_CALL' && payload.fullyIdle === true) {",
    description: 'Remove continuationActive !== true anti-loop guard in Stop hook',
  },
  {
    id: 'M08',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'writeStateAtomic(statePath, { ...prev, pendingStopCheckAt: null, updatedAt: new Date().toISOString() });',
    replacement: '/* M08: omitted one-shot Stop ticket tear */',
    description: 'Omit one-shot Stop ticket tear in evaluateStopHook',
  },
  {
    id: 'M09',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    target: 'if (fileSize < offset) {',
    replacement: 'if (false && fileSize < offset) {',
    description: 'Disable transcript truncation reset in scanCompactionsIncremental',
  },

  // handoff.mjs (M10..M18) — each paired with its dedicated guard test to guarantee zero false-kills
  {
    id: 'M10',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runLaunch safety gates',
    target: 'if (!model) throw new Error(\'Refusing to launch conversation without an explicit model ID (ConversationService defaults to "flash"). Pass --model <id>.\');',
    replacement: '/* M10: stripped model guard */',
    description: 'Strip missing-model anti-flash-downgrade guard in runLaunch',
  },
  {
    id: 'M11',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runLaunch safety gates',
    target: "if (!projectId && !flags['allow-no-project']) throw new Error('Refusing to launch conversation without projectId. Pass --project-id <id> or --allow-no-project.');",
    replacement: '/* M11: stripped projectId guard */',
    description: 'Strip missing-projectId guard in runLaunch',
  },
  {
    id: 'M12',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runLaunch safety gates',
    target: "if (!pre.ok) throw new Error(`Refusing to launch handoff (${pre.status}): ${pre.blockers.join(' | ')} (fix blocker or pass --skip-preflight)`);",
    replacement: '/* M12: stripped preflight blocker guard */',
    description: 'Strip preflight BLOCKED guard in runLaunch',
  },
  {
    id: 'M13',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'cross-module state sync',
    target: 'advanceReminderWatermarkAfterCollect(ctx, transcript, ledgerInfo, env);',
    replacement: '/* M13: stripped post-collect watermark sync */',
    description: 'Strip advanceReminderWatermarkAfterCollect cross-module sync in runCollect',
  },
  {
    id: 'M14',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'cross-module state sync',
    target: "writeFileSync(target, content, 'utf8');\n  if (ctx.transcriptPath && existsSync(ctx.transcriptPath)) {",
    replacement: "writeFileSync(target, content, 'utf8');\n  if (false && ctx.transcriptPath && existsSync(ctx.transcriptPath)) {",
    description: 'Strip post-resume state persistence in adoptLedgerForResume',
  },
  {
    id: 'M15',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'unignored pollution guard',
    target: 'if (!flags.force) throw new Error(`Target plan ledger already exists with different content: "${toPosixPath(target)}". Pass --force to overwrite.`);',
    replacement: '/* M15: stripped overwrite guard */',
    description: 'Strip target plan-ledger conflict overwrite guard in adoptLedgerForResume',
  },
  {
    id: 'M16',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'unignored pollution guard',
    target: "if (rel && !rel.startsWith('..') && !isAbsolute(rel) && !runGit(gitSnapshot.repoRoot, ['check-ignore', '-q', toPosixPath(rel)]).ok) {",
    replacement: 'if (false && rel) {',
    description: 'Strip --out unignored repo path pollution guard in resolveOutputPath',
  },
  {
    id: 'M17',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'same-repo worktree',
    target: 'const expId = expected.gitCommonDir || expected.repoRoot;\n      const curId = expected.gitCommonDir ? current.gitCommonDir : current.repoRoot;',
    replacement: 'const expId = expected.repoRoot;\n      const curId = current.repoRoot;',
    description: 'Degrade gitCommonDir repo identity check to repoRoot on both sides (must be killed solely by linked worktree test)',
  },
  {
    id: 'M18',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'SYSTEM_MESSAGE',
    target: 'const segments = e.content.split(/(?=^\\[Message\\]\\s+timestamp=)/m);',
    replacement: 'const segments = e.content.split(/(?=^\\[Message\\]\\s+timestamp=)/m).slice(0, 2);',
    description: 'Truncate bundled <SYSTEM_MESSAGE> segments after 1st [Message] (breaks multi-task terminal parsing)',
  },
  // v3.1 baton-pass, config safety & cleanup guards (M19..M26)
  {
    id: 'M19',
    file: 'scripts/compact-watch.cjs',
    testFile: 'tests/compact-watch.test.mjs',
    testPattern: 'utility helpers',
    target: ': cfg.archiveOldOnLaunch === true,',
    replacement: ': cfg.archiveOldOnLaunch !== false,',
    description: 'Invert archiveOldOnLaunch legacy default from false to true (risks auto-hiding unread windows)',
  },
  {
    id: 'M20',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: 'const archived = [];\n  const failed = [];\n  if (apply) {',
    replacement: 'const archived = [];\n  const failed = [];\n  if (true || apply) {',
    description: 'Bypass cleanup default dry-run guard so preview executes real archive mutations',
  },
  {
    id: 'M21',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: "else if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') keep.push({ id: c.id, title, reason: 'running' });",
    replacement: "else if (runState === 'RUN_STATE_CANCELLING') keep.push({ id: c.id, title, reason: 'running' });",
    description: 'Strip RUN_STATE_RUNNING protection specifically (even while keeping RUN_STATE_CANCELLING)',
  },
  {
    id: 'M22',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: 'function isCleanupSeedCandidate(c) {\n  const tags = getConversationTags(c);',
    replacement: 'function isCleanupSeedCandidate(c) {\n  return true;\n  const tags = getConversationTags(c);',
    description: 'Strip ordinary non-handoff conversation filter in isCleanupSeedCandidate',
  },
  {
    id: 'M23',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: "if (!projectId && !allProjects) {\n    throw new Error('Refusing to run cleanup across all projects without projectId. Pass --project-id <id> or --all-projects.');\n  }",
    replacement: '/* M23: stripped cross-project cleanup guard */',
    description: 'Strip missing-projectId cross-project cleanup hard guard in runCleanup',
  },
  {
    id: 'M24',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'baton-pass safety',
    target: 'if (effOldAnnotations.archived) {\n          delete effOldAnnotations.archived;',
    replacement: 'if (false && effOldAnnotations.archived) {\n          delete effOldAnnotations.archived;',
    description: 'Archive source window even after pinning new window failed (baton-drop guard)',
  },
  {
    id: 'M25',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: 'if (getConversationRootTag(conv) || Boolean(extractSummaryConversationRef(conv))) continue;',
    replacement: '/* M25: stripped Edge C lineage exclusion */',
    description: 'Allow Edge C title fallback to merge distinct handoff-root chains or unresolved parent refs',
  },
  {
    id: 'M26',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'baton-pass safety',
    target: "const sourceConvId = String(contract.source?.conversationId || '').trim() || null;",
    replacement: "const sourceConvId = String(contract.source?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;",
    description: 'Fall back to env.ANTIGRAVITY_CONVERSATION_ID for source baton-pass mutations (cross-window corruption)',
  },
  {
    id: 'M27',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: 'if (projectId && !allProjects && c?.metadata?.projectId !== projectId) continue;',
    replacement: '/* M27: stripped client-side projectId defense */',
    description: 'Strip client-side cross-project filtering defense in runCleanup',
  },
  {
    id: 'M28',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'runCleanup safety gates',
    target: '  const m =\n    sum.match(CLEANUP_SUMMARY_SEED_RE) ||\n    sum.match(/(?:源会话[：:]|首步(?:硬门禁|接班)[\\s\\S]{0,80})\\s*conversation:\\/\\/([a-f0-9-]{8,})/i);',
    replacement: '  const m = sum.match(/conversation:\\/\\/([a-f0-9-]{8,})/i);',
    description: 'Revert extractSummaryConversationRef to bare conversation:// regex (pulls casual ordinary refs from Hop-0)',
  },
  // v3.2 summary, summary-core, finish & handoff-done cleanup guards (M29..M43)
  {
    id: 'M29',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary chain & git ranges',
    target: 'for (let depth = 0; depth < MAX_SUMMARY_HOPS && cursor; depth += 1) {',
    replacement: 'for (let depth = 0; depth < 8 && cursor; depth += 1) {',
    description: 'Degrade walkHandoffChain depth cap from MAX_SUMMARY_HOPS (64) to 8 (must be killed by 10-hop chain test)',
  },
  {
    id: 'M30',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary chain & git ranges',
    target: "if (!runGit(repoRoot, ['merge-base', '--is-ancestor', fullSince, 'HEAD']).ok) {",
    replacement: 'if (false) {',
    description: 'Strip --since is-ancestor guard (must be killed by real diverged branch commit, not fake rev-parse error)',
  },
  {
    id: 'M31',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary broken chain',
    target: 'const parentRes = runGit(repoRoot, [\'rev-parse\', \'--verify\', `${earliest}^1`]);\n      if (!parentRes.ok) {',
    replacement: 'const parentRes = runGit(repoRoot, [\'rev-parse\', \'--verify\', `${earliest}^1`]);\n      if (false && !parentRes.ok) {',
    description: 'Disable empty-tree fallback for initial root-commit repositories in runSummary',
  },
  {
    id: 'M32',
    file: 'scripts/summary-core.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary ledger, verification & output guards',
    target: "if (!(bothClean || sameDirty)) reasons.push('working_tree_changed_since_hop');",
    replacement: '/* M32: stripped cross-hop dirty workspace freshness check */',
    description: 'Strip cross-hop working-tree dirty change freshness check (allows stale same-HEAD pass as freshPass)',
  },
  {
    id: 'M33',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary ledger, verification & output guards',
    target: 'const isComplete = !lp.unparsedFallback && lp.totalCount > 0 && lp.openCount === 0 && lp.unmarkedCount === 0;',
    replacement: 'const isComplete = !lp.unparsedFallback && lp.totalCount > 0 && lp.openCount === 0;',
    description: 'Strip unmarkedCount === 0 from summary completionState COMPLETE check',
  },
  {
    id: 'M34',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary ledger, verification & output guards',
    target: "isAncestor = runGit(repoRoot, ['merge-base', '--is-ancestor', fullSha, headRef]).ok;",
    replacement: 'isAncestor = true;',
    description: 'Strip is-ancestor guard in verifyGitCommitRefs (must be killed by real diverged/non-ancestor SHA in ledger)',
  },
  {
    id: 'M35',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary ledger, verification & output guards',
    target: 'const outPath = resolveOutputPath(finalGit, ctx, flags);',
    replacement: 'const outPath = resolve(String(flags.out));',
    description: 'Bypass resolveOutputPath anti-pollution guard in runSummary --out (zero overlap with M16)',
  },
  {
    id: 'M36',
    file: 'scripts/summary-core.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary ledger, verification & output guards',
    target: 'latestByCmdKey.delete(cmdKey);\n      latestByCmdKey.set(cmdKey, entry);',
    replacement: 'if (!latestByCmdKey.has(cmdKey)) latestByCmdKey.set(cmdKey, entry);',
    description: 'Break cross-hop latest-wins ordering so earlier Hop 0 PASS masks later Hop 1 FAIL',
  },
  {
    id: 'M37',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary broken chain',
    target: 'if (info?.exists && info?.isAncestor) {\n          baseSha = info.fullSha;',
    replacement: 'if (info?.exists) {\n          baseSha = info.fullSha;',
    description: 'Strip Level 3/4 history_rewritten ancestor guard on rootHeadSha',
  },
  {
    id: 'M38',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 summary broken chain',
    target: 'if (chainWalk.chainReachedRoot && hop0VerifiedCommits.length > 0) {',
    replacement: 'if (hop0VerifiedCommits.length > 0) {',
    description: 'Strip chainReachedRoot guard on Level 2 transcript commit anchor (drops earlier hop commits on broken chain)',
  },
  {
    id: 'M39',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 finish safety gates & cleanup handoff-done',
    target: "if (!apply) {\n    return {\n      ok: true,\n      status: 'DRY_RUN',",
    replacement: "if (false && !apply) {\n    return {\n      ok: true,\n      status: 'DRY_RUN',",
    description: 'Bypass runFinish default dry-run guard so preview executes UpdateConversation',
  },
  {
    id: 'M40',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 finish safety gates & cleanup handoff-done',
    target: 'if (ledgerInfo.exists && ledgerInfo.parsed && (ledgerInfo.parsed.openCount > 0 || ledgerInfo.parsed.unmarkedCount > 0 || ledgerInfo.parsed.unparsedFallback)) {',
    replacement: 'if (false) {',
    description: 'Strip runFinish Gate #1 unfinished plan-ledger blocker',
  },
  {
    id: 'M41',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 finish safety gates & cleanup handoff-done',
    target: 'if (git.isGitRepo && (git.gitErrors.length > 0 || git.statusPorcelain.length > 0)) {',
    replacement: 'if (false) {',
    description: 'Strip runFinish Gate #2 dirty git working tree / gitErrors blocker',
  },
  {
    id: 'M42',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 finish safety gates & cleanup handoff-done',
    target: "const nextTags = [...new Set([...existingAnnTags, 'handoff-done'])];",
    replacement: "const nextTags = ['handoff-done'];",
    description: 'Overwrite annotations.tags instead of merging existing user tags in runFinish',
  },
  {
    id: 'M43',
    file: 'scripts/handoff.mjs',
    testFile: 'tests/handoff-kit.test.mjs',
    testPattern: 'v3.2 finish safety gates & cleanup handoff-done',
    target: "const activeScore = p.kind === 'active' ? 3 : isDone ? 2 : p.kind === 'handed_off' ? 0 : 1;",
    replacement: "const activeScore = p.kind === 'active' ? 3 : p.kind === 'handed_off' ? 0 : 1;",
    description: 'Strip handoff-done head priority over unlinked legacy [交接] in discoverHandoffChains scoreHead',
  },
]);

function cleanEnv({ keepV8Coverage = false } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:ANTIGRAVITY_|SESSION_HANDOFF_)/i.test(key)) delete env[key];
    if (!keepV8Coverage && key === 'NODE_V8_COVERAGE') delete env[key];
  }
  return env;
}

function clonePlugin(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const item of COPY_ITEMS) {
    cpSync(join(PLUGIN_ROOT, item), join(dir, item), { recursive: true });
  }
  return dir;
}

function parseLcov(lcovText) {
  const records = {};
  let curKey = null;
  let cur = null;
  const pct = (hit, found) => (found === 0 ? 100 : Number(((hit / found) * 100).toFixed(2)));
  const flush = () => {
    if (!curKey || !cur) return;
    records[curKey] = {
      lf: cur.lf,
      lh: cur.lh,
      line: pct(cur.lh, cur.lf),
      brf: cur.brf,
      brh: cur.brh,
      branch: pct(cur.brh, cur.brf),
      fnf: cur.fnf,
      fnh: cur.fnh,
      funcs: pct(cur.fnh, cur.fnf),
    };
  };
  for (const raw of String(lcovText || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      flush();
      const norm = line.slice(3).replace(/\\/g, '/');
      const idx = norm.lastIndexOf('/scripts/');
      curKey = idx !== -1 ? norm.slice(idx + 1) : norm;
      cur = { lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0 };
    } else if (cur) {
      if (line.startsWith('LF:')) cur.lf = Number(line.slice(3));
      else if (line.startsWith('LH:')) cur.lh = Number(line.slice(3));
      else if (line.startsWith('BRF:')) cur.brf = Number(line.slice(4));
      else if (line.startsWith('BRH:')) cur.brh = Number(line.slice(4));
      else if (line.startsWith('FNF:')) cur.fnf = Number(line.slice(4));
      else if (line.startsWith('FNH:')) cur.fnh = Number(line.slice(4));
      else if (line === 'end_of_record') {
        flush();
        curKey = null;
        cur = null;
      }
    }
  }
  flush();
  return records;
}

function runCoverageAndHermeticGate() {
  const started = Date.now();
  const covProc = spawnSync(
    process.execPath,
    [
      '--test',
      '--experimental-test-coverage',
      '--test-coverage-include=scripts/*',
      '--test-reporter=lcov',
      '--test-reporter-destination=stdout',
      '--test-reporter=spec',
      '--test-reporter-destination=stderr',
      'tests/compact-watch.test.mjs',
      'tests/handoff-kit.test.mjs',
    ],
    { cwd: PLUGIN_ROOT, env: cleanEnv({ keepV8Coverage: true }), encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
  );

  const lcov = parseLcov(covProc.stdout);
  const failures = [];
  if (covProc.status !== 0) {
    const errLines = String(covProc.stderr || '').split(/\r?\n/).filter((l) => /✖|Error|ERR_|AssertionError|actual|expected|Input:/i.test(l)).slice(0, 40).join('\n    ');
    failures.push(`Baseline test suite failed with exit ${covProc.status}:\n    ${errLines || covProc.stderr.slice(-1200)}`);
  }

  for (const [file, floor] of Object.entries(COVERAGE_THRESHOLDS)) {
    const rec = lcov[file];
    if (!rec || rec.lf === 0) {
      failures.push(`Coverage report missing production file "${file}" (anti-empty-set guard)`);
      continue;
    }
    if (rec.line < floor.line) failures.push(`${file} line coverage ${rec.line}% < ${floor.line}% (${rec.lh}/${rec.lf})`);
    if (rec.branch < floor.branch) failures.push(`${file} branch coverage ${rec.branch}% < ${floor.branch}% (${rec.brh}/${rec.brf})`);
    if (rec.funcs < floor.funcs) failures.push(`${file} function coverage ${rec.funcs}% < ${floor.funcs}% (${rec.fnh}/${rec.fnf})`);
  }

  // Hermeticity check: poison BOTH host config.json AND host env vars in isolated clone -> all tests must STILL pass!
  const hermDir = clonePlugin('sh-hermetic-');
  let hermeticOk = false;
  let hermeticDetail = '';
  try {
    writeFileSync(
      join(hermDir, 'config.json'),
      JSON.stringify({
        enabled: false,
        remindCard: false,
        threshold: 99,
        remindEvery: 0,
        preCompactionTokens: 0,
        pinLatestOnLaunch: false,
        archiveOldOnLaunch: true,
      }),
      'utf8',
    );
    const poisonedEnv = {
      ...cleanEnv({ keepV8Coverage: false }),
      SESSION_HANDOFF_ENABLED: 'false',
      SESSION_HANDOFF_REMIND_CARD: 'false',
      SESSION_HANDOFF_THRESHOLD: '99',
      SESSION_HANDOFF_REMIND_EVERY: '0',
      SESSION_HANDOFF_PRE_COMPACTION_TOKENS: '0',
      SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH: 'false',
      SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH: 'true',
      ANTIGRAVITY_CONVERSATION_ID: 'poison-host-conv',
      ANTIGRAVITY_PROJECT_ID: 'poison-host-proj',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'poison-csrf',
    };
    const hermProc = spawnSync(
      process.execPath,
      ['--test', 'tests/compact-watch.test.mjs', 'tests/handoff-kit.test.mjs'],
      { cwd: hermDir, env: poisonedEnv, encoding: 'utf8', timeout: 180000 },
    );
    hermeticOk = hermProc.status === 0;
    if (!hermeticOk) {
      hermeticDetail = (hermProc.stdout + hermProc.stderr).split(/\r?\n/).filter((l) => /✖|fail/.test(l)).slice(0, 6).join(' | ');
      failures.push(`Hermeticity check failed under poisoned config.json + env (exit ${hermProc.status}): ${hermeticDetail}`);
    }
  } finally {
    rmSync(hermDir, { recursive: true, force: true });
  }

  return {
    ok: failures.length === 0,
    durationMs: Date.now() - started,
    lcov,
    thresholds: COVERAGE_THRESHOLDS,
    hermetic: { ok: hermeticOk, detail: hermeticDetail || 'PASS' },
    failures,
  };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function runSingleMutant(mutant) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const dir = clonePlugin(`sh-mut-${mutant.id}-`);
    const cleanup = () => {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
    };

    try {
      const targetPath = join(dir, mutant.file);
      const src = readFileSync(targetPath, 'utf8');
      const matches = countOccurrences(src, mutant.target);
      if (matches !== 1) {
        cleanup();
        resolvePromise({
          id: mutant.id,
          status: 'REPLACE_FAILED',
          matches,
          durationMs: Date.now() - started,
          description: mutant.description,
        });
        return;
      }
      writeFileSync(targetPath, src.replace(mutant.target, mutant.replacement), 'utf8');

      const args = ['--test'];
      if (mutant.testPattern) args.push(`--test-name-pattern=${mutant.testPattern}`);
      args.push(mutant.testFile);

      const child = spawn(process.execPath, args, {
        cwd: dir,
        env: cleanEnv({ keepV8Coverage: false }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch {}
      }, 120000);

      child.on('close', (code) => {
        clearTimeout(timer);
        cleanup();
        const testsRunM = out.match(/ℹ tests (\d+)/);
        const zeroTests = testsRunM && Number(testsRunM[1]) === 0;
        const status = timedOut ? 'TIMEOUT' : zeroTests ? 'ZERO_TESTS' : code !== 0 ? 'KILLED' : 'SURVIVED';
        const failLine = out.split(/\r?\n/).find((l) => l.includes('✖'))?.trim() || '';
        resolvePromise({
          id: mutant.id,
          status,
          exitCode: code,
          durationMs: Date.now() - started,
          killedBy: failLine,
          description: mutant.description,
        });
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        cleanup();
        resolvePromise({
          id: mutant.id,
          status: 'ERROR',
          error: err.message,
          durationMs: Date.now() - started,
          description: mutant.description,
        });
      });
    } catch (err) {
      cleanup();
      resolvePromise({
        id: mutant.id,
        status: 'ERROR',
        error: err.message,
        durationMs: Date.now() - started,
        description: mutant.description,
      });
    }
  });
}

async function runMutationSuite(concurrency = 4) {
  const started = Date.now();
  const results = new Array(MUTANTS.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= MUTANTS.length) return;
      results[idx] = await runSingleMutant(MUTANTS[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, MUTANTS.length) }, () => worker());
  await Promise.all(workers);

  const killed = results.filter((r) => r.status === 'KILLED').length;
  const survived = results.filter((r) => r.status === 'SURVIVED').length;
  const errored = results.filter((r) => r.status !== 'KILLED' && r.status !== 'SURVIVED').length;

  return {
    ok: killed === MUTANTS.length,
    durationMs: Date.now() - started,
    total: MUTANTS.length,
    killed,
    survived,
    errored,
    killRatePct: Number(((killed / MUTANTS.length) * 100).toFixed(2)),
    results,
  };
}

function parseCliArgs(argv) {
  let coverageOnly = false;
  let mutationOnly = false;
  let jsonOut = false;
  let concurrency = 4;
  for (const arg of argv) {
    if (arg === '--coverage-only') coverageOnly = true;
    else if (arg === '--mutation-only') mutationOnly = true;
    else if (arg === '--json') jsonOut = true;
    else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice('--concurrency='.length));
      if (Number.isFinite(n) && n >= 1 && n <= 8) concurrency = Math.floor(n);
    }
  }
  return { coverageOnly, mutationOnly, jsonOut, concurrency };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = { ok: true };

  if (!opts.mutationOnly) {
    report.coverage = runCoverageAndHermeticGate();
    if (!report.coverage.ok) report.ok = false;
  }
  if (!opts.coverageOnly) {
    report.mutation = await runMutationSuite(opts.concurrency);
    if (!report.mutation.ok) report.ok = false;
  }

  if (opts.jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    if (report.coverage) {
      process.stdout.write('=== Production Coverage (LCOV, scripts/* only) & Hermeticity Gate ===\n');
      for (const [file, floor] of Object.entries(report.coverage.thresholds)) {
        const r = report.coverage.lcov[file];
        if (!r) {
          process.stdout.write(`  [FAIL] ${file}: MISSING from LCOV report\n`);
          continue;
        }
        const tag = r.lf > 0 && r.line >= floor.line && r.branch >= floor.branch && r.funcs >= floor.funcs ? 'PASS' : 'FAIL';
        process.stdout.write(
          `  [${tag}] ${file}: line ${r.line}% (${r.lh}/${r.lf}, >=${floor.line}%) | branch ${r.branch}% (${r.brh}/${r.brf}, >=${floor.branch}%) | funcs ${r.funcs}% (${r.fnh}/${r.fnf}, >=${floor.funcs}%)\n`,
        );
      }
      process.stdout.write(`  [${report.coverage.hermetic.ok ? 'PASS' : 'FAIL'}] Hermetic config.json + env poison check (${(report.coverage.durationMs / 1000).toFixed(1)}s)\n`);
      for (const f of report.coverage.failures) process.stdout.write(`  ! ${f}\n`);
    }
    if (report.mutation) {
      process.stdout.write(
        `\n=== Mutation Kill-Rate Gate (${report.mutation.killed}/${report.mutation.total} = ${report.mutation.killRatePct}%, ${(report.mutation.durationMs / 1000).toFixed(1)}s) ===\n`,
      );
      for (const r of report.mutation.results) {
        const killer = r.killedBy ? ` -> ${r.killedBy}` : '';
        process.stdout.write(`  [${r.status}] ${r.id} (${(r.durationMs / 1000).toFixed(1)}s) ${r.description}${killer}\n`);
      }
    }
    process.stdout.write(`\nOVERALL: ${report.ok ? 'PASS' : 'FAIL'}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

await main();
