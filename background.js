importScripts('cursor-shapes.js');

const DEFAULTS = AgentCursorShapes.DEFAULTS;
let settings = { ...DEFAULTS };
let ws = null;
let retryTimer = null;
let keepalive = null;
let agentTabId = null;
let agents = [];
let currentAgent = null;
const lastPos = new Map();
const attached = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- settings ----------

// One-time resets to changed defaults: v2 size 1.3 and speed 0.8, v3 ripple color #d9d9d9.
async function migrate() {
  const { defaultsV2, defaultsV3 } = await chrome.storage.local.get(['defaultsV2', 'defaultsV3']);
  if (!defaultsV2) await chrome.storage.sync.set({ size: DEFAULTS.size, speed: DEFAULTS.speed });
  if (!defaultsV3) await chrome.storage.sync.set({ clickColor: DEFAULTS.clickColor });
  await chrome.storage.local.set({ defaultsV2: true, defaultsV3: true });
}

const ready = migrate()
  .then(() => chrome.storage.sync.get(DEFAULTS))
  .then((s) => {
    settings = { ...DEFAULTS, ...s };
  });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  const before = { port: settings.port, enabled: settings.enabled };
  for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue ?? DEFAULTS[k];
  if (before.port !== settings.port || before.enabled !== settings.enabled) {
    if (ws) ws.close();
    ws = null;
    connect();
  }
  if (changes.inputMode && settings.inputMode !== 'trusted') detachAll();
});

// ---------- bridge connection ----------

function connect() {
  clearTimeout(retryTimer);
  if (!settings.enabled) return;
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${settings.port}/extension`);
  } catch (e) {
    scheduleRetry();
    return;
  }
  ws = sock;
  // A hung attempt would otherwise block every retry, since connect() skips while CONNECTING.
  const openTimer = setTimeout(() => {
    if (sock.readyState === WebSocket.CONNECTING) sock.close();
  }, 5000);
  sock.onopen = () => {
    clearTimeout(openTimer);
    send({ type: 'hello', version: chrome.runtime.getManifest().version });
    clearInterval(keepalive);
    keepalive = setInterval(() => send({ type: 'ping' }), 20000);
  };
  sock.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch (err) {
      return;
    }
    if (msg && msg.type === 'agents') {
      agents = Array.isArray(msg.agents) ? msg.agents : [];
      return;
    }
    if (msg && msg.id != null && msg.method) {
      handle(msg.method, msg.params || {}).then(
        (result) => send({ id: msg.id, result }),
        (err) => send({ id: msg.id, error: String(err && err.message ? err.message : err) })
      );
    }
  };
  sock.onclose = () => {
    clearTimeout(openTimer);
    if (ws === sock) ws = null;
    agents = [];
    clearInterval(keepalive);
    scheduleRetry();
  };
  sock.onerror = () => {};
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  if (!settings.enabled) return;
  retryTimer = setTimeout(() => {
    // An extension API call keeps the service worker alive while we wait for the bridge.
    chrome.runtime.getPlatformInfo(() => connect());
  }, 2000);
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

chrome.alarms.create('agent-cursor-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => ready.then(connect));
chrome.runtime.onStartup.addListener(() => ready.then(connect));
chrome.runtime.onInstalled.addListener(() => ready.then(connect));
ready.then(connect);

// ---------- tabs ----------

async function getTab(params) {
  const id = params.tabId ?? agentTabId;
  if (id != null) {
    try {
      const tab = await chrome.tabs.get(id);
      agentTabId = tab.id;
      return tab;
    } catch (e) {
      if (params.tabId != null) throw new Error(`Tab ${params.tabId} does not exist.`);
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No open tab. Use tab_open.');
  agentTabId = tab.id;
  return tab;
}

async function waitForLoad(tabId, timeout = 20000) {
  const t0 = Date.now();
  await sleep(200);
  while (Date.now() - t0 < timeout) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (e) {
      return;
    }
    if (tab.status === 'complete') return;
    await sleep(150);
  }
}

// An action that makes the page navigate (link click, form submit) unloads the content script
// before it can answer. That is a success, not an error.
const CLOSED = /message channel closed|message port closed/i;
function navigated(e) {
  if (CLOSED.test(String(e && e.message))) return { result: { text: 'Done, the page started navigating.' } };
  throw e;
}

async function sendTab(tabId, cmd, params = {}) {
  const msg = { __agentCursor: true, cmd, params: { ...params, from: lastPos.get(tabId), agent: currentAgent } };
  let res;
  const info = await chrome.tabs.get(tabId).catch(() => null);
  const ownPage = info && (info.url || info.pendingUrl || '').startsWith(chrome.runtime.getURL(''));
  if (ownPage) {
    // Our own pages (settings, setup guide) load content.js themselves; content scripts cannot be injected there.
    try {
      res = await chrome.runtime.sendMessage({ ...msg, targetTab: tabId });
    } catch (e) {
      throw new Error('Reload the Agent Cursor page and try again.');
    }
  } else try {
    res = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
  } catch (e) {
    if (CLOSED.test(String(e && e.message))) return navigated(e).result;
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['cursor-shapes.js', 'content.js'] });
    } catch (err) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      throw new Error(
        `Cannot control this page (${tab ? tab.url : 'unknown'}). Chrome blocks extensions on chrome:// and Web Store pages. Navigate to a normal site first.`
      );
    }
    res = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(navigated);
  }
  if (!res) throw new Error('No response from page.');
  if (res.pos) lastPos.set(tabId, res.pos);
  if (res.result && res.result.pos) lastPos.set(tabId, res.result.pos);
  if (res.error) throw new Error(res.error);
  return res.result;
}

