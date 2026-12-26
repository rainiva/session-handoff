import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import * as handoffKit from '../scripts/handoff.mjs';
import {
  extractReferencedRepoFiles,
  extractTranscriptProvenance,
  inspectHandoffBaseline,
  parseHandoffContract,
  runCollect,
  runLaunch,
  runMute,
  runResume,
  runStatus,
} from '../scripts/handoff.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../scripts/compact-watch.cjs');

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(PLUGIN_ROOT, 'scripts', 'handoff.mjs');

const ISOLATED_ENV = Object.freeze({
  SESSION_HANDOFF_ENABLED: 'true',
  SESSION_HANDOFF_REMIND_CARD: 'true',
  SESSION_HANDOFF_THRESHOLD: '3',
  SESSION_HANDOFF_REMIND_EVERY: '2',
  SESSION_HANDOFF_PRE_COMPACTION_TOKENS: '380000',
});

function buildSubprocessEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:ANTIGRAVITY_|SESSION_HANDOFF_)/i.test(key)) delete env[key];
  }
  return { ...env, ...ISOLATED_ENV, ...overrides };
}

function makeTempDir(prefix = 'session-handoff-v3-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createSampleRepo() {
  const dir = makeTempDir('handoff-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, '.gitignore'), '/local/\n', 'utf8');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.js'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(dir, 'src', 'other.js'), 'export const other = 1;\n', 'utf8');
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init repo']);
  return dir;
}

