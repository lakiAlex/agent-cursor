#!/usr/bin/env node
// Agent Cursor bridge. No dependencies, Node 22+.
//
//   node server.js                 MCP server over stdio (for Claude Code, Codex, Gemini CLI, ...)
//   node server.js serve           run only the hub that the extension connects to
//   node server.js call <tool> [json]   run one tool from any shell
//   node server.js tools           list tools
//
// The first process to start owns 127.0.0.1:PORT (the hub). The extension connects to it,
// and every other process connects to it as an agent, so several AI sessions can share one browser.
'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Mp4Writer } = require('./mp4.js');
const { saveForShotnix } = require('./shotnix.js');

const PORT = Number(process.env.AGENT_CURSOR_PORT || 47615);
const HOST = '127.0.0.1';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const log = (...a) => process.stderr.write(`[agent-cursor] ${a.join(' ')}\n`);

// ---------- tools ----------

const target = {
  ref: { type: 'string', description: 'Element ref from snapshot, e.g. "e12"' },
  selector: { type: 'string', description: 'CSS selector (alternative to ref)' },
  text: { type: 'string', description: 'Visible text/label of the element (alternative to ref)' },
  x: { type: 'number', description: 'Viewport x in CSS pixels (alternative to ref)' },
  y: { type: 'number', description: 'Viewport y in CSS pixels' }
};
const tabId = { tabId: { type: 'number', description: 'Tab id. Defaults to the current agent tab.' } };

const TOOLS = [
  {
    name: 'tabs_list',
    description: 'List open Chrome tabs. The agent tab is the one other tools act on.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'tab_open',
    description: 'Open a new tab and make it the agent tab.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, active: { type: 'boolean', default: true } } }
  },
  {
    name: 'tab_switch',
    description: 'Make an existing tab the agent tab and bring it to front.',
    inputSchema: { type: 'object', properties: { tabId: { type: 'number' } }, required: ['tabId'] }
  },
  {
    name: 'tab_close',
    description: 'Close a tab (default: the agent tab).',
    inputSchema: { type: 'object', properties: { ...tabId } }
  },
  {
    name: 'navigate',
    description: 'Go to a URL in the agent tab and wait for load. Also accepts "back", "forward", "reload".',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, ...tabId }, required: ['url'] }
  },
  {
    name: 'snapshot',
    description:
      'List the interactive elements of the page with refs (e1, e2, ...) plus headings. Use the refs in click/type/hover. Take a new snapshot after the page changes.',
    inputSchema: { type: 'object', properties: { maxChars: { type: 'number', default: 20000 }, ...tabId } }
  },
  {
    name: 'screenshot',
    description: 'Screenshot of the visible part of the agent tab. Image pixels match click x/y unless the reply says it was scaled.',
    inputSchema: { type: 'object', properties: { maxWidth: { type: 'number', default: 1600 }, ...tabId } }
  },
  {
    name: 'get_text',
    description: 'Visible text of the page or of one element.',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, maxChars: { type: 'number', default: 30000 }, ...tabId } }
  },
  {
    name: 'click',
    description: 'Move the cursor to an element (ref, selector, text) or a point (x/y) and click it.',
    inputSchema: {
      type: 'object',
      properties: {
        ...target,
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
        clickCount: { type: 'number', default: 1, description: '2 for double click' },
        ...tabId
      }
    }
  },
  {
    name: 'hover',
    description: 'Move the cursor over an element or point.',
    inputSchema: { type: 'object', properties: { ...target, ...tabId } }
  },
  {
    name: 'type',
    description:
      'Type text. If ref/selector/target_text/x,y is given, the field is clicked first; otherwise types into the focused element.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
        ref: target.ref,
        selector: target.selector,
        target_text: { type: 'string', description: 'Visible label of the field to type into' },
        x: target.x,
        y: target.y,
        clear: { type: 'boolean', default: false, description: 'Clear the field first' },
        submit: { type: 'boolean', default: false, description: 'Press Enter after typing' },
        ...tabId
      },
      required: ['text']
    }
  },
  {
    name: 'press',
    description: 'Press a key or combo in the focused element: Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Meta+a, Shift+Tab, ...',
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, ...tabId }, required: ['key'] }
  },
  {
    name: 'scroll',
    description:
      'Scroll by dx/dy pixels (positive dy = down) at the cursor, a point or an element. With only ref/selector/text it scrolls that element into view.',
    inputSchema: { type: 'object', properties: { dx: { type: 'number' }, dy: { type: 'number' }, ...target, ...tabId } }
  },
  {
    name: 'select_option',
    description: 'Choose an option in a <select> by value or visible text.',
    inputSchema: {
      type: 'object',
      properties: { ref: target.ref, selector: target.selector, text: target.text, value: { type: 'string' }, ...tabId },
      required: ['value']
    }
  },
  {
    name: 'wait_for',
    description: 'Wait until text or a selector appears (or disappears with gone=true), or wait a number of seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        gone: { type: 'boolean', default: false },
        seconds: { type: 'number', description: 'Wait this long instead, at most 60. Use it in a recording to show something, such as a playing video.' },
        timeout: { type: 'number', default: 10000 },
        ...tabId
      }
    }
  },
  {
    name: 'evaluate',
    description: 'Run JavaScript in the page and return the result as JSON. Pages with strict CSP may block it.',
    inputSchema: { type: 'object', properties: { code: { type: 'string' }, ...tabId }, required: ['code'] }
  },
  {
    name: 'move_cursor',
    description: 'Only move the visible cursor to a point.',
    inputSchema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, ...tabId }, required: ['x', 'y'] }
  },
  {
    name: 'record_start',
    description:
      'Start a video recording of the page in the agent tab, including the agent cursor and clicks but not the browser window around it. The page area is sized to 16:9, as large as the screen allows, and recorded at 60 fps. Keep using the other tools while it records, then call record_stop. Open the page you want to show first. The recording follows the agent tab. It stops by itself after 30 minutes.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'File name without extension. Default: "Agent Cursor" with date and time.' }, ...tabId }
    }
  },
  {
    name: 'record_stop',
    description: 'Stop the recording and save it as an MP4 on the desktop. Returns the file path. The window goes back to its earlier size.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'status',
    description: 'Check the browser connection and the current agent tab.',
    inputSchema: { type: 'object', properties: {} }
  }
];