// ---------- trusted input (chrome.debugger) ----------

async function dbgAttach(tabId) {
  if (attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, '1.3');
  attached.add(tabId);
}
chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
function detachAll() {
  for (const tabId of attached) chrome.debugger.detach({ tabId }).catch(() => {});
  attached.clear();
}
const dbg = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params);

async function dbgClick(tabId, x, y, button = 'left', count = 1) {
  await dbgAttach(tabId);
  await dbg(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let i = 1; i <= count; i++) {
    await dbg(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i });
    await dbg(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i });
  }
}

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
};
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

async function dbgKey(tabId, combo) {
  await dbgAttach(tabId);
  const parts = String(combo).split('+');
  const name = parts.pop();
  let modifiers = 0;
  for (const m of parts.map((x) => x.toLowerCase())) {
    if (m === 'alt' || m === 'option') modifiers |= 1;
    else if (m === 'ctrl' || m === 'control') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
  }
  let def = KEYS[name];
  if (!def) {
    const up = name.toUpperCase();
    def = {
      key: name,
      code: /^[A-Z]$/.test(up) ? `Key${up}` : /^[0-9]$/.test(name) ? `Digit${name}` : '',
      keyCode: up.charCodeAt(0),
      text: name.length === 1 && !(modifiers & 6) ? name : undefined
    };
  }
  const key = def.key || name;
  const down = {
    type: def.text ? 'keyDown' : 'rawKeyDown',
    key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    modifiers,
    text: def.text,
    unmodifiedText: def.text
  };
  if (modifiers & 4 && MAC_COMMANDS[key.toLowerCase()]) down.commands = [MAC_COMMANDS[key.toLowerCase()]];
  await dbg(tabId, 'Input.dispatchKeyEvent', down);
  await dbg(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers });
}

const trusted = () => settings.inputMode === 'trusted';