function writeTranscript(artifactDir, entries, fullEntries = null) {
  const logsDir = join(artifactDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const compactPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(compactPath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  if (fullEntries) {
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), `${fullEntries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  }
  return compactPath;
}

test('deleted legacy APIs: runVerify/runAdopt are physically gone and collect writes schemaVersion 3 with zero orphan stash', async () => {
  assert.equal('runVerify' in handoffKit, false);
  assert.equal('runAdopt' in handoffKit, false);

  const repo = createSampleRepo();
  const artifactDir = makeTempDir('handoff-art-');
  try {
    const t = writeTranscript(
      artifactDir,
      [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T01:00:00Z', content: '<USER_REQUEST>\nBuild v3 handoff\n</USER_REQUEST>' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'ok' },
      ],
    );
    writeFileSync(join(repo, 'src', 'app.js'), 'export const version = 2;\n', 'utf8');

    const now = new Date('2026-12-26T02:00:00Z');
    const r1 = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': artifactDir, 'conversation-id': 'aaaa1111', 'project-id': 'p1', slug: 'v3' }, ISOLATED_ENV, { now });
    const r2 = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': artifactDir, 'conversation-id': 'bbbb2222', 'project-id': 'p1', slug: 'v3' }, ISOLATED_ENV, { now });

    assert.notEqual(r1.handoffPath, r2.handoffPath);
    assert.equal(existsSync(join(repo, 'local', 'handoff', 'latest.md')), false);
    assert.equal(r1.gitCleanAfterWrite, true);
    assert.equal(r1.contract.schemaVersion, 3);
    assert.equal('wipSnapshotSha' in r1.contract.workspace, false);
    assert.equal('dirtyFingerprint' in r1.contract.workspace, false);
    assert.ok(r1.contract.workspace.dirtyFileHashes['src/app.js']?.startsWith('sha256:'));
    assert.equal(git(repo, ['stash', 'list']), '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('transcript evidence extraction: async startStep STALE, gitignored non-STALE, double-quoted args, ERROR tool_calls, bg task terminal, recoveredFailures & CHECKPOINT index', async () => {
  const repo = createSampleRepo();
  const artifactDir = makeTempDir('handoff-ev-');
  try {
    const appPath = join(repo, 'src', 'app.js');
    const ignoredHandoff = join(repo, 'local', 'handoff', 'old.md');
    // Set repo file mtime old so only explicit transcript edit steps control STALE in assertions below
    const oldTime = new Date('2026-12-26T00:10:00Z');
    utimesSync(appPath, oldTime, oldTime);

    const entries = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T01:00:00Z', content: 'Implement feature X' },
      // 1. Read-only command (must be filtered out)
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        created_at: '2026-12-26T01:01:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status --short"', toolSummary: '"Check git status"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T01:01:01Z', content: 'Command exited with code 0' },
      // 2. ERROR PLANNER_RESPONSE with tool_calls followed by ERROR_MESSAGE (must NOT misalign subsequent steps!)
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        created_at: '2026-12-26T01:02:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Aborted test"' } }],
      },
      { step_index: 4, type: 'ERROR_MESSAGE', error: 'transient network error' },
      // 3. Initial failing test run (step 5) -> later recovers at step 16!
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:03:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"$NODE = \'node\'; & $NODE --test tests/core.test.mjs"', toolSummary: '"Run core unit tests"' } }],
      },
      { step_index: 6, type: 'GENERIC', status: 'DONE', exit_code: 1, created_at: '2026-12-26T01:03:05Z', content: 'FAIL: assertion failed\nCommand exited with code 1.' },
      // 4. Async background test launched at step 7 (BEFORE step 9 edit_file!), finishes exit 0 at step 12 -> MUST be STALE!
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:04:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"powershell -File scripts/check.ps1"', toolSummary: '"Run full gate check"' } }],
      },
      { step_index: 8, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-26T01:04:01Z', content: 'Tool is running as a background task with task id: conv-1/task-8' },
      // Edit tracked src/app.js at step 9 (while task-8 is still running!)
      {
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:04:10Z',
        tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(appPath) } }],
      },
      { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: '2026-12-26T01:04:11Z', content: 'Made 1 replacement' },
      // Intermediate "still running" ping for task-8 (must be skipped in favor of terminal step 12!)
      { step_index: 11, type: 'SYSTEM_MESSAGE', created_at: '2026-12-26T01:05:00Z', content: 'Background command is still running after 60s: task-8' },
      // Terminal completion for task-8
      {
        step_index: 12,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-26T01:05:20Z',
        content: 'Task id "conv-1/task-8" finished with result:\nCommand exited with code 0.\n\nCommand output:\nALL GATES PASSED\nLog: file:///tmp/task-8.log',
      },
      // Canceled background task
      {
        step_index: 13,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:06:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"python -B tests/device/lock3.py"', toolSummary: '"Run device lock3"' } }],
      },
      { step_index: 14, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-1/task-14' },
      { step_index: 15, type: 'SYSTEM_MESSAGE', content: 'Task id "conv-1/task-14" was canceled with result:\nTool execution was canceled' },
      // 5. Passing core unit test AFTER step 9 edit -> FRESH even after editing gitignored file at step 18!
      {
        step_index: 16,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:07:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"$NODE = \'node\'; & $NODE --test tests/core.test.mjs"', toolSummary: '"Run core unit tests"' } }],
      },
      { step_index: 17, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T01:07:05Z', content: 'Command exited with code 0.\n\nCommand output:\n# pass 42 / fail 0' },
      // Edit gitignored local/handoff/old.md at step 18 -> must NOT mark step 16 STALE!
      {
        step_index: 18,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T01:08:00Z',
        tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(ignoredHandoff) } }],
      },
      { step_index: 19, type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement' },
      // Compaction checkpoint at step 20
      { step_index: 20, type: 'CHECKPOINT', created_at: '2026-12-26T01:09:00Z', content: '# Resuming from compaction\n' + 'C'.repeat(4000) },
    ];

    const t = writeTranscript(artifactDir, entries, entries);
    const gitSnap = { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: oldTime.getTime(), headCommitTsMs: oldTime.getTime() };
    const prov = extractTranscriptProvenance(t, gitSnap);

    // Read-only git status filtered out; ERROR aborted test skipped; 3 real commands captured
    assert.equal(prov.commandEvidence.length, 3);
    const gate = prov.commandEvidence.find((c) => c.summary === 'Run full gate check');
    assert.ok(gate);
    assert.equal(gate.status, 'PASS');
    assert.equal(gate.exitCode, 0);
    assert.equal(gate.tail, 'ALL GATES PASSED');
    assert.equal(gate.stale, true, 'async test started BEFORE step 9 edit must be marked STALE even though it finished at step 12');

    const lock3 = prov.commandEvidence.find((c) => c.summary === 'Run device lock3');
    assert.equal(lock3.status, 'CANCELED');

    const core = prov.commandEvidence.find((c) => c.summary === 'Run core unit tests');
    assert.equal(core.status, 'PASS');
    assert.equal(core.tail, '# pass 42 / fail 0');
    assert.equal(core.stale, false, 'editing gitignored local/handoff file must NOT mark passing test STALE');

    // Failed -> recovered pitfall clue captured
    assert.equal(prov.recoveredFailures.length, 1);
    assert.deepEqual(prov.recoveredFailures[0], { failStep: 5, passStep: 16, label: 'Run core unit tests' });

    // First-hand CHECKPOINT exact line number indexed from transcript_full.jsonl (entry index 20 -> 1-based line 21)
    assert.equal(prov.checkpointIndex.length, 1);
    assert.equal(prov.checkpointIndex[0].fullLine, 21);
    assert.equal(prov.checkpointIndex[0].step, 20);

    // Now simulate shell/parallel modification via dirty file mtime newer than step 16 -> marks core STALE!
    const newerTime = Date.parse('2026-12-26T01:15:00Z');
    const provDirtyNewer = extractTranscriptProvenance(t, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: newerTime, headCommitTsMs: oldTime.getTime() });
    assert.equal(provDirtyNewer.commandEvidence.find((c) => c.summary === 'Run core unit tests').stale, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('resume: hard-blocks wrong repo & switched branch (exit 2), allows parallel commits & same-repo worktree, detects in-place dirty edits, target staleness, HISTORY_REWRITTEN, and adopts pinnedNotes even when all tasks done', async () => {
  const repo = createSampleRepo();
  const otherRepo = createSampleRepo();
  const srcArt = makeTempDir('handoff-src-art-');
  const dstArt = makeTempDir('handoff-dst-art-');
  const wtDir = join(makeTempDir('handoff-wt-'), 'wt');
  try {
    // Source ledger: ALL tasks completed, but critical pinnedNotes exist!
    mkdirSync(join(srcArt, 'scratch'), { recursive: true });
    const srcLedger = join(srcArt, 'scratch', 'plan-ledger.md');
    writeFileSync(
      srcLedger,
      '# 卷舒总账\n\n## 关键拍板与排雷\n- 排雷：禁止修改 `src/app.js#init` 同步顺序\n\n## Wave 1\n- [x] 全部完成 (`abc1234`)\n',
      'utf8',
    );
    const t = writeTranscript(srcArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'Complete Wave 1' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'done' },
    ]);

    writeFileSync(join(repo, 'src', 'app.js'), 'export const version = 2;\n', 'utf8');
    const collected = await runCollect(
      { cwd: repo, transcript: t, 'artifact-dir': srcArt, 'conversation-id': 'src-1', 'project-id': 'p1' },
      ISOLATED_ENV,
    );

    // P0-2 check: pinnedNotes MUST be in Section 1 even though all tasks are [x]!
    const mdRaw = readFileSync(collected.handoffPath, 'utf8');
    assert.match(mdRaw, /置顶关键拍板与排雷/);
    assert.match(mdRaw, /禁止修改 `src\/app\.js#init` 同步顺序/);
    assert.equal(collected.contract.ledger.hasPinnedNotes, true);
    assert.equal(collected.contract.ledger.openCount, 0);

    // Fill Section 2 cleanly
    const filled = mdRaw.replace(/<!-- TODO[^>]*-->/g, '继续处理 `src/app.js`');
    writeFileSync(collected.handoffPath, filled, 'utf8');

    // 1. Wrong repository (also on branch `main`!) -> MUST BLOCK (exit 2)
    const wrongRepoRes = runResume(collected.handoffPath, { cwd: otherRepo, 'no-adopt': true }, ISOLATED_ENV);
    assert.equal(wrongRepoRes.ok, false);
    assert.equal(wrongRepoRes.status, 'BLOCKED');
    assert.ok(wrongRepoRes.blockers.some((b) => b.includes('Repository mismatch')));
    const cliBlocked = spawnSync(process.execPath, [CLI_PATH, 'resume', collected.handoffPath, '--cwd', otherRepo, '--no-adopt'], {
      env: buildSubprocessEnv(),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(cliBlocked.status, 2);

    // 2. Same-repo worktree: (a) different branch blocks with Branch switched (NOT Repository mismatch); (b) same branch passes STATUS: OK!
    git(repo, ['worktree', 'add', '-b', 'feat/wt', wtDir]);
    const wtBranchBlock = runResume(collected.handoffPath, { cwd: wtDir, 'no-adopt': true }, ISOLATED_ENV);
    assert.equal(wtBranchBlock.ok, false);
    assert.ok(wtBranchBlock.blockers.some((b) => b.includes('Branch switched')));
    assert.equal(wtBranchBlock.blockers.some((b) => b.includes('Repository mismatch')), false, 'same-repo worktree must pass gitCommonDir repo identity check');
    git(repo, ['worktree', 'remove', '--force', wtDir]);

    // Move main repo temporarily to `tmp-hold` so a linked worktree can check out `main` and prove STATUS: OK!
    git(repo, ['checkout', '-b', 'tmp-hold']);
    git(repo, ['worktree', 'add', wtDir, 'main']);
    const wtAllowed = runResume(collected.handoffPath, { cwd: wtDir, 'no-adopt': true }, ISOLATED_ENV);
    assert.equal(wtAllowed.ok, true, `same-repo worktree on matching branch must return OK, got blockers=${JSON.stringify(wtAllowed.blockers)}`);
    assert.equal(wtAllowed.status, 'OK');
    git(repo, ['worktree', 'remove', '--force', wtDir]);
    git(repo, ['checkout', 'main']);
    git(repo, ['branch', '-D', 'tmp-hold']);

    // 3. Parallel window commits unrelated file + modifies already-dirty `src/app.js` IN-PLACE!
    writeFileSync(join(repo, 'src', 'other.js'), 'export const other = 99;\n', 'utf8');
    git(repo, ['add', 'src/other.js']);
    git(repo, ['commit', '-m', 'parallel window commit']);
    writeFileSync(join(repo, 'src', 'app.js'), 'export const version = 999;\n', 'utf8');

    // Create destination session transcript & run unified `resume` -> STATUS: OK (NON-BLOCKING!), reports new commit, catches in-place dirty edit, flags staleTarget `src/app.js`, AND adopts plan-ledger.md!
    const dstT = writeTranscript(dstArt, [{ step_index: 0, type: 'USER_INPUT', content: 'resume' }]);
    const res = runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt, transcript: dstT, 'conversation-id': 'dst-1' }, ISOLATED_ENV);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'OK');
    assert.equal(res.incremental.headAdvanced, true);
    assert.equal(res.incremental.historyRewritten, false);
    assert.ok(res.incremental.newCommits.some((c) => c.includes('parallel window commit')));
    assert.deepEqual(res.incremental.contentChangedDirty, ['src/app.js']);
    assert.deepEqual(res.staleTargets, ['src/app.js']);
    assert.equal(res.ledgerAdoption.status, 'ADOPTED');
    assert.equal(res.ledgerAdoption.hasPinnedNotes, true);
    assert.equal(readFileSync(join(dstArt, 'scratch', 'plan-ledger.md'), 'utf8'), readFileSync(srcLedger, 'utf8'));

    // 4. HISTORY_REWRITTEN detection: reset back to handoff commit and amend it so expected.headSha diverges!
    git(repo, ['reset', '--hard', 'HEAD~1']);
    git(repo, ['commit', '--amend', '-m', 'rewritten init commit']);
    const resRewritten = inspectHandoffBaseline(collected.handoffPath, { cwd: repo });
    assert.equal(resRewritten.ok, true);
    assert.equal(resRewritten.incremental.historyRewritten, true);
    assert.ok(resRewritten.warnings.some((w) => w.includes('HISTORY_REWRITTEN')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
    rmSync(srcArt, { recursive: true, force: true });
    rmSync(dstArt, { recursive: true, force: true });
    rmSync(dirname(wtDir), { recursive: true, force: true });
  }
});

