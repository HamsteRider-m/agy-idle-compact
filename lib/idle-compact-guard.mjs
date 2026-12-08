import { existsSync, readFileSync, watch as fsWatch } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from '../../agy-powertools/lib/atomic-fs.mjs';
import { callConversationService, extractConversationTitle, resolveConversationServiceConfig } from '../../agy-powertools/lib/conversation-title-translator.mjs';
import { isValidConversationId } from '../../agy-powertools/lib/session-parser.mjs';

export const IDLE_COMPACT_MINUTES_OPTIONS = Object.freeze([5, 10, 15, 20, 30, 60]);
export const IDLE_COMPACT_THRESHOLD_OPTIONS = Object.freeze([30, 40, 50, 65, 75, 85]);

const STATE_FILENAME = 'idle-compact-guard-state.json';
const STATE_VERSION = 1;
const MAX_TRACKED = 512;
const MAX_TRACKED_CAP = 4096;
const MAX_SESSION_LIMIT_ENTRIES = 256;
const VALID_SESSION_LIMITS = Object.freeze([256000, 500000, 1000000]);
const MAX_TITLE_CHARS = 120;
const LIST_PAGE_SIZE = 30;
// Calm cadence only: the guard never runs a sub-5s timer and never counts down a cache TTL.
const MIN_FOLLOW_UP_MS = 5000;
const DEFAULT_IDLE_MINUTES = 20;
const DEFAULT_THRESHOLD_PERCENT = 85;
const ACTIVE_PROGRESS_STATUSES = new Set(['running', 'canceling']);
// String run-state / status enums used by the native list + session payloads.
const ACTIVE_STATE_VALUES = new Set([
  'RUNNING',
  'RUN_STATE_RUNNING',
  'WAITING',
  'RUN_STATE_WAITING',
  'CANCELING',
  'RUN_STATE_CANCELING',
  'ACTIVE',
  'RUN_STATE_ACTIVE'
]);
const ACTIVE_NUMERIC_STATUSES = new Set([2, 3, 4]);
const normalizeStateToken = value => textOf(value).toUpperCase().replace(/[\s-]+/g, '_');
const isActiveStateValue = value => {
  if (value === true) return true;
  if (typeof value === 'number') return ACTIVE_NUMERIC_STATUSES.has(value);
  const token = normalizeStateToken(value);
  return token ? ACTIVE_STATE_VALUES.has(token) : false;
};
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\ufeff]/g;
const CONVERSATION_FILE_EXT_RE = /\.(?:pb|db(?:-wal|-shm)?|json)$/i;

const toPositiveTimestamp = value => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
};

const toPositiveNumber = value => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

// Timestamps arrive in three shapes: numeric epoch ms, ISO-8601 strings, and
// protobuf Timestamp objects ({ seconds, nanos }). Normalize all of them to ms.
const toTimestampMs = value => {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'object') {
    if (Array.isArray(value)) return 0;
    const seconds = Number(value.seconds ?? value.sec);
    if (Number.isFinite(seconds) && seconds > 0) {
      const nanos = Number(value.nanos ?? value.nanoseconds);
      const extraMs = Number.isFinite(nanos) && nanos > 0 ? Math.floor(nanos / 1e6) : 0;
      return Math.floor(seconds) * 1000 + extraMs;
    }
    const nested = value.value ?? value.ms ?? value.milliseconds ?? value.timestampMs ?? value.iso ?? value.isoString;
    return nested === undefined || nested === value ? 0 : toTimestampMs(nested);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
};

const latestTimestampMs = values => {
  let best = 0;
  for (const value of values) {
    const ms = toTimestampMs(value);
    if (ms > best) best = ms;
  }
  return best;
};

const pickObject = (...values) => values.find(value => value && typeof value === 'object' && !Array.isArray(value)) || null;

const textOf = value => (typeof value === 'string' ? value.trim() : '');

const normalizeActivityId = raw => {
  const cleaned = String(raw ?? '').trim().replace(CONVERSATION_FILE_EXT_RE, '').trim();
  return cleaned && !cleaned.startsWith('.') ? cleaned : '';
};

const normalizeTrackedId = raw => {
  const cleaned = typeof raw === 'string' ? raw.trim() : '';
  return isValidConversationId(cleaned) ? cleaned : '';
};

const lookupTracked = (collection, key) => {
  if (!collection || !key) return null;
  if (collection instanceof Map) {
    const value = collection.get(key);
    return value && typeof value === 'object' ? value : null;
  }
  if (typeof collection === 'object') {
    const value = collection[key];
    return value && typeof value === 'object' ? value : null;
  }
  return null;
};

