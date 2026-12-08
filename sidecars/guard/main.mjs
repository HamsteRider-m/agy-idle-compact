import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createIdleCompactGuard,
  IDLE_COMPACT_MINUTES_OPTIONS,
  IDLE_COMPACT_THRESHOLD_OPTIONS,
  sanitizeIdleCompactTitle
} from '../../lib/idle-compact-guard.mjs';
import { startContextPopoverBridge } from './context-popover-bridge.mjs';
import { atomicWriteJson } from '../../../agy-powertools/lib/atomic-fs.mjs';
import { resolveConversationServiceConfig } from '../../../agy-powertools/lib/conversation-title-translator.mjs';
import { installationPaths } from '../../../agy-powertools/lib/lifecycle.mjs';
import { getAppDataDir, parseSessionData } from '../../../agy-powertools/lib/session-parser.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(__dirname, 'index.html');
const UPSTREAM_PR_URL = 'https://github.com/WhiteBr1ck/agy-powertools/pull/459';
const PLUGIN_DIR_HINT = '~/.gemini/config/plugins/agy-idle-compact';
const VALID_CONTEXT_LIMITS = Object.freeze([0, 256000, 500000, 1000000]);

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-idle-compact');

mkdirSync(DATA_DIR, { recursive: true });
const CONFIG_PATH = join(DATA_DIR, 'config.json');

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleMinutes: 20,
  thresholdPercent: 85,
  contextLimit: 0,
  desktopNotify: true,
  includeExistingSessions: false
});

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const idleMinutes = IDLE_COMPACT_MINUTES_OPTIONS.includes(Number(src.idleMinutes))
    ? Number(src.idleMinutes)
    : DEFAULT_CONFIG.idleMinutes;
  const thresholdPercent = IDLE_COMPACT_THRESHOLD_OPTIONS.includes(Number(src.thresholdPercent))
    ? Number(src.thresholdPercent)
    : DEFAULT_CONFIG.thresholdPercent;
  const contextLimit = VALID_CONTEXT_LIMITS.includes(Number(src.contextLimit))
    ? Number(src.contextLimit)
    : DEFAULT_CONFIG.contextLimit;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    idleMinutes,
    thresholdPercent,
    contextLimit,
    desktopNotify: typeof src.desktopNotify === 'boolean' ? src.desktopNotify : DEFAULT_CONFIG.desktopNotify,
    includeExistingSessions: typeof src.includeExistingSessions === 'boolean'
      ? src.includeExistingSessions
      : DEFAULT_CONFIG.includeExistingSessions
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

// Read-only lookup of Powertools' global contextLimit so users don't have to configure it twice.
function readPowertoolsGlobalContextLimit() {
  try {
    const ptPaths = installationPaths();
    const ptSettingsPath = join(ptPaths.data, 'settings.json');
    if (!existsSync(ptSettingsPath)) return 0;
    const parsed = JSON.parse(readFileSync(ptSettingsPath, 'utf8'));
    const limit = Number(parsed?.contextLimit || 0);
    return VALID_CONTEXT_LIMITS.includes(limit) && limit > 0 ? limit : 0;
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
function sendMacNotification(candidate) {
  if (process.platform !== 'darwin') return;
  const key = `${candidate.conversationId}::${candidate.fingerprint}`;
  if (notifiedKeys.has(key)) return;
  if (notifiedKeys.size >= 512) {
    const first = notifiedKeys.values().next().value;
    if (first !== undefined) notifiedKeys.delete(first);
  }
  notifiedKeys.add(key);

  const safeTitle = sanitizeIdleCompactTitle(candidate.title || candidate.conversationId) || candidate.conversationId;
  const mins = Math.max(1, Math.round(Number(candidate.idleMinutes) || 0));
  const body = `Idle ${mins}m | ${formatTokens(candidate.usedTokens)} / ${formatTokens(candidate.effectiveMaxTokens)} (${candidate.effectivePercent}%) - run /compact`;
  execFile(
    'osascript',
    [
      '-e', 'on run argv',
      '-e', 'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
      '-e', 'end run',
      '--',
      body,
      'Idle Compact Guard',
      safeTitle
    ],
    { timeout: 5000 },
    () => {}
  );
}

let config = loadConfig();
const appDataDir = getAppDataDir();
const conversationsDir = join(appDataDir, 'conversations');

function buildGuardSettings() {
  const ptGlobal = readPowertoolsGlobalContextLimit();
  const effectiveGlobalLimit = config.contextLimit > 0 ? config.contextLimit : ptGlobal;
  return {
    enabled: config.enabled,
    idleCompactGuard: config.enabled,
    idleCompactMinutes: config.idleMinutes,
    idleCompactThreshold: config.thresholdPercent,
    contextLimit: effectiveGlobalLimit,
    sessionContextLimit: false,
    includeExistingSessions: config.includeExistingSessions === true
  };
}

let lastPollAt = 0;
const guard = createIdleCompactGuard({
  getSettings: buildGuardSettings,
  dataDir: DATA_DIR,
  conversationsDir,
  appDataDir,
  parseSessionData,
  env: process.env,
  pollIntervalMs: 30_000
});

let lastBroadcastCount = -1;
// Check newly surfaced candidates and fire a single macOS notification per turn fingerprint.
function notifyNewCandidates() {
  const current = guard.getCandidates();
  if (current.length !== lastBroadcastCount) {
    lastBroadcastCount = current.length;
    popoverBridge?.broadcast(popoverSnapshot());
  }
  if (!config.enabled || !config.desktopNotify) return;
  for (const candidate of current) {
    sendMacNotification(candidate);
  }
}

async function runPollNow() {
  const res = await guard.pollOnce();
  lastPollAt = Date.now();
  notifyNewCandidates();
  popoverBridge?.broadcast(popoverSnapshot());
  return res;
}

function popoverSnapshot() {
  return {
    enabled: Boolean(config.enabled),
    idleMinutes: config.idleMinutes,
    thresholdPercent: config.thresholdPercent,
    candidatesCount: guard.getCandidates().length
  };
}

async function applyConfigPatch(patch) {
  config = saveConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) });
  guard.sync();
  if (config.enabled) await runPollNow();
  popoverBridge?.broadcast(popoverSnapshot());
  return statusPayload();
}