// Sent to the agent when it connects.
const INSTRUCTIONS = `Controls the user's Chrome through the Agent Cursor extension. Usual loop: snapshot -> click/type by ref -> snapshot again. Use screenshot when layout matters.

Recording: when the user asks to record, film or make a video or demo of something in the browser, use record_start and record_stop. Do not use screenshots, ffmpeg or another screen recorder.
1. Prepare before recording: open the start page, wait for it to load, close cookie banners, and take a snapshot to plan the steps. The time you spend thinking between calls is in the video as a still picture.
2. Call record_start. Pass name if the user gave the video a name. It sizes the window by itself, do not resize it.
3. Do the steps with click, hover, type, scroll and navigate. The cursor and clicks are in the video. Target by selector or visible text when you know it, so you need fewer snapshots. Use wait_for after a page change. To show something for some seconds, such as a playing video, call wait_for with seconds. Other time between steps counts as a pause that a video editor can speed up.
4. Call record_stop, also when a step failed, and give the user the file path.
If the user gives a length, plan the steps to fit it. An action takes about 1 second. The video has no sound. It shows what is on the page, including the account name and notifications of signed-in sites, so mention that if it applies.`;

// ---------- minimal WebSocket server side ----------

function frame(data, opcode = 1) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

class WsConn extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.chunks = [];
    this.size = 0;
    this.frags = [];
    this.binary = false;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => {
      this.chunks.push(d);
      this.size += d.length;
      this.parse();
    });
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
    // Upgraded HTTP sockets are half-open by default, so 'close' never fires when the other side exits.
    socket.on('end', () => {
      this.finish();
      socket.destroy();
    });
  }
  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
  send(obj) {
    if (!this.closed) this.socket.write(frame(JSON.stringify(obj)));
  }
  close() {
    if (this.closed) return;
    try {
      this.socket.end(frame(Buffer.alloc(0), 8));
    } catch (e) {}
    this.finish();
  }
  parse() {
    let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    for (;;) {
      if (buf.length < 2) break;
      const fin = buf[0] & 0x80;
      const opcode = buf[0] & 0x0f;
      const masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) break;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) break;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + len);
      if (opcode === 8) {
        this.close();
        return;
      }
      if (opcode === 9) {
        this.socket.write(frame(payload, 10));
        continue;
      }
      if (opcode === 10) continue;
      if (opcode) this.binary = opcode === 2;
      this.frags.push(payload);
      if (fin) {
        const data = Buffer.concat(this.frags);
        this.frags = [];
        if (this.binary) {
          this.emit('binary', data);
          continue;
        }
        const text = data.toString('utf8');
        let msg;
        try {
          msg = JSON.parse(text);
        } catch (e) {
          continue;
        }
        this.emit('message', msg);
      }
    }
    this.chunks = buf.length ? [buf] : [];
    this.size = buf.length;
  }
}

