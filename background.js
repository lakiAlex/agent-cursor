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
const CLOSED = /message channel (is )?closed|message port closed/i;
function navigated(e) {
  if (CLOSED.test(String(e && e.message))) return { result: { text: 'Done, the page started navigating.' } };
  throw e;
}

async function sendTab(tabId, cmd, params = {}) {
  const msg = { __agentCursor: true, cmd, params: { ...params, from: lastPos.get(tabId), agent: currentAgent, recording: !!rec && rec.tabId === tabId } };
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
chrome.debugger.onDetach.addListener((src, reason) => {
  attached.delete(src.tabId);
  if (!rec || rec.tabId !== src.tabId) return;
  // A closed tab leaves the recording waiting for the next agent tab. Cancel in Chrome's debugging bar ends it.
  rec.tabId = null;
  if (reason !== 'target_closed') stopRecording('stopped from the browser').catch(() => {});
});
function detachAll() {
  for (const tabId of [...attached]) {
    if (rec && rec.tabId === tabId) continue;
    attached.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {});
  }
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
  if (rec && rec.tabId === tab.id && rec.lastFrame) return recordedScreenshot(tab, params);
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
  return toScreenshot(dataUrl, vp, tab, params);
}

// Hiding the cursor for a screenshot would show up in the video, so use the latest recorded frame.
async function recordedScreenshot(tab, params) {
  const vp = await sendTab(tab.id, 'viewport').catch(() => null);
  return toScreenshot(`data:image/jpeg;base64,${rec.lastFrame}`, vp, tab, params);
}