test('v2 backward compatibility + multi-hop resume lineage + read-only launch preflight', async () => {
  const repo = createSampleRepo();
  const srcArt = makeTempDir('handoff-v2-');
  const hop2Art = makeTempDir('handoff-hop2-');
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      received.push({ url: req.url, body: parsed });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/GetConversation')) {
        res.end(JSON.stringify({ id: parsed.conversationId, metadata: { projectId: 'proj-ls', environmentId: 'env-1' }, annotations: { title: '[交接] Phase 1' } }));
        return;
      }
      if (req.url.endsWith('/CreateConversation')) {
        res.end(JSON.stringify({ conversation: { id: 'new-conv-300' } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const env = { ...ISOLATED_ENV, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok', ANTIGRAVITY_CONVERSATION_ID: 'hop2-conv' };

  try {
    // 1. Legacy schemaVersion 2 handoff file resumes cleanly!
    const headSha = git(repo, ['rev-parse', 'HEAD']);
    const v2File = join(repo, 'local', 'handoff', 'legacy-v2.md');
    mkdirSync(dirname(v2File), { recursive: true });
    writeFileSync(
      v2File,
      [
        '<!-- HANDOFF_CONTRACT_START',
        JSON.stringify({
          schemaVersion: 2,
          createdAt: '2026-12-25T00:00:00Z',
          source: { conversationId: 'root-0', model: 'gemini-4-neon-xhigh', rootGoal: 'Original Root Mission' },
          workspace: { cwd: repo, isGitRepo: true, repoRoot: repo, branch: 'main', headSha, statusPorcelain: [] },
        }),
        'HANDOFF_CONTRACT_END -->',
        '# Legacy v2',
        '---',
        '## 2. Summary',
        'Done.',
        '## 3. Next',
        '1. Edit `src/app.js`',
      ].join('\n'),
      'utf8',
    );
    assert.equal(parseHandoffContract(readFileSync(v2File, 'utf8')).schemaVersion, 2);
    assert.deepEqual(extractReferencedRepoFiles(readFileSync(v2File, 'utf8'), repo), ['src/app.js']);
    const v2Res = runResume(v2File, { cwd: repo, 'no-adopt': true }, ISOLATED_ENV);
    assert.equal(v2Res.ok, true);
    assert.equal(v2Res.schemaVersion, 2);

    // 2. Multi-hop lineage via v3 `resume` startup prompt preserves rootGoal + parentHeadSha -> branchCommits!
    writeFileSync(join(repo, 'src', 'app.js'), 'export const version = 3;\n', 'utf8');
    git(repo, ['add', 'src/app.js']);
    git(repo, ['commit', '-m', 'hop2 commit A']);

    mkdirSync(join(hop2Art, 'scratch'), { recursive: true });
    const hop2LedgerPath = join(hop2Art, 'scratch', 'plan-ledger.md');
    const hop2LedgerRaw = '# Hop2 Ledger\n\n## Wave 1\n- [ ] Carry forward\n';
    writeFileSync(hop2LedgerPath, hop2LedgerRaw, 'utf8');
    const hop2T = writeTranscript(hop2Art, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: `请接管上一窗口的未完成工作（源会话：conversation://root-0）。\n1. 立即执行接班命令：\`node "handoff.mjs" resume "${v2File.replace(/\\/g, '/')}"\``,
      },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'working' },
    ]);
    const hop2 = await runCollect({ cwd: repo, transcript: hop2T, 'artifact-dir': hop2Art, 'conversation-id': 'hop2-conv', slug: 'slice3' }, env);
    assert.equal(hop2.contract.lineage.hop, 1);
    assert.equal(hop2.contract.lineage.rootGoal, 'Original Root Mission');
    assert.equal(hop2.contract.lineage.parentHeadSha, headSha);
    assert.match(readFileSync(hop2.handoffPath, 'utf8'), /hop2 commit A/);

    // 3. Launch refuses unfilled TODO, succeeds once filled, proves read-only preflight does NOT mutate ledger/state in another artifact dir, and preserves model/projectId/envId + dynamic title!
    await assert.rejects(() => runLaunch(hop2.handoffPath, { 'dry-run': true }, env), /unfilled TODO/);
    writeFileSync(hop2.handoffPath, readFileSync(hop2.handoffPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');

    const ledgerMtimeBefore = statSync(hop2LedgerPath).mtimeMs;
    const dstWatchLedger = join(srcArt, 'scratch', 'plan-ledger.md');
    const dstWatchState = join(srcArt, 'scratch', '.session-handoff-state.json');
    const launched = await runLaunch(hop2.handoffPath, { 'artifact-dir': srcArt }, env);
    assert.equal(launched.conversationId, 'new-conv-300');
    assert.equal(launched.model, 'gemini-4-neon-xhigh');
    assert.equal(launched.projectId, 'proj-ls');
    assert.equal(launched.environmentId, 'env-1');
    assert.equal(existsSync(dstWatchLedger), false, 'read-only launch preflight must NOT write target plan-ledger.md');
    assert.equal(existsSync(dstWatchState), false, 'read-only launch preflight must NOT write target state file');
    assert.equal(readFileSync(hop2LedgerPath, 'utf8'), hop2LedgerRaw);
    assert.equal(statSync(hop2LedgerPath).mtimeMs, ledgerMtimeBefore);
    const createCall = received.find((r) => r.url.endsWith('/CreateConversation'));
    assert.equal(createCall.body.title, '[交接] Phase 1 · slice3');
    assert.match(createCall.body.prompt[0].text, /handoff\.mjs" resume "/);

    // Status & mute integrate cleanly under isolated config
    const m = runMute({ 'artifact-dir': hop2Art, transcript: hop2T, 'conversation-id': 'hop2-conv' }, ISOLATED_ENV);
    assert.equal(m.muted, true);
    const st = runStatus({ 'artifact-dir': hop2Art, transcript: hop2T, 'conversation-id': 'hop2-conv' }, ISOLATED_ENV);
    assert.equal(st.muted, true);
    assert.equal(st.config.remindCard, true);
    assert.equal(st.pendingStopCheckAt, null);
  } finally {
    server.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(srcArt, { recursive: true, force: true });
    rmSync(hop2Art, { recursive: true, force: true });
  }
});

test('review regressions (P0-1, P1-1, P1-2): real CLI resume without --cwd blocks wrong repo/non-git; dedup keeps latest re-run in chronological order; Section 1 fallback preserves ### headings inside ledger', async () => {
  const repo = createSampleRepo();
  const otherRepo = createSampleRepo();
  const nonGitDir = makeTempDir('handoff-nongit-');
  const srcArt = makeTempDir('handoff-reg-src-');
  const dstArt = makeTempDir('handoff-reg-dst-');
  try {
    // P1-1: Early command at step 1, then 13 distinct commands, then early command re-runs at step 29 -> MUST stay at end in strict chronological order!
    const entries = [{ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T01:00:00Z', content: 'Test dedup ordering' }];
    let s = 1;
    // Step 1: early gate fails
    entries.push({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', created_at: '2026-12-26T01:01:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Full gate check"' } }] });
    entries.push({ step_index: s++, type: 'GENERIC', status: 'DONE', exit_code: 1, created_at: '2026-12-26T01:01:01Z', content: 'FAIL early' });
    // 13 distinct commands in between
    for (let i = 1; i <= 13; i += 1) {
      entries.push({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: `2026-12-26T01:${String(1 + i).padStart(2, '0')}:00Z`, tool_calls: [{ name: 'run_command', args: { CommandLine: `"node test_${i}.mjs"`, toolSummary: `"Check step ${i}"` } }] });
      entries.push({ step_index: s++, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: `2026-12-26T01:${String(1 + i).padStart(2, '0')}:01Z`, content: `PASS ${i}` });
    }
    // Re-run "Full gate check" at the very end -> PASS
    const finalGateStep = s;
    entries.push({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T01:30:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Full gate check"' } }] });
    entries.push({ step_index: s++, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T01:30:01Z', content: 'ALL GREEN FINAL' });

    const t = writeTranscript(srcArt, entries);
    const prov = extractTranscriptProvenance(t, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: 0, headCommitTsMs: 0 });
    assert.equal(prov.commandEvidence.length, 12);
    assert.equal(prov.commandEvidence[prov.commandEvidence.length - 1].summary, 'Full gate check');
    assert.equal(prov.commandEvidence[prov.commandEvidence.length - 1].step, finalGateStep);
    for (let i = 1; i < prov.commandEvidence.length; i += 1) {
      assert.ok(prov.commandEvidence[i].step > prov.commandEvidence[i - 1].step, 'commandEvidence must be strictly ascending by step');
    }

    // P1-2: Ledger with `### ` subheading (e.g. `### [优先保留：靠后波次进行中项]` or user `### Sub`) inside Section 1 markdown fence!
    mkdirSync(join(srcArt, 'scratch'), { recursive: true });
    const srcLedger = join(srcArt, 'scratch', 'plan-ledger.md');
    writeFileSync(
      srcLedger,
      [
        '# Big Ledger',
        '',
        '## 关键拍板与排雷',
        '- 排雷：保持 `src/app.js` 顺序',
        '',
        '## Wave 1',
        '- [ ] Touch `src/app.js`',
        '',
        '### Sub-phase A',
        '- [-] In progress `src/other.js`',
      ].join('\n'),
      'utf8',
    );

    const collected = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': srcArt, 'conversation-id': 'reg-1', 'project-id': 'p1' }, ISOLATED_ENV);
    writeFileSync(collected.handoffPath, readFileSync(collected.handoffPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');

    // Verify extractReferencedRepoFiles extracts BOTH `src/app.js` and `src/other.js` across `### Sub-phase A` inside fence!
    const refs = extractReferencedRepoFiles(readFileSync(collected.handoffPath, 'utf8'), repo);
    assert.ok(refs.includes('src/app.js'), `expected src/app.js in refs: ${JSON.stringify(refs)}`);
    assert.ok(refs.includes('src/other.js'), `expected src/other.js in refs: ${JSON.stringify(refs)}`);

    // Remove source plan-ledger.md so resume MUST fall back to Section 1 fence containing `### Sub-phase A`!
    rmSync(srcLedger, { force: true });
    const dstT = writeTranscript(dstArt, [{ step_index: 0, type: 'USER_INPUT', content: 'resume' }]);
    const fallbackRes = runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt, transcript: dstT, 'conversation-id': 'reg-dst' }, ISOLATED_ENV);
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.ledgerAdoption.status, 'ADOPTED');
    assert.equal(fallbackRes.ledgerAdoption.source, 'handoff_section1_fallback');
    const adoptedText = readFileSync(join(dstArt, 'scratch', 'plan-ledger.md'), 'utf8');
    assert.match(adoptedText, /Sub-phase A/);
    assert.match(adoptedText, /In progress `src\/other\.js`/);

    // P0-1: Real CLI startup command WITHOUT `--cwd` MUST check process.cwd() and hard-block (exit 2) in wrong repo & non-Git dir!
    const cliWrongRepo = spawnSync(process.execPath, [CLI_PATH, 'resume', collected.handoffPath, '--no-adopt'], {
      cwd: otherRepo,
      env: buildSubprocessEnv(),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(cliWrongRepo.status, 2, `CLI resume without --cwd in wrong repo must exit 2, got ${cliWrongRepo.status}: ${cliWrongRepo.stdout}`);
    assert.equal(JSON.parse(cliWrongRepo.stdout).status, 'BLOCKED');

    const cliNonGit = spawnSync(process.execPath, [CLI_PATH, 'resume', collected.handoffPath, '--no-adopt'], {
      cwd: nonGitDir,
      env: buildSubprocessEnv(),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(cliNonGit.status, 2, `CLI resume without --cwd in non-Git dir must exit 2, got ${cliNonGit.status}: ${cliNonGit.stdout}`);
    assert.equal(JSON.parse(cliNonGit.stdout).status, 'BLOCKED');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(srcArt, { recursive: true, force: true });
    rmSync(dstArt, { recursive: true, force: true });
  }
});

test('v3.0 closing polish: dead exports removed, clean test->git commit NOT STALE vs parallel commit STALE, and 4-dim status health', async () => {
  // 1. Dead exports physically removed from handoff.mjs
  for (const internalSym of ['toPosixPath', 'normalizeComparePath', 'toFileUri', 'parseArgs', 'resolveContextPaths', 'collectGitSnapshot', 'resolveOutputPath', 'fetchConversationMetadata', 'buildStartupPrompt']) {
    assert.equal(internalSym in handoffKit, false, `dead internal export "${internalSym}" must not be exported`);
  }

  const repo = createSampleRepo();
  const art = makeTempDir('handoff-polish-');
  try {
    const appPath = join(repo, 'src', 'app.js');
    const oldTime = new Date('2026-12-26T00:10:00Z');
    utimesSync(appPath, oldTime, oldTime);

    // Build transcript: 5 edits on src/app.js (thrashing hotspot), passing test at step 10, then THIS session's own git commit at step 12 (0 edits between!)
    const commitTimeSec = Math.floor(Date.parse('2026-12-26T01:12:00Z') / 1000);
    const entries = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T01:00:00Z', content: 'Refactor app' },
    ];
    let st = 1;
    for (let i = 0; i < 5; i += 1) {
      entries.push({ step_index: st++, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', created_at: `2026-12-26T01:0${i}:00Z`, tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(appPath) } }] });
      entries.push({ step_index: st++, type: 'GENERIC', status: 'DONE', created_at: `2026-12-26T01:0${i}:01Z`, content: 'Made 1 replacement' });
    }
    // Step 11: Passing test AFTER all 5 edits
    entries.push({ step_index: st++, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', created_at: '2026-12-26T01:10:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"node --test tests/app.test.mjs"', toolSummary: '"Run app tests"' } }] });
    entries.push({ step_index: st++, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T01:10:05Z', content: 'Command exited with code 0\nPASS 10/10' });
    // Step 13: THIS session's own `git commit` immediately after test (0 code edits after step 11!)
    entries.push({ step_index: st++, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', created_at: '2026-12-26T01:12:00Z', input_tokens: 12000, cache_read_tokens: 392000, tool_calls: [{ name: 'run_command', args: { CommandLine: '"git add src/app.js && git commit -m \\"feat: app\\""', toolSummary: '"Stage and commit"' } }] });
    entries.push({ step_index: st++, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T01:12:02Z', content: 'Command exited with code 0' });
    // Final reply with live token telemetry (~404K tokens -> approaching 1st compaction!)
    entries.push({ step_index: st++, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', created_at: '2026-12-26T01:12:10Z', input_tokens: 14000, cache_read_tokens: 390000, content: 'Committed cleanly.' });

    const t = writeTranscript(art, entries);

    // Case A: HEAD commit timestamp matches THIS session's own git commit (12:00Z) -> passing test stays FRESH & pure git commit excluded from commandEvidence!
    const provSelfCommit = extractTranscriptProvenance(t, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: null, headCommitTsMs: commitTimeSec * 1000 });
    assert.equal(provSelfCommit.commandEvidence.length, 1, 'pure git add/commit must not consume verification command slots');
    assert.equal(provSelfCommit.commandEvidence[0].summary, 'Run app tests');
    assert.equal(provSelfCommit.commandEvidence[0].stale, false, 'clean test -> own git commit with 0 edits in between must NOT be marked STALE');

    // Case B: Parallel window commits later (01:25:00Z, no matching self commit) -> MUST be marked STALE!
    const parallelCommitMs = Date.parse('2026-12-26T01:25:00Z');
    const provParallel = extractTranscriptProvenance(t, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: null, headCommitTsMs: parallelCommitMs });
    assert.equal(provParallel.commandEvidence[0].stale, true, 'external/parallel commit after test must still mark STALE');

    // Case C (P1-A): Quoted commit msg with `&`, `;`, `test`, `check` + two-step `git add` -> `git commit` stays FRESH & doesn't take commandEvidence slot!
    const twoStepT = writeTranscript(join(art, 'two'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T02:00:00Z', content: 'commit test' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T02:01:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"node --test tests/app.test.mjs"', toolSummary: '"Run unit tests"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T02:01:05Z', content: 'PASS' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T02:02:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"git add src/app.js"', toolSummary: '"Stage app"' } }] },
      { step_index: 4, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T02:02:01Z', content: 'ok' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T02:02:05Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"git commit -m \\"fix(tests): a & b; check build\\""', toolSummary: '"Commit fix"' } }] },
      { step_index: 6, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T02:02:06Z', content: 'ok' },
    ]);
    const provTwoStep = extractTranscriptProvenance(twoStepT, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: null, headCommitTsMs: Date.parse('2026-12-26T02:02:06Z') });
    assert.equal(provTwoStep.commandEvidence.length, 1);
    assert.equal(provTwoStep.commandEvidence[0].stale, false, 'two-step git add + quoted git commit must keep passing test FRESH');

    // Case D (P1-A): Compound codegen+commit (`node regen.mjs && git add -A && git commit`) MUST still mark prior test STALE!
    const compoundT = writeTranscript(join(art, 'comp'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T03:00:00Z', content: 'regen' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T03:01:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T03:01:05Z', content: 'PASS' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T03:02:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"node scripts/design-tokens.mjs && git add -A && git commit -m \\"regen\\""', toolSummary: '"Regen and commit"' } }] },
      { step_index: 4, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-26T03:02:02Z', content: 'ok' },
    ]);
    const provCompound = extractTranscriptProvenance(compoundT, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: null, headCommitTsMs: Date.parse('2026-12-26T03:02:02Z') });
    assert.equal(provCompound.commandEvidence.find((c) => c.summary === 'Run tests').stale, true, 'compound codegen && git commit must mark prior test STALE');

    // 4-dim status health check: liveTokens (~404K), compactions (0), totalSteps, friction hotspot (src/app.js edited 5x -> thrashing=true)
    const statusRes = runStatus({ cwd: repo, transcript: t, 'artifact-dir': art, 'conversation-id': 'polish-1' }, ISOLATED_ENV);
    assert.equal(statusRes.health.liveTokens, 404000);
    assert.equal(statusRes.health.liveTokensK, 404);
    assert.equal(statusRes.health.totalSteps, st - 1);
    assert.equal(statusRes.health.friction.thrashing, true);
    assert.ok(statusRes.health.friction.hotEditedFiles.some((f) => f.path === 'src/app.js' && f.edits === 5));
    assert.equal(statusRes.recommendation, 'APPROACHING_FIRST_COMPACTION');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(art, { recursive: true, force: true });
  }
});

test('real <SYSTEM_MESSAGE> wrapper parsing: bundled multi-task messages, anchored anti-spoof, silent/canceled tail hygiene, RUNNING, recoveredFailures retraction, 4KB budget & ERROR_MESSAGE', async () => {
  const repo = createSampleRepo();
  const art = makeTempDir('handoff-sysmsg-');
  try {
    const entries = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-26T01:00:00Z', content: 'Verify real SYSTEM_MESSAGE format' },
      // Bundled 5 background commands in one turn
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        created_at: '2026-12-26T01:01:00Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"node --test a.test.mjs"', toolSummary: '"Bg Pass With Spoof"' } },
          { name: 'run_command', args: { CommandLine: '"node --test b.test.mjs"', toolSummary: '"Bg Second Fail"' } },
          { name: 'run_command', args: { CommandLine: '"node --test c.test.mjs"', toolSummary: '"Bg Silent Pass"' } },
          { name: 'run_command', args: { CommandLine: '"node --test d.test.mjs"', toolSummary: '"Bg Canceled"' } },
          { name: 'run_command', args: { CommandLine: '"node --test e.test.mjs"', toolSummary: '"Bg Still Running"' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-bg/task-2' },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-bg/task-3' },
      { step_index: 4, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-bg/task-4' },
      { step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-bg/task-5' },
      { step_index: 6, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv-bg/task-6' },
      // Real Antigravity <SYSTEM_MESSAGE> bundling 4 terminal messages + spoofed stdout line + truncated shell banner!
      {
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-26T01:01:20Z',
        content: [
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
          '',
          '<SYSTEM_MESSAGE>',
          '[Message] timestamp=2026-12-26T01:01:20Z sender=conv-bg/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-bg/task-2" finished with result:',
          'Duration: 2s',
          'Command exited with code 0.',
          'Command output:',
          'stdout log: Task id "conv-bg/task-3" finished with result: Command exited with code 0.',
          'The tool\'s output was truncated to fit context.',
          'Here is a preview with the middle omitted:',
          'SUITE A GREEN',
          '[Message] timestamp=2026-12-26T01:01:20Z sender=conv-bg/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-bg/task-3" finished with result:',
          'Duration: 3s',
          'Command exited with code 1.',
          'Command output:',
          'SUITE B FAILED',
          '[Message] timestamp=2026-12-26T01:01:20Z sender=conv-bg/task-4 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-bg/task-4" finished with result:',
          'Duration: 1s',
          'Command exited with code 0.',
          'No output from the command.',
          '[Message] timestamp=2026-12-26T01:01:20Z sender=conv-bg/task-5 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-bg/task-5" was canceled with result:',
          'Tool execution was canceled',
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      },
      // Flaky command: FAIL -> PASS -> FAIL again => must RETRACT from recoveredFailures!
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T01:02:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test -- flaky"', toolSummary: '"Flaky Check"' } }] },
      { step_index: 9, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'FAIL 1' },
      { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T01:02:10Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test -- flaky"', toolSummary: '"Flaky Check"' } }] },
      { step_index: 11, type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'PASS 2' },
      { step_index: 12, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T01:02:20Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test -- flaky"', toolSummary: '"Flaky Check"' } }] },
      { step_index: 13, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'FAIL 3' },
      // Sync command without numeric exit_code field (falls back to regex parsing in content)
      { step_index: 14, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-26T01:02:30Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"pytest -q"', toolSummary: '"Regex Exit Parse"' } }] },
      { step_index: 15, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n3 passed' },
      // ERROR_MESSAGE variants (object error + error_code)
      { step_index: 16, type: 'ERROR_MESSAGE', error: { message: 'rate limit exceeded' }, error_code: 429 },
    ];

    const t = writeTranscript(art, entries);
    const prov = extractTranscriptProvenance(t, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: 0, headCommitTsMs: 0 });
    const byName = Object.fromEntries(prov.commandEvidence.map((c) => [c.summary, c]));

    assert.equal(byName['Bg Pass With Spoof'].status, 'PASS');
    assert.equal(byName['Bg Pass With Spoof'].tail, 'SUITE A GREEN');
    assert.equal(byName['Bg Second Fail'].status, 'FAIL');
    assert.equal(byName['Bg Second Fail'].exitCode, 1);
    assert.equal(byName['Bg Second Fail'].tail, 'SUITE B FAILED');
    assert.equal(byName['Bg Silent Pass'].status, 'PASS');
    assert.equal(byName['Bg Silent Pass'].tail, '', 'silent background task must NOT leak protocol banner or running prompt');
    assert.equal(byName['Bg Canceled'].status, 'CANCELED');
    assert.equal(byName['Bg Canceled'].tail, '', 'canceled background task must NOT leak running prompt');
    assert.equal(byName['Bg Still Running'].status, 'RUNNING');
    assert.equal(byName['Bg Still Running'].tail, '');
    assert.equal(byName['Regex Exit Parse'].status, 'PASS');
    assert.equal(byName['Regex Exit Parse'].tail, '3 passed');
    assert.equal(prov.recoveredFailures.length, 0, 'FAIL -> PASS -> FAIL must retract recoveredFailures');
    assert.equal(prov.recentErrors.length, 1);
    assert.match(prov.recentErrors[0].excerpt, /rate limit exceeded \(code=429\)/);

    // Collect renders recentErrors into Section 1 markdown
    const collected = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': art, 'conversation-id': 'sysmsg-1', 'project-id': 'p1' }, ISOLATED_ENV);
    assert.match(readFileSync(collected.handoffPath, 'utf8'), /最近错误事件/);
    assert.match(readFileSync(collected.handoffPath, 'utf8'), /rate limit exceeded/);

    // Command evidence > 4KB byte cap trims older entries while keeping newest commands
    const bigEntries = [{ step_index: 0, type: 'USER_INPUT', content: 'big cmd budget' }];
    let bs = 1;
    for (let i = 0; i < 12; i += 1) {
      bigEntries.push({
        step_index: bs++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: `2026-12-26T02:${String(i).padStart(2, '0')}:00Z`,
        tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify(`node --test suite_${i}.mjs ${'x'.repeat(180)}`), toolSummary: JSON.stringify(`Long command summary #${i} ${'S'.repeat(160)}`) } }],
      });
      bigEntries.push({ step_index: bs++, type: 'GENERIC', status: 'DONE', exit_code: 0, content: `Output tail #${i} ${'T'.repeat(200)}` });
    }
    const bigT = writeTranscript(join(art, 'big-cmd'), bigEntries);
    const bigProv = extractTranscriptProvenance(bigT, { isGitRepo: true, repoRoot: repo, maxDirtyMtimeMs: 0, headCommitTsMs: 0 });
    assert.ok(bigProv.commandEvidence.length < 12 && bigProv.commandEvidence.length >= 1, `expected 4KB trim, got ${bigProv.commandEvidence.length}`);
    assert.match(bigProv.commandEvidence[bigProv.commandEvidence.length - 1].summary, /#11/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(art, { recursive: true, force: true });
  }
});

test('runLaunch safety gates (preflight BLOCKED, missing model anti-flash-downgrade, missing projectId) plus override flags & HTTP failure', async () => {
  const repo = createSampleRepo();
  const otherRepo = createSampleRepo();
  const art = makeTempDir('handoff-launch-');
  const failServer = http.createServer((req, res) => {
    res.statusCode = req.url.endsWith('/CreateConversation') ? 500 : 404;
    res.end('internal error');
  });
  await new Promise((r) => failServer.listen(0, '127.0.0.1', r));
  const { port } = failServer.address();

  try {
    const t = writeTranscript(art, [
      { step_index: 0, type: 'USER_INPUT', content: 'Launch guard test' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'ok' },
    ]);
    const collected = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': art, 'conversation-id': 'l-1', 'project-id': 'proj-1', slug: 'launch' }, ISOLATED_ENV);
    const unfilledPath = collected.handoffPath;
    const filledPath = join(repo, 'local', 'handoff', 'filled.md');
    writeFileSync(filledPath, readFileSync(unfilledPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');

    // Non-existent handoff file rejects cleanly
    await assert.rejects(() => runLaunch(join(art, 'missing.md'), { 'dry-run': true }, ISOLATED_ENV), /Handoff file not found/);

    // Hard Gate 1: preflight BLOCKED (wrong repo cwd) rejects with /BLOCKED/ even in --dry-run!
    await assert.rejects(() => runLaunch(filledPath, { cwd: otherRepo, 'dry-run': true }, ISOLATED_ENV), /BLOCKED/i);

    // Hard Gate 2: missing model rejects with /model/ (anti silent flash downgrade!) even in --dry-run!
    const noModelPath = join(repo, 'local', 'handoff', 'no-model.md');
    const cNoModel = structuredClone(collected.contract);
    cNoModel.source.model = null;
    writeFileSync(noModelPath, `<!-- HANDOFF_CONTRACT_START\n${JSON.stringify(cNoModel)}\nHANDOFF_CONTRACT_END -->\n\n---\n\n## 2. Next\n无\n`, 'utf8');
    await assert.rejects(() => runLaunch(noModelPath, { 'dry-run': true }, ISOLATED_ENV), /model/i);

    // Hard Gate 3: missing projectId rejects with /projectId/ even in --dry-run!
    const noProjPath = join(repo, 'local', 'handoff', 'no-proj.md');
    const cNoProj = structuredClone(collected.contract);
    cNoProj.source.projectId = null;
    writeFileSync(noProjPath, `<!-- HANDOFF_CONTRACT_START\n${JSON.stringify(cNoProj)}\nHANDOFF_CONTRACT_END -->\n\n---\n\n## 2. Next\n无\n`, 'utf8');
    await assert.rejects(() => runLaunch(noProjPath, { 'dry-run': true }, ISOLATED_ENV), /projectId/i);

    // Override flags: --skip-preflight, --allow-todo, --allow-no-project, --prompt-file, --title, --dry-run
    const customPromptFile = join(art, 'prompt.txt');
    writeFileSync(customPromptFile, 'Custom launch prompt body', 'utf8');
    const dryOk = await runLaunch(
      unfilledPath,
      { cwd: otherRepo, 'skip-preflight': true, 'allow-todo': true, 'prompt-file': customPromptFile, title: 'Custom Title', 'dry-run': true },
      ISOLATED_ENV,
    );
    assert.equal(dryOk.dryRun, true);
    assert.equal(dryOk.requestBody.title, '[交接] Custom Title');
    assert.equal(dryOk.requestBody.prompt[0].text, 'Custom launch prompt body');

    const noProjDry = await runLaunch(noProjPath, { 'allow-no-project': true, title: '[交接] Already Prefixed', 'dry-run': true }, ISOLATED_ENV);
    assert.equal(noProjDry.dryRun, true);
    assert.equal(noProjDry.requestBody.projectId, undefined);
    assert.equal(noProjDry.requestBody.title, '[交接] Already Prefixed');

    // Missing ANTIGRAVITY_LS_ADDRESS / CSRF rejects when not dry-run
    await assert.rejects(() => runLaunch(filledPath, {}, ISOLATED_ENV), /ANTIGRAVITY_LS_ADDRESS/);

    // HTTP 500 from CreateConversation rejects with status code
    await assert.rejects(
      () => runLaunch(filledPath, {}, { ...ISOLATED_ENV, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
      /HTTP 500/,
    );
  } finally {
    failServer.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
    rmSync(art, { recursive: true, force: true });
  }
});

test('cross-module state sync (handoff.mjs <-> compact-watch.cjs): collect advances watermarks/clears Stop ticket, resume initializes state for immediate next-compaction reinjection', async () => {
  const repo = createSampleRepo();
  const srcArt = makeTempDir('handoff-xm-src-');
  const preArt = makeTempDir('handoff-xm-pre-');
  const dstArt = makeTempDir('handoff-xm-dst-');
  const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 };
  try {
    // 1. Source session at 3 compactions with open ledger and armed Stop ticket -> runCollect clears Stop ticket & advances watermarks!
    mkdirSync(join(srcArt, 'scratch'), { recursive: true });
    writeFileSync(join(srcArt, 'scratch', 'plan-ledger.md'), '# XM Ledger\n\n## Wave 1\n- [ ] Carry item\n', 'utf8');
    const srcEntries = [
      { step_index: 0, type: 'USER_INPUT', content: 'Start cross-module flow' },
      { step_index: 10, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming 1' },
      { step_index: 20, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming 2' },
      { step_index: 30, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming 3' },
      { step_index: 31, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'Ready.' },
    ];
    const srcT = writeTranscript(srcArt, srcEntries);
    const srcStatePath = compactWatch.resolveStatePath({ artifactDirectoryPath: srcArt });
    compactWatch.writeStateAtomic(srcStatePath, {
      conversationId: 'xm-src',
      transcriptPath: srcT,
      lastOffset: statSync(srcT).size,
      lastSize: statSync(srcT).size,
      lastCompactions: 3,
      lastRemindedAt: null,
      ledgerSeen: false,
      lastLedgerInjectedCompactions: null,
      pendingStopCheckAt: 3,
      muted: false,
    });

    const collected = await runCollect({ cwd: repo, transcript: srcT, 'artifact-dir': srcArt, 'conversation-id': 'xm-src', 'project-id': 'p1' }, ISOLATED_ENV);
    const srcStateAfter = compactWatch.readState(srcStatePath);
    assert.equal(srcStateAfter.pendingStopCheckAt, null, 'collect must clear pendingStopCheckAt');
    assert.equal(srcStateAfter.lastRemindedAt, 3, 'collect must advance lastRemindedAt to compactions');
    assert.equal(srcStateAfter.ledgerSeen, true, 'collect must mark ledgerSeen=true');
    assert.equal(srcStateAfter.lastLedgerInjectedCompactions, 3, 'collect must advance lastLedgerInjectedCompactions');

    // Real evaluateHook immediately after collect must stay silent (no duplicate card or ledger echo)
    assert.deepEqual(
      compactWatch.evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'xm-src', transcriptPath: srcT, artifactDirectoryPath: srcArt }, { config: cfg }),
      {},
    );

    // 2. Pre-compaction 0-compaction 405K session -> runCollect sets preCompactionReminded=true so evaluateHook will NOT re-fire!
    const preT = writeTranscript(preArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'Pre-compaction collect' },
      { step_index: 50, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', input_tokens: 15000, cache_read_tokens: 390000, content: 'Done.' },
    ]);
    await runCollect({ cwd: repo, transcript: preT, 'artifact-dir': preArt, 'conversation-id': 'xm-pre', 'project-id': 'p1' }, ISOLATED_ENV);
    const preState = compactWatch.readState(compactWatch.resolveStatePath({ artifactDirectoryPath: preArt }));
    assert.equal(preState.preCompactionReminded, true, 'collect must mark preCompactionReminded=true when >=380K');
    assert.deepEqual(
      compactWatch.evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'xm-pre', transcriptPath: preT, artifactDirectoryPath: preArt }, { config: cfg }),
      {},
    );

    // 3. New destination window runs resume -> writes state (ledgerSeen=true, lastLedgerInjectedCompactions=0), no echo at 0 compactions, immediate reinjection on 1st compaction!
    writeFileSync(collected.handoffPath, readFileSync(collected.handoffPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');
    const dstT = writeTranscript(dstArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'resume' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Resumed.' },
    ]);
    const res = runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt, transcript: dstT, 'conversation-id': 'xm-dst' }, ISOLATED_ENV);
    assert.equal(res.ok, true);
    assert.equal(res.ledgerAdoption.status, 'ADOPTED');
    const dstStatePath = compactWatch.resolveStatePath({ artifactDirectoryPath: dstArt });
    const dstState = compactWatch.readState(dstStatePath);
    assert.ok(dstState, 'resume must persist .session-handoff-state.json for adopted ledger');
    assert.equal(dstState.ledgerSeen, true);
    assert.equal(dstState.lastLedgerInjectedCompactions, 0);
    assert.equal(dstState.pendingStopCheckAt, null);

    // 0 compactions -> silent; 1st compaction -> immediate reinjection + Stop armed!
    assert.deepEqual(
      compactWatch.evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'xm-dst', transcriptPath: dstT, artifactDirectoryPath: dstArt }, { config: cfg }),
      {},
    );
    appendFileSync(
      dstT,
      `${JSON.stringify({ step_index: 100, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming in new window' })}\n` +
        `${JSON.stringify({ step_index: 101, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' })}\n`,
      'utf8',
    );
    const dstReinject = compactWatch.evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'xm-dst', transcriptPath: dstT, artifactDirectoryPath: dstArt },
      { config: cfg },
    );
    assert.equal(dstReinject.injectSteps.length, 1);
    assert.match(dstReinject.injectSteps[0].systemMessage.systemMessage, /Carry item/);
    assert.equal(compactWatch.readState(dstStatePath).pendingStopCheckAt, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(srcArt, { recursive: true, force: true });
    rmSync(preArt, { recursive: true, force: true });
    rmSync(dstArt, { recursive: true, force: true });
  }
});

test('--out unignored pollution guard, scratch fallback, and adoptLedgerForResume overwrite/idempotency state machine', async () => {
  const repo = createSampleRepo();
  const noIgnoreRepo = createSampleRepo();
  const srcArt = makeTempDir('handoff-ov-src-');
  const dstArt = makeTempDir('handoff-ov-dst-');
  try {
    // Strip .gitignore in noIgnoreRepo so `local/handoff/` is NOT ignored
    writeFileSync(join(noIgnoreRepo, '.gitignore'), '', 'utf8');
    git(noIgnoreRepo, ['add', '.gitignore']);
    git(noIgnoreRepo, ['commit', '-m', 'clear gitignore']);

    mkdirSync(join(srcArt, 'scratch'), { recursive: true });
    const srcLedger = join(srcArt, 'scratch', 'plan-ledger.md');
    writeFileSync(srcLedger, '# Source Ledger\n\n## Wave 1\n- [ ] Item 1\n', 'utf8');
    const t = writeTranscript(srcArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'Guard test' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'ok' },
    ]);

    // 1. --out pointing to unignored tracked repo path MUST be refused; --allow-unignored overrides it
    const leakedPath = join(repo, 'src', 'leaked-handoff.md');
    await assert.rejects(
      () => runCollect({ cwd: repo, transcript: t, 'artifact-dir': srcArt, out: leakedPath }, ISOLATED_ENV),
      /Refusing to write handoff to unignored repo path/,
    );
    assert.equal(existsSync(leakedPath), false);

    const allowed = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': srcArt, out: leakedPath, 'allow-unignored': true }, ISOLATED_ENV);
    assert.equal(existsSync(allowed.handoffPath), true);
    rmSync(leakedPath, { force: true });

    // 2. Repo without ignored local/handoff falls back to <artifactDir>/scratch/; without both throws
    const fallbackOut = await runCollect({ cwd: noIgnoreRepo, transcript: t, 'artifact-dir': srcArt, 'conversation-id': 'fb-1' }, ISOLATED_ENV);
    assert.match(fallbackOut.handoffPath, /\/scratch\/handoff-/);
    assert.equal(fallbackOut.gitCleanAfterWrite, true);
    await assert.rejects(() => runCollect({ cwd: noIgnoreRepo }, ISOLATED_ENV), /Unable to determine a git-ignored output path/);

    // 3. adoptLedgerForResume full state machine: NO_LEDGER, SKIPPED_NO_TARGET, SAME_SESSION, conflict refusal -> --force -> ALREADY_ADOPTED
    const collected = await runCollect({ cwd: repo, transcript: t, 'artifact-dir': srcArt, 'conversation-id': 'ov-src', 'project-id': 'p1' }, ISOLATED_ENV);
    writeFileSync(collected.handoffPath, readFileSync(collected.handoffPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');

    assert.equal(runResume(collected.handoffPath, { cwd: repo }, ISOLATED_ENV).ledgerAdoption.status, 'SKIPPED_NO_TARGET');
    assert.equal(runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': srcArt }, ISOLATED_ENV).ledgerAdoption.status, 'SAME_SESSION');

    // Pre-existing different ledger in dstArt -> refused without --force, overwritten with --force, then ALREADY_ADOPTED!
    mkdirSync(join(dstArt, 'scratch'), { recursive: true });
    const dstLedger = join(dstArt, 'scratch', 'plan-ledger.md');
    writeFileSync(dstLedger, '# Different Existing Ledger\n\n## Wave 9\n- [ ] Conflict\n', 'utf8');
    assert.throws(
      () => runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt }, ISOLATED_ENV),
      /already exists with different content/,
    );
    const forced = runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt, force: true }, ISOLATED_ENV);
    assert.equal(forced.ledgerAdoption.status, 'ADOPTED');
    assert.equal(readFileSync(dstLedger, 'utf8'), readFileSync(srcLedger, 'utf8'));
    const again = runResume(collected.handoffPath, { cwd: repo, 'artifact-dir': dstArt }, ISOLATED_ENV);
    assert.equal(again.ledgerAdoption.status, 'ALREADY_ADOPTED');

    // Handoff without ledger -> NO_LEDGER
    const noLedArt = makeTempDir('handoff-noled-');
    try {
      const tNoLed = writeTranscript(noLedArt, [{ step_index: 0, type: 'USER_INPUT', content: 'no ledger' }]);
      const colNoLed = await runCollect({ cwd: repo, transcript: tNoLed, 'artifact-dir': noLedArt }, ISOLATED_ENV);
      assert.equal(runResume(colNoLed.handoffPath, { cwd: repo, 'artifact-dir': dstArt }, ISOLATED_ENV).ledgerAdoption.status, 'NO_LEDGER');
    } finally {
      rmSync(noLedArt, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(noIgnoreRepo, { recursive: true, force: true });
    rmSync(srcArt, { recursive: true, force: true });
    rmSync(dstArt, { recursive: true, force: true });
  }
});

test('medium-risk boundaries: hop>=2 lineage & 8-hop cap, >14 user turns & ack folding, non-Git flow, missing-commit HISTORY_REWRITTEN, large/deleted/renamed/spaced dirty files, file:/// refs, 5-tier status & mute --off', async () => {
  const repo = createSampleRepo();
  const nonGitA = makeTempDir('handoff-ng-a-');
  const nonGitB = makeTempDir('handoff-ng-b-');
  const art = makeTempDir('handoff-med-');
  try {
    // 1. Multi-hop hop >= 2 lineage propagation & MAX_LINEAGE_HOPS=8 truncation
    const fakeAncestors = Array.from({ length: 8 }, (_, i) => `/tmp/hop-${i}.md`);
    const parentHandoff = join(repo, 'local', 'handoff', 'hop8-parent.md');
    mkdirSync(dirname(parentHandoff), { recursive: true });
    writeFileSync(
      parentHandoff,
      `<!-- HANDOFF_CONTRACT_START\n${JSON.stringify({
        schemaVersion: 3,
        createdAt: '2026-12-26T00:00:00Z',
        source: { conversationId: 'conv-hop8', model: 'gemini-4-neon-xhigh', rootGoal: 'Epic Root' },
        workspace: { cwd: repo, isGitRepo: true, repoRoot: repo, branch: 'main', headSha: git(repo, ['rev-parse', 'HEAD']), statusPorcelain: [] },
        lineage: { hop: 8, rootConversationId: 'conv-root0', rootGoal: 'Epic Root', ancestors: fakeAncestors },
      })}\nHANDOFF_CONTRACT_END -->\n# Hop 8\n---\n## 2. Next\n无\n`,
      'utf8',
    );

    // 2. >14 substantive user turns + low-signal acks folding + file:/// link & space-named file
    const userEntries = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: `请接管上一窗口的未完成工作（源会话：conversation://conv-hop8）。\n1. 立即执行接班命令：\`node "handoff.mjs" resume "${parentHandoff.replace(/\\/g, '/')}"\``,
      },
      { step_index: 1, type: 'USER_INPUT', content: '好的' },
      { step_index: 2, type: 'USER_INPUT', content: 'ok' },
    ];
    for (let i = 1; i <= 16; i += 1) {
      userEntries.push({ step_index: 2 + i, type: 'USER_INPUT', content: `Substantive requirement number ${i} with concrete details` });
    }
    userEntries.push({ step_index: 99, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'ok' });

    // Create >256KB dirty file, deleted tracked file, renamed file, and spaced filename
    writeFileSync(join(repo, 'src', 'big.bin'), Buffer.alloc(270 * 1024, 0x61));
    writeFileSync(join(repo, 'src', 'my file.js'), 'export const sp = 1;\n', 'utf8');
    git(repo, ['mv', 'src/other.js', 'src/renamed.js']);
    rmSync(join(repo, 'README.md'), { force: true });

    const hopArt = join(art, 'hop9');
    const hopT = writeTranscript(hopArt, userEntries);
    const hop9 = await runCollect({ cwd: repo, transcript: hopT, 'artifact-dir': hopArt, 'conversation-id': 'conv-hop9', 'project-id': 'p1' }, ISOLATED_ENV);
    assert.equal(hop9.contract.lineage.hop, 9);
    assert.equal(hop9.contract.lineage.rootGoal, 'Epic Root');
    assert.equal(hop9.contract.lineage.ancestors.length, 8, 'ancestors must cap at MAX_LINEAGE_HOPS=8');
    assert.match(hop9.contract.workspace.dirtyFileHashes['src/big.bin'], /^large:/);
    assert.equal(hop9.contract.workspace.dirtyFileHashes['README.md'], 'deleted');
    assert.ok(hop9.contract.workspace.dirtyFileHashes['src/renamed.js']?.startsWith('sha256:'));
    assert.ok(hop9.contract.workspace.dirtyFileHashes['src/my file.js']?.startsWith('sha256:'));
    const hopMd = readFileSync(hop9.handoffPath, 'utf8');
    assert.match(hopMd, /中间省略 2 条较早实质诉求/);
    assert.match(hopMd, /已自动折叠 2 条短确认/);

    // 3. file:/// link extraction (including URL-encoded space & #L10 anchor)
    const uriTarget = compactWatch.toFileUri(join(repo, 'src', 'my file.js')).replace(/ /g, '%20');
    const refMd = `# Doc\n---\n## 2. Next\nSee [my file](${uriTarget}#L10-L20) and [app](${compactWatch.toFileUri(join(repo, 'src', 'app.js'))})\n`;
    const refs = extractReferencedRepoFiles(refMd, repo);
    assert.ok(refs.includes('src/my file.js'), `expected decoded file:/// ref in ${JSON.stringify(refs)}`);
    assert.ok(refs.includes('src/app.js'));

    // 4. Missing commit object HISTORY_REWRITTEN (tamper headSha to nonexistent 40-hex commit so cat-file -e fails)
    const missingShaFile = join(repo, 'local', 'handoff', 'missing-sha.md');
    const badContract = structuredClone(hop9.contract);
    badContract.workspace.headSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    writeFileSync(missingShaFile, `<!-- HANDOFF_CONTRACT_START\n${JSON.stringify(badContract)}\nHANDOFF_CONTRACT_END -->\n# Missing\n---\n## 2. Next\n无\n`, 'utf8');
    const missingRes = inspectHandoffBaseline(missingShaFile, { cwd: repo });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.incremental.historyRewritten, true);
    assert.ok(missingRes.warnings.some((w) => w.includes('no longer exists in object store')));

    // 5. Non-Git directory collect + resume (different non-Git cwd yields warning, NOT blocker!)
    const ngArt = join(art, 'ng');
    const ngT = writeTranscript(ngArt, [{ step_index: 0, type: 'USER_INPUT', content: 'non-git work' }]);
    const ngCol = await runCollect({ cwd: nonGitA, transcript: ngT, 'artifact-dir': ngArt, 'conversation-id': 'ng-1' }, ISOLATED_ENV);
    assert.equal(ngCol.contract.workspace.isGitRepo, false);
    const ngRes = runResume(ngCol.handoffPath, { cwd: nonGitB, 'no-adopt': true }, ISOLATED_ENV);
    assert.equal(ngRes.ok, true);
    assert.ok(ngRes.warnings.some((w) => w.includes('Working directory differs')));

    // 6. All remaining runStatus recommendations + runMute --off
    const stHealthy = runStatus({ cwd: nonGitA, transcript: ngT, 'artifact-dir': ngArt, 'conversation-id': 'ng-1' }, ISOLATED_ENV);
    assert.equal(stHealthy.recommendation, 'HEALTHY');

    const failArt = join(art, 'st-fail');
    const failT = writeTranscript(failArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'high friction' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"T1"' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'fail 1' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"T2"' } }] },
      { step_index: 4, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'fail 2' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"T3"' } }] },
      { step_index: 6, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'fail 3' },
    ]);
    assert.equal(runStatus({ cwd: nonGitA, transcript: failT, 'artifact-dir': failArt }, ISOLATED_ENV).recommendation, 'HIGH_FRICTION_CONSIDER_HANDOFF');

    const appArt = join(art, 'st-app');
    const appT = writeTranscript(appArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'approaching' },
      { step_index: 1, type: 'CHECKPOINT', content: '# Resuming 1' },
      { step_index: 2, type: 'CHECKPOINT', content: '# Resuming 2' },
    ]);
    assert.equal(runStatus({ cwd: nonGitA, transcript: appT, 'artifact-dir': appArt }, ISOLATED_ENV).recommendation, 'APPROACHING_THRESHOLD');

    const recArt = join(art, 'st-rec');
    const recT = writeTranscript(recArt, [
      { step_index: 0, type: 'USER_INPUT', content: 'recommend' },
      { step_index: 1, type: 'CHECKPOINT', content: '# Resuming 1' },
      { step_index: 2, type: 'CHECKPOINT', content: '# Resuming 2' },
      { step_index: 3, type: 'CHECKPOINT', content: '# Resuming 3' },
    ]);
    assert.equal(runStatus({ cwd: nonGitA, transcript: recT, 'artifact-dir': recArt }, ISOLATED_ENV).recommendation, 'RECOMMEND_HANDOFF');

    // runMute -> --off unmutes
    assert.equal(runMute({ 'artifact-dir': recArt, transcript: recT, 'conversation-id': 'm-toggle' }, ISOLATED_ENV).muted, true);
    assert.equal(runMute({ 'artifact-dir': recArt, transcript: recT, 'conversation-id': 'm-toggle', off: true }, ISOLATED_ENV).muted, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonGitA, { recursive: true, force: true });
    rmSync(nonGitB, { recursive: true, force: true });
    rmSync(art, { recursive: true, force: true });
  }
});

test('all 6 CLI subcommands real subprocess E2E (collect, prompt, resume exit 0, launch --dry-run, mute/--off, status, help, missing-arg exit 1 & env auto-discovery)', () => {
  const repo = createSampleRepo();
  const appData = makeTempDir('handoff-cli-appdata-');
  try {
    const convId = 'cli-e2e-conv';
    const artDir = join(appData, 'brain', convId);
    writeTranscript(artDir, [
      { step_index: 0, type: 'USER_INPUT', content: 'Full CLI E2E flow' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', content: 'ready' },
    ]);
    writeFileSync(join(artDir, 'design-brief.md'), '# Brief\n', 'utf8');
    const subEnv = buildSubprocessEnv({
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      ANTIGRAVITY_PROJECT_ID: 'proj-cli',
    });

    // 1. collect via env auto-discovery + --slug=val syntax + session artifact link rendering
    const col = spawnSync(process.execPath, [CLI_PATH, 'collect', '--slug=cli-e2e'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(col.status, 0, `collect failed: ${col.stderr}`);
    const colJson = JSON.parse(col.stdout);
    assert.equal(colJson.gitCleanAfterWrite, true);
    assert.equal(colJson.contract.source.conversationId, convId);
    assert.equal(colJson.contract.source.projectId, 'proj-cli');
    assert.match(readFileSync(colJson.handoffPath, 'utf8'), /本会话关联 Artifact.*design-brief\.md/);
    writeFileSync(colJson.handoffPath, readFileSync(colJson.handoffPath, 'utf8').replace(/<!-- TODO[^>]*-->/g, '无'), 'utf8');

    // 2. prompt subcommand
    const pr = spawnSync(process.execPath, [CLI_PATH, 'prompt', colJson.handoffPath], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(pr.status, 0, `prompt failed: ${pr.stderr}`);
    assert.match(pr.stdout, /handoff\.mjs" resume "/);

    // 3. resume happy path (exit 0)
    const resOk = spawnSync(process.execPath, [CLI_PATH, 'resume', colJson.handoffPath, '--no-adopt=true'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(resOk.status, 0, `resume exit 0 failed: ${resOk.stderr}`);
    assert.equal(JSON.parse(resOk.stdout).status, 'OK');

    // 4. launch --dry-run
    const ln = spawnSync(process.execPath, [CLI_PATH, 'launch', colJson.handoffPath, '--dry-run'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(ln.status, 0, `launch --dry-run failed: ${ln.stderr}`);
    assert.equal(JSON.parse(ln.stdout).dryRun, true);

    // 5. mute & mute --off & status
    const mOn = spawnSync(process.execPath, [CLI_PATH, 'mute'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(mOn.status, 0);
    assert.equal(JSON.parse(mOn.stdout).muted, true);

    const st = spawnSync(process.execPath, [CLI_PATH, 'status'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(st.status, 0);
    assert.equal(JSON.parse(st.stdout).muted, true);

    const mOff = spawnSync(process.execPath, [CLI_PATH, 'mute', '--off'], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(mOff.status, 0);
    assert.equal(JSON.parse(mOff.stdout).muted, false);

    // 6. help & missing positional argument exit 1
    const helpOut = spawnSync(process.execPath, [CLI_PATH], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(helpOut.status, 0);
    assert.match(helpOut.stdout, /session-handoff deterministic CLI/);

    for (const sub of ['resume', 'launch', 'prompt']) {
      const missing = spawnSync(process.execPath, [CLI_PATH, sub], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
      assert.equal(missing.status, 1, `${sub} without positional arg must exit 1`);
      assert.match(missing.stderr, /Usage:/);
    }

    // CLI runtime exception path prints Error: and exits 1
    const cliErr = spawnSync(process.execPath, [CLI_PATH, 'prompt', join(repo, 'no-such-handoff.md')], { cwd: repo, env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(cliErr.status, 1);
    assert.match(cliErr.stderr, /^Error:/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(appData, { recursive: true, force: true });
  }
});
