import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createIdleCompactGuard,
  IDLE_COMPACT_MINUTES_OPTIONS,
  IDLE_COMPACT_THRESHOLD_OPTIONS,
  sanitizeIdleCompactTitle
} from '../../lib/idle-compact-guard.mjs';
import { startContextPopoverBridge } from './context-popover-bridge.mjs';
import { atomicWriteJson } from '../../../agy-powertools/lib/atomic-fs.mjs';
import { installationPaths } from '../../../agy-powertools/lib/lifecycle.mjs';
import { getAppDataDir, parseSessionData } from '../../../agy-powertools/lib/session-parser.mjs';

const VALID_CONTEXT_LIMITS = Object.freeze([256000, 500000, 1000000]);
const AUTO_DISPATCH_COOLDOWN_MS = 15_000;

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-idle-compact');

mkdirSync(DATA_DIR, { recursive: true });
const CONFIG_PATH = join(DATA_DIR, 'config.json');

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleMinutes: 20,
  thresholdPercent: 85,
  desktopNotify: true
});

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const idleMinutes = IDLE_COMPACT_MINUTES_OPTIONS.includes(Number(src.idleMinutes))
    ? Number(src.idleMinutes)
    : DEFAULT_CONFIG.idleMinutes;
  const thresholdPercent = IDLE_COMPACT_THRESHOLD_OPTIONS.includes(Number(src.thresholdPercent))
    ? Number(src.thresholdPercent)
    : DEFAULT_CONFIG.thresholdPercent;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    idleMinutes,
    thresholdPercent,
    desktopNotify: typeof src.desktopNotify === 'boolean' ? src.desktopNotify : DEFAULT_CONFIG.desktopNotify
  };
}

function loadConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
    return normalizeConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(next) {
  const normalized = normalizeConfig(next);
  atomicWriteJson(CONFIG_PATH, normalized, { mode: 0o600 });
  return normalized;
}

// Read-only lookup of Powertools' global contextLimit so users never configure it twice.
function readPowertoolsGlobalContextLimit() {
  try {
    const ptPaths = installationPaths();
    const ptSettingsPath = join(ptPaths.data, 'settings.json');
    if (!existsSync(ptSettingsPath)) return 0;
    const parsed = JSON.parse(readFileSync(ptSettingsPath, 'utf8'));
    const limit = Number(parsed?.contextLimit || 0);
    return VALID_CONTEXT_LIMITS.includes(limit) ? limit : 0;
  } catch {
    return 0;
  }
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return String(num);
}

const notifiedKeys = new Set();
function sendMacNotification(candidate, { kind = 'auto' } = {}) {
  if (process.platform !== 'darwin' || !config.desktopNotify) return;
  const key = `${kind}::${candidate.conversationId}::${candidate.fingerprint || ''}`;
  if (notifiedKeys.has(key)) return;
  if (notifiedKeys.size >= 512) {
    const first = notifiedKeys.values().next().value;
    if (first !== undefined) notifiedKeys.delete(first);
  }
  notifiedKeys.add(key);

  const safeTitle = sanitizeIdleCompactTitle(candidate.title || candidate.conversationId) || candidate.conversationId;
  const mins = Math.max(1, Math.round(Number(candidate.idleMinutes) || 0));
  const body = kind === 'auto'
    ? `Auto-compacted after ${mins}m idle (${formatTokens(candidate.usedTokens)} / ${formatTokens(candidate.effectiveMaxTokens)}, ${candidate.effectivePercent}%)`
    : `Idle ${mins}m | ${formatTokens(candidate.usedTokens)} / ${formatTokens(candidate.effectiveMaxTokens)} (${candidate.effectivePercent}%) - run /compact`;
  execFile(
    'osascript',
    [
      '-e', 'on run argv',
      '-e', 'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
      '-e', 'end run',
      '--',
      body,
      kind === 'auto' ? 'Idle Auto-Compact' : 'Idle Compact Guard',
      safeTitle
    ],
    { timeout: 5000 },
    () => {}
  );
}

let config = loadConfig();
const appDataDir = getAppDataDir();
const conversationsDir = join(appDataDir, 'conversations');

let lastAutoCompactAt = 0;
let autoDispatchInFlight = false;
let popoverBridge = null;

function popoverSnapshot() {
  return {
    enabled: Boolean(config.enabled),
    idleMinutes: config.idleMinutes,
    thresholdPercent: config.thresholdPercent,
    candidatesCount: guard.getCandidates().length,
    lastAutoCompactAt
  };
}

function buildGuardSettings() {
  return {
    enabled: config.enabled,
    idleCompactGuard: config.enabled,
    idleCompactMinutes: config.idleMinutes,
    idleCompactThreshold: config.thresholdPercent,
    contextLimit: readPowertoolsGlobalContextLimit(),
    sessionContextLimit: false,
    includeExistingSessions: false
  };
}

const autoDispatcher = {
  canAutoCompact() {
    return Boolean(config.enabled && popoverBridge?.getHealth()?.attachedCount > 0);
  },
  async compactConversation(candidate) {
    if (autoDispatchInFlight) return { ok: false, reason: 'dispatch-busy' };
    const nowMs = Date.now();
    if (lastAutoCompactAt > 0 && nowMs - lastAutoCompactAt < AUTO_DISPATCH_COOLDOWN_MS) {
      return { ok: false, reason: 'cooldown' };
    }
    autoDispatchInFlight = true;
    try {
      const res = await popoverBridge.dispatchCompact(candidate.conversationId, { allowDraft: false });
      if (res?.ok) {
        lastAutoCompactAt = Date.now();
        sendMacNotification(candidate, { kind: 'auto' });
        popoverBridge?.broadcast(popoverSnapshot());
        return { ok: true };
      }
      return { ok: false, reason: res?.reason || 'dispatch-failed' };
    } finally {
      autoDispatchInFlight = false;
    }
  }
};

const guard = createIdleCompactGuard({
  getSettings: buildGuardSettings,
  dataDir: DATA_DIR,
  conversationsDir,
  appDataDir,
  parseSessionData,
  env: process.env,
  pollIntervalMs: 30_000,
  dispatcher: autoDispatcher
});

let lastBroadcastCount = -1;
function syncPopoverState() {
  const current = guard.getCandidates();
  if (current.length !== lastBroadcastCount) {
    lastBroadcastCount = current.length;
    popoverBridge?.broadcast(popoverSnapshot());
  }
  // If CDP isn't attached, fall back to a gentle reminder notification.
  if (config.enabled && !(popoverBridge?.getHealth()?.attachedCount > 0)) {
    for (const candidate of current) {
      sendMacNotification(candidate, { kind: 'remind' });
    }
  }
}

async function applyConfigPatch(patch) {
  config = saveConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) });
  guard.sync();
  if (config.enabled) {
    await guard.pollOnce();
  }
  syncPopoverState();
  popoverBridge?.broadcast(popoverSnapshot());
  return popoverSnapshot();
}

popoverBridge = startContextPopoverBridge({
  getSnapshot: popoverSnapshot,
  updateConfig: applyConfigPatch
});

const syncTimer = setInterval(syncPopoverState, 15_000);
syncTimer.unref?.();

// Keep headless daemon event loop alive until Antigravity sends SIGTERM/SIGINT.
const keepAliveTimer = setInterval(() => {}, 60_000);

async function shutdown() {
  clearInterval(keepAliveTimer);
  clearInterval(syncTimer);
  guard.stop();
  try { await popoverBridge.stop(); } catch {}
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });

guard.sync();
void guard.pollOnce().then(syncPopoverState).catch(() => {});
