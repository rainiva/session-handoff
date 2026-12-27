import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { collectGitSnapshot } from './git.mjs';
import {
  buildNextStatePreservingSameTranscript,
  buildStartupPrompt,
  CLEANUP_SUMMARY_SEED_RE,
  formatActiveHandoffTitle,
  formatHandedOffSourceTitle,
  HANDOFF_HOP_PREFIX_RE,
  inspectHandoffBaseline,
  LEGACY_HANDOFF_PREFIX_RE,
  parseHandoffContract,
  parseHandoffTitle,
  readSessionLedger,
  requireNonBooleanFlags,
  resolveContextPaths,
} from './contract.mjs';
import { extractTranscriptProvenance } from './transcript.mjs';

const require = createRequire(import.meta.url);
const compactWatch = require('../compact-watch.cjs');
const { toPosixPath } = compactWatch;

const MAX_CLEANUP_PAGES = 10;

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

export async function fetchConversationMetadata(conversationId, env = process.env, fetchImpl = globalThis.fetch, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 3000;
  const returnMeta = Boolean(options.returnMeta);
  const { ANTIGRAVITY_LS_ADDRESS: addr, ANTIGRAVITY_CSRF_TOKEN: csrf } = env;
  if (!addr || !csrf || !conversationId || typeof fetchImpl !== 'function') {
    return returnMeta ? { data: null, warning: null } : null;
  }
  try {
    const data = await callConversationService('GetConversation', { conversationId }, env, fetchImpl, timeoutMs);
    return returnMeta ? { data, warning: null } : data;
  } catch (err) {
    const warning = `GetConversation failed (${timeoutMs}ms timeout; sandboxed or LS unreachable): ${err?.message || String(err)}`;
    return returnMeta ? { data: null, warning } : null;
  }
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
