import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const compactWatch = require('../scripts/compact-watch.cjs');

const {
  LEDGER_MAX_INJECT_BYTES,
  PINNED_NOTES_MAX_BYTES,
  countCompactions,
  evaluateHook,
  isDirectHandoffCommand,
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
} = compactWatch;

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = join(PLUGIN_ROOT, 'scripts', 'compact-watch.cjs');

const ISOLATED_ENV = Object.freeze({
  SESSION_HANDOFF_ENABLED: 'true',
  SESSION_HANDOFF_REMIND_CARD: 'true',
  SESSION_HANDOFF_THRESHOLD: '3',
  SESSION_HANDOFF_REMIND_EVERY: '2',
  SESSION_HANDOFF_PRE_COMPACTION_TOKENS: '380000',
  SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH: 'true',
  SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH: 'false',
});

function buildSubprocessEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:ANTIGRAVITY_|SESSION_HANDOFF_)/i.test(key)) delete env[key];
  }
  return { ...env, ...ISOLATED_ENV, ...overrides };
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'session-handoff-watch-v3-'));
}

function buildTranscript(checkpointCount, extras = [], options = {}) {
  const firstStep = options.subagent
    ? JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'Subagent system prompt ' + 'x'.repeat(options.padFirstLine || 0),
      })
    : JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'start task',
      });
  const lines = [firstStep, ...extras];
  for (let i = 0; i < checkpointCount; i += 1) {
    lines.push(
      JSON.stringify({
        step_index: (i + 1) * 100,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        created_at: options.checkpointTimestamps?.[i] ?? new Date(Date.UTC(2026, 11, 26, 3, i, 0)).toISOString(),
        content: options.browserCheckpoint ? '# Browser Session Checkpoint\n...' : '# Resuming from a compaction\n...',
      }),
    );
  }
  if (options.ending !== 'none') {
    if (options.ending === 'tool_call') {
      lines.push(
        JSON.stringify({
          step_index: 998,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ id: 'c1', name: 'run_command' }],
          content: '',
        }),
      );
    } else if (options.ending === 'tool_result') {
      lines.push(
        JSON.stringify({
          step_index: 998,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ id: 'c1', name: 'run_command' }],
          content: '',
        }),
      );
      lines.push(
        JSON.stringify({
          step_index: 999,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Command exited with code 0',
        }),
      );
    } else if (options.ending === 'canceled') {
      lines.push(JSON.stringify({ step_index: 999, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', content: 'partial' }));
    } else {
      lines.push(
        JSON.stringify({
          step_index: 999,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: options.finalContent ?? 'Done with the task.',
        }),
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function appendCompactionsAndReply(transcriptPath, addCheckpoints, stepBase = 100, ending = 'turn_end') {
  const lines = [];
  for (let i = 0; i < addCheckpoints; i += 1) {
    lines.push(
      JSON.stringify({
        step_index: stepBase + i * 2,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        created_at: new Date(Date.UTC(2026, 11, 26, 5, i, 0)).toISOString(),
        content: '# Resuming from a compaction\n...',
      }),
    );
  }
  if (ending === 'tool_result') {
    lines.push(JSON.stringify({ step_index: stepBase + 50, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }], content: '' }));
    lines.push(JSON.stringify({ step_index: stepBase + 51, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' }));
  } else {
    lines.push(JSON.stringify({ step_index: stepBase + 50, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' }));
  }
  appendFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
}

function assertValidZeroTokenPostInvocation(result) {
  assert.equal(typeof result, 'object');
  assert.ok(result !== null);
  for (const key of Object.keys(result)) {
    assert.ok(['injectSteps', 'terminationBehavior'].includes(key), `Unexpected PostInvocation key: ${key}`);
  }
  assert.equal(result.terminationBehavior, undefined);
  assert.equal(result.injectSteps.length, 1);
  const step = result.injectSteps[0];
  assert.deepEqual(Object.keys(step), ['systemMessage']);
  for (const key of Object.keys(step.systemMessage)) {
    assert.ok(['systemMessage', 'metadata'].includes(key), `Unexpected systemMessage key: ${key}`);
  }
  assert.equal(step.systemMessage.systemMessage, '');
  assert.deepEqual(Object.keys(step.systemMessage.metadata), ['user_markdown']);
  assert.ok(typeof step.systemMessage.metadata?.user_markdown === 'string' && step.systemMessage.metadata.user_markdown.length > 0);
}

function assertValidLedgerPostInvocation(result, { expectMute = false } = {}) {
  assert.equal(typeof result, 'object');
  assert.ok(result !== null);
  for (const key of Object.keys(result)) {
    assert.ok(['injectSteps', 'terminationBehavior'].includes(key), `Unexpected PostInvocation key: ${key}`);
  }
  assert.equal(result.terminationBehavior, undefined);
  assert.equal(result.injectSteps.length, 1);
  const step = result.injectSteps[0];
  assert.deepEqual(Object.keys(step), ['systemMessage']);
  const msg = step.systemMessage;
  const allowedMsgKeys = expectMute ? ['systemMessage', 'metadata'] : ['systemMessage'];
  for (const key of Object.keys(msg)) {
    assert.ok(allowedMsgKeys.includes(key), `Unexpected systemMessage key: ${key}`);
  }
  assert.ok(typeof msg.systemMessage === 'string' && msg.systemMessage.length > 0);
  if (expectMute) {
    assert.deepEqual(Object.keys(msg.metadata), ['user_markdown']);
    assert.ok(typeof msg.metadata.user_markdown === 'string' && msg.metadata.user_markdown.length > 0);
  } else {
    assert.equal(msg.metadata, undefined);
  }
}

function assertValidStopOutput(result, expectContinue) {
  for (const key of Object.keys(result)) {
    assert.ok(['decision', 'reason'].includes(key), `Unexpected Stop key (protojson strict): ${key}`);
  }
  if (expectContinue) {
    assert.equal(result.decision, 'continue');
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
  } else {
    assert.deepEqual(result, {});
  }
}

// ---------------------------------------------------------------------------
// L4 Real-Code BFS State-Machine Model Check (drives REAL production evaluateHook!)
// ---------------------------------------------------------------------------
test('BFS model check (real evaluateHook): PostInvocation + Stop dual-hook protocol satisfies all bidirectional invariants across 0..3 compactions with 0 violations', () => {
  const dir = makeTempDir();
  try {
    const art = join(dir, 'art');
    const scratchDir = join(art, 'scratch');
    mkdirSync(scratchDir, { recursive: true });
    const transcript = join(dir, 'transcript.jsonl');
    const ledgerPath = join(scratchDir, 'plan-ledger.md');
    const statePath = resolveStatePath({ artifactDirectoryPath: art });
    const ledgerContent = '# BFS Ledger\n\n## 关键拍板与排雷\n- 排雷项\n\n## Wave 1\n- [ ] Open item\n';

    // Pad cpLine so prefixOffsets[1] (>280B) is strictly larger than prefixes[0] + endLineNormal (~220B),
    // ensuring every `act.truncate` genuinely triggers `fileSize < offset` in scanCompactionsIncremental!
    const line0 = `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'bfs' })}\n`;
    const cpLine = (i) =>
      `${JSON.stringify({
        step_index: i * 10,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        created_at: new Date(Date.UTC(2026, 11, 26, 1, i, 0)).toISOString(),
        content: `# Resuming from compaction #${i}: ${'C'.repeat(160)}`,
      })}\n`;
    const prefixes = [line0, line0 + cpLine(1), line0 + cpLine(1) + cpLine(2), line0 + cpLine(1) + cpLine(2) + cpLine(3)];
    const prefixOffsets = prefixes.map((p) => Buffer.byteLength(p, 'utf8'));
    const endLineNormal = `${JSON.stringify({ step_index: 99, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10000, cache_read_tokens: 50000, content: 'Done.' })}\n`;
    const endLineHighTok = `${JSON.stringify({ step_index: 99, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 20000, cache_read_tokens: 380000, content: 'Done.' })}\n`;
    const midLine = `${JSON.stringify({ step_index: 98, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }], content: '' })}\n${JSON.stringify({ step_index: 99, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' })}\n`;

    let ledgerOnDisk = null;
    const oldLedgerTime = new Date(Date.UTC(2026, 11, 26, 0, 0, 0));

    function materializeState(s) {
      if (s.hasOpenLedger !== ledgerOnDisk) {
        if (s.hasOpenLedger) {
          writeFileSync(ledgerPath, ledgerContent, 'utf8');
          // Backdate ledger mtime earlier than all checkpoints so first-time detection tests true reinjection.
          utimesSync(ledgerPath, oldLedgerTime, oldLedgerTime);
        } else if (existsSync(ledgerPath)) {
          rmSync(ledgerPath, { force: true });
        }
        ledgerOnDisk = s.hasOpenLedger;
      }
      if (s.hasPersisted) {
        writeFileSync(
          statePath,
          JSON.stringify({
            conversationId: 'bfs-real',
            transcriptPath: transcript,
            lastOffset: prefixOffsets[s.compactions],
            lastSize: prefixOffsets[s.compactions],
            lastCompactions: s.compactions,
            lastCheckpointMs: s.compactions > 0 ? Date.UTC(2026, 11, 26, 1, s.compactions, 0) : null,
            lastRemindedAt: s.lastRem >= 0 ? s.lastRem : null,
            preCompactionReminded: s.preRem,
            ledgerSeen: s.ledgerSeen,
            lastLedgerInjectedCompactions: s.lastLed >= 0 ? s.lastLed : null,
            pendingStopCheckAt: s.pendingStop >= 0 ? s.pendingStop : null,
            muted: s.muted,
          }),
          'utf8',
        );
      } else if (existsSync(statePath)) {
        rmSync(statePath, { force: true });
      }
    }

    function readBackAbstract(prevS) {
      const st = readState(statePath);
      if (!st) return { ...prevS, hasPersisted: false };
      return {
        compactions: st.lastCompactions ?? 0,
        ledgerSeen: Boolean(st.ledgerSeen),
        lastLed: typeof st.lastLedgerInjectedCompactions === 'number' ? st.lastLedgerInjectedCompactions : -1,
        lastRem: typeof st.lastRemindedAt === 'number' ? st.lastRemindedAt : -1,
        preRem: Boolean(st.preCompactionReminded),
        pendingStop: typeof st.pendingStopCheckAt === 'number' ? st.pendingStopCheckAt : -1,
        muted: Boolean(st.muted),
        hasOpenLedger: prevS.hasOpenLedger,
        remindCard: prevS.remindCard,
        hasPersisted: true,
      };
    }

    const encode = (s) =>
      `${s.compactions}|${+s.ledgerSeen}|${s.lastLed}|${s.lastRem}|${+s.preRem}|${s.pendingStop}|${+s.muted}|${+s.hasOpenLedger}|${+s.remindCard}|${+s.hasPersisted}`;

    const visited = new Set();
    const queue = [];
    for (const hasOpenLedger of [false, true]) {
      for (const remindCard of [false, true]) {
        const init = {
          compactions: 0, ledgerSeen: false, lastLed: -1, lastRem: -1, preRem: false, pendingStop: -1,
          muted: false, hasOpenLedger, remindCard, hasPersisted: false,
        };
        visited.add(encode(init));
        queue.push(init);
      }
    }

    let realPostCalls = 0;
    let realStopCalls = 0;
    let noTicketStopCalls = 0;
    let stopContinues = 0;
    let stopSilentClears = 0;
    let preCompactionFires = 0;
    let secondRemindFires = 0;
    let realTruncFires = 0;

    while (queue.length > 0) {
      const cur = queue.shift();
      // External ledger toggle
      const toggled = { ...cur, hasOpenLedger: !cur.hasOpenLedger };
      if (!visited.has(encode(toggled))) {
        visited.add(encode(toggled));
        queue.push(toggled);
      }

      const cfg = { enabled: true, remindCard: cur.remindCard, threshold: 2, remindEvery: 1, preCompactionTokens: 380000 };
      const actions = [
        { isTurnEnd: false, nextC: Math.min(3, cur.compactions + 1), truncate: false, userCmd: 'normal', highTok: false },
        { isTurnEnd: true, nextC: cur.compactions, truncate: false, userCmd: 'normal', highTok: false },
        { isTurnEnd: true, nextC: Math.min(3, cur.compactions + 1), truncate: false, userCmd: 'normal', highTok: false },
        { isTurnEnd: true, nextC: Math.min(3, cur.compactions + 1), truncate: false, userCmd: 'mute', highTok: false },
        { isTurnEnd: true, nextC: Math.min(3, cur.compactions + 1), truncate: false, userCmd: 'handoff', highTok: false },
        { isTurnEnd: true, nextC: 0, truncate: cur.compactions > 0, userCmd: 'normal', highTok: cur.compactions === 0 },
      ];

      for (const act of actions) {
        if (act.truncate && cur.compactions === 0) continue;
        materializeState(cur);
        const tailLine = !act.isTurnEnd ? midLine : act.highTok ? endLineHighTok : endLineNormal;
        const nextPayloadText = prefixes[act.nextC] + tailLine;
        if (act.truncate) {
          assert.ok(
            Buffer.byteLength(nextPayloadText, 'utf8') < prefixOffsets[cur.compactions],
            `BFS self-check: truncated size ${Buffer.byteLength(nextPayloadText, 'utf8')} must be < prevOffset ${prefixOffsets[cur.compactions]}`,
          );
        }
        writeFileSync(transcript, nextPayloadText, 'utf8');
        const userInput = act.userCmd === 'mute' ? '静音交接' : act.userCmd === 'handoff' ? '交接' : 'continue';

        const out = evaluateHook(
          { hookEventName: 'PostInvocation', conversationId: 'bfs-real', transcriptPath: transcript, artifactDirectoryPath: art, lastUserInput: userInput },
          { config: cfg },
        );
        realPostCalls += 1;
        const next = readBackAbstract({ ...cur, compactions: act.nextC });

        const sysMsg = out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
        const userMd = out.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
        const ledgerInjected = sysMsg.length > 0;
        const emittedCard = userMd.includes('长会话交接提醒') && !userMd.includes('已为当前窗口静音');
        const emittedPre = userMd.includes('首次压缩前无损交接预告');
        if (emittedPre) preCompactionFires += 1;
        if (emittedCard && cur.lastRem >= 0) secondRemindFires += 1;

        const earlyEndSkipped = act.isTurnEnd && (cur.muted || !cur.remindCard) && !cur.hasOpenLedger && !cur.ledgerSeen && cur.pendingStop < 0;

        // Verify genuine truncation reset whenever state is persisted and not legally early-exited
        if (act.truncate && cur.hasPersisted && !earlyEndSkipped) {
          realTruncFires += 1;
          assert.equal(next.compactions, 0, `Truncate did not reset compactions from ${encode(cur)}`);
          assert.equal(next.lastRem, -1, `Truncate did not reset lastRemindedAt from ${encode(cur)}`);
          assert.equal(next.preRem, false, `Truncate did not reset preCompactionReminded from ${encode(cur)}`);
        }

        // Inv-1 (bidirectional iff): inject ledger if and only if eligible!
        const effLastLed = cur.lastLed >= 0 ? cur.lastLed : (cur.hasPersisted ? cur.compactions : 0);
        const shouldFirstInject =
          !cur.ledgerSeen &&
          cur.hasOpenLedger &&
          act.nextC > 0 &&
          !(cur.hasPersisted && !act.truncate && act.nextC === cur.compactions);
        const shouldRepeatInject =
          cur.ledgerSeen &&
          cur.hasOpenLedger &&
          !act.truncate &&
          act.nextC > effLastLed;
        const expectLedgerInject = shouldFirstInject || shouldRepeatInject;
        assert.equal(
          ledgerInjected,
          expectLedgerInject,
          `Inv-1 (iff) violated on real evaluateHook from ${encode(cur)} act=${JSON.stringify(act)}: expected ${expectLedgerInject}, got ${ledgerInjected}`,
        );

        if (next.pendingStop >= 0) {
          assert.equal(emittedCard || emittedPre, false, 'Inv-4 violated: card fired while Stop ticket armed');
        }
        if (cur.muted || !cur.remindCard) {
          assert.equal(emittedCard || emittedPre, false, 'Inv-5 violated: card emitted while muted or remindCard=false');
        }
        if (act.userCmd === 'mute' || act.userCmd === 'handoff') {
          assert.equal(next.pendingStop, -1, 'Inv-3a violated: Stop ticket armed during mute/handoff');
          assert.equal(emittedCard || emittedPre, false, 'Inv-3a violated: card emitted during mute/handoff');
        }
        if (act.isTurnEnd && act.userCmd === 'handoff' && !cur.muted && !earlyEndSkipped && act.nextC >= cfg.threshold) {
          assert.equal(next.lastRem, act.nextC, `Inv-3a violated: handoff did not advance lastRem from ${encode(cur)}`);
        }
        if (emittedPre) {
          assert.equal(cur.preRem, false, 'Inv-6 violated: pre-compaction notice fired more than once');
          assert.equal(next.preRem, true, 'Inv-6 violated: preCompactionReminded not persisted');
        }

        if (!visited.has(encode(next))) {
          visited.add(encode(next));
          queue.push(next);
        }

        // Verify Stop hook across BOTH armed turn-end states AND unarmed / mid-turn states!
        if (act.isTurnEnd && next.pendingStop >= 0) {
          const stopCases = [
            { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false, expectContinue: true },
            { terminationReason: 'NO_TOOL_CALL', fullyIdle: false, continuationActive: false, expectContinue: false },
            { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true, expectContinue: false },
            { terminationReason: 'USER_CANCELED', fullyIdle: true, continuationActive: false, expectContinue: false },
          ];
          for (const sc of stopCases) {
            materializeState(next);
            const stopOut = evaluateHook(
              {
                hookEventName: 'Stop',
                conversationId: 'bfs-real',
                transcriptPath: transcript,
                artifactDirectoryPath: art,
                terminationReason: sc.terminationReason,
                fullyIdle: sc.fullyIdle,
                continuationActive: sc.continuationActive,
              },
              { config: cfg },
            );
            realStopCalls += 1;
            assertValidStopOutput(stopOut, sc.expectContinue);
            const afterStop = readBackAbstract(next);
            assert.equal(afterStop.pendingStop, -1, 'Inv-2 violated: Stop did not tear one-shot ticket');
            if (sc.expectContinue) stopContinues += 1;
            else stopSilentClears += 1;
            if (!visited.has(encode(afterStop))) {
              visited.add(encode(afterStop));
              queue.push(afterStop);
            }
          }
        } else if (next.pendingStop === -1) {
          // Reuse just-written disk state (zero redundant materializeState) to prove unarmed Stop is strictly silent!
          const silentStop = evaluateHook(
            {
              hookEventName: 'Stop',
              conversationId: 'bfs-real',
              transcriptPath: transcript,
              artifactDirectoryPath: art,
              terminationReason: 'NO_TOOL_CALL',
              fullyIdle: true,
              continuationActive: false,
            },
            { config: cfg },
          );
          noTicketStopCalls += 1;
          assertValidStopOutput(silentStop, false);
        } else {
          // Mid-turn early exit (!isTurnEnd && !hasOpenLedger) carrying a pre-existing ticket: mid-turn abort fires USER_CANCELED and must tear ticket silently.
          const cancelStop = evaluateHook(
            {
              hookEventName: 'Stop',
              conversationId: 'bfs-real',
              transcriptPath: transcript,
              artifactDirectoryPath: art,
              terminationReason: 'USER_CANCELED',
              fullyIdle: true,
              continuationActive: false,
            },
            { config: cfg },
          );
          realStopCalls += 1;
          assertValidStopOutput(cancelStop, false);
          assert.equal(readBackAbstract(next).pendingStop, -1, 'Inv-2 violated: mid-turn USER_CANCELED did not tear ticket');
        }
      }
    }

    assert.ok(visited.size >= 140, `Expected rich real reachable state space for 0..3 compactions, got ${visited.size}`);
    assert.ok(realPostCalls >= 800, `Expected >=800 real PostInvocation calls, got ${realPostCalls}`);
    assert.ok(realStopCalls >= 100, `Expected >=100 armed Stop transitions, got ${realStopCalls}`);
    assert.ok(noTicketStopCalls >= 500, `Expected >=500 unarmed/mid-turn Stop checks, got ${noTicketStopCalls}`);
    assert.ok(realTruncFires >= 10, `Expected genuine truncation resets, got ${realTruncFires}`);
    assert.ok(secondRemindFires > 0, `Expected repeat reminder cycle (compactions=3) to fire, got ${secondRemindFires}`);
    assert.ok(stopContinues > 0 && stopSilentClears > 0 && preCompactionFires > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Core PostInvocation + Stop Real Runtime Integration Tests
// ---------------------------------------------------------------------------
test('dual-hook end-to-end: turn-end compaction injects immediately in PostInvocation and auto-continues in Stop (zero blind run, zero double inject, zero loop)', () => {
  const dir = makeTempDir();
  try {
    const artifactDir = join(dir, 'artifacts');
    const ledgerPath = join(artifactDir, 'scratch', 'plan-ledger.md');
    const transcript = join(dir, 'transcript.jsonl');
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2 };

    // Initial ledger at 0 compactions -> establishes ledgerSeen=true at 0
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(
      ledgerPath,
      '# 重构总账\n\n## 关键拍板与排雷\n- CustomDialogController 必须字段初始化\n\n## Wave 1\n- [x] Done\n\n## Wave 2\n- [ ] Pending item\n',
      'utf8',
    );
    writeFileSync(transcript, buildTranscript(0), 'utf8');
    assert.deepEqual(
      evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'dual-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }, { config: cfg }),
      {},
    );

    // Turn-end compaction hits threshold (3 compactions) while Wave 2 is still open!
    appendCompactionsAndReply(transcript, 3, 200);
    const postRes = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'dual-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir },
      { config: cfg },
    );
    // 1. PostInvocation IMMEDIATELY injects ledger + pinnedNotes (zero blind run) and DEFERS remindCard (no metadata)!
    assertValidLedgerPostInvocation(postRes);
    const sys = postRes.injectSteps[0].systemMessage;
    assert.match(sys.systemMessage, /CustomDialogController 必须字段初始化/);
    assert.match(sys.systemMessage, /Pending item/);

    const stateAfterPost = readState(resolveStatePath({ artifactDirectoryPath: artifactDir }));
    assert.equal(stateAfterPost.pendingStopCheckAt, 3);
    assert.equal(stateAfterPost.lastLedgerInjectedCompactions, 3);
    assert.equal(stateAfterPost.lastRemindedAt, null, 'must NOT consume lastRemindedAt before deferred card shows');

    // 2. Stop fires 115ms later with NO_TOOL_CALL + fullyIdle=true + continuationActive=false -> auto-continues!
    const stopRes = evaluateHook(
      {
        hookEventName: 'Stop',
        conversationId: 'dual-1',
        transcriptPath: transcript,
        artifactDirectoryPath: artifactDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
      },
      { config: cfg },
    );
    assertValidStopOutput(stopRes, true);
    assert.match(stopRes.reason, /第 3 轮上下文压缩/);

    // Ticket is torn immediately -> second Stop call is strictly silent (zero loop!)
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).pendingStopCheckAt, null);
    const stopAgain = evaluateHook(
      {
        hookEventName: 'Stop',
        conversationId: 'dual-1',
        transcriptPath: transcript,
        artifactDirectoryPath: artifactDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: true,
      },
      { config: cfg },
    );
    assertValidStopOutput(stopAgain, false);

    // 3. Model finishes continuation and stops for real (no new compaction) -> deferred remindCard now renders cleanly!
    const finalPost = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'dual-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(finalPost);
    assert.match(finalPost.injectSteps[0].systemMessage.metadata.user_markdown, /3 轮上下文压缩/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop stays silent (and tears ticket) on fullyIdle=false, USER_CANCELED, continuationActive=true, and direct mute/handoff turns', () => {
  const dir = makeTempDir();
  try {
    const artifactDir = join(dir, 'artifacts');
    const ledgerPath = join(artifactDir, 'scratch', 'plan-ledger.md');
    const transcript = join(dir, 'transcript.jsonl');
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2 };

    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, '# Ledger\n\n## Wave 1\n- [ ] Open item\n', 'utf8');
    writeFileSync(transcript, buildTranscript(0), 'utf8');
    evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }, { config: cfg });

    // Case A: fullyIdle=false (waiting for subagent) -> ledger ALREADY injected by PostInvocation, Stop does NOT continue!
    appendCompactionsAndReply(transcript, 1, 100);
    const p1 = evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }, { config: cfg });
    assert.equal(p1.injectSteps.length, 1);
    const s1 = evaluateHook(
      { hookEventName: 'Stop', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, terminationReason: 'NO_TOOL_CALL', fullyIdle: false, continuationActive: false },
      { config: cfg },
    );
    assertValidStopOutput(s1, false);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).pendingStopCheckAt, null);

    // Case B: USER_CANCELED -> Stop tears ticket and stays silent
    appendCompactionsAndReply(transcript, 1, 200);
    evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }, { config: cfg });
    const s2 = evaluateHook(
      { hookEventName: 'Stop', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, terminationReason: 'USER_CANCELED', fullyIdle: true, continuationActive: false },
      { config: cfg },
    );
    assertValidStopOutput(s2, false);

    // Case C: Turn-end compaction on user saying "交接" -> PostInvocation does NOT arm Stop, Stop stays silent!
    appendCompactionsAndReply(transcript, 1, 300);
    const p3 = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, lastUserInput: '交接' },
      { config: cfg },
    );
    assert.equal(p3.injectSteps.length, 1);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).pendingStopCheckAt, null);
    const s3 = evaluateHook(
      { hookEventName: 'Stop', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false },
      { config: cfg },
    );
    assertValidStopOutput(s3, false);

    // Case D: Turn-end compaction on user saying "静音交接" -> preserves mute confirmation AND does NOT arm Stop!
    appendCompactionsAndReply(transcript, 1, 400);
    const p4 = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, lastUserInput: '静音交接' },
      { config: cfg },
    );
    assertValidLedgerPostInvocation(p4, { expectMute: true });
    assert.match(p4.injectSteps[0].systemMessage.metadata.user_markdown, /已为当前窗口静音/);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).muted, true);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).pendingStopCheckAt, null);

    // Case E (BFS-caught regression): repeated "静音交接" when ALREADY muted on turn-end compaction must STILL NOT arm Stop!
    appendCompactionsAndReply(transcript, 1, 500);
    const p5 = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'guard-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir, lastUserInput: '静音交接' },
      { config: cfg },
    );
    assert.equal(p5.injectSteps.length, 1);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artifactDir })).pendingStopCheckAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PostInvocation NEVER reminds mid-turn, supports >24KB final answers, and respects independent remindCard=false toggle', () => {
  const dir = makeTempDir();
  try {
    const artifactDir = join(dir, 'artifacts');
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2 };

    for (const ending of ['tool_call', 'tool_result', 'canceled']) {
      const t = join(dir, `t-${ending}.jsonl`);
      writeFileSync(t, buildTranscript(4, [], { ending }), 'utf8');
      assert.deepEqual(
        evaluateHook({ hookEventName: 'PostInvocation', conversationId: `mid-${ending}`, transcriptPath: t, artifactDirectoryPath: artifactDir }, { config: cfg }),
        {},
      );
    }

    // >24KB long final answer dynamically expands tail window and reminds
    const tLong = join(dir, 't-long.jsonl');
    writeFileSync(tLong, buildTranscript(4, [], { finalContent: 'Final: ' + 'A'.repeat(28000) }), 'utf8');
    assert.equal(isTurnEndEntry(readLastJsonlEntry(tLong, readFileSync(tLong).length)), true);
    const reminded = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'end-long', transcriptPath: tLong, artifactDirectoryPath: artifactDir },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(reminded);

    // Independent remindCard=false suppresses card while STILL injecting ledger anti-amnesia!
    const art2 = join(dir, 'art-nocard');
    const ledger2 = join(art2, 'scratch', 'plan-ledger.md');
    mkdirSync(dirname(ledger2), { recursive: true });
    writeFileSync(ledger2, '# L\n\n## Wave 1\n- [ ] Keep going\n', 'utf8');
    const t2 = join(dir, 't-nocard.jsonl');
    writeFileSync(t2, buildTranscript(0), 'utf8');
    evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'nc-1', transcriptPath: t2, artifactDirectoryPath: art2 },
      { config: { enabled: true, remindCard: false, threshold: 3, remindEvery: 2 } },
    );
    appendCompactionsAndReply(t2, 3, 100, 'tool_result');
    const midRes = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'nc-1', transcriptPath: t2, artifactDirectoryPath: art2 },
      { config: { enabled: true, remindCard: false, threshold: 3, remindEvery: 2 } },
    );
    assert.equal(midRes.injectSteps.length, 1);
    assert.match(midRes.injectSteps[0].systemMessage.systemMessage, /Keep going/);

    // Turn end at 3 compactions with remindCard=false -> 0 card!
    appendCompactionsAndReply(t2, 0, 200, 'turn_end');
    assert.deepEqual(
      evaluateHook(
        { hookEventName: 'PostInvocation', conversationId: 'nc-1', transcriptPath: t2, artifactDirectoryPath: art2 },
        { config: { enabled: true, remindCard: false, threshold: 3, remindEvery: 2 } },
      ),
      {},
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subagents are skipped via 512B header sniff (no dead isSubagentByEnv export) and 0-compaction short sessions write 0 state files', () => {
  assert.equal('isSubagentByEnv' in compactWatch, false, 'dead isSubagentByEnv must be physically deleted');
  const dir = makeTempDir();
  try {
    const artifactDir = join(dir, 'artifacts');
    const statePath = join(artifactDir, 'scratch', '.session-handoff-state.json');
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2 };

    const subTranscript = join(dir, 'subagent.jsonl');
    writeFileSync(subTranscript, buildTranscript(8, [], { subagent: true, padFirstLine: 6000 }), 'utf8');
    assert.deepEqual(
      evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'sub-1', transcriptPath: subTranscript, artifactDirectoryPath: artifactDir }, { config: cfg }),
      {},
    );
    assert.equal(existsSync(statePath), false);

    const shortMain = join(dir, 'short-main.jsonl');
    writeFileSync(shortMain, buildTranscript(0), 'utf8');
    assert.deepEqual(
      evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'short-1', transcriptPath: shortMain, artifactDirectoryPath: artifactDir }, { config: cfg }),
      {},
    );
    assert.equal(existsSync(statePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parsePlanLedger: top-pinned pinnedNotes isolation, zero false unmarkedCount, wave-heading demotion, 6KB/32KB priority cap, and v2.2 parser defenses', () => {
  // 1. Top-pinned `## 关键拍板与排雷` + all waves completed -> hasOpenWork=false, unmarkedCount=0, pinnedNotesText STILL preserved!
  const allDoneWithPinned = [
    '\uFEFF# 卷舒执行总账',
    '',
    '## 关键拍板与排雷',
    '- 排雷：CustomDialogController 必须字段初始化，否则真机 ReferenceError (ReaderPage.ets#jumpDialog)',
    '- 拍板：永久取消任意代码行数硬上限',
    '',
    '## Wave 1',
    '- [x] 完成书架恢复 (`f27614d`)',
    '  - 缩进已完成备注（绝不能泄露）',
    '- [~] 取消旧动画（用户批准）',
  ].join('\r\n');
  const parsedDone = parsePlanLedger(allDoneWithPinned);
  assert.equal(parsedDone.hasOpenWork, false);
  assert.equal(parsedDone.unmarkedCount, 0);
  assert.equal(parsedDone.unparsedFallback, false);
  assert.equal(parsedDone.doneCount, 1);
  assert.equal(parsedDone.droppedCount, 1);
  assert.match(parsedDone.pinnedNotesText, /CustomDialogController/);
  assert.match(parsedDone.pinnedNotesText, /永久取消任意代码行数硬上限/);

  // 2. Wave heading containing "拍板/排雷" word (e.g. `## Wave 2：架构拍板与排雷落地`) is NOT swallowed as pinnedNotes!
  const waveNotPinned = [
    '# 总账',
    '## Wave 2：架构拍板与排雷落地',
    '- [ ] 真实任务项 A',
    '- 未标状态任务项 B',
  ].join('\n');
  const pWave = parsePlanLedger(waveNotPinned);
  assert.equal(pWave.pinnedNotesText, '');
  assert.equal(pWave.openCount, 1);
  assert.equal(pWave.unmarkedCount, 1);
  assert.equal(pWave.hasOpenWork, true);

  // 3. Pinned-named section containing checkboxes demotes to task section without dropping preceding unmarked bullets!
  const demoted = [
    '# 总账',
    '## 排雷清单',
    '- 漏打方括号的任务 1',
    '- [ ] 正常任务 2',
  ].join('\n');
  const pDem = parsePlanLedger(demoted);
  assert.equal(pDem.pinnedNotesText, '');
  assert.equal(pDem.openCount, 1);
  assert.equal(pDem.unmarkedCount, 1);

  // 4. Stray unclosed fence NEVER swallows waves, while closed fence IS ignored; open sub-notes kept, closed sub-notes stripped.
  const fenced = [
    '# 总账',
    '```js',
    '- [ ] fake inside closed fence',
    '```',
    '## Wave 1',
    '- [x] 已完成',
    '  > 已完成引用不应泄露',
    '- [ ] 待办 1',
    '  - 待办 1 验收子备注',
    '```',
    '## Wave 2',
    '- [ ] 未闭合围栏后的真实波次绝不能被吞',
  ].join('\n');
  const pFence = parsePlanLedger(fenced);
  assert.equal(pFence.openCount, 2);
  assert.match(pFence.renderedBody, /待办 1 验收子备注/);
  assert.match(pFence.renderedBody, /未闭合围栏后的真实波次绝不能被吞/);
  assert.doesNotMatch(pFence.renderedBody, /fake inside closed fence/);
  assert.doesNotMatch(pFence.renderedBody, /已完成引用不应泄露/);

  // 5. Over 32KB budget: pinnedNotes stays at TOP (capped <= 6KB), deferred [-] item preserved, total <= 32KB.
  const hugePinned = Array.from({ length: 80 }, (_, i) => `- 排雷 #${i}: ${'P'.repeat(120)}`).join('\n');
  const hugeWaves = Array.from({ length: 120 }, (_, i) => `- [ ] Wave1 item #${i}: ${'X'.repeat(350)}`).join('\n');
  const hugeDoc = `# Big\n\n## 关键拍板与排雷\n${hugePinned}\n\n## Wave 1\n${hugeWaves}\n\n## Wave 9\n- [-] 靠后波次进行中项\n`;
  const pHuge = parsePlanLedger(hugeDoc);
  assert.equal(pHuge.pinnedTruncated, true);
  assert.ok(Buffer.byteLength(pHuge.pinnedNotesText, 'utf8') <= PINNED_NOTES_MAX_BYTES);
  assert.equal(pHuge.truncated, true);
  assert.ok(Buffer.byteLength(pHuge.renderedBody, 'utf8') <= LEDGER_MAX_INJECT_BYTES);
  assert.match(pHuge.renderedBody, /排雷 #0/);
  assert.match(pHuge.renderedBody, /靠后波次进行中项/);
  assert.ok(pHuge.renderedBody.indexOf('排雷 #0') < pHuge.renderedBody.indexOf('Wave1 item #0'), 'pinnedNotes must render BEFORE waves');

  // 6. Pure freeform file (0 checkboxes, 0 pinnedNotes) triggers unparsedFallback
  const freeform = parsePlanLedger('# Notes\nJust plain text without checkboxes');
  assert.equal(freeform.unparsedFallback, true);
  assert.equal(freeform.hasOpenWork, true);
});

test('first-time ledger +1000ms anti-echo bracket (relative clock, isolated dirs) and truncation reset', () => {
  const dir = makeTempDir();
  try {
    const cfg = { enabled: true, remindCard: true, threshold: 5, remindEvery: 2 };
    const cpMs = Date.now() - 60_000;
    const cpIso = new Date(cpMs).toISOString();

    // Case 1: ledger created AFTER checkpoint (+1200ms >= +1000ms) -> NO echo, NO Stop ticket!
    const dAfter = join(dir, 'after-margin');
    const artAfter = join(dAfter, 'artifacts');
    const ledgerAfter = join(artAfter, 'scratch', 'plan-ledger.md');
    const tAfter = join(dAfter, 'transcript.jsonl');
    mkdirSync(dirname(ledgerAfter), { recursive: true });
    writeFileSync(tAfter, buildTranscript(1, [], { checkpointTimestamps: [cpIso] }), 'utf8');
    writeFileSync(ledgerAfter, '# New Plan\n\n## Wave 1\n- [ ] Task A\n', 'utf8');
    utimesSync(ledgerAfter, new Date(cpMs + 1200), new Date(cpMs + 1200));

    const resAfter = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'echo-after', transcriptPath: tAfter, artifactDirectoryPath: artAfter },
      { config: cfg },
    );
    assert.deepEqual(resAfter, {});
    const stAfter = readState(resolveStatePath({ artifactDirectoryPath: artAfter }));
    assert.equal(stAfter.ledgerSeen, true);
    assert.equal(stAfter.lastLedgerInjectedCompactions, 1);
    assert.equal(stAfter.pendingStopCheckAt, null);

    // Case 2: ledger created INSIDE +1000ms margin (+500ms < +1000ms) -> MUST inject & arm Stop!
    const dInside = join(dir, 'inside-margin');
    const artInside = join(dInside, 'artifacts');
    const ledgerInside = join(artInside, 'scratch', 'plan-ledger.md');
    const tInside = join(dInside, 'transcript.jsonl');
    mkdirSync(dirname(ledgerInside), { recursive: true });
    writeFileSync(tInside, buildTranscript(1, [], { checkpointTimestamps: [cpIso] }), 'utf8');
    writeFileSync(ledgerInside, '# Borderline Plan\n\n## Wave 1\n- [ ] Task B\n', 'utf8');
    utimesSync(ledgerInside, new Date(cpMs + 500), new Date(cpMs + 500));

    const resInside = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'echo-inside', transcriptPath: tInside, artifactDirectoryPath: artInside },
      { config: cfg },
    );
    assertValidLedgerPostInvocation(resInside);
    assert.match(resInside.injectSteps[0].systemMessage.systemMessage, /Task B/);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artInside })).pendingStopCheckAt, 1);

    // Case 3: pre-existing ledger created BEFORE checkpoint (-5000ms) -> MUST inject & arm Stop!
    const dBefore = join(dir, 'before-cp');
    const artBefore = join(dBefore, 'artifacts');
    const ledgerBefore = join(artBefore, 'scratch', 'plan-ledger.md');
    const tBefore = join(dBefore, 'transcript.jsonl');
    mkdirSync(dirname(ledgerBefore), { recursive: true });
    writeFileSync(tBefore, buildTranscript(1, [], { checkpointTimestamps: [cpIso] }), 'utf8');
    writeFileSync(ledgerBefore, '# Old Plan\n\n## Wave 1\n- [ ] Task C\n', 'utf8');
    utimesSync(ledgerBefore, new Date(cpMs - 5000), new Date(cpMs - 5000));

    const resBefore = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'echo-before', transcriptPath: tBefore, artifactDirectoryPath: artBefore },
      { config: cfg },
    );
    assertValidLedgerPostInvocation(resBefore);
    assert.match(resBefore.injectSteps[0].systemMessage.systemMessage, /Task C/);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artBefore })).pendingStopCheckAt, 1);

    // Truncating transcript resets compactions/watermarks cleanly
    writeFileSync(tAfter, buildTranscript(0), 'utf8');
    evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'echo-after', transcriptPath: tAfter, artifactDirectoryPath: artAfter },
      { config: cfg },
    );
    const stReset = readState(resolveStatePath({ artifactDirectoryPath: artAfter }));
    assert.equal(stReset.lastCompactions, 0);
    assert.equal(stReset.lastLedgerInjectedCompactions, 0);
    assert.equal(stReset.pendingStopCheckAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI subprocess E2E honors strict protojson schema for PostInvocation & Stop, isolates host config, and fails open on malformed stdin', () => {
  const dir = makeTempDir();
  try {
    const artifactDir = join(dir, 'artifacts');
    const ledgerPath = join(artifactDir, 'scratch', 'plan-ledger.md');
    const transcript = join(dir, 'transcript.jsonl');
    const subEnv = buildSubprocessEnv();

    // Malformed & empty stdin both fail open to {}
    const bad = spawnSync(process.execPath, [SCRIPT_PATH], { input: '{broken', env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout), {});
    const emptyIn = spawnSync(process.execPath, [SCRIPT_PATH], { input: '', env: subEnv, encoding: 'utf8', timeout: 20000 });
    assert.equal(emptyIn.status, 0);
    assert.deepEqual(JSON.parse(emptyIn.stdout), {});

    // Disabled via env short-circuits cleanly
    const disabledCall = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hookEventName: 'PostInvocation', conversationId: 'cli-off', transcriptPath: transcript, artifactDirectoryPath: artifactDir }),
      env: buildSubprocessEnv({ SESSION_HANDOFF_ENABLED: 'false' }),
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(disabledCall.status, 0);
    assert.deepEqual(JSON.parse(disabledCall.stdout), {});

    // Real PostInvocation -> Stop E2E via CLI
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, '# L\n\n## Wave 1\n- [ ] Do thing\n', 'utf8');
    writeFileSync(transcript, buildTranscript(0), 'utf8');
    const initCall = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hookEventName: 'PostInvocation', conversationId: 'cli-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }),
      env: subEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(initCall.status, 0);
    assert.deepEqual(JSON.parse(initCall.stdout), {});

    appendFileSync(
      transcript,
      `${JSON.stringify({ step_index: 200, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming' })}\n` +
        `${JSON.stringify({ step_index: 201, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' })}\n`,
      'utf8',
    );
    const postCall = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hookEventName: 'PostInvocation', conversationId: 'cli-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }),
      env: subEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(postCall.status, 0);
    const postOut = JSON.parse(postCall.stdout);
    assertValidLedgerPostInvocation(postOut);
    assert.match(postOut.injectSteps[0].systemMessage.systemMessage, /Do thing/);

    // Unknown hookEventName returns {}
    const unknownEvt = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'cli-1', transcriptPath: transcript, artifactDirectoryPath: artifactDir }),
      env: subEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(unknownEvt.status, 0);
    assert.deepEqual(JSON.parse(unknownEvt.stdout), {});

    const stopCall = spawnSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'cli-1',
        transcriptPath: transcript,
        artifactDirectoryPath: artifactDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
      }),
      env: subEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(stopCall.status, 0);
    assertValidStopOutput(JSON.parse(stopCall.stdout), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('utility helpers: countCompactions, loadConfig (incl. remindCard), resolveTranscriptPath, shouldRemind, path alignment', () => {
  const dir = makeTempDir();
  try {
    const t = join(dir, 'transcript.jsonl');
    writeFileSync(
      t,
      buildTranscript(2, [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '{"type":"CHECKPOINT"}' }),
        JSON.stringify({ step_index: 2, type: 'CHECKPOINT', content: '# Browser Session Checkpoint\n...' }),
        '{broken "CHECKPOINT"',
      ]),
      'utf8',
    );
    assert.equal(countCompactions(t), 2);

    const full = join(dir, 'transcript_full.jsonl');
    writeFileSync(full, '', 'utf8');
    assert.equal(resolveTranscriptPath(full), t);

    // Legacy 5-key config.json MUST default pinLatestOnLaunch=true and archiveOldOnLaunch=false!
    const cfgPath = join(dir, 'cfg.json');
    writeFileSync(cfgPath, JSON.stringify({ enabled: true, remindCard: false, threshold: 4, remindEvery: 0, preCompactionTokens: 400000 }), 'utf8');
    assert.deepEqual(loadConfig(cfgPath, {}), {
      enabled: true,
      remindCard: false,
      threshold: 4,
      remindEvery: 0,
      preCompactionTokens: 400000,
      pinLatestOnLaunch: true,
      archiveOldOnLaunch: false,
    });
    // Empty-string env var MUST NOT flip archiveOldOnLaunch to true (parseBoolEnv("") trap)!
    assert.deepEqual(
      loadConfig(cfgPath, {
        SESSION_HANDOFF_REMIND_CARD: 'true',
        SESSION_HANDOFF_THRESHOLD: '2',
        SESSION_HANDOFF_PRE_COMPACTION_TOKENS: '0',
        SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH: '   ',
        SESSION_HANDOFF_PIN_LATEST_ON_LAUNCH: 'false',
      }),
      {
        enabled: true,
        remindCard: true,
        threshold: 2,
        remindEvery: 0,
        preCompactionTokens: 0,
        pinLatestOnLaunch: false,
        archiveOldOnLaunch: false,
      },
    );
    assert.equal(loadConfig(cfgPath, { SESSION_HANDOFF_ARCHIVE_OLD_ON_LAUNCH: 'true' }).archiveOldOnLaunch, true);

    assert.equal(shouldRemind(2, null, { threshold: 3, remindEvery: 2 }), false);
    assert.equal(shouldRemind(3, null, { threshold: 3, remindEvery: 2 }), true);
    assert.equal(shouldRemind(4, 3, { threshold: 3, remindEvery: 2 }), false);
    assert.equal(shouldRemind(5, 3, { threshold: 3, remindEvery: 2 }), true);
    assert.equal(shouldRemind(9, 3, { threshold: 3, remindEvery: 0 }), false);

    assert.equal(isDirectHandoffCommand('交接'), true);
    assert.equal(isDirectHandoffCommand('先交接，一键开新窗口'), true);
    const derivedArt = join(dir, 'brain', 'abc');
    const logP = join(derivedArt, '.system_generated', 'logs', 'transcript.jsonl');
    assert.equal(normalizeComparePath(resolveLedgerPath({ transcriptPath: logP })), normalizeComparePath(join(derivedArt, 'scratch', 'plan-ledger.md')));
    assert.equal(normalizeComparePath(resolveStatePath({ transcriptPath: logP })), normalizeComparePath(join(derivedArt, 'scratch', '.session-handoff-state.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v3.0 closing polish: dead exports removed, nested ### headings stay inside pinnedNotes, pre-compaction 380K 1-shot notice + live token readout in cards', () => {
  // 1. Dead internal exports physically removed from compact-watch.cjs
  for (const deadSym of ['LEDGER_FILENAME', 'MID_TURN_WRITE_DELTA_BYTES', 'isSubagentTranscript', 'scanCompactionsIncremental']) {
    assert.equal(deadSym in compactWatch, false, `dead export "${deadSym}" must be removed`);
  }

  // 2. Nested `### ` subheadings inside `## 关键拍板与排雷` stay pinned (0 false unmarkedCount, 0 false hasOpenWork!)
  const nestedPinned = [
    '# 执行总账',
    '',
    '## 关键拍板与排雷',
    '### 渲染层',
    '- 排雷：禁止修改 GL 线程队列顺序',
    '### 存储层',
    '- 拍板：保持外键全开',
    '',
    '## Wave 1',
    '- [x] 全部完工 (`abc1234`)',
  ].join('\n');
  const parsedNested = parsePlanLedger(nestedPinned);
  assert.equal(parsedNested.hasOpenWork, false);
  assert.equal(parsedNested.unmarkedCount, 0);
  assert.match(parsedNested.pinnedNotesText, /### 渲染层/);
  assert.match(parsedNested.pinnedNotesText, /### 存储层/);
  assert.match(parsedNested.pinnedNotesText, /保持外键全开/);

  // 2b. P1-B: `### Wave 1` after `## 关键拍板与排雷` exits pinned section cleanly; mixed `### 渲染层` (notes) + `### 待办子项` (checkbox) splits ONLY the checkbox sub-section!
  const waveAfterPinned = parsePlanLedger('# 总账\n## 关键拍板与排雷\n- 排雷 1：关键架构红线\n### Wave 1\n- [ ] 待办任务 A\n');
  assert.match(waveAfterPinned.pinnedNotesText, /排雷 1：关键架构红线/);
  assert.equal(waveAfterPinned.unmarkedCount, 0);
  assert.equal(waveAfterPinned.openCount, 1);
  assert.equal(waveAfterPinned.sections[0].name, 'Wave 1');

  const mixedSub = parsePlanLedger('# 总账\n## 关键拍板与排雷\n### 渲染层\n- 排雷：保留 GL 线程\n### 待办子项\n- [ ] 真实待办 B\n');
  assert.match(mixedSub.pinnedNotesText, /### 渲染层/);
  assert.match(mixedSub.pinnedNotesText, /保留 GL 线程/);
  assert.doesNotMatch(mixedSub.pinnedNotesText, /待办子项/);
  assert.equal(mixedSub.unmarkedCount, 0);
  assert.equal(mixedSub.openCount, 1);
  assert.equal(mixedSub.sections[0].name, '待办子项');

  // 3. Pre-compaction 1-shot warning at 0 compactions when live tokens >= preCompactionTokens (380K), plus live token readout in threshold reminder card!
  const dir = makeTempDir();
  try {
    const art = join(dir, 'art');
    const t = join(dir, 'transcript.jsonl');
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 };

    // Turn 1: 0 compactions, 405K live tokens -> fires 1-shot pre-compaction notice!
    writeFileSync(
      t,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start' })}\n` +
        `${JSON.stringify({ step_index: 180, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 15000, cache_read_tokens: 390000, content: 'Done phase 1.' })}\n`,
      'utf8',
    );
    const preNotice = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'pre-1', transcriptPath: t, artifactDirectoryPath: art },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(preNotice);
    const md1 = preNotice.injectSteps[0].systemMessage.metadata.user_markdown;
    assert.match(md1, /405K/);
    assert.match(md1, /首次压缩/);

    // Turn 2: still 0 compactions, 430K tokens -> strictly 1-shot (must NOT repeat!)
    appendFileSync(
      t,
      `${JSON.stringify({ step_index: 195, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 20000, cache_read_tokens: 410000, content: 'More work.' })}\n`,
      'utf8',
    );
    const secondPre = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'pre-1', transcriptPath: t, artifactDirectoryPath: art },
      { config: cfg },
    );
    assert.deepEqual(secondPre, {});

    // Turn 3: hits 3 compactions with live tokens 260K -> threshold reminder card includes live token readout (~260K)!
    appendFileSync(
      t,
      [1, 2, 3].map((i) => JSON.stringify({ step_index: 200 + i, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming' })).join('\n') +
        '\n' +
        JSON.stringify({ step_index: 210, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 10000, cache_read_tokens: 250000, content: 'Done.' }) +
        '\n',
      'utf8',
    );
    const thresholdNotice = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'pre-1', transcriptPath: t, artifactDirectoryPath: art },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(thresholdNotice);
    const md3 = thresholdNotice.injectSteps[0].systemMessage.metadata.user_markdown;
    assert.match(md3, /3 轮上下文压缩/);
    assert.match(md3, /260K/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('justHandedOff suppresses reminder cards and advances watermarks at both threshold and pre-compaction windows', () => {
  const dir = makeTempDir();
  try {
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 };

    // Case A: 3 compactions reached (no ledger) + user explicitly said "交接" -> 0 card & lastRemindedAt=3!
    const artA = join(dir, 'art-a');
    const tA = join(dir, 't-a.jsonl');
    writeFileSync(tA, buildTranscript(3), 'utf8');
    const outA = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'jh-a', transcriptPath: tA, artifactDirectoryPath: artA, lastUserInput: '交接' },
      { config: cfg },
    );
    assert.deepEqual(outA, {}, 'must NOT show reminder card when user just said 交接');
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artA })).lastRemindedAt, 3);

    // Next normal reply at same 3 compactions still stays silent because lastRemindedAt=3 was persisted
    appendCompactionsAndReply(tA, 0, 400);
    assert.deepEqual(
      evaluateHook({ hookEventName: 'PostInvocation', conversationId: 'jh-a', transcriptPath: tA, artifactDirectoryPath: artA, lastUserInput: '继续' }, { config: cfg }),
      {},
    );

    // Case B: 0 compactions + 405K tokens + user said "交接" -> 0 pre-compaction card & preCompactionReminded=true!
    const artB = join(dir, 'art-b');
    const tB = join(dir, 't-b.jsonl');
    writeFileSync(
      tB,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start' })}\n` +
        `${JSON.stringify({ step_index: 50, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 15000, cache_read_tokens: 390000, content: 'Handoff ready.' })}\n`,
      'utf8',
    );
    const outB = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'jh-b', transcriptPath: tB, artifactDirectoryPath: artB, lastUserInput: '交接' },
      { config: cfg },
    );
    assert.deepEqual(outB, {}, 'must NOT emit pre-compaction notice when user just said 交接');
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artB })).preCompactionReminded, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fuzzy mute commands (别再提醒 / mute handoff) guard against premature mute before any notice, then apply after pre-compaction or threshold notice', () => {
  const dir = makeTempDir();
  try {
    const cfg = { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 };
    const art = join(dir, 'art');
    const t = join(dir, 't.jsonl');

    // Before any reminder/pre-compaction notice: fuzzy "别再提醒" neither emits card nor sets muted=true
    writeFileSync(t, buildTranscript(3), 'utf8');
    const premature = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'fm-1', transcriptPath: t, artifactDirectoryPath: art, lastUserInput: '别再提醒' },
      { config: cfg },
    );
    assert.deepEqual(premature, {});
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: art }))?.muted, false);

    // Now trigger pre-compaction notice on a separate session, then "mute handoff" MUST apply mute!
    const artPre = join(dir, 'art-pre');
    const tPre = join(dir, 't-pre.jsonl');
    writeFileSync(
      tPre,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'start' })}\n` +
        `${JSON.stringify({ step_index: 50, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 20000, cache_read_tokens: 380000, content: 'Done.' })}\n`,
      'utf8',
    );
    const preOut = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'fm-pre', transcriptPath: tPre, artifactDirectoryPath: artPre, lastUserInput: '继续' },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(preOut);

    const mutedOut = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'fm-pre', transcriptPath: tPre, artifactDirectoryPath: artPre, lastUserInput: 'mute handoff' },
      { config: cfg },
    );
    assertValidZeroTokenPostInvocation(mutedOut);
    assert.match(mutedOut.injectSteps[0].systemMessage.metadata.user_markdown, /已为当前窗口静音/);
    assert.equal(readState(resolveStatePath({ artifactDirectoryPath: artPre })).muted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blind-spot defenses: trailing-newline-free delta, malformed/empty tail, UTF-8 char truncation, ledger blockquotes, tmpdir state fallback, corrupt state recovery, and Stop mismatch', () => {
  const dir = makeTempDir();
  let tmpFallbackStatePath = null;
  try {
    // 1. Trailing-newline-free single-line JSONL + partial broken append (offset held until complete)
    const tNoNl = join(dir, 'no-nl.jsonl');
    writeFileSync(tNoNl, JSON.stringify({ step_index: 1, type: 'CHECKPOINT', content: '# Resuming' }), 'utf8');
    assert.equal(countCompactions(tNoNl), 1);
    const tPartial = join(dir, 'partial.jsonl');
    writeFileSync(tPartial, '{"step_index":1,"type":"CHECKP', 'utf8');
    assert.equal(countCompactions(tPartial), 0);

    // 2. readLastJsonlEntry on empty, whitespace-only, and malformed JSON tail returns null cleanly
    const tEmpty = join(dir, 'empty.jsonl');
    writeFileSync(tEmpty, '', 'utf8');
    assert.equal(readLastJsonlEntry(tEmpty, 0), null);
    const tSpace = join(dir, 'space.jsonl');
    writeFileSync(tSpace, '   \n\r\n  ', 'utf8');
    assert.equal(readLastJsonlEntry(tSpace, readFileSync(tSpace).length), null);
    const tBroken = join(dir, 'broken.jsonl');
    writeFileSync(tBroken, '{"step_index":0}\n{not-json\n', 'utf8');
    assert.equal(readLastJsonlEntry(tBroken, readFileSync(tBroken).length), null);

    // 3. Global & section blockquotes (`> ...`) preserved + single overlong UTF-8 line triggers truncateUtf8ByChars
    const longSingleLine = `- [ ] ${'中'.repeat(400)}`;
    const quoteDoc = ['# 总账', '> 全局约束：严禁跳过回归', '', '## Wave 1', '> 本波重点：先跑红再跑绿', longSingleLine].join('\n');
    const pQuote = parsePlanLedger(quoteDoc, { maxBytes: 512 });
    assert.equal(pQuote.hasOpenWork, true);
    assert.equal(pQuote.truncated, true);
    assert.ok(Buffer.byteLength(pQuote.renderedBody, 'utf8') <= 512);
    assert.match(pQuote.renderedBody, /全局约束/);

    // 4. resolveStatePath fallback to os.tmpdir() when neither artifactDir nor standard logs dir is present
    tmpFallbackStatePath = resolveStatePath({ conversationId: 'tmp-fallback-conv-99', transcriptPath: join(dir, 'plain.jsonl') });
    assert.match(tmpFallbackStatePath, /agy-session-handoff-[0-9a-f]{16}\.json$/);

    // 5. Corrupt state JSON is ignored gracefully by readState and rebuilt cleanly on next PostInvocation
    const art = join(dir, 'corrupt-art');
    const statePath = resolveStatePath({ artifactDirectoryPath: art });
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, '{corrupt json', 'utf8');
    assert.equal(readState(statePath), null);
    const tRec = join(dir, 'recover.jsonl');
    writeFileSync(tRec, buildTranscript(3), 'utf8');
    const recovered = evaluateHook(
      { hookEventName: 'PostInvocation', conversationId: 'rec-1', transcriptPath: tRec, artifactDirectoryPath: art },
      { config: { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 } },
    );
    assertValidZeroTokenPostInvocation(recovered);
    assert.equal(readState(statePath).lastCompactions, 3);

    // 6. Stop hook with mismatched transcriptPath returns {} without clearing armed ticket
    const artStop = join(dir, 'stop-mismatch');
    const tArmed = join(dir, 'armed.jsonl');
    const tOther = join(dir, 'other.jsonl');
    writeFileSync(tArmed, buildTranscript(1), 'utf8');
    writeFileSync(tOther, buildTranscript(1), 'utf8');
    const stopStatePath = resolveStatePath({ artifactDirectoryPath: artStop });
    mkdirSync(dirname(stopStatePath), { recursive: true });
    writeFileSync(stopStatePath, JSON.stringify({ transcriptPath: tArmed, pendingStopCheckAt: 1 }), 'utf8');
    const mismatchOut = evaluateHook(
      { hookEventName: 'Stop', conversationId: 'sm-1', transcriptPath: tOther, artifactDirectoryPath: artStop, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false },
      { config: { enabled: true, remindCard: true, threshold: 3, remindEvery: 2, preCompactionTokens: 380000 } },
    );
    assertValidStopOutput(mismatchOut, false);
    assert.equal(readState(stopStatePath).pendingStopCheckAt, 1);

    // 7. Browser-only checkpoint skips reminder; remindEvery=0 renders once-per-session copy; corrupt config falls back cleanly
    const tBrowser = join(dir, 'browser-only.jsonl');
    writeFileSync(tBrowser, buildTranscript(3, [], { browserCheckpoint: true }), 'utf8');
    assert.deepEqual(
      evaluateHook({ conversationId: 'br-1', transcriptPath: tBrowser, artifactDirectoryPath: join(dir, 'br-art') }, { config: { enabled: true, remindCard: true, threshold: 1, remindEvery: 0, preCompactionTokens: 0 } }),
      {},
    );

    const tOnce = join(dir, 'once.jsonl');
    const artOnce = join(dir, 'once-art');
    const ledgerDone = join(artOnce, 'scratch', 'plan-ledger.md');
    mkdirSync(dirname(ledgerDone), { recursive: true });
    writeFileSync(ledgerDone, '# Done\n\n## Wave 1\n- [x] Finished\n', 'utf8');
    writeFileSync(tOnce, buildTranscript(3), 'utf8');
    const onceCard = evaluateHook(
      { transcriptPath: tOnce, artifactDirectoryPath: artOnce },
      { config: { enabled: true, remindCard: true, threshold: 3, remindEvery: 0, preCompactionTokens: 0 } },
    );
    assertValidZeroTokenPostInvocation(onceCard);
    assert.match(onceCard.injectSteps[0].systemMessage.metadata.user_markdown, /每会话仅提醒一次/);

    const badCfgPath = join(dir, 'bad-cfg.json');
    writeFileSync(badCfgPath, '{broken', 'utf8');
    assert.equal(loadConfig(badCfgPath, {}).threshold, 3);

    // 8. Multiple pinned sections + inline triple-backtick + same-wave truncated [-] priority + many waves sectionSummary truncation
    const manyWaves = Array.from({ length: 45 }, (_, i) => `## Wave ${i + 1}：超长波次名称用于触发节摘要截断验证\n- [ ] 任务 ${i + 1} ${'Z'.repeat(30)}\n`).join('\n');
    const sameWaveTrunc = [
      '# 总账',
      '## 关键拍板',
      '- 拍板 1',
      '## 排雷记录',
      '- 排雷 1',
      '## Wave 0',
      '```inline-code``` 绝非围栏',
      ...Array.from({ length: 30 }, (_, i) => `- [ ] 前置项 ${i}: ${'Q'.repeat(80)}`),
      '- [-] 同波次尾部进行中项',
      manyWaves,
    ].join('\n');
    const pMulti = parsePlanLedger(sameWaveTrunc, { maxBytes: 2400 });
    assert.match(pMulti.pinnedNotesText, /拍板 1/);
    assert.match(pMulti.pinnedNotesText, /排雷 1/);
    assert.match(pMulti.sectionSummaryLine, /共 \d+ 节/);
    assert.match(pMulti.renderedBody, /同波次尾部进行中项/);

    // 9. Defensive utility boundaries (empty inputs, invalid payload, single-line no-newline readLastJsonlEntry)
    assert.deepEqual(evaluateHook(null), {});
    assert.equal(normalizeComparePath(''), '');
    assert.equal(resolveTranscriptPath(''), '');
    assert.equal(resolveTranscriptPath(null), '');
    assert.equal(resolveLedgerPath({}), '');
    const tSingle = join(dir, 'single.jsonl');
    writeFileSync(tSingle, JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'solo' }), 'utf8');
    assert.equal(isTurnEndEntry(readLastJsonlEntry(tSingle, readFileSync(tSingle).length)), true);
    assert.equal(countCompactions(tEmpty), 0);
  } finally {
    if (tmpFallbackStatePath) rmSync(tmpFallbackStatePath, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});


