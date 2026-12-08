import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BRIDGE_VERSION = '0.4.0';
const BINDING_NAME = '__agyIdleCompactHost';
const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/;
const MINUTES_OPTIONS = Object.freeze([5, 10, 15, 20, 30, 60]);
const THRESHOLD_OPTIONS = Object.freeze([30, 40, 50, 65, 75, 85]);

export function getDevToolsPortFile(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (platform === 'win32') {
    return path.win32.join(env.APPDATA || path.win32.join(homeDir, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(homeDir, '.config'), 'Antigravity', 'DevToolsActivePort');
}

function isLoopbackHttpsPage(target) {
  try {
    const url = new URL(target.url);
    return target.type === 'page' && url.protocol === 'https:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function isHubTarget(target) {
  if (!isLoopbackHttpsPage(target)) return false;
  try {
    return HUB_TITLE_RE.test(target.title || '') || HUB_PATH_RE.test(new URL(target.url).pathname);
  } catch {
    return false;
  }
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = new Set();
    let sequence = 0;

    const connectTimer = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP connect timeout'));
    }, 4000);

    const flushPending = () => {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error('CDP closed'));
      }
      pending.clear();
    };

    socket.addEventListener('error', () => {
      clearTimeout(connectTimer);
      reject(new Error('CDP error'));
    });
    socket.addEventListener('close', flushPending);
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      const req = pending.get(message.id);
      if (req) {
        pending.delete(message.id);
        clearTimeout(req.timer);
        if (message.error) req.reject(new Error(message.error.message));
        else req.resolve(message.result);
      } else {
        for (const listener of listeners) listener(message);
      }
    });

    socket.addEventListener('open', () => {
      clearTimeout(connectTimer);
      resolve({
        socket,
        onEvent(listener) {
          listeners.add(listener);
        },
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP not open'));
          return new Promise((res, rej) => {
            const id = ++sequence;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} timeout`));
            }, 6000);
            pending.set(id, { resolve: res, reject: rej, timer });
            socket.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    });
  });
}

export function buildContextPopoverInjectedScript(origin, initialSnapshot) {
  return `(() => {
  if (location.origin !== ${JSON.stringify(origin)} || window !== window.top) return;
  if (globalThis.__agyIdleCompactPopover?.version === ${JSON.stringify(BRIDGE_VERSION)} && globalThis.__agyIdleCompactPopover?.active) {
    globalThis.__agyIdleCompactPopover.applyState?.(${JSON.stringify(initialSnapshot)});
    return;
  }
  globalThis.__agyIdleCompactPopover?.dispose?.();

  const STYLE_ID = 'agy-idle-compact-popover-style';
  const SLOT_ATTR = 'data-agy-idle-compact-popover-row';
  const POPUP_SELECTOR = '[data-testid="agy-context-popup"]';
  const MINUTES_OPTS = ${JSON.stringify(MINUTES_OPTIONS)};
  const THRESHOLD_OPTS = ${JSON.stringify(THRESHOLD_OPTIONS)};

  let seq = 0;
  const pending = new Map();
  let state = ${JSON.stringify(initialSnapshot)} || { enabled: true, idleMinutes: 20, thresholdPercent: 85, candidatesCount: 0, lastAutoCompactAt: 0 };
  let busy = false;
  let syncTimer = null;

  globalThis.__agyIdleCompactReceive = (id, reply) => {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (reply && reply.error) item.reject(new Error(reply.error));
    else item.resolve(reply);
  };

  function callHost(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.${BINDING_NAME} !== 'function') {
        reject(new Error('Idle Compact host bridge unavailable'));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Host bridge timeout'));
      }, 6000);
      pending.set(id, { resolve, reject, timer });
      try {
        globalThis.${BINDING_NAME}(JSON.stringify({ id, method, ...params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = \`
    .agy-icg-pop-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 6px;
      padding: 8px 8px 4px;
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      font-family: inherit;
      color: var(--foreground);
      user-select: none;
    }
    .agy-icg-pop-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .agy-icg-pop-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .agy-icg-pop-title {
      font-size: 12px;
      line-height: 16px;
      font-weight: 500;
      color: var(--secondary-foreground, var(--foreground));
      white-space: nowrap;
    }
    .agy-icg-pop-hint {
      font-size: 11px;
      line-height: 15px;
      color: var(--muted-foreground);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .agy-icg-pop-badge {
      font-size: 10px;
      line-height: 14px;
      font-weight: 600;
      padding: 0 5px;
      border-radius: 9999px;
      background: color-mix(in srgb, var(--warning, #f59e0b) 18%, transparent);
      color: var(--warning, #f59e0b);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .agy-icg-pop-badge[data-tone="ok"] {
      background: color-mix(in srgb, var(--success, #22c55e) 18%, transparent);
      color: var(--success, #22c55e);
    }
    .agy-icg-switch {
      position: relative;
      flex: none;
      width: 32px;
      height: 18px;
      padding: 0;
      border: 0;
      border-radius: 9999px;
      background: color-mix(in srgb, var(--foreground) 22%, transparent);
      cursor: pointer;
      transition: background 150ms ease, opacity 150ms ease;
      outline: none;
    }
    .agy-icg-switch:focus-visible {
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary, #2563eb) 45%, transparent);
    }
    .agy-icg-switch[aria-checked="true"] {
      background: var(--primary, #2563eb);
    }
    .agy-icg-switch:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .agy-icg-switch-thumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 14px;
      height: 14px;
      border-radius: 9999px;
      background: #ffffff;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
      transition: transform 150ms ease;
      pointer-events: none;
    }
    .agy-icg-switch[aria-checked="true"] .agy-icg-switch-thumb {
      transform: translateX(14px);
    }
    .agy-icg-controls {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .agy-icg-ctrl-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .agy-icg-ctrl-label {
      width: 28px;
      flex: none;
      font-size: 11px;
      line-height: 15px;
      color: var(--muted-foreground);
      white-space: nowrap;
    }
    .agy-icg-rail {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 2px;
      flex: 1;
      padding: 2px;
      border-radius: 7px;
      background: var(--secondary, color-mix(in srgb, var(--foreground) 7%, transparent));
    }
    .agy-icg-opt {
      appearance: none;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--muted-foreground);
      font: inherit;
      font-size: 11px;
      line-height: 18px;
      padding: 1px 0;
      text-align: center;
      cursor: pointer;
      font-variant-numeric: tabular-nums;
      transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
      outline: none;
    }
    .agy-icg-opt:hover:not(:disabled) {
      color: var(--foreground);
    }
    .agy-icg-opt[aria-checked="true"] {
      background: var(--background, #ffffff);
      color: var(--foreground);
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
    }
    .agy-icg-opt:disabled {
      opacity: 0.55;
      cursor: default;
    }
  \`;

  function isChinesePopup(popup) {
    const txt = (popup?.textContent || '').slice(0, 240);
    if (/上下文窗口|已使用|缓存复用/.test(txt)) return true;
    if (/Context|Cached context|used/.test(txt)) return false;
    return /^zh/i.test(document.documentElement.lang || navigator.language || '');
  }

  async function commitPatch(patch) {
    if (busy) return;
    const prev = { ...state };
    busy = true;
    state = { ...state, ...patch };
    syncAllPopups();
    try {
      const res = await callHost('updateConfig', patch);
      if (res && typeof res.enabled === 'boolean') {
        state = res;
      }
    } catch {
      state = prev;
    } finally {
      busy = false;
      syncAllPopups();
    }
  }

  function updateBoxElement(box, popup) {
    const zh = isChinesePopup(popup);
    const titleEl = box.querySelector('.agy-icg-pop-title');
    const hintEl = box.querySelector('.agy-icg-pop-hint');
    const badgeEl = box.querySelector('.agy-icg-pop-badge');
    const switchBtn = box.querySelector('.agy-icg-switch');
    const controlsEl = box.querySelector('.agy-icg-controls');
    const minLabel = box.querySelector('[data-agy-icg-label="minutes"]');
    const pctLabel = box.querySelector('[data-agy-icg-label="threshold"]');

    const enabled = Boolean(state?.enabled);
    const mins = Number(state?.idleMinutes) || 20;
    const pct = Number(state?.thresholdPercent) || 85;
    const count = Number(state?.candidatesCount) || 0;
    const recentlyCompacted = Number(state?.lastAutoCompactAt) > 0 && (Date.now() - Number(state.lastAutoCompactAt)) < 30 * 60000;

    if (titleEl) titleEl.textContent = zh ? '闲置自动压缩' : 'Auto compact';
    if (minLabel) minLabel.textContent = zh ? '闲置' : 'Idle';
    if (pctLabel) pctLabel.textContent = zh ? '阈值' : 'At';

    if (hintEl) {
      if (!enabled) {
        hintEl.textContent = zh ? \`已关闭 · \${mins}m / \${pct}%\` : \`Off · \${mins}m / \${pct}%\`;
        hintEl.style.display = '';
      } else {
        hintEl.textContent = '';
        hintEl.style.display = 'none';
      }
    }

    if (badgeEl) {
      if (enabled && count > 0) {
        badgeEl.removeAttribute('data-tone');
        badgeEl.textContent = zh ? \`\${count} 待压缩\` : \`\${count} due\`;
        badgeEl.style.display = '';
      } else if (enabled && recentlyCompacted) {
        badgeEl.setAttribute('data-tone', 'ok');
        badgeEl.textContent = zh ? '已自动压缩' : 'Compacted';
        badgeEl.style.display = '';
      } else {
        badgeEl.removeAttribute('data-tone');
        badgeEl.textContent = '';
        badgeEl.style.display = 'none';
      }
    }

    if (switchBtn) {
      switchBtn.setAttribute('aria-checked', enabled ? 'true' : 'false');
      switchBtn.setAttribute('aria-label', zh ? '开关闲置自动压缩' : 'Toggle auto compact');
      switchBtn.disabled = busy;
    }

    if (controlsEl) {
      controlsEl.style.display = enabled ? 'flex' : 'none';
    }

    box.querySelectorAll('[data-agy-icg-min]').forEach((btn) => {
      const val = Number(btn.getAttribute('data-agy-icg-min'));
      btn.setAttribute('aria-checked', val === mins ? 'true' : 'false');
      btn.disabled = busy;
    });

    box.querySelectorAll('[data-agy-icg-pct]').forEach((btn) => {
      const val = Number(btn.getAttribute('data-agy-icg-pct'));
      btn.setAttribute('aria-checked', val === pct ? 'true' : 'false');
      btn.disabled = busy;
    });
  }

  function createRail(values, attrName, fmt, onPick) {
    const rail = document.createElement('div');
    rail.className = 'agy-icg-rail';
    rail.setAttribute('role', 'radiogroup');
    for (const v of values) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-icg-opt';
      btn.setAttribute('role', 'radio');
      btn.setAttribute(attrName, String(v));
      btn.textContent = fmt(v);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void onPick(v);
      });
      rail.appendChild(btn);
    }
    return rail;
  }

  function createBoxElement(popup) {
    const box = document.createElement('div');
    box.className = 'agy-icg-pop-box';
    box.setAttribute(SLOT_ATTR, '1');
    box.setAttribute('data-testid', 'agy-idle-compact-popover-toggle');

    const stopBubble = (e) => {
      e.stopPropagation();
    };
    box.addEventListener('pointerdown', stopBubble);
    box.addEventListener('mousedown', stopBubble);

    const head = document.createElement('div');
    head.className = 'agy-icg-pop-head';

    const left = document.createElement('div');
    left.className = 'agy-icg-pop-left';

    const title = document.createElement('span');
    title.className = 'agy-icg-pop-title';

    const hint = document.createElement('span');
    hint.className = 'agy-icg-pop-hint';

    const badge = document.createElement('span');
    badge.className = 'agy-icg-pop-badge';
    badge.style.display = 'none';

    left.append(title, hint, badge);

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'agy-icg-switch';
    switchBtn.setAttribute('role', 'switch');
    switchBtn.setAttribute('data-testid', 'agy-idle-compact-switch');

    const thumb = document.createElement('span');
    thumb.className = 'agy-icg-switch-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    switchBtn.appendChild(thumb);

    switchBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void commitPatch({ enabled: !Boolean(state?.enabled) });
    });

    head.append(left, switchBtn);

    const controls = document.createElement('div');
    controls.className = 'agy-icg-controls';

    const minRow = document.createElement('div');
    minRow.className = 'agy-icg-ctrl-row';
    const minLabel = document.createElement('span');
    minLabel.className = 'agy-icg-ctrl-label';
    minLabel.setAttribute('data-agy-icg-label', 'minutes');
    const minRail = createRail(MINUTES_OPTS, 'data-agy-icg-min', (m) => \`\${m}m\`, (m) => commitPatch({ idleMinutes: m }));
    minRow.append(minLabel, minRail);

    const pctRow = document.createElement('div');
    pctRow.className = 'agy-icg-ctrl-row';
    const pctLabel = document.createElement('span');
    pctLabel.className = 'agy-icg-ctrl-label';
    pctLabel.setAttribute('data-agy-icg-label', 'threshold');
    const pctRail = createRail(THRESHOLD_OPTS, 'data-agy-icg-pct', (p) => \`\${p}%\`, (p) => commitPatch({ thresholdPercent: p }));
    pctRow.append(pctLabel, pctRail);

    controls.append(minRow, pctRow);
    box.append(head, controls);
    updateBoxElement(box, popup);
    return box;
  }

  function syncAllPopups() {
    const popups = document.querySelectorAll(POPUP_SELECTOR);
    if (!popups.length) return;
    for (const popup of popups) {
      let box = popup.querySelector(\`[\${SLOT_ATTR}="1"]\`);
      if (!box) {
        box = createBoxElement(popup);
        popup.appendChild(box);
      } else {
        updateBoxElement(box, popup);
      }
    }
  }

  function scheduleSync() {
    if (syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncAllPopups();
    }, 32);
  }

  const observer = new MutationObserver(() => {
    if (document.querySelector(POPUP_SELECTOR)) {
      scheduleSync();
    }
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  syncAllPopups();
  callHost('getState')
    .then((fresh) => {
      if (fresh && typeof fresh.enabled === 'boolean') {
        state = fresh;
        syncAllPopups();
      }
    })
    .catch(() => {});

  globalThis.__agyIdleCompactPopover = {
    version: ${JSON.stringify(BRIDGE_VERSION)},
    active: true,
    applyState(next) {
      if (next && typeof next === 'object') {
        state = { ...state, ...next };
        syncAllPopups();
      }
    },
    dispose() {
      this.active = false;
      observer.disconnect();
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error('Disposed'));
      }
      pending.clear();
      document.querySelectorAll(\`[\${SLOT_ATTR}="1"]\`).forEach((el) => el.remove());
      document.getElementById(STYLE_ID)?.remove();
    }
  };
})();`;
}

export function buildDispatchCompactExpression(conversationId, { allowDraft = false } = {}) {
  return `(async () => {
    const cid = ${JSON.stringify(conversationId)};
    const allowDraft = ${allowDraft === true ? 'true' : 'false'};
    const ad = globalThis.__agyNativeAdapter;
    if (!ad) return { ok: false, reason: 'no-native-adapter' };

    try {
      const running = typeof ad.runningConversationIds === 'function' ? ad.runningConversationIds() : null;
      if (running && (typeof running.has === 'function' ? running.has(cid) : (typeof running.includes === 'function' && running.includes(cid)))) {
        return { ok: false, reason: 'conversation-running' };
      }
    } catch {}

    if (ad.pendingEdit && ad.pendingEdit.cascadeId === cid) {
      return { ok: false, reason: 'pending-edit' };
    }

    const comp = typeof ad.findComposer === 'function' ? ad.findComposer() : null;
    if (!allowDraft && comp && typeof ad.readComposerDraft === 'function') {
      try {
        const compAnchor = comp.editor?.getRootElement?.() || comp.box?.getInputCardElement?.() || null;
        const compCid = typeof ad.composerCascadeId === 'function' ? ad.composerCascadeId(compAnchor) : '';
        if (compCid === cid) {
          const draft = String(ad.readComposerDraft(comp.editor) || '').trim();
          if (draft.length > 0) return { ok: false, reason: 'composer-has-draft' };
        }
      } catch {}
    }

    const anchors = [
      comp?.editor?.getRootElement?.(),
      document.querySelector('[data-testid="planner-response-text"]'),
      document.querySelector('[contenteditable="true"]'),
      document.body
    ].filter(Boolean);

    let chatCtx = null;
    for (const el of anchors) {
      try {
        const provs = typeof ad.providers === 'function' ? ad.providers(el) : [];
        const found = provs.find(p => typeof p?.value?.sendMessage === 'function')?.value;
        if (found) {
          chatCtx = found;
          break;
        }
      } catch {}
    }
    if (!chatCtx || typeof chatCtx.sendMessage !== 'function') {
      return { ok: false, reason: 'no-chat-context' };
    }

    const compactItem = {
      chunk: {
        case: 'item',
        value: {
          scopeItem: {
            case: 'slashCommand',
            value: {
              info: { name: 'compact', type: 1 },
              argumentValues: {}
            }
          }
        }
      }
    };

    const res = await chatCtx.sendMessage({
      type: 1,
      source: 'inlineCard',
      cascadeId: cid,
      items: [compactItem],
      media: []
    });

    if (res && (res.status === 'failed' || res.status === 'empty' || res.error)) {
      return {
        ok: false,
        reason: String(res.error?.message || res.error || res.status || 'send-failed')
      };
    }
    return { ok: true, status: String(res?.status || 'sent') };
  })()`;
}

export function startContextPopoverBridge({ getSnapshot, updateConfig, pollIntervalMs = 4000, env = process.env } = {}) {
  const portFile = getDevToolsPortFile(env);
  const clients = new Map();
  let polling = false;
  let stopped = false;

  async function handleRequest(req) {
    if (req.method === 'getState') {
      return getSnapshot();
    }
    if (req.method === 'updateConfig') {
      const patch = {};
      if (typeof req.enabled === 'boolean') patch.enabled = req.enabled;
      if (MINUTES_OPTIONS.includes(Number(req.idleMinutes))) patch.idleMinutes = Number(req.idleMinutes);
      if (THRESHOLD_OPTIONS.includes(Number(req.thresholdPercent))) patch.thresholdPercent = Number(req.thresholdPercent);
      if (Object.keys(patch).length === 0) throw new Error('Invalid config patch');
      return await updateConfig(patch);
    }
    if (req.method === 'setEnabled' && typeof req.enabled === 'boolean') {
      return await updateConfig({ enabled: req.enabled });
    }
    throw new Error('Unsupported method');
  }

  async function attach(target) {
    const origin = new URL(target.url).origin;
    const client = await connectCdp(target.webSocketDebuggerUrl);
    clients.set(target.id, client);

    client.socket.addEventListener('close', () => {
      if (clients.get(target.id) === client) clients.delete(target.id);
    });

    client.onEvent(async (event) => {
      if (event.method !== 'Runtime.bindingCalled' || event.params?.name !== BINDING_NAME) return;
      let req;
      try {
        req = JSON.parse(event.params.payload);
      } catch {
        return;
      }
      if (!req || !Number.isInteger(req.id)) return;

      let reply;
      try {
        reply = await handleRequest(req);
      } catch (err) {
        reply = { error: err?.message || String(err) };
      }

      try {
        await client.send('Runtime.evaluate', {
          expression: `globalThis.__agyIdleCompactReceive?.(${JSON.stringify(req.id)}, ${JSON.stringify(reply)})`,
          contextId: event.params.executionContextId
        });
      } catch {}
    });

    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: BINDING_NAME });

    const probe = await client.send('Runtime.evaluate', {
      expression: `Boolean(/Antigravity\\//.test(navigator.userAgent||'')||globalThis.electronNative||globalThis.sshRemote||globalThis.createFileRoute)`,
      returnByValue: true
    });
    if (probe.result?.value === false) {
      client.socket.close();
      clients.delete(target.id);
      return;
    }

    const source = buildContextPopoverInjectedScript(origin, getSnapshot());
    client.origin = origin;
    client.endpoint = target.webSocketDebuggerUrl;
    await client.send('Page.enable');
    const installed = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    client.scriptId = installed.identifier;
    await client.send('Runtime.evaluate', { expression: source });
  }

  async function poll() {
    if (stopped || polling) return;
    polling = true;
    try {
      if (!fs.existsSync(portFile)) return;
      const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) return;

      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const targets = await res.json();
      if (!Array.isArray(targets)) return;

      const hubs = targets.filter((t) => isHubTarget(t) || (isLoopbackHttpsPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));
      for (const target of hubs) {
        let client = clients.get(target.id);
        try {
          if (client && (client.origin !== new URL(target.url).origin || client.endpoint !== target.webSocketDebuggerUrl)) {
            client.socket.close();
            clients.delete(target.id);
            client = null;
          }
          if (!client) {
            await attach(target);
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `Boolean(globalThis.__agyIdleCompactPopover?.active && globalThis.__agyIdleCompactPopover?.version === ${JSON.stringify(BRIDGE_VERSION)})`,
              returnByValue: true
            });
            if (check.result?.value !== true) {
              await client.send('Runtime.evaluate', {
                expression: buildContextPopoverInjectedScript(client.origin, getSnapshot())
              });
            }
          }
        } catch {
          clients.get(target.id)?.socket.close();
          clients.delete(target.id);
        }
      }

      const activeIds = new Set(hubs.map((t) => t.id));
      for (const [id, client] of clients) {
        if (!activeIds.has(id)) {
          client.socket.close();
          clients.delete(id);
        }
      }
    } catch {
      // DevTools endpoint unavailable; retry next tick
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(poll, pollIntervalMs);
  timer.unref?.();
  void poll();

  return {
    broadcast(snapshot) {
      if (stopped || clients.size === 0) return;
      const expr = `globalThis.__agyIdleCompactPopover?.applyState?.(${JSON.stringify(snapshot)})`;
      for (const client of clients.values()) {
        client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
      }
    },
    async dispatchCompact(conversationId, { allowDraft = false } = {}) {
      const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
      if (!cleanId) return { ok: false, reason: 'invalid-id' };
      if (stopped || clients.size === 0) return { ok: false, reason: 'no-attached-window' };

      const expr = buildDispatchCompactExpression(cleanId, { allowDraft });
      let lastFailure = { ok: false, reason: 'no-chat-context' };
      for (const client of clients.values()) {
        try {
          const evalRes = await client.send('Runtime.evaluate', {
            expression: expr,
            awaitPromise: true,
            returnByValue: true
          });
          if (evalRes?.exceptionDetails) {
            lastFailure = { ok: false, reason: evalRes.exceptionDetails.text || 'eval-exception' };
            continue;
          }
          const val = evalRes?.result?.value;
          if (val?.ok) return val;
          if (val && typeof val === 'object') {
            if (val.reason === 'conversation-running' || val.reason === 'pending-edit' || val.reason === 'composer-has-draft') {
              return val;
            }
            lastFailure = val;
          }
        } catch (err) {
          lastFailure = { ok: false, reason: err?.message || 'cdp-error' };
        }
      }
      return lastFailure;
    },
    getHealth() {
      return {
        portFound: fs.existsSync(portFile),
        attachedCount: clients.size
      };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const client of clients.values()) {
        try {
          if (client.scriptId) {
            await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId });
          }
          await client.send('Runtime.evaluate', { expression: 'globalThis.__agyIdleCompactPopover?.dispose?.()' });
        } catch {}
        try { client.socket.close(); } catch {}
      }
      clients.clear();
    }
  };
}