// Session limits are stored as raw numbers, dismissals as objects: read both shapes.
const sessionLimitOf = (collection, key) => {
  if (!collection || !key) return 0;
  const raw = collection instanceof Map
    ? collection.get(key)
    : (typeof collection === 'object' ? collection[key] : null);
  return toPositiveNumber(raw && typeof raw === 'object' ? raw.limit : raw);
};

const pruneTracked = (map, maxTracked) => {
  while (map.size > maxTracked) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const pruneExpiredSnoozes = (snoozed, nowMs) => {
  if (!(snoozed instanceof Map) || !snoozed.size) return false;
  const currentMs = toPositiveTimestamp(nowMs);
  if (!(currentMs > 0)) return false;
  let removed = false;
  for (const [id, entry] of snoozed) {
    if (toPositiveTimestamp(entry?.untilMs) <= currentMs) {
      snoozed.delete(id);
      removed = true;
    }
  }
  return removed;
};

const rememberTracked = (map, key, value, maxTracked) => {
  map.delete(key);
  map.set(key, value);
  pruneTracked(map, maxTracked);
};

export function sanitizeIdleCompactTitle(raw, { maxChars = MAX_TITLE_CHARS } = {}) {
  const text = String(raw ?? '').replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (!(maxChars > 0) || text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd();
}

const hasAutoCommitType = source => source?.trajectoryType === 23
  || source?.metadata?.trajectoryType === 23
  || source?.trajectoryMetadata?.trajectoryType === 23;

function buildIdleCompactView(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const summary = pickObject(source.conversation, source.summary, source.listItem) || {};
  const meta = pickObject(summary.trajectoryMetadata, summary.metadata, source.metadata) || {};
  const data = pickObject(source.data, source.session, source.snapshot) || {};
  const contextWindow = pickObject(source.contextWindow, data.contextWindow) || {};
  const progress = pickObject(source.progress, data.progress) || {};
  const annotations = pickObject(summary.annotations, source.annotations) || {};
  const conversationId = textOf(source.conversationId) || textOf(source.id) || textOf(data.conversationId);
  const parentConversationId = textOf(source.parentConversationId)
    || textOf(meta.parentConversationId)
    || textOf(summary.parentConversationId);
  const nestingDepth = Number(source.nestingDepth ?? meta.nestingDepth ?? summary.nestingDepth ?? 0);
  const progressStatus = textOf(progress.status).toLowerCase();
  // Latest update/activity stamp wins; creation time is only a fallback.
  const lastTurn = Array.isArray(data.turns) ? data.turns.at(-1) : null;
  const updateTimestampMs = latestTimestampMs([
    source.lastActivityMs,
    summary.updateTime,
    meta.updateTime,
    summary.lastModifiedTime,
    meta.lastModifiedTime,
    progress.updatedAtMs,
    data.lastActivityMs,
    data.updatedAtMs,
    lastTurn?.completedAtMs,
    lastTurn?.lastActivityMs,
    source.updateTime,
    source.lastModifiedTime
  ]);
  const createTimestampMs = latestTimestampMs([
    meta.createTime,
    summary.createTime,
    summary.createdTime,
    meta.createdAt,
    source.createTime,
    source.createdAt
  ]);
  const lastActivityMs = updateTimestampMs > 0 ? updateTimestampMs : createTimestampMs;
  const title = sanitizeIdleCompactTitle(
    textOf(source.title) || extractConversationTitle(summary) || textOf(meta.title) || conversationId
  );
  const projectId = textOf(source.projectId)
    || textOf(summary.projectId)
    || textOf(meta.projectId)
    || textOf(summary.trajectoryMetadata?.projectId)
    || '';
  return {
    conversationId,
    projectId,
    title,
    lastActivityMs,
    hasExplicitUpdateTime: updateTimestampMs > 0,
    stepCount: toPositiveTimestamp(source.stepCount)
      || toPositiveTimestamp(summary.stepCount)
      || toPositiveTimestamp(data.telemetry?.stepCount),
    contextWindow,
    usedTokens: toPositiveNumber(contextWindow.usedTokens),
    modelMaxTokens: toPositiveNumber(contextWindow.maxTokens),
    compactedPending: contextWindow.compactedPending === true,
    archived: source.archived === true || summary.archived === true || meta.archived === true || data.archived === true || annotations.archived === true,
    killed: source.killed === true || summary.killed === true || meta.killed === true,
    autoCommit: hasAutoCommitType(source) || hasAutoCommitType(summary) || hasAutoCommitType(data),
    child: Boolean(parentConversationId)
      || (Number.isFinite(nestingDepth) && nestingDepth > 0)
      || source.isSubagent === true
      || summary.isSubagent === true
      || meta.isSubagent === true,
    busy: source.running === true
      || summary.running === true
      || summary.waiting === true
      || summary.live?.waiting === true
      || (Array.isArray(summary.waitingSteps) && summary.waitingSteps.length > 0)
      || ACTIVE_PROGRESS_STATUSES.has(progressStatus)
      || isActiveStateValue(summary.runState)
      || isActiveStateValue(meta.runState)
      || isActiveStateValue(source.runState)
      || isActiveStateValue(data.runState)
      || isActiveStateValue(summary.status)
      || isActiveStateValue(meta.status)
      || isActiveStateValue(source.status)
      || isActiveStateValue(data.status)
      || isActiveStateValue(summary.state)
      || isActiveStateValue(progress.status)
      || summary.hasRunningSubagents === true
      || summary.hasActiveChildren === true
      || summary.notFullyIdle === true
      || source.notFullyIdle === true
      || meta.notFullyIdle === true
  };
}

export function evaluateConversationForIdleCompact(entry, {
  nowMs = Date.now(),
  idleMinutes = DEFAULT_IDLE_MINUTES,
  thresholdPercent = DEFAULT_THRESHOLD_PERCENT,
  enabledSince = 0,
  dismissed = null,
  snoozed = null,
  sessionLimits = null,
  sessionContextLimit = 0,
  globalContextLimit = 0
} = {}) {
  const view = buildIdleCompactView(entry);
  const skip = reason => ({ ok: false, skipped: reason, conversationId: view.conversationId, fingerprint: '' });
  if (!isValidConversationId(view.conversationId)) return skip('invalid-id');
  if (view.archived) return skip('archived');
  if (view.killed) return skip('killed');
  if (view.autoCommit) return skip('auto-commit');
  if (view.child) return skip('subagent');
  if (view.busy) return skip('active');

  // Historical chats from before the guard was enabled must never alert retroactively.
  const watermark = toPositiveTimestamp(enabledSince);
  if (!(view.lastActivityMs > 0)) return skip('no-activity');
  if (watermark > 0 && view.lastActivityMs < watermark) return skip('before-watermark');

  const currentMs = toPositiveTimestamp(nowMs) || Date.now();
  const requiredIdleMs = (toPositiveNumber(idleMinutes) || DEFAULT_IDLE_MINUTES) * 60000;
  if (!(currentMs - view.lastActivityMs >= requiredIdleMs)) return skip('not-idle');

  // Post-compact / anti-loop guard: a pending compaction already reset the window.
  if (view.compactedPending) return skip('compacted-pending');
  if (!(view.usedTokens > 0)) return skip('no-usage');

  const perSessionLimit = toPositiveNumber(sessionContextLimit)
    || sessionLimitOf(sessionLimits, view.conversationId);
  const globalLimit = toPositiveNumber(globalContextLimit);
  const effectiveMaxTokens = perSessionLimit > 0 ? perSessionLimit : (globalLimit > 0 ? globalLimit : view.modelMaxTokens);
  if (!(effectiveMaxTokens > 0)) return skip('no-limit');

  const effectivePercent = Number(((view.usedTokens / effectiveMaxTokens) * 100).toFixed(1));
  const threshold = toPositiveNumber(thresholdPercent) || DEFAULT_THRESHOLD_PERCENT;
  if (!(effectivePercent >= threshold)) return skip('below-threshold');

  const fingerprint = `${view.stepCount}:${view.usedTokens}:${view.lastActivityMs}`;
  const dismissedEntry = lookupTracked(dismissed, view.conversationId);
  if (dismissedEntry && dismissedEntry.fingerprint === fingerprint) return skip('dismissed');
  const snoozedEntry = lookupTracked(snoozed, view.conversationId);
  if (snoozedEntry && snoozedEntry.fingerprint === fingerprint && currentMs < toPositiveTimestamp(snoozedEntry.untilMs)) {
    return skip('snoozed');
  }

  return {
    ok: true,
    skipped: '',
    conversationId: view.conversationId,
    fingerprint,
    candidate: {
      id: view.conversationId,
      conversationId: view.conversationId,
      ...(view.projectId ? { projectId: view.projectId } : {}),
      title: view.title,
      fingerprint,
      stepCount: view.stepCount,
      usedTokens: view.usedTokens,
      maxTokens: effectiveMaxTokens,
      effectiveMaxTokens,
      effectivePercent,
      lastActivityMs: view.lastActivityMs,
      // Actual elapsed idle duration (never the configured threshold).
      idleMinutes: Math.max(1, Math.floor((currentMs - view.lastActivityMs) / 60000)),
      thresholdMinutes: Math.round(requiredIdleMs / 60000)
    }
  };
}

function corruptState(now) {
  return {
    enabledSince: toPositiveTimestamp(now()) || Date.now(),
    dismissed: new Map(),
    snoozed: new Map(),
    corruptOnLoad: true
  };
}

// Reading never mutates the file: a corrupt payload stays byte-for-byte intact on disk.
function readGuardState(statePath, maxTracked, now) {
  if (!statePath || !existsSync(statePath)) {
    return { exists: false, corrupt: false, state: { enabledSince: 0, dismissed: new Map(), snoozed: new Map(), corruptOnLoad: false } };
  }
  const corrupt = () => ({ exists: true, corrupt: true, state: corruptState(now) });
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return corrupt();
  }
  const root = pickObject(parsed);
  if (!root) return corrupt();
  if (root.version !== undefined && Number(root.version) !== STATE_VERSION) return corrupt();
  const enabledSince = toPositiveTimestamp(root.enabledSince);
  if (!(enabledSince > 0)) return corrupt();
  const dismissedItems = root.dismissed === undefined ? [] : root.dismissed;
  const snoozedItems = root.snoozed === undefined ? [] : root.snoozed;
  if (!Array.isArray(dismissedItems) || !Array.isArray(snoozedItems)) return corrupt();

  const dismissed = new Map();
  for (const item of dismissedItems) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const fingerprint = typeof item?.fingerprint === 'string' ? item.fingerprint.trim() : '';
    if (!isValidConversationId(id) || !fingerprint) return corrupt();
    rememberTracked(dismissed, id, { fingerprint, at: toPositiveTimestamp(item?.at) }, maxTracked);
  }
  const snoozed = new Map();
  const loadNowMs = toPositiveTimestamp(now()) || Date.now();
  for (const item of snoozedItems) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const fingerprint = typeof item?.fingerprint === 'string' ? item.fingerprint.trim() : '';
    const untilMs = toPositiveTimestamp(item?.untilMs);
    if (!isValidConversationId(id) || !fingerprint || !(untilMs > 0)) return corrupt();
    if (untilMs <= loadNowMs) continue;
    rememberTracked(snoozed, id, { fingerprint, untilMs }, maxTracked);
  }
  return { exists: true, corrupt: false, state: { enabledSince, dismissed, snoozed, corruptOnLoad: false } };
}