// ---------- screenshot ----------

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function screenshot(tab, params) {
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(300);
  }
  let vp = null;
  try {
    vp = await sendTab(tab.id, 'cursorHidden', { hidden: true });
  } catch (e) {}
  await sleep(50);
  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } finally {
    if (vp) await sendTab(tab.id, 'cursorHidden', { hidden: false }).catch(() => {});
  }
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  let w = vp ? vp.width : bmp.width;
  let h = vp ? vp.height : bmp.height;
  const max = Number(params.maxWidth) || 1600;
  let note = 'coordinates match click x/y';
  if (w > max) {
    h = Math.round((h * max) / w);
    note = `scaled from ${w}px wide, multiply x/y by ${(w / max).toFixed(3)} before clicking`;
    w = max;
  }
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  return {
    image: toBase64(await blob.arrayBuffer()),
    mimeType: 'image/jpeg',
    text: `Screenshot ${w}x${h} of ${tab.url} (${note})`
  };
}

// ---------- methods ----------

async function afterAction(tabId) {
  await sleep(250);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.status === 'loading') await waitForLoad(tabId, 15000);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  return t ? `\nPage: ${t.title} (${t.url})` : '';
}

async function handle(method, p) {
  await ready;
  currentAgent = p._agent || null;
  switch (method) {
    case 'status': {
      const tab = await getTab({}).catch(() => null);
      return { text: `Connected. Agent tab: ${tab ? `[${tab.id}] ${tab.title} (${tab.url})` : 'none'}. Input mode: ${settings.inputMode}` };
    }

    case 'tabs_list': {
      const tabs = await chrome.tabs.query({});
      const lines = tabs.map(
        (t) => `[${t.id}]${t.id === agentTabId ? ' (agent)' : ''}${t.active ? ' (active)' : ''} ${t.title} - ${t.url}`
      );
      return { text: lines.join('\n') };
    }

    case 'tab_open': {
      const tab = await chrome.tabs.create({ url: p.url || 'about:blank', active: p.active !== false });
      agentTabId = tab.id;
      if (p.url) await waitForLoad(tab.id);
      const t = await chrome.tabs.get(tab.id);
      return { text: `Opened tab [${t.id}] ${t.title} (${t.url})` };
    }

    case 'tab_switch': {
      const tab = await chrome.tabs.get(p.tabId);
      agentTabId = tab.id;
      await chrome.tabs.update(tab.id, { active: true });
      return { text: `Agent tab is now [${tab.id}] ${tab.title} (${tab.url})` };
    }

    case 'tab_close': {
      const tab = await getTab(p);
      await chrome.tabs.remove(tab.id);
      if (agentTabId === tab.id) agentTabId = null;
      lastPos.delete(tab.id);
      return { text: `Closed tab [${tab.id}]` };
    }

    case 'navigate': {
      const tab = await getTab(p);
      if (p.url === 'back') await chrome.tabs.goBack(tab.id);
      else if (p.url === 'forward') await chrome.tabs.goForward(tab.id);
      else if (p.url === 'reload') await chrome.tabs.reload(tab.id);
      else {
        let url = String(p.url || '');
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
        await chrome.tabs.update(tab.id, { url });
      }
      await waitForLoad(tab.id);
      const t = await chrome.tabs.get(tab.id);
      return { text: `Loaded ${t.title} (${t.url})` };
    }

    case 'snapshot':
      return sendTab((await getTab(p)).id, 'snapshot', p);

    case 'get_text':
      return sendTab((await getTab(p)).id, 'getText', p);

    case 'wait_for':
      return sendTab((await getTab(p)).id, 'waitFor', p);

    case 'screenshot':
      return screenshot(await getTab(p), p);

    case 'move_cursor':
      return sendTab((await getTab(p)).id, 'move', p);

    case 'click': {
      const tab = await getTab(p);
      if (!trusted()) {
        const r = await sendTab(tab.id, 'click', p);
        return { text: r.text + (await afterAction(tab.id)) };
      }
      const pt = await sendTab(tab.id, 'point', p);
      const fx = sendTab(tab.id, 'pressFx', pt).catch(() => {});
      await dbgClick(tab.id, pt.x, pt.y, p.button || 'left', Number(p.clickCount) || 1);
      await fx;
      return { text: `Clicked ${pt.label}` + (await afterAction(tab.id)) };
    }

    case 'hover': {
      const tab = await getTab(p);
      if (!trusted()) return sendTab(tab.id, 'hover', p);
      const pt = await sendTab(tab.id, 'point', p);
      await dbgAttach(tab.id);
      await dbg(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      return { text: `Hovering ${pt.label}` };
    }

    case 'type': {
      const tab = await getTab(p);
      const hasTarget = p.ref || p.selector || p.target_text || Number.isFinite(p.x);
      const target = { ref: p.ref, selector: p.selector, text: p.target_text, x: p.x, y: p.y };
      if (!trusted()) {
        if (hasTarget) await sendTab(tab.id, 'focus', target);
        const r = await sendTab(tab.id, 'type', { text: p.text, clear: p.clear });
        if (p.submit) await sendTab(tab.id, 'key', { key: 'Enter' });
        return { text: r.text + (p.submit ? ' and pressed Enter' + (await afterAction(tab.id)) : '') };
      }
      if (hasTarget) {
        const pt = await sendTab(tab.id, 'focus', { ...target, trusted: true });
        await dbgClick(tab.id, pt.x, pt.y);
      }
      if (p.clear) {
        await dbgKey(tab.id, 'Meta+a');
        await dbgKey(tab.id, 'Backspace');
      }
      const text = String(p.text ?? '');
      const delay = Number(settings.typingDelay) || 0;
      if (delay > 0 && text.length <= 300) {
        for (const ch of text) {
          await dbg(tab.id, 'Input.insertText', { text: ch });
          await sleep(delay);
        }
      } else {
        await dbg(tab.id, 'Input.insertText', { text });
      }
      if (p.submit) await dbgKey(tab.id, 'Enter');
      return { text: `Typed ${text.length} chars` + (p.submit ? ' and pressed Enter' + (await afterAction(tab.id)) : '') };
    }

    case 'press': {
      const tab = await getTab(p);
      if (trusted()) await dbgKey(tab.id, p.key);
      else await sendTab(tab.id, 'key', p);
      return { text: `Pressed ${p.key}` + (await afterAction(tab.id)) };
    }

    case 'scroll': {
      const tab = await getTab(p);
      if (!trusted() || !(p.dx || p.dy)) return sendTab(tab.id, 'scroll', p);
      const pt = await sendTab(tab.id, 'scroll', { ...p, moveOnly: true });
      await dbgAttach(tab.id);
      await dbg(tab.id, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: pt.x,
        y: pt.y,
        deltaX: Number(p.dx) || 0,
        deltaY: Number(p.dy) || 0
      });
      await sleep(400);
      return { text: `Scrolled by ${p.dx || 0},${p.dy || 0}` };
    }

    case 'select_option':
      return sendTab((await getTab(p)).id, 'selectOption', p);

    case 'evaluate': {
      const tab = await getTab(p);
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        world: 'MAIN',
        args: [String(p.code || '')],
        func: async (code) => {
          try {
            const v = await (0, eval)(code);
            if (v === undefined) return 'undefined';
            try {
              return JSON.stringify(v, null, 2);
            } catch (e) {
              return String(v);
            }
          } catch (e) {
            return `Error: ${e && e.message ? e.message : e}`;
          }
        }
      });
      return { text: String(res && res.result) };
    }

    default:
      throw new Error(`Unknown method ${method}`);
  }
}

// ---------- popup / options ----------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'status') {
    sendResponse({
      connected: !!(ws && ws.readyState === WebSocket.OPEN),
      port: settings.port,
      enabled: settings.enabled,
      agents,
      now: Date.now()
    });
    return false;
  }
  if (msg && msg.type === 'agent_remove') {
    send({ type: 'remove', id: msg.id });
    agents = agents.filter((a) => a.id !== msg.id);
    sendResponse({ ok: true });
    return false;
  }
  if (msg && msg.type === 'demo') {
    (async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) throw new Error('No active tab');
      await sendTab(tab.id, 'demo', {});
    })().then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ error: e.message })
    );
    return true;
  }
  return false;
});