test('v3.2 D1 parsePlanLedger: opt-in includeClosedItems preserves [x]/[~] items with continuation lines without breaking default shape', () => {
  const md = [
    '# Multi-Wave Ledger',
    '',
    '## 关键拍板与排雷',
    '- 排雷：禁止覆盖用户自定义 tags',
    '',
    '## Wave 1 — Foundation',
    '- [x] Implement core parser (commit 2a787c1)',
    '  - Continuation detail with extra commit ref (`2e127bc`)',
    '- [~] Legacy shim removed (approved by user)',
    '  - Reason: zero callers left',
    '',
    '## Wave 2 — Remaining',
    '- [-] Finish integration',
    '  - Sub-step pending',
    '- [ ] Pending item',
    '- Unmarked item needing triage',
  ].join('\n');

  // Default behavior (includeClosedItems omitted/false): sections remain lightweight stats only.
  const def = parsePlanLedger(md);
  assert.equal(def.doneCount, 1);
  assert.equal(def.droppedCount, 1);
  assert.equal(def.openCount, 2);
  assert.equal(def.unmarkedCount, 1);
  assert.equal('doneItems' in def.sections[0], false, 'default parsePlanLedger must not bloat section stats');

  // Opt-in includeClosedItems: full text including indented continuation lines for [x], [~], and open items.
  const full = parsePlanLedger(md, { includeClosedItems: true });
  assert.equal(full.sections.length, 2);
  assert.equal(full.sections[0].doneItems.length, 1);
  assert.match(full.sections[0].doneItems[0], /Implement core parser \(commit 2a787c1\)/);
  assert.match(full.sections[0].doneItems[0], /Continuation detail with extra commit ref \(`2e127bc`\)/);
  assert.equal(full.sections[0].droppedItems.length, 1);
  assert.match(full.sections[0].droppedItems[0], /Legacy shim removed/);
  assert.match(full.sections[0].droppedItems[0], /Reason: zero callers left/);
  assert.equal(full.sections[1].openItems.length, 3);
  assert.equal(full.sections[1].openItems[0].inProgress, true);
  assert.match(full.sections[1].openItems[0].text, /Sub-step pending/);
  assert.equal(full.sections[1].openItems[2].unmarked, true);
});