let popoverBridge = null;
popoverBridge = startContextPopoverBridge({
  getSnapshot: popoverSnapshot,
  setEnabled: async (enabled) => {
    await applyConfigPatch({ enabled: Boolean(enabled) });
    return popoverSnapshot();
  }
});

const notifyCheckTimer = setInterval(() => {
  notifyNewCandidates();
}, 15_000);
notifyCheckTimer.unref?.();

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const fallbackPath = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
    return await import(pathToFileURL(fallbackPath).href);
  }
}

const { SidecarApp } = await loadSidecarSdk();
const app = new SidecarApp();

app.page('/', () => readFileSync(INDEX_HTML_PATH, 'utf8'));

function statusPayload() {
  const ptGlobal = readPowertoolsGlobalContextLimit();
  const effectiveGlobalLimit = config.contextLimit > 0 ? config.contextLimit : ptGlobal;
  const service = resolveConversationServiceConfig(process.env);
  return {
    ok: true,
    config,
    powertoolsContextLimit: ptGlobal,
    effectiveGlobalLimit,
    serviceConnected: Boolean(service),
    running: guard.isRunning(),
    corruptState: guard.hasCorruptState(),
    lastPollAt,
    candidates: guard.getCandidates(),
    options: {
      minutes: IDLE_COMPACT_MINUTES_OPTIONS,
      thresholds: IDLE_COMPACT_THRESHOLD_OPTIONS,
      contextLimits: VALID_CONTEXT_LIMITS
    },
    meta: {
      upstreamPrUrl: UPSTREAM_PR_URL,
      pluginDir: PLUGIN_DIR_HINT,
      popoverBridge: popoverBridge ? popoverBridge.getHealth() : { portFound: false, attachedCount: 0 }
    }
  };
}

app.api('/api/status', async () => statusPayload());

app.api('/api/poll', async () => {
  await runPollNow();
  return statusPayload();
});

app.api('/api/config', async (body = {}) => applyConfigPatch(body));

app.api('/api/dismiss', async (body = {}) => {
  const res = guard.dismiss(body?.conversationId, body?.fingerprint);
  popoverBridge.broadcast(popoverSnapshot());
  return { ...statusPayload(), actionOk: res?.ok !== false };
});

app.api('/api/snooze', async (body = {}) => {
  const mins = Number(body?.minutes) || config.idleMinutes || 20;
  const res = guard.snooze(body?.conversationId, body?.fingerprint, mins);
  popoverBridge.broadcast(popoverSnapshot());
  return { ...statusPayload(), actionOk: res?.ok !== false };
});

async function shutdown() {
  clearInterval(notifyCheckTimer);
  guard.stop();
  try { await popoverBridge.stop(); } catch {}
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });

guard.sync();
void runPollNow().catch(() => {});
await app.run();