export function createIdleCompactGuard({
  getSettings,
  parseSessionData,
  env = process.env,
  fetcher = globalThis.fetch,
  dataDir,
  conversationsDir = '',
  appDataDir = '',
  watchDir = fsWatch,
  listConversations = null,
  getConversation = null,
  pollIntervalMs = 30000,
  now = () => Date.now(),
  dispatcher = null,
  maxTracked = MAX_TRACKED
} = {}) {
  const effectiveMaxTracked = Number.isInteger(maxTracked) && maxTracked > 0
    ? Math.min(maxTracked, MAX_TRACKED_CAP)
    : MAX_TRACKED;
  const statePath = dataDir ? join(dataDir, STATE_FILENAME) : '';
  const sessionLimits = new Map();
  const recentActivitySeq = new Map();
  let state = null;
  let running = false;
  let watcher = null;
  let pollTimer = null;
  let active = null;
  let stopped = false;
  let wasEverEnabled = false;
  let disabledSinceEnabled = false;
  let lastPollAt = 0;
  let candidates = [];
  let runEpoch = 0;
  let limitsVersion = 0;
  let lastSyncConfigKey = '';
  let repollQueued = false;
  let activityCounter = 0;

  const isEnabled = settings => Boolean(settings && settings.enabled !== false && settings.idleCompactGuard === true);
  const configKeyOf = settings => [
    IDLE_COMPACT_MINUTES_OPTIONS.includes(settings?.idleCompactMinutes) ? settings.idleCompactMinutes : DEFAULT_IDLE_MINUTES,
    IDLE_COMPACT_THRESHOLD_OPTIONS.includes(settings?.idleCompactThreshold) ? settings.idleCompactThreshold : DEFAULT_THRESHOLD_PERCENT,
    toPositiveNumber(settings?.contextLimit),
    settings?.sessionContextLimit === false ? 0 : 1,
    settings?.includeExistingSessions === true ? 1 : 0,
    limitsVersion
  ].join(':');

  const persistState = ({ force = false } = {}) => {
    if (!statePath || !state) return false;
    // A corrupt payload is never rewritten behind the user's back.
    if (state.corruptOnLoad && !force) return false;
    pruneExpiredSnoozes(state.snoozed, now());
    try {
      atomicWriteJson(statePath, {
        version: STATE_VERSION,
        enabledSince: state.enabledSince,
        dismissed: [...state.dismissed].map(([id, value]) => ({ id, fingerprint: value.fingerprint, at: value.at })),
        snoozed: [...state.snoozed].map(([id, value]) => ({ id, fingerprint: value.fingerprint, untilMs: value.untilMs }))
      }, { mode: 0o600 });
      if (force) state.corruptOnLoad = false;
      return true;
    } catch {
      return false;
    }
  };

  const ensureState = (settings, { forceAdvanceWatermark = false } = {}) => {
    if (!state) state = readGuardState(statePath, effectiveMaxTracked, now).state;
    let dirty = false;
    if (!state.enabledSince) {
      state.enabledSince = toPositiveTimestamp(now()) || Date.now();
      dirty = true;
    } else if (forceAdvanceWatermark) {
      const nextWatermark = Math.max(state.enabledSince, toPositiveTimestamp(now()));
      if (nextWatermark > state.enabledSince) {
        state.enabledSince = nextWatermark;
        dirty = true;
      }
    }
    if (dirty) persistState();
    return state;
  };

  const clearPollTimer = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const closeWatcher = () => {
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  };

  const scheduleFollowUp = delayMs => {
    if (stopped || !running || !(pollIntervalMs > 0)) return;
    clearPollTimer();
    const ms = Math.max(MIN_FOLLOW_UP_MS, Math.round(delayMs));
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!stopped && running) void pollOnce();
    }, ms);
    pollTimer.unref?.();
  };

  const stopTimer = () => {
    running = false;
    runEpoch += 1;
    repollQueued = false;
    clearPollTimer();
    closeWatcher();
    if (active) {
      try { active.abort(); } catch {}
      active = null;
    }
  };

  const ensureWatcher = () => {
    if (watcher || !conversationsDir || typeof watchDir !== 'function') return;
    try {
      if (!existsSync(conversationsDir)) return;
      const handle = watchDir(conversationsDir, { persistent: false }, (_eventType, filename) => {
        if (stopped || !running) return;
        notifyActivity(typeof filename === 'string' ? normalizeActivityId(filename) : '');
      });
      handle?.unref?.();
      handle?.on?.('error', () => {
        if (watcher === handle) closeWatcher();
      });
      watcher = handle;
    } catch {}
  };

  function notifyActivity(conversationId = '') {
    if (stopped || !running) return false;
    const id = normalizeTrackedId(conversationId);
    if (id) {
      activityCounter += 1;
      rememberTracked(recentActivitySeq, id, activityCounter, effectiveMaxTracked);
      candidates = candidates.filter(candidate => candidate.conversationId !== id);
    }
    if (!(pollIntervalMs > 0)) return true;
    const elapsed = lastPollAt > 0 ? Math.max(0, now() - lastPollAt) : pollIntervalMs;
    const delayMs = elapsed < pollIntervalMs
      ? Math.max(MIN_FOLLOW_UP_MS, pollIntervalMs - elapsed)
      : MIN_FOLLOW_UP_MS;
    if (pollTimer === null && !active) scheduleFollowUp(delayMs);
    return true;
  }

  const readConversationSnapshot = async conversationId => {
    if (typeof parseSessionData !== 'function') return null;
    try {
      return await parseSessionData(conversationId, {
        includeSessions: false,
        strict: true,
        includeToolDetails: false,
        ...(appDataDir ? { appDataDir } : {})
      });
    } catch (error) {
      if (error instanceof TypeError) {
        try { return await parseSessionData(conversationId); } catch { return null; }
      }
      return null;
    }
  };

  const readConversations = async signal => {
    if (typeof listConversations === 'function') {
      const listed = await listConversations({ signal, pageSize: LIST_PAGE_SIZE, includeArchived: false });
      return Array.isArray(listed) ? listed : (Array.isArray(listed?.conversations) ? listed.conversations : []);
    }
    const service = resolveConversationServiceConfig(env);
    if (!service) return null;
    const listed = await callConversationService({
      ...service,
      method: 'ListConversations',
      body: { pageSize: LIST_PAGE_SIZE, includeArchived: false },
      fetcher,
      signal
    });
    return Array.isArray(listed?.conversations) ? listed.conversations : [];
  };

  function activeSessionLimitCount() {
    let count = 0;
    for (const entry of sessionLimits.values()) {
      if (entry && entry.limit > 0) count += 1;
    }
    return count;
  }

  function setSessionLimit(conversationId, limit, updatedAt) {
    const id = normalizeTrackedId(conversationId);
    const normalized = limit == null ? 0 : Number(limit);
    const valid = normalized === 0 || (VALID_SESSION_LIMITS.includes(normalized) && normalized > 0);
    if (!id || !valid) return { ok: false, code: 'invalid-request' };
    const ts = toPositiveTimestamp(updatedAt) || toPositiveTimestamp(now()) || Date.now();
    const prev = sessionLimits.get(id);
    if (prev && prev.updatedAt > 0 && ts < prev.updatedAt) {
      return { ok: true, ignored: 'stale' };
    }
    const prevLimit = prev ? prev.limit : 0;
    rememberTracked(sessionLimits, id, { limit: normalized, updatedAt: ts }, MAX_SESSION_LIMIT_ENTRIES);
    if (prevLimit !== normalized) limitsVersion += 1;
    return { ok: true, count: activeSessionLimitCount() };
  }

  // Non-destructive LWW merge so a stale or empty snapshot from another renderer window
  // can never erase a newly updated per-session context target.
  function setSessionLimits(rawMap) {
    const pairs = Array.isArray(rawMap)
      ? rawMap
      : (rawMap && typeof rawMap === 'object' ? Object.entries(rawMap) : []);
    let changed = false;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const id = normalizeTrackedId(pair[0]);
      if (!id) continue;
      const rawEntry = pair[1];
      const isObj = Boolean(rawEntry && typeof rawEntry === 'object');
      const limit = Number(isObj ? rawEntry.limit : rawEntry);
      const ts = isObj ? toPositiveTimestamp(rawEntry.updatedAt) : 0;
      const isTombstone = isObj && limit === 0 && ts > 0;
      const isPositive = VALID_SESSION_LIMITS.includes(limit) && limit > 0;
      if (!isTombstone && !isPositive) continue;
      const prev = sessionLimits.get(id);
      if (prev && prev.updatedAt > 0 && (ts === 0 || ts < prev.updatedAt)) continue;
      const prevLimit = prev ? prev.limit : 0;
      const prevUpdatedAt = prev ? prev.updatedAt : 0;
      if (prev && prevLimit === limit && prevUpdatedAt === ts) continue;
      rememberTracked(sessionLimits, id, { limit, updatedAt: ts }, MAX_SESSION_LIMIT_ENTRIES);
      if (prevLimit !== limit) changed = true;
    }
    if (changed) limitsVersion += 1;
    return activeSessionLimitCount();
  }

  function getCandidates() {
    return candidates.map(candidate => ({ ...candidate }));
  }

  async function pollOnce({ sessionLimits: nextSessionLimits } = {}) {
    if (stopped) return { ok: true, candidates: [], skipped: 'stopped' };
    if (nextSessionLimits !== undefined) setSessionLimits(nextSessionLimits);
    const settings = getSettings?.();
    if (!isEnabled(settings)) return { ok: true, candidates: [], skipped: 'disabled' };
    const pollConfigKey = configKeyOf(settings);
    if (active) {
      if (active.epoch === runEpoch && active.configKey === pollConfigKey) {
        return active.promise;
      }
      const prev = active;
      try { prev.abort(); } catch {}
      await prev.promise.catch(() => {});
      if (stopped) return { ok: true, candidates: [], skipped: 'stopped' };
      const freshSettings = getSettings?.();
      if (!isEnabled(freshSettings)) return { ok: true, candidates: [], skipped: 'disabled' };
      if (active) return active.promise;
    }
    if (!resolveConversationServiceConfig(env) && typeof listConversations !== 'function') {
      return { ok: false, candidates: [], skipped: 'no-service' };
    }

    const latestSettings = getSettings?.();
    if (!isEnabled(latestSettings)) return { ok: true, candidates: [], skipped: 'disabled' };
    const idleMinutes = IDLE_COMPACT_MINUTES_OPTIONS.includes(latestSettings.idleCompactMinutes)
      ? latestSettings.idleCompactMinutes
      : DEFAULT_IDLE_MINUTES;
    const thresholdPercent = IDLE_COMPACT_THRESHOLD_OPTIONS.includes(latestSettings.idleCompactThreshold)
      ? latestSettings.idleCompactThreshold
      : DEFAULT_THRESHOLD_PERCENT;
    const globalContextLimit = toPositiveNumber(latestSettings.contextLimit);
    const guardState = ensureState(latestSettings);
    const nowMs = toPositiveTimestamp(now()) || Date.now();
    pruneExpiredSnoozes(guardState.snoozed, nowMs);
    const evaluateOptions = {
      nowMs,
      idleMinutes,
      thresholdPercent,
      enabledSince: latestSettings.includeExistingSessions === true ? 0 : guardState.enabledSince,
      dismissed: guardState.dismissed,
      snoozed: guardState.snoozed,
      sessionLimits: latestSettings.sessionContextLimit === false ? null : sessionLimits,
      globalContextLimit
    };

    const controller = new AbortController();
    const myEpoch = runEpoch;
    const myConfigKey = configKeyOf(latestSettings);
    const pollStartActivitySeq = activityCounter;
    const token = { promise: null, epoch: myEpoch, configKey: myConfigKey, abort: () => controller.abort() };
    active = token;

    const run = (async () => {
      try {
        const conversations = await readConversations(controller.signal);
        if (conversations === null) return { ok: false, candidates: [], skipped: 'no-service' };
        const currentSettings = getSettings?.();
        if (stopped || controller.signal.aborted || myEpoch !== runEpoch || !isEnabled(currentSettings)) {
          return { ok: true, candidates: [], skipped: 'aborted' };
        }

        const found = [];
        for (const conversation of conversations) {
          if (stopped || controller.signal.aborted || myEpoch !== runEpoch) break;
          const id = typeof conversation?.id === 'string' ? conversation.id.trim() : '';
          if (!isValidConversationId(id)) continue;
          // Cheap pre-filter so only genuinely idle, un-watermarked chats get parsed.
          // If the list summary lacks an explicit update timestamp (createTime fallback only),
          // defer watermark filtering to the authoritative snapshot evaluation below.
          const listedView = buildIdleCompactView({ conversationId: id, conversation });
          if (listedView.archived || listedView.killed || listedView.autoCommit || listedView.child || listedView.busy) continue;
          if (listedView.hasExplicitUpdateTime && listedView.lastActivityMs < evaluateOptions.enabledSince) continue;
          if (listedView.lastActivityMs > 0 && evaluateOptions.nowMs - listedView.lastActivityMs < idleMinutes * 60000) continue;
          const data = await readConversationSnapshot(id);
          const evaluated = evaluateConversationForIdleCompact({ conversationId: id, conversation, data }, evaluateOptions);
          if (evaluated.ok) found.push(evaluated.candidate);
        }

        if (stopped || controller.signal.aborted || myEpoch !== runEpoch || !isEnabled(getSettings?.())) {
          return { ok: true, candidates: [], skipped: 'aborted' };
        }

        const filtered = found.filter(item => (recentActivitySeq.get(item.conversationId) || 0) <= pollStartActivitySeq);
        filtered.sort((a, b) => (b.effectivePercent - a.effectivePercent) || (a.lastActivityMs - b.lastActivityMs));
        candidates = filtered;
        lastPollAt = now();

        if (dispatcher && typeof dispatcher.compactConversation === 'function') {
          const canAuto = typeof dispatcher.canAutoCompact === 'function'
            ? dispatcher.canAutoCompact() === true
            : dispatcher.canAutoCompact === true;
          if (canAuto) await dispatchCompactions(filtered, controller.signal, myEpoch, pollStartActivitySeq);
        }

        return { ok: true, candidates: getCandidates() };
      } catch (error) {
        if (stopped || controller.signal.aborted || myEpoch !== runEpoch || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          return { ok: true, candidates: getCandidates(), skipped: 'aborted' };
        }
        return { ok: false, candidates: getCandidates(), error: error?.message || 'poll-failed' };
      } finally {
        if (active === token) active = null;
        if (!stopped && running && myEpoch === runEpoch) {
          if (repollQueued) {
            repollQueued = false;
            void pollOnce();
          } else if (pollIntervalMs > 0) {
            // An idle conversation stops emitting fs.watch events, so the calm sweep
            // must re-arm itself here or the guard would silently go dormant.
            scheduleFollowUp(pollIntervalMs);
          }
        }
      }
    })();

    token.promise = run;
    return run;
  }

  // Phase 2 seam: never wired by default. Re-verifies idleness and fingerprint right before acting.
  async function dispatchCompactions(list, signal, myEpoch, pollStartActivitySeq) {
    const settings = getSettings?.();
    if (!isEnabled(settings) || myEpoch !== runEpoch) return;
    // Optional caller-supplied reader; falls back to the conversation service RPC.
    const readLatestConversation = typeof getConversation === 'function' ? getConversation : null;
    const service = readLatestConversation ? null : resolveConversationServiceConfig(env);
    if (!readLatestConversation && !service) return;
    const evaluateOptions = {
      nowMs: toPositiveTimestamp(now()) || Date.now(),
      idleMinutes: IDLE_COMPACT_MINUTES_OPTIONS.includes(settings.idleCompactMinutes) ? settings.idleCompactMinutes : DEFAULT_IDLE_MINUTES,
      thresholdPercent: IDLE_COMPACT_THRESHOLD_OPTIONS.includes(settings.idleCompactThreshold) ? settings.idleCompactThreshold : DEFAULT_THRESHOLD_PERCENT,
      enabledSince: settings.includeExistingSessions === true ? 0 : (state?.enabledSince || 0),
      dismissed: state?.dismissed || null,
      snoozed: state?.snoozed || null,
      sessionLimits: settings.sessionContextLimit === false ? null : sessionLimits,
      globalContextLimit: toPositiveNumber(settings.contextLimit)
    };
    for (const candidate of list) {
      if (stopped || signal.aborted || myEpoch !== runEpoch || !isEnabled(getSettings?.())) return;
      try {
        const latest = readLatestConversation
          ? await readLatestConversation(candidate.conversationId)
          : await callConversationService({
            ...service,
            method: 'GetConversation',
            body: { conversationId: candidate.conversationId },
            fetcher,
            signal
          });
        const data = await readConversationSnapshot(candidate.conversationId);
        if (stopped || signal.aborted || myEpoch !== runEpoch || !isEnabled(getSettings?.())) return;
        if ((recentActivitySeq.get(candidate.conversationId) || 0) > pollStartActivitySeq) continue;
        const recheck = evaluateConversationForIdleCompact({ conversationId: candidate.conversationId, conversation: latest, data }, evaluateOptions);
        if (!recheck.ok || recheck.candidate.fingerprint !== candidate.fingerprint) continue;
        const dispatched = await dispatcher.compactConversation(recheck.candidate);
        if (dispatched?.ok === false) continue;
        rememberTracked(state.dismissed, candidate.conversationId, {
          fingerprint: candidate.fingerprint,
          at: toPositiveTimestamp(now()) || Date.now()
        }, effectiveMaxTracked);
        // Never force-overwrite a corrupt state file from an automated background path.
        persistState();
        candidates = candidates.filter(item => item.conversationId !== candidate.conversationId);
      } catch {}
    }
  }

  function dismiss(conversationId, fingerprint) {
    const id = normalizeTrackedId(conversationId);
    const fp = typeof fingerprint === 'string' ? fingerprint.trim() : '';
    if (!id || !fp) return { ok: false, code: 'invalid-request' };
    if (!state) ensureState(getSettings?.());
    rememberTracked(state.dismissed, id, { fingerprint: fp, at: toPositiveTimestamp(now()) || Date.now() }, effectiveMaxTracked);
    state.snoozed.delete(id);
    persistState({ force: true });
    candidates = candidates.filter(candidate => !(candidate.conversationId === id && candidate.fingerprint === fp));
    return { ok: true };
  }

  function snooze(conversationId, fingerprint, minutes = DEFAULT_IDLE_MINUTES) {
    const id = normalizeTrackedId(conversationId);
    const fp = typeof fingerprint === 'string' ? fingerprint.trim() : '';
    const boundedMinutes = Math.min(24 * 60, Math.max(1, Math.round(toPositiveNumber(minutes) || DEFAULT_IDLE_MINUTES)));
    if (!id || !fp) return { ok: false, code: 'invalid-request' };
    if (!state) ensureState(getSettings?.());
    rememberTracked(state.snoozed, id, {
      fingerprint: fp,
      untilMs: (toPositiveTimestamp(now()) || Date.now()) + boundedMinutes * 60000
    }, effectiveMaxTracked);
    persistState({ force: true });
    candidates = candidates.filter(candidate => !(candidate.conversationId === id && candidate.fingerprint === fp));
    return { ok: true, minutes: boundedMinutes };
  }

  function sync() {
    if (stopped) return;
    const settings = getSettings?.();
    if (!isEnabled(settings)) {
      if (wasEverEnabled) disabledSinceEnabled = true;
      candidates = [];
      lastSyncConfigKey = '';
      stopTimer();
      return;
    }
    if (!resolveConversationServiceConfig(env) && typeof listConversations !== 'function') {
      lastSyncConfigKey = '';
      stopTimer();
      return;
    }

    ensureState(settings, { forceAdvanceWatermark: disabledSinceEnabled });
    wasEverEnabled = true;
    disabledSinceEnabled = false;

    const nextConfigKey = configKeyOf(settings);
    const configChanged = running && lastSyncConfigKey !== '' && lastSyncConfigKey !== nextConfigKey;
    lastSyncConfigKey = nextConfigKey;

    const wasIdle = !running;
    running = true;
    ensureWatcher();
    if (wasIdle || configChanged) {
      if (active) {
        repollQueued = true;
        try { active.abort(); } catch {}
      } else {
        void pollOnce();
      }
    }
  }

  function stop() {
    stopped = true;
    stopTimer();
  }

  return {
    sync,
    pollOnce,
    notifyActivity,
    getCandidates,
    setSessionLimit,
    setSessionLimits,
    sessionLimitCount: activeSessionLimitCount,
    dismiss,
    snooze,
    stop,
    isRunning: () => running && !stopped,
    hasCorruptState: () => Boolean(state?.corruptOnLoad),
    trackedCount: () => (state ? state.dismissed.size + state.snoozed.size : 0)
  };
}