// ---------- recordings ----------

const recordings = new Set();

function recordingPath(name) {
  const desktop = path.join(os.homedir(), 'Desktop');
  const dir = fs.existsSync(desktop) ? desktop : os.homedir();
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} at ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
  const base =
    String(name || '')
      .replace(/\.mp4$/i, '')
      .replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, 100) || `Agent Cursor ${stamp}`;
  let file = path.join(dir, `${base}.mp4`);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base} ${i}.mp4`);
  return file;
}

// Receives the encoded video from the extension. If the connection drops, what was recorded is still saved.
class Recording {
  constructor(conn) {
    this.conn = conn;
    this.video = null;
    this.pointer = { origin: null, scale: 1, samples: [], clicks: [], activity: null, actions: null };
    recordings.add(this);
    conn.on('message', (msg) => this.guard(() => this.message(msg)));
    conn.on('binary', (data) => this.guard(() => this.video && this.video.add(data.readUInt32BE(0), data[4] === 1, data.subarray(5))));
    conn.on('close', () => this.guard(() => this.finish()));
  }
  guard(fn) {
    try {
      fn();
    } catch (e) {
      log(`recording failed: ${e.message}`);
      this.conn.send({ type: 'error', message: `Could not write the recording: ${e.message}` });
    }
  }
  message(msg) {
    if (msg.type === 'start' && !this.video) {
      const file = recordingPath(msg.name);
      this.video = new Mp4Writer(file, { width: msg.width, height: msg.height, fps: msg.fps });
      this.pointer.scale = msg.scale || 1;
      this.conn.send({ type: 'ready', path: file });
    } else if (msg.type === 'origin') {
      this.pointer.origin = msg.time;
    } else if (msg.type === 'pointer') {
      this.pointer.samples.push(...msg.samples);
      this.pointer.clicks.push(...msg.clicks);
    } else if (msg.type === 'activity') {
      this.pointer.activity = [...(this.pointer.activity || []), ...msg.times];
    } else if (msg.type === 'action') {
      this.pointer.actions = [...(this.pointer.actions || []), { start: msg.start, end: msg.end }];
    } else if (msg.type === 'config' && this.video) {
      this.video.avcC = Buffer.from(msg.avcC, 'base64');
    } else if (msg.type === 'end') {
      const saved = this.finish(msg.frames);
      if (saved) this.conn.send({ type: 'saved', ...saved });
      else this.conn.send({ type: 'error', message: 'Nothing was recorded.' });
    }
  }
  finish(frames) {
    recordings.delete(this);
    const v = this.video;
    this.video = null;
    if (!v) return null;
    const seconds = v.finish(frames);
    if (!seconds) return null;
    log(`recording saved: ${v.file}`);
    try {
      const { width, height, fps } = v;
      if (saveForShotnix({ path: v.file, seconds, width, height, fps }, this.pointer)) log('clicks and screen changes saved for Shotnix');
    } catch (e) {
      log(`could not save the data for Shotnix: ${e.message}`);
    }
    return { path: v.file, seconds, bytes: fs.statSync(v.file).size };
  }
}

// The process that owns the hub can exit while another agent is recording.
process.on('exit', () => {
  for (const r of [...recordings]) r.guard(() => r.finish());
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));

// ---------- hub ----------

class Hub {
  constructor() {
    this.extension = null;
    this.pending = new Map();
    this.waiters = [];
    this.seq = 0;
    this.agents = new Map();
    // Pids of agents removed from the browser popup. Their calls are refused until they restart.
    this.removed = new Set();
  }

  setClient(info) {
    if (this.removed.has(process.pid)) return;
    this.agents.set('local', { ...info, id: String(process.pid), pid: process.pid, since: Date.now() });
    this.pushAgents();
  }

  pushAgents() {
    if (this.extension) this.extension.send({ type: 'agents', agents: [...this.agents.values()] });
  }

  start() {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        if (req.headers.origin) {
          res.writeHead(403).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'agent-cursor', extension: !!this.extension }));
      });
      server.on('upgrade', (req, socket) => this.upgrade(req, socket));
      server.once('error', () => resolve(false));
      server.listen(PORT, HOST, () => {
        this.server = server;
        resolve(true);
      });
    });
  }

  upgrade(req, socket) {
    const origin = req.headers.origin || '';
    const url = req.url || '';
    const key = req.headers['sec-websocket-key'];
    const role = url.startsWith('/extension') ? 'extension' : url.startsWith('/recording') ? 'recording' : url.startsWith('/agent') ? 'agent' : null;
    // Web pages always send an http(s) Origin, so they cannot reach either endpoint.
    const allowed =
      key && (((role === 'extension' || role === 'recording') && origin.startsWith('chrome-extension://')) || (role === 'agent' && !origin));
    if (!allowed) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const conn = new WsConn(socket);
    if (role === 'extension') this.attachExtension(conn);
    else if (role === 'recording') new Recording(conn);
    else this.attachAgent(conn);
  }

  attachExtension(conn) {
    if (this.extension) this.extension.close();
    this.extension = conn;
    log('browser extension connected');
    conn.on('message', (msg) => {
      if (msg.type === 'ping') return conn.send({ type: 'pong' });
      if (msg.type === 'remove') return this.removeAgent(String(msg.id));
      const p = msg.id != null && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    });
    conn.on('close', () => {
      if (this.extension !== conn) return;
      this.extension = null;
      log('browser extension disconnected');
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Browser extension disconnected.'));
        this.pending.delete(id);
      }
    });
    this.pushAgents();
    const w = this.waiters;
    this.waiters = [];
    w.forEach((fn) => fn());
  }

  removeAgent(id) {
    for (const [key, a] of this.agents) {
      if (a.id !== id) continue;
      this.removed.add(a.pid);
      this.agents.delete(key);
      log(`agent removed: ${a.name || 'unknown'} (pid ${a.pid})`);
      if (key !== 'local') key.close();
    }
    this.pushAgents();
  }

  attachAgent(conn) {
    conn.on('close', () => {
      if (this.agents.delete(conn)) this.pushAgents();
    });
    conn.on('message', (msg) => {
      if (msg.type === 'hello') {
        conn.pid = msg.pid;
        if (this.removed.has(msg.pid)) return;
        this.agents.set(conn, { ...(msg.client || {}), id: String(msg.pid), pid: msg.pid, since: Date.now() });
        this.pushAgents();
        return;
      }
      if (msg.id == null || !msg.method) return;
      this.call(msg.method, msg.params || {}, conn).then(
        (result) => conn.send({ id: msg.id, result }),
        (err) => conn.send({ id: msg.id, error: err.message })
      );
    });
  }

  waitForExtension(ms) {
    if (this.extension) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        resolve(true);
      };
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((f) => f !== done);
        resolve(false);
      }, ms);
      this.waiters.push(done);
    });
  }

  async call(method, params, agentKey = 'local', timeout = 90000) {
    const pid = agentKey === 'local' ? process.pid : agentKey.pid;
    if (pid != null && this.removed.has(pid)) {
      throw new Error('This agent was disconnected from the Agent Cursor popup. Start a new session to use the browser again.');
    }
    const agent = this.agents.get(agentKey);
    if (agent) {
      agent.lastActive = Date.now();
      agent.lastTool = method;
      this.pushAgents();
    }
    if (!(await this.waitForExtension(10000))) {
      throw new Error(
        'Chrome extension is not connected. Check that Chrome is open and the Agent Cursor extension is installed and enabled.'
      );
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for the browser (${method}).`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.extension.send({ id, method, params: { ...params, _agent: agent ? agent.name : undefined } });
    });
  }
}

