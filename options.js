const S = AgentCursorShapes;
const $ = (id) => document.getElementById(id);
const FIELDS = Object.keys(S.DEFAULTS);
let settings = { ...S.DEFAULTS };
let pos = { x: 160, y: 130 };
let shape = S.render(settings);
let savedTimer;

// Style picker built from the available shapes.
for (const [key, sh] of Object.entries(S.SHAPES)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.v = key;
  b.innerHTML = `<svg viewBox="0 0 ${sh.w} ${sh.h}">${sh.svg('currentColor', 'none')}</svg>${sh.name.replace('macOS arrow', 'macOS')}`;
  $('style').appendChild(b);
}

function setRangeFill(el) {
  const p = ((el.value - el.min) / (el.max - el.min)) * 100;
  el.style.setProperty('--p', `${p}%`);
}

function fill() {
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    if (el.classList.contains('segmented')) {
      for (const b of el.querySelectorAll('button')) b.classList.toggle('active', b.dataset.v === settings[k]);
    } else if (el.type === 'checkbox') el.checked = !!settings[k];
    else el.value = settings[k];
    if (el.type === 'range') setRangeFill(el);
    if (el.type === 'color') el.parentElement.querySelector('.hex').value = settings[k];
  }
  $('sizeVal').textContent = `${Number(settings.size).toFixed(1)}x`;
  $('speedVal').textContent = `${Number(settings.speed).toFixed(1)}x`;
}

function save(patch) {
  Object.assign(settings, patch);
  chrome.storage.sync.set(patch);
  renderPreview();
  $('saved').classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => $('saved').classList.remove('show'), 1000);
}

for (const k of FIELDS) {
  const el = $(k);
  if (!el) continue;
  if (el.classList.contains('segmented')) {
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      save({ [k]: b.dataset.v });
      fill();
    });
    continue;
  }
  el.addEventListener('input', () => {
    let v = el.type === 'checkbox' ? el.checked : el.type === 'range' || el.type === 'number' ? Number(el.value) : el.value;
    if (k === 'port' && (v < 1024 || v > 65535)) return;
    if (el.type === 'number' && !Number.isFinite(v)) return;
    save({ [k]: v });
    fill();
  });
}

// Hex text fields next to color swatches.
for (const wrap of document.querySelectorAll('.color')) {
  const k = wrap.dataset.for;
  const hex = wrap.querySelector('.hex');
  hex.addEventListener('input', () => {
    let v = hex.value.trim();
    if (!v.startsWith('#')) v = `#${v}`;
    if (/^#[0-9a-f]{6}$/i.test(v)) {
      save({ [k]: v.toLowerCase() });
      $(k).value = v.toLowerCase();
    }
  });
  hex.addEventListener('blur', fill);
}

function renderPreview() {
  shape = S.render(settings);
  const c = $('pcursor');
  $('pshape').innerHTML = shape.svg;
  const svg = c.querySelector('svg');
  if (svg) svg.style.transformOrigin = `${shape.hotX}px ${shape.hotY}px`;
  c.classList.toggle('shadow', !!settings.shadow);
  const l = $('plabel');
  l.textContent = settings.label || '';
  l.style.background = S.color(settings.labelColor, '#3b82f6');
  l.style.left = `${shape.width * 0.75}px`;
  l.style.top = `${shape.height * 0.8}px`;
  place(pos.x, pos.y);
}

function place(x, y) {
  $('pcursor').style.transform = `translate(${x - shape.hotX}px, ${y - shape.hotY}px)`;
}

let anim = 0;
function animateTo(x, y) {
  const sx = pos.x, sy = pos.y;
  const dx = x - sx, dy = y - sy, dist = Math.hypot(dx, dy);
  const dur = Math.min(1100, 220 + dist * 0.55) / Math.max(0.1, Number(settings.speed) || 1);
  const bend = Math.min(70, dist * 0.12) * (Math.random() < 0.5 ? -1 : 1);
  const cx = sx + dx / 2 + (dist ? (-dy / dist) * bend : 0);
  const cy = sy + dy / 2 + (dist ? (dx / dist) * bend : 0);
  const id = ++anim;
  return new Promise((resolve) => {
    const t0 = performance.now();
    const step = (now) => {
      if (id !== anim) return resolve();
      const t = Math.min(1, (now - t0) / dur);
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const u = 1 - e;
      pos = { x: u * u * sx + 2 * u * e * cx + e * e * x, y: u * u * sy + 2 * u * e * cy + e * e * y };
      place(pos.x, pos.y);
      if (t < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

function ripple(x, y) {
  const c = $('pcursor');
  c.classList.add('press');
  setTimeout(() => c.classList.remove('press'), 110);
  if (!settings.clickEffect) return;
  const d = 38 * shape.scale;
  const col = S.color(settings.clickColor, '#3b82f6');
  const r = document.createElement('div');
  r.className = 'ripple';
  Object.assign(r.style, {
    left: `${x}px`, top: `${y}px`, width: `${d}px`, height: `${d}px`,
    border: `${Math.max(2, shape.scale * 1.5)}px solid ${col}`, background: `${col}22`
  });
  $('preview').appendChild(r);
  setTimeout(() => r.remove(), 600);
}

$('preview').addEventListener('click', async (e) => {
  const b = $('preview').getBoundingClientRect();
  const x = e.clientX - b.left, y = e.clientY - b.top;
  await animateTo(x, y);
  ripple(x, y);
});

$('bg').addEventListener('click', () => $('preview').classList.toggle('alt'));
$('reset').addEventListener('click', () => {
  save({ ...S.DEFAULTS, enabled: settings.enabled, port: settings.port });
  fill();
});

async function refreshStatus() {
  const s = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null);
  if (!s) return;
  AgentCursorUI.applyStatus(s, $('status'), $('statusText'));
  AgentCursorUI.renderAgents($('agents'), s, false, refreshStatus);
  $('bridgeAddr').textContent = `127.0.0.1:${s.port}`;
  $('bridgeState').textContent = !s.enabled ? 'Off' : s.connected ? 'Bridge online' : 'Bridge offline';
}

chrome.storage.sync.get(S.DEFAULTS).then((s) => {
  settings = { ...S.DEFAULTS, ...s };
  fill();
  renderPreview();
  setTimeout(async () => {
    await animateTo(250, 180);
    ripple(250, 180);
  }, 400);
});
refreshStatus();
setInterval(refreshStatus, 2000);