async function toScreenshot(dataUrl, vp, tab, params) {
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

// ---------- recording ----------

// The page is captured with the debugger screencast. chrome.tabCapture would need a click on the
// toolbar icon for every recording. Frames go to the offscreen page, which encodes them.

const REC_FPS = 60;
const REC_MAX_MINUTES = 30;
const REC_MIN_WIDTH = 2560;
const REC_MAX_WIDTH = 3840;
let rec = null;
let recStarting = false;
let recStopping = null;
let recEnded = null; // Result of a recording that ended without record_stop.

chrome.debugger.onEvent.addListener((src, method, p) => {
  if (method !== 'Page.screencastFrame') return;
  dbg(src.tabId, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  if (!rec || src.tabId !== rec.tabId) return;
  rec.lastFrame = p.data;
  rec.port.postMessage({ type: 'frame', data: p.data, time: p.metadata.timestamp || Date.now() / 1000 });
});

// Sizes the window so the page area is 16:9 and as large as the screen allows.
async function recordingLayout(tabId) {
  await chrome.tabs.update(tabId, { active: true });
  await dbgAttach(tabId);
  await sleep(500); // Chrome's debugging bar slides in and takes some of the page height.
  let tab = await chrome.tabs.get(tabId);
  let win = await chrome.windows.get(tab.windowId);
  const saved = { id: win.id, state: win.state, left: win.left, top: win.top, width: win.width, height: win.height };
  if (win.state !== 'normal') {
    await chrome.windows.update(win.id, { state: 'normal' });
    await sleep(win.state === 'fullscreen' ? 1200 : 500);
    win = await chrome.windows.get(win.id);
    tab = await chrome.tabs.get(tabId);
    Object.assign(saved, { left: win.left, top: win.top, width: win.width, height: win.height });
  }
  const { result } = await dbg(tabId, 'Runtime.evaluate', {
    expression: '({ w: screen.availWidth, h: screen.availHeight, x: screen.availLeft, y: screen.availTop, dpr: devicePixelRatio, p3: matchMedia("(color-gamut: p3)").matches })',
    returnByValue: true
  });
  const s = result.value;
  const dpr = s.dpr / (await chrome.tabs.getZoom(tabId));
  const edgeW = win.width - tab.width;
  const edgeH = win.height - tab.height;
  // Steps of 32 keep both sides whole numbers.
  let width = Math.floor(Math.min(s.w - edgeW, ((s.h - edgeH) * 16) / 9) / 32) * 32;
  // On a 1440p screen without Retina the browser's own bars leave less than 1440 pixels. The page is then
  // laid out at 2560x1440 and its bottom edge continues below the window. The video has all of it.
  if (width * dpr < REC_MIN_WIDTH && s.w * dpr >= REC_MIN_WIDTH) width = Math.ceil(REC_MIN_WIDTH / dpr / 32) * 32;
  const height = (width * 9) / 16;
  const outerW = Math.min(s.w, width + edgeW);
  const outerH = Math.min(s.h, height + edgeH);
  await chrome.windows.update(win.id, {
    left: Math.round(Math.max(s.x, Math.min(win.left, s.x + s.w - outerW))),
    top: Math.round(Math.max(s.y, Math.min(win.top, s.y + s.h - outerH))),
    width: Math.round(outerW),
    height: Math.round(outerH)
  });
  const videoW = Math.min(REC_MAX_WIDTH, Math.round((width * dpr) / 2) * 2);
  return { saved, width, height, p3: s.p3, videoW, videoH: Math.round((videoW * 9) / 32) * 2 };
}

async function startCapture(tabId, layout) {
  await dbg(tabId, 'Page.enable');
  await dbg(tabId, 'Emulation.setDeviceMetricsOverride', {
    width: layout.width,
    height: layout.height,
    deviceScaleFactor: 0,
    mobile: false
  });
  await dbg(tabId, 'Emulation.setScrollbarsHidden', { hidden: true });
  await sleep(500);
  rec.tabId = tabId;
  await dbg(tabId, 'Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: layout.videoW, maxHeight: layout.videoH });
}

async function endCapture(tabId) {
  if (tabId == null || !attached.has(tabId)) return;
  for (const [method, params] of [
    ['Page.stopScreencast'],
    ['Emulation.setScrollbarsHidden', { hidden: false }],
    ['Emulation.clearDeviceMetricsOverride']
  ]) {
    await dbg(tabId, method, params).catch(() => {});
  }
  if (!trusted()) {
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

async function restoreWindow(w) {
  if (!w) return;
  await chrome.windows.update(w.id, { left: w.left, top: w.top, width: w.width, height: w.height }).catch(() => {});
  if (w.state !== 'normal') await chrome.windows.update(w.id, { state: w.state }).catch(() => {});
}

async function openRecorder() {
  await chrome.offscreen.closeDocument().catch(() => {});
  const connected = new Promise((resolve) => {
    const onConnect = (port) => {
      if (port.name !== 'recorder') return;
      chrome.runtime.onConnect.removeListener(onConnect);
      resolve(port);
    };
    chrome.runtime.onConnect.addListener(onConnect);
  });
  await chrome.offscreen.createDocument({
    url: 'recorder.html',
    reasons: ['WORKERS'],
    justification: 'Encodes the page recording to video.'
  });
  return connected;
}

async function startRecording(tab, name) {
  if (rec || recStarting) throw new Error('A recording is already running. Call record_stop first.');
  recStarting = true;
  recEnded = null;
  let layout = null;
  try {
    layout = await recordingLayout(tab.id);
    const port = await openRecorder();
    const file = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The recorder did not start.')), 10000);
      port.onMessage.addListener((m) => {
        clearTimeout(timer);
        if (m.type === 'ready') resolve(m.path);
        else if (m.type === 'saved') rec && rec.done(m);
        else if (m.type === 'error') {
          reject(new Error(m.message));
          if (!rec) return;
          rec.done(m);
          stopRecording('recording error').catch(() => {});
        }
      });
      port.postMessage({ type: 'start', name, port: settings.port, width: layout.videoW, height: layout.videoH, fps: REC_FPS, p3: layout.p3, scale: layout.videoW / layout.width });
    });
    rec = { port, layout, file, tabId: null, lastFrame: null };
    rec.finished = new Promise((resolve) => (rec.done = resolve));
    rec.limit = setTimeout(() => stopRecording(`reached ${REC_MAX_MINUTES} minutes`).catch(() => {}), REC_MAX_MINUTES * 60000);
    await startCapture(tab.id, layout);
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    chrome.action.setBadgeText({ text: 'REC' });
    return { text: `Recording ${layout.videoW}x${layout.videoH} at ${REC_FPS} fps to ${file}. Call record_stop when done.` };
  } catch (e) {
    if (rec) clearTimeout(rec.limit);
    rec = null;
    await endCapture(tab.id);
    if (layout) await restoreWindow(layout.saved);
    await chrome.offscreen.closeDocument().catch(() => {});
    throw e;
  } finally {
    recStarting = false;
  }
}

// reason is set when the recording ends by itself. The next record_stop then reports the file.
function stopRecording(reason) {
  if (!recStopping) {
    recStopping = finishRecording().finally(() => {
      recStopping = null;
    });
    if (reason) {
      recStopping.then(
        (r) => (recEnded = { text: `The recording had already ended (${reason}). ${r.text}` }),
        (e) => (recEnded = { error: `The recording had already ended (${reason}). ${e.message}` })
      );
    }
  }
  return recStopping;
}

async function finishRecording() {
  const r = rec;
  clearTimeout(r.limit);
  await sleep(500); // Keep the end of the last click or scroll in the video.
  r.port.postMessage({ type: 'stop' });
  const timer = setTimeout(() => r.done({ type: 'error', message: 'Saving the recording timed out.', path: r.file }), 60000);
  const m = await r.finished;
  clearTimeout(timer);
  rec = null;
  chrome.action.setBadgeText({ text: '' });
  await endCapture(r.tabId);
  await restoreWindow(r.layout.saved);
  await chrome.offscreen.closeDocument().catch(() => {});
  if (m.type === 'error') throw new Error(`${m.message}${m.path ? ` What was recorded until then may be in ${m.path}.` : ''}`);
  return {
    text: `Saved ${m.path} (${r.layout.videoW}x${r.layout.videoH}, ${REC_FPS} fps, ${m.seconds.toFixed(1)} s, ${(m.bytes / 1e6).toFixed(1)} MB)`
  };
}

// Moves the capture when the agent opens, switches to or closes a tab.
async function followAgentTab() {
  if (!rec || recStopping || (agentTabId != null && agentTabId === rec.tabId)) return;
  const tab = await getTab({}).catch(() => null);
  if (!tab || tab.id === rec.tabId) return;
  const old = { tabId: rec.tabId, layout: rec.layout };
  try {
    const layout = await recordingLayout(tab.id);
    if (layout.saved.id === old.layout.saved.id) layout.saved = old.layout.saved;
    await startCapture(tab.id, { ...layout, videoW: old.layout.videoW, videoH: old.layout.videoH });
    rec.layout = { ...layout, videoW: old.layout.videoW, videoH: old.layout.videoH };
  } catch (e) {
    // Pages such as chrome:// cannot be captured. The video holds the last frame until the next tab change.
    return;
  }
  await endCapture(old.tabId);
  if (old.layout.saved.id !== rec.layout.saved.id) await restoreWindow(old.layout.saved);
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
  const start = Date.now() / 1000;
  try {
    const result = await run(method, p);
    await followAgentTab();
    return result;
  } finally {
    if (rec && isAction(method, p)) rec.port.postMessage({ type: 'action', start, end: Date.now() / 1000 });
  }
}

// Calls that only read the page or wait for it are left out, so a recording knows them as a pause.
const NOT_ACTIONS = ['status', 'tabs_list', 'snapshot', 'get_text', 'screenshot', 'record_start', 'record_stop'];
function isAction(method, p) {
  if (method === 'wait_for') return Number(p.seconds) > 0;
  return !NOT_ACTIONS.includes(method);
}

async function run(method, p) {
  switch (method) {
    case 'status': {
      const tab = await getTab({}).catch(() => null);
      return { text: `Connected. Agent tab: ${tab ? `[${tab.id}] ${tab.title} (${tab.url})` : 'none'}. Input mode: ${settings.inputMode}${rec ? `. Recording to ${rec.file}` : ''}` };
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
      if (Number(p.seconds) > 0) {
        const seconds = Math.min(60, Number(p.seconds));
        await sleep(seconds * 1000);
        return { text: `Waited ${seconds} s` };
      }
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
      const fx = sendTab(tab.id, 'pressFx', { ...pt, button: p.button || 'left' }).catch(() => {});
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

    case 'record_start':
      return startRecording(await getTab(p), p.name);

    case 'record_stop': {
      if (rec || recStopping) return stopRecording();
      const ended = recEnded;
      recEnded = null;
      if (!ended) throw new Error('No recording is running. Call record_start first.');
      if (ended.error) throw new Error(ended.error);
      return ended;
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
  if (msg && msg.type === 'pointer') {
    if (rec && sender.tab && sender.tab.id === rec.tabId) rec.port.postMessage(msg);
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