// ---------- remote hub (another process owns the port) ----------

class RemoteHub {
  constructor() {
    this.pending = new Map();
    this.seq = 0;
    this.ws = null;
    this.dead = false;
  }
  connect() {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://${HOST}:${PORT}/agent`);
      let opened = false;
      ws.onopen = () => {
        opened = true;
        this.ws = ws;
        if (clientInfo) this.setClient(clientInfo);
        resolve(true);
      };
      ws.onerror = () => {
        if (!opened) resolve(false);
      };
      ws.onclose = () => {
        this.dead = true;
        for (const p of this.pending.values()) p.reject(new Error('Lost connection to the agent-cursor hub. Retry the call.'));
        this.pending.clear();
        if (!opened) resolve(false);
      };
      ws.onmessage = (e) => {
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
      };
    });
  }
  setClient(info) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'hello', client: info, pid: process.pid }));
  }
  call(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

let backend = null;
let backendPromise = null;
let clientInfo = null;

function getBackend() {
  if (backend && !backend.dead) return Promise.resolve(backend);
  if (!backendPromise) {
    backendPromise = (async () => {
      for (let i = 0; i < 5; i++) {
        const hub = new Hub();
        if (await hub.start()) {
          log(`hub listening on ${HOST}:${PORT}`);
          if (clientInfo) hub.setClient(clientInfo);
          return (backend = hub);
        }
        const remote = new RemoteHub();
        if (await remote.connect()) return (backend = remote);
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`Port ${PORT} is busy and is not an agent-cursor hub.`);
    })().finally(() => {
      backendPromise = null;
    });
  }
  return backendPromise;
}

function setClientInfo(info) {
  clientInfo = { name: String((info && info.name) || 'unknown'), version: info && info.version ? String(info.version) : '' };
  if (backend && !backend.dead) backend.setClient(clientInfo);
}

async function callTool(name, args) {
  if (!TOOLS.some((t) => t.name === name)) throw new Error(`Unknown tool ${name}`);
  const b = await getBackend();
  return b.call(name, args || {});
}

// ---------- MCP over stdio ----------

function runMcp() {
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) handleLine(line);
    }
  });
  process.stdin.on('end', () => process.exit(0));

  // Start the hub early so the extension can connect before the first tool call.
  getBackend().catch((e) => log(e.message));

  async function handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params } = msg;
    if (id === undefined) return; // notification
    const reply = (result) => write({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      if (method === 'initialize') {
        setClientInfo(params && params.clientInfo);
        return reply({
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-cursor', version: '1.1.2' },
          instructions: INSTRUCTIONS
        });
      }
      if (method === 'ping') return reply({});
      if (method === 'tools/list') return reply({ tools: TOOLS });
      if (method === 'tools/call') {
        try {
          const r = await callTool(params.name, params.arguments);
          const content = [];
          if (r && r.image) content.push({ type: 'image', data: r.image, mimeType: r.mimeType || 'image/jpeg' });
          const text = r && typeof r.text === 'string' ? r.text : JSON.stringify(r);
          content.push({ type: 'text', text });
          return reply({ content });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
        }
      }
      return fail(-32601, `Method not found: ${method}`);
    } catch (e) {
      return fail(-32603, e.message);
    }
  }
}

