import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BRIDGE_VERSION = '0.3.0';
const BINDING_NAME = '__agyIdleCompactHost';
const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/;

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

  let seq = 0;
  const pending = new Map();
  let state = ${JSON.stringify(initialSnapshot)} || { enabled: true, mode: 'auto', idleMinutes: 20, thresholdPercent: 85, candidatesCount: 0, lastAutoCompactAt: 0 };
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
    .agy-icg-pop-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 6px;
      padding: 8px 8px 4px;
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      font-family: inherit;
      color: var(--foreground);
      user-select: none;
    }
    .agy-icg-pop-copy {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
      flex: 1;
    }
    .agy-icg-pop-title-line {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .agy-icg-pop-title {
      font-size: 12px;
      line-height: 16px;
      font-weight: 500;
      color: var(--secondary-foreground, var(--foreground));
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
    .agy-icg-pop-sub {
      font-size: 11px;
      line-height: 15px;
      color: var(--muted-foreground);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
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
  \`;

  function isChinesePopup(popup) {
    const txt = (popup?.textContent || '').slice(0, 240);
    if (/上下文窗口|已使用|缓存复用/.test(txt)) return true;
    if (/Context|Cached context|used/.test(txt)) return false;
    return /^zh/i.test(document.documentElement.lang || navigator.language || '');
  }

  function updateRowElement(row, popup) {
    const zh = isChinesePopup(popup);
    const titleEl = row.querySelector('.agy-icg-pop-title');
    const badgeEl = row.querySelector('.agy-icg-pop-badge');
    const subEl = row.querySelector('.agy-icg-pop-sub');
    const switchBtn = row.querySelector('.agy-icg-switch');
    const enabled = Boolean(state?.enabled);
    const isAuto = (state?.mode || 'auto') === 'auto';
    const mins = Number(state?.idleMinutes) || 20;
    const pct = Number(state?.thresholdPercent) || 85;
    const count = Number(state?.candidatesCount) || 0;
    const recentlyCompacted = Number(state?.lastAutoCompactAt) > 0 && (Date.now() - Number(state.lastAutoCompactAt)) < 30 * 60000;

    if (titleEl) {
      titleEl.textContent = isAuto
        ? (zh ? '闲置自动压缩' : 'Idle auto-compact')
        : (zh ? '闲置压缩提醒' : 'Idle compact guard');
    }
    if (badgeEl) {
      if (enabled && count > 0) {
        badgeEl.removeAttribute('data-tone');
        badgeEl.textContent = zh ? \`\${count} 待压缩\` : \`\${count} due\`;
        badgeEl.style.display = '';
      } else if (enabled && isAuto && recentlyCompacted) {
        badgeEl.setAttribute('data-tone', 'ok');
        badgeEl.textContent = zh ? '已自动压缩' : 'Compacted';
        badgeEl.style.display = '';
      } else {
        badgeEl.removeAttribute('data-tone');
        badgeEl.textContent = '';
        badgeEl.style.display = 'none';
      }
    }
    if (subEl) {
      const modeTag = isAuto
        ? (zh ? '自动 /compact' : 'Auto /compact')
        : (zh ? '仅提醒' : 'Remind only');
      subEl.textContent = enabled
        ? (zh ? \`闲置 \${mins}m · ≥ \${pct}% · \${modeTag}\` : \`Idle \${mins}m · >= \${pct}% · \${modeTag}\`)
        : (zh ? \`已关闭 · \${mins}m / \${pct}%\` : \`Paused · \${mins}m / \${pct}%\`);
    }
    if (switchBtn) {
      switchBtn.setAttribute('aria-checked', enabled ? 'true' : 'false');
      switchBtn.setAttribute('aria-label', isAuto
        ? (zh ? '开关闲置自动压缩' : 'Toggle idle auto-compact')
        : (zh ? '开关闲置压缩提醒' : 'Toggle idle compact guard'));
      switchBtn.disabled = busy;
    }
  }

  function createRowElement(popup) {
    const row = document.createElement('div');
    row.className = 'agy-icg-pop-row';
    row.setAttribute(SLOT_ATTR, '1');
    row.setAttribute('data-testid', 'agy-idle-compact-popover-toggle');

    const copy = document.createElement('div');
    copy.className = 'agy-icg-pop-copy';

    const titleLine = document.createElement('div');
    titleLine.className = 'agy-icg-pop-title-line';

    const title = document.createElement('span');
    title.className = 'agy-icg-pop-title';

    const badge = document.createElement('span');
    badge.className = 'agy-icg-pop-badge';
    badge.style.display = 'none';

    titleLine.append(title, badge);

    const sub = document.createElement('div');
    sub.className = 'agy-icg-pop-sub';

    copy.append(titleLine, sub);

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'agy-icg-switch';
    switchBtn.setAttribute('role', 'switch');
    switchBtn.setAttribute('data-testid', 'agy-idle-compact-switch');

    const thumb = document.createElement('span');
    thumb.className = 'agy-icg-switch-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    switchBtn.appendChild(thumb);

    const stopBubble = (e) => {
      e.stopPropagation();
    };
    row.addEventListener('pointerdown', stopBubble);
    row.addEventListener('mousedown', stopBubble);

    switchBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy) return;
      const nextEnabled = !Boolean(state?.enabled);
      busy = true;
      state = { ...state, enabled: nextEnabled };
      syncAllPopups();
      try {
        const res = await callHost('setEnabled', { enabled: nextEnabled });
        if (res && typeof res.enabled === 'boolean') {
          state = res;
        }
      } catch {
        state = { ...state, enabled: !nextEnabled };
      } finally {
        busy = false;
        syncAllPopups();
      }
    });

    row.append(copy, switchBtn);
    updateRowElement(row, popup);
    return row;
  }

  function syncAllPopups() {
    const popups = document.querySelectorAll(POPUP_SELECTOR);
    if (!popups.length) return;
    for (const popup of popups) {
      let row = popup.querySelector(\`[\${SLOT_ATTR}="1"]\`);
      if (!row) {
        row = createRowElement(popup);
        popup.appendChild(row);
      } else {
        updateRowElement(row, popup);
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

export function startContextPopoverBridge({ getSnapshot, setEnabled, pollIntervalMs = 4000, env = process.env } = {}) {
  const portFile = getDevToolsPortFile(env);
  const clients = new Map();
  let polling = false;
  let stopped = false;

  async function handleRequest(req) {
    if (req.method === 'getState') {
      return getSnapshot();
    }
    if (req.method === 'setEnabled' && typeof req.enabled === 'boolean') {
      return await setEnabled(req.enabled);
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
            // Hard safety rejections should stop immediately rather than trying other windows.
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