// ---------- CLI ----------

async function runCli(argv) {
  const cmd = argv[0];
  if (cmd === 'tools') {
    for (const t of TOOLS) {
      const props = Object.keys(t.inputSchema.properties || {}).join(', ');
      console.log(`${t.name}(${props})\n    ${t.description}`);
    }
    return;
  }
  if (cmd === 'serve') {
    const hub = new Hub();
    if (!(await hub.start())) {
      console.error(`Port ${PORT} is already in use (a hub is probably running).`);
      process.exit(1);
    }
    log(`hub listening on ${HOST}:${PORT}, waiting for the extension`);
    return;
  }
  if (cmd === 'call') {
    setClientInfo({ name: 'cli' });
    const name = argv[1];
    let args = {};
    if (argv[2]) {
      try {
        args = JSON.parse(argv[2]);
      } catch (e) {
        console.error('Arguments must be JSON, e.g. \'{"ref":"e3"}\'');
        process.exit(2);
      }
    }
    try {
      const r = await callTool(name, args);
      if (r && r.image) {
        const file = path.join(os.tmpdir(), `agent-cursor-${Date.now()}.jpg`);
        fs.writeFileSync(file, Buffer.from(r.image, 'base64'));
        console.log(`${r.text}\nSaved to ${file}`);
      } else {
        console.log(r && typeof r.text === 'string' ? r.text : JSON.stringify(r, null, 2));
      }
      process.exit(0);
    } catch (e) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
  }
  console.error('Usage: server.js [serve | tools | call <tool> [json-args]]   (no args = MCP over stdio)');
  process.exit(2);
}

if (typeof WebSocket === 'undefined') {
  console.error('Node 22 or newer is required.');
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv.length === 0) runMcp();
else runCli(argv);
