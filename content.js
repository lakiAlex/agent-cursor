// Draws the agent cursor and performs page actions for the background worker.
(() => {
  const prev = window.__agentCursor;
  if (prev && prev.alive()) return;
  if (prev) prev.destroy();

  const Shapes = globalThis.AgentCursorShapes;
  let settings = { ...Shapes.DEFAULTS };
  let shape = Shapes.render(settings);
  let host = null;
  let cursorEl = null;
  let labelEl = null;
  let fxLayer = null;
  let allEl = null;
  let frameEl = null;
  let bannerEl = null;
  let indicatorTimer = null;
  let pos = null;
  let hideTimer = null;
  let bendSide = 1;
  let recording = false; // Set by the background worker while this tab is recorded.
  let samples = [];
  const refs = new Map();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- settings ----------

  chrome.storage.sync.get(Shapes.DEFAULTS).then((s) => {
    settings = { ...Shapes.DEFAULTS, ...s };
    applySettings();
  });

  function onStorage(changes, area) {
    if (area !== 'sync') return;
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
    applySettings();
  }
  chrome.storage.onChanged.addListener(onStorage);

  // ---------- overlay ----------

  const CSS = `
    .cursor { position: fixed; left: 0; top: 0; opacity: 0; transition: opacity .25s ease; will-change: transform; pointer-events: none; }
    .cursor.show { opacity: 1; }
    .cursor.instant { transition: none; }
    .cursor svg { display: block; overflow: visible; transition: transform .09s ease; }
    .cursor.shadow svg { filter: drop-shadow(0 1px 1.5px rgba(0,0,0,.35)) drop-shadow(0 3px 8px rgba(0,0,0,.18)); }
    .cursor.press svg { transform: scale(.82); }
    .label { position: absolute; white-space: nowrap; color: #fff; padding: 4px 9px; border-radius: 999px;
      font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
      box-shadow: 0 2px 6px rgba(0,0,0,.2); }
    .label:empty { display: none; }
    .ripple { position: fixed; border-radius: 50%; pointer-events: none; box-sizing: border-box;
      animation: ripple .5s ease-out forwards; }
    .frame { position: fixed; inset: 0; pointer-events: none; opacity: 0; transition: opacity .3s ease;
      box-shadow: inset 0 0 0 3px var(--ic), inset 0 0 28px color-mix(in srgb, var(--ic) 40%, transparent); }
    .banner { position: fixed; top: 12px; left: 50%; display: flex; align-items: center; gap: 8px;
      padding: 7px 14px 7px 12px; border-radius: 999px; background: rgba(17,17,17,.92); color: #fff; white-space: nowrap;
      font: 500 13px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
      box-shadow: 0 4px 16px rgba(0,0,0,.25); opacity: 0; transform: translate(-50%, -8px); transition: opacity .3s ease, transform .3s ease; }
    .banner .bdot { width: 8px; height: 8px; border-radius: 50%; background: var(--ic); flex: none; }
    .frame.show { opacity: 1; }
    .banner.show { opacity: 1; transform: translate(-50%, 0); }
    @keyframes ripple {
      from { transform: translate(-50%, -50%) scale(.15); opacity: .9; }
      to { transform: translate(-50%, -50%) scale(1); opacity: 0; }
    }
  `;

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('agent-cursor-overlay');
    host.setAttribute(
      'style',
      'all: initial; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;' +
        'margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important;' +
        'overflow: visible !important; pointer-events: none !important; z-index: 2147483647 !important;'
    );
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style><div class="all"><div class="frame"></div><div class="banner"><span class="bdot"></span><span class="btext"></span></div><div class="fx"></div><div class="cursor"><div class="shape"></div><div class="label"></div></div></div>`;
    allEl = root.querySelector('.all');
    frameEl = root.querySelector('.frame');
    bannerEl = root.querySelector('.banner');
    fxLayer = root.querySelector('.fx');
    cursorEl = root.querySelector('.cursor');
    labelEl = root.querySelector('.label');
    try {
      host.setAttribute('popover', 'manual');
    } catch (e) {}
    document.documentElement.appendChild(host);
    bringToTop();
    applySettings();
    if (pos) setPos(pos.x, pos.y);
  }

  // Keep the overlay above modal dialogs and popovers (top layer).
  function bringToTop() {
    if (!host || typeof host.showPopover !== 'function' || !host.hasAttribute('popover')) return;
    try {
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
    } catch (e) {
      host.removeAttribute('popover');
    }
  }

  function applySettings() {
    shape = Shapes.render(settings);
    if (!cursorEl) return;
    cursorEl.querySelector('.shape').innerHTML = shape.svg;
    const svg = cursorEl.querySelector('svg');
    if (svg) svg.style.transformOrigin = `${shape.hotX}px ${shape.hotY}px`;
    cursorEl.classList.toggle('shadow', !!settings.shadow);
    labelEl.textContent = settings.label || '';
    labelEl.style.background = Shapes.color(settings.labelColor, '#3b82f6');
    labelEl.style.left = `${shape.width * 0.75}px`;
    labelEl.style.top = `${shape.height * 0.8}px`;
    allEl.style.setProperty('--ic', Shapes.color(settings.indicatorColor, '#3b82f6'));
    if (!settings.indicator) hideIndicator();
    if (pos) setPos(pos.x, pos.y);
  }

  function setPos(x, y) {
    if (!cursorEl) return;
    cursorEl.style.transform = `translate(${x - shape.hotX}px, ${y - shape.hotY}px)`;
  }

  function show() {
    ensureHost();
    if (!cursorEl.classList.contains('show')) bringToTop();
    cursorEl.classList.remove('instant');
    cursorEl.classList.add('show');
    clearTimeout(hideTimer);
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    clearTimeout(indicatorTimer);
    const s = Number(settings.hideAfter) || 0;
    if (s > 0 && cursorEl) hideTimer = setTimeout(() => cursorEl.classList.remove('show'), s * 1000);
    // The outline and banner go away with the cursor, or after 10 seconds when the cursor stays.
    indicatorTimer = setTimeout(hideIndicator, (s > 0 ? s : 10) * 1000);
  }

  // Optional outline around the page and a banner naming the agent (Settings, Activity indicator).
  function showIndicator(agent) {
    if (!settings.indicator) return;
    ensureHost();
    clearTimeout(indicatorTimer);
    bannerEl.querySelector('.btext').textContent = `${agent ? Shapes.prettyName(agent) : 'An AI agent'} is using this tab`;
    frameEl.classList.add('show');
    bannerEl.classList.add('show');
  }

  function hideIndicator() {
    if (frameEl) frameEl.classList.remove('show');
    if (bannerEl) bannerEl.classList.remove('show');
  }

  function setHidden(hidden) {
    if (!allEl) return;
    cursorEl.classList.add('instant');
    allEl.style.visibility = hidden ? 'hidden' : '';
  }

  // Cursor path and clicks of a recording, as fractions of the page area. Sent before an action can
  // navigate away, since that ends this script.
  function track(x, y) {
    if (recording) samples.push([Date.now() / 1000, x / innerWidth, y / innerHeight]);
  }

  function sendTrack(click) {
    if (!recording || !(samples.length || click)) return;
    chrome.runtime.sendMessage({ type: 'pointer', samples, clicks: click ? [click] : [] }).catch(() => {});
    samples = [];
  }

  function animateTo(x, y, from) {
    show();
    if (!pos) {
      pos = from && Number.isFinite(from.x) ? clampPoint(from) : { x: innerWidth * 0.6, y: innerHeight * 0.6 };
      setPos(pos.x, pos.y);
    }
    const sx = pos.x, sy = pos.y;
    track(sx, sy);
    const dx = x - sx, dy = y - sy;
    const dist = Math.hypot(dx, dy);
    if (dist < 1 || document.hidden) {
      pos = { x, y };
      setPos(x, y);
      track(x, y);
      sendTrack();
      updateHover(x, y);
      return Promise.resolve();
    }
    const dur = Math.min(1100, 220 + dist * 0.55) / Math.max(0.1, Number(settings.speed) || 1);
    bendSide = -bendSide;
    const bend = Math.min(70, dist * 0.12) * bendSide;
    const cx = sx + dx / 2 + (-dy / dist) * bend;
    const cy = sy + dy / 2 + (dx / dist) * bend;
    return new Promise((resolve) => {
      const t0 = performance.now();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        pos = { x, y };
        setPos(x, y);
        track(x, y);
        sendTrack();
        updateHover(x, y);
        resolve();
      };
      const step = (now) => {
        if (finished) return;
        const t = Math.min(1, (now - t0) / dur);
        const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const u = 1 - e;
        const px = u * u * sx + 2 * u * e * cx + e * e * x;
        const py = u * u * sy + 2 * u * e * cy + e * e * y;
        pos = { x: px, y: py };
        setPos(px, py);
        track(px, py);
        if (t < 1) requestAnimationFrame(step);
        else finish();
      };
      requestAnimationFrame(step);
      setTimeout(finish, dur + 300);
    });
  }

  async function pressFx(x, y, button = 'left') {
    show();
    track(x, y);
    sendTrack({ time: Date.now() / 1000, x: x / innerWidth, y: y / innerHeight, button });
    cursorEl.classList.add('press');
    if (settings.clickEffect) {
      const d = 38 * shape.scale;
      const r = document.createElement('div');
      r.className = 'ripple';
      const c = Shapes.color(settings.clickColor, '#3b82f6');
      Object.assign(r.style, {
        left: `${x}px`,
        top: `${y}px`,
        width: `${d}px`,
        height: `${d}px`,
        border: `${Math.max(2, shape.scale * 1.5)}px solid ${c}`,
        background: `${c}22`
      });
      fxLayer.appendChild(r);
      setTimeout(() => r.remove(), 600);
    }
    await sleep(110);
    cursorEl.classList.remove('press');
  }

  const clampPoint = (p) => ({
    x: Math.max(0, Math.min(innerWidth - 1, p.x)),
    y: Math.max(0, Math.min(innerHeight - 1, p.y))
  });

  // ---------- DOM helpers ----------

  const INTERACTIVE =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox],' +
    '[role=radio], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=switch],' +
    '[role=combobox], [role=textbox], [role=searchbox], [role=slider], [role=treeitem], [contenteditable=""],' +
    '[contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])';

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function* walkElements(root) {
    for (const child of root.children) {
      if (child === host) continue;
      const tag = child.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
      let cs;
      try {
        cs = getComputedStyle(child);
      } catch (e) {
        continue;
      }
      if (cs.display === 'none') continue;
      yield [child, cs];
      if (tag === 'svg') continue;
      if (child.shadowRoot) yield* walkElements(child.shadowRoot);
      yield* walkElements(child);
    }
  }

  const clean = (s, n = 80) => {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  function accName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map((l) => l.innerText).join(' ');
      if (t.trim()) return clean(t);
    }
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const type = (el.type || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(type)) return clean(el.value);
      return clean(el.placeholder || el.title || el.name || '');
    }
    if (tag === 'TEXTAREA' || tag === 'SELECT') return clean(el.placeholder || el.title || el.name || '');
    let text = clean(el.innerText || el.textContent || '');
    if (!text) {
      text = clean(
        el.title ||
          el.getAttribute('alt') ||
          el.querySelector('img[alt]')?.getAttribute('alt') ||
          el.querySelector('svg title')?.textContent ||
          el.querySelector('[aria-label]')?.getAttribute('aria-label') ||
          ''
      );
    }
    return text;
  }

  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (['checkbox', 'radio', 'range', 'file', 'color', 'date', 'time', 'number'].includes(t)) return t;
      if (['submit', 'button', 'reset', 'image'].includes(t)) return 'button';
      return 'textbox' + (t !== 'text' ? `[${t}]` : '');
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  }

  function describe(el, rect) {
    let line = `${roleOf(el)} "${accName(el)}"`;
    const tag = el.tagName;
    if ((tag === 'INPUT' || tag === 'TEXTAREA') && !['checkbox', 'radio', 'submit', 'button'].includes(el.type)) {
      if (el.value) line += ` value="${clean(el.type === 'password' ? '••••' : el.value, 60)}"`;
      if (el.placeholder && accName(el) !== clean(el.placeholder)) line += ` placeholder="${clean(el.placeholder, 40)}"`;
    }
    if (tag === 'SELECT') {
      const opt = el.options[el.selectedIndex];
      line += ` selected="${clean(opt ? opt.text : '', 40)}" options=[${[...el.options]
        .slice(0, 15)
        .map((o) => clean(o.text, 25))
        .join(' | ')}${el.options.length > 15 ? ' | …' : ''}]`;
    }
    if (el.checked || el.getAttribute('aria-checked') === 'true') line += ' checked';
    if (el.getAttribute('aria-expanded')) line += ` expanded=${el.getAttribute('aria-expanded')}`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' disabled';
    if (tag === 'A' && el.getAttribute('href')) {
      const href = el.getAttribute('href');
      if (!href.startsWith('javascript:')) line += ` -> ${clean(href, 70)}`;
    }
    if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) line += ' (offscreen)';
    return line;
  }

  function interactiveList() {
    const out = [];
    for (const [el, cs] of walkElements(document.body || document.documentElement)) {
      if (!el.matches(INTERACTIVE) && cs.cursor !== 'pointer') continue;
      if (cs.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      // Skip pointer-cursor children of an already listed element.
      if (!el.matches(INTERACTIVE) && out.length && out[out.length - 1].el.contains(el)) continue;
      out.push({ el, rect });
    }
    return out;
  }

  function snapshot({ maxChars = 20000 } = {}) {
    refs.clear();
    let n = 0;
    const lines = [];
    const se = document.scrollingElement || document.documentElement;
    lines.push(`Title: ${document.title}`);
    lines.push(`URL: ${location.href}`);
    lines.push(
      `Viewport: ${innerWidth}x${innerHeight}, scrollY ${Math.round(scrollY)} of ${Math.max(0, se.scrollHeight - innerHeight)}`
    );
    lines.push('');
    for (const [el, cs] of walkElements(document.body || document.documentElement)) {
      const tag = el.tagName;
      if (/^H[1-4]$/.test(tag)) {
        const t = clean(el.innerText, 100);
        if (t) lines.push(`${'#'.repeat(Number(tag[1]))} ${t}`);
        continue;
      }
      const isInteractive = el.matches(INTERACTIVE);
      if (!isInteractive && cs.cursor !== 'pointer') continue;
      if (cs.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (!isInteractive && el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') continue;
      const ref = `e${++n}`;
      refs.set(ref, el);
      lines.push(`[${ref}] ${describe(el, rect)}`);
    }
    let text = lines.join('\n');
    if (text.length > maxChars) text = text.slice(0, maxChars) + `\n… (truncated, ${text.length - maxChars} more chars)`;
    return { text };
  }

  function findByText(q) {
    const needle = clean(q, 500).toLowerCase();
    const items = interactiveList().map((i) => ({ ...i, name: accName(i.el).toLowerCase() }));
    // Among equally good matches, prefer one on screen, then the closest to the viewport.
    const distance = (r) => {
      if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) return 0;
      return 1 + Math.min(Math.abs(r.top), Math.abs(r.bottom - innerHeight));
    };
    const tests = [(n) => n === needle, (n) => n.startsWith(needle), (n) => n.includes(needle)];
    for (const test of tests) {
      const hits = items.filter((i) => test(i.name));
      if (hits.length) return hits.sort((a, b) => distance(a.rect) - distance(b.rect))[0].el;
    }
    return null;
  }

  function deepQuery(selector, root = document) {
    const found = root.querySelector(selector);
    if (found) return found;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        const f = deepQuery(selector, el.shadowRoot);
        if (f) return f;
      }
    }
    return null;
  }

  async function settle(getValue, max = 1200) {
    let last = getValue();
    let stable = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < max) {
      await sleep(60);
      const v = getValue();
      if (v === last) {
        if (++stable >= 2) return;
      } else {
        stable = 0;
        last = v;
      }
    }
  }

  async function ensureInView(el) {
    const r = el.getBoundingClientRect();
    const inView = r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
    if (inView) return;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    await settle(() => {
      const b = el.getBoundingClientRect();
      return `${Math.round(b.top)},${Math.round(b.left)}`;
    });
  }

  function resolveElement(p) {
    if (p.ref) {
      const el = refs.get(p.ref);
      if (!el || !el.isConnected) throw new Error(`Ref ${p.ref} not found. Take a new snapshot.`);
      return el;
    }
    if (p.selector) {
      const el = deepQuery(p.selector);
      if (!el) throw new Error(`No element matches selector ${p.selector}`);
      return el;
    }
    if (p.text) {
      const el = findByText(p.text);
      if (!el) throw new Error(`No interactive element with text "${p.text}"`);
      return el;
    }
    return null;
  }

  async function locate(p) {
    const el = resolveElement(p);
    if (el) {
      await ensureInView(el);
      const r = el.getBoundingClientRect();
      const x = Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2));
      return { el, x, y };
    }
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
      return { el: deepElementFromPoint(p.x, p.y), x: p.x, y: p.y };
    }
    throw new Error('Pass ref, selector, text or x/y.');
  }

  function clickTarget(el, x, y) {
    const atPoint = deepElementFromPoint(x, y);
    if (!el) return { target: atPoint, note: '' };
    if (atPoint && (atPoint === el || el.contains(atPoint))) return { target: atPoint, note: '' };
    const covered = atPoint ? ` (note: point is covered by <${atPoint.tagName.toLowerCase()}>, dispatched to the element directly)` : '';
    return { target: el, note: covered };
  }

  function focusFor(target) {
    const f = target.closest?.('a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]');
    const active = deepActiveElement();
    if (f) {
      if (f !== active) f.focus({ preventScroll: true });
    } else if (active && active !== document.body && !active.contains(target)) {
      active.blur();
    }
  }

  function syntheticClick(target, x, y, button = 'left', count = 1) {
    const btn = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const buttons = btn === 0 ? 1 : btn === 2 ? 2 : 4;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      screenX: x + screenX,
      screenY: y + screenY,
      view: window,
      button: btn
    };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    target.dispatchEvent(new PointerEvent('pointerover', ptr));
    target.dispatchEvent(new MouseEvent('mouseover', base));
    target.dispatchEvent(new PointerEvent('pointermove', ptr));
    target.dispatchEvent(new MouseEvent('mousemove', base));
    for (let i = 1; i <= count; i++) {
      target.dispatchEvent(new PointerEvent('pointerdown', { ...ptr, buttons }));
      const md = target.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons, detail: i }));
      if (md && i === 1 && btn === 0) focusFor(target);
      target.dispatchEvent(new PointerEvent('pointerup', { ...ptr, buttons: 0 }));
      target.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0, detail: i }));
      if (btn === 0) target.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0, detail: i }));
      else if (btn === 2) target.dispatchEvent(new MouseEvent('contextmenu', { ...base, buttons: 0, detail: i }));
      else target.dispatchEvent(new MouseEvent('auxclick', { ...base, buttons: 0, detail: i }));
    }
    if (count === 2 && btn === 0) target.dispatchEvent(new MouseEvent('dblclick', { ...base, buttons: 0, detail: 2 }));
  }

  // Track what the cursor is over, so leaving an element fires the same events a real mouse does
  // (menus and tooltips close). In trusted mode Chrome does this from the real input.
  let hoverEl = null;
  function updateHover(x, y) {
    if (settings.inputMode === 'trusted') return;
    const el = deepElementFromPoint(x, y);
    if (!el || el === hoverEl) return;
    const old = hoverEl;
    hoverEl = el;
    const base = { cancelable: true, composed: true, clientX: x, clientY: y, view: window };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    if (old && old.isConnected) {
      old.dispatchEvent(new PointerEvent('pointerout', { ...ptr, bubbles: true, relatedTarget: el }));
      old.dispatchEvent(new MouseEvent('mouseout', { ...base, bubbles: true, relatedTarget: el }));
      for (let n = old; n && n !== document && !n.contains(el); n = n.parentElement || n.getRootNode()?.host) {
        n.dispatchEvent(new PointerEvent('pointerleave', { ...ptr, bubbles: false, relatedTarget: el }));
        n.dispatchEvent(new MouseEvent('mouseleave', { ...base, bubbles: false, relatedTarget: el }));
      }
    }
    el.dispatchEvent(new PointerEvent('pointerover', { ...ptr, bubbles: true, relatedTarget: old }));
    el.dispatchEvent(new MouseEvent('mouseover', { ...base, bubbles: true, relatedTarget: old }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...ptr, bubbles: true }));
    el.dispatchEvent(new MouseEvent('mousemove', { ...base, bubbles: true }));
  }

  function syntheticHover(target, x, y) {
    const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    target.dispatchEvent(new PointerEvent('pointerover', ptr));
    target.dispatchEvent(new PointerEvent('pointerenter', { ...ptr, bubbles: false }));
    target.dispatchEvent(new MouseEvent('mouseover', base));
    target.dispatchEvent(new MouseEvent('mouseenter', { ...base, bubbles: false }));
    target.dispatchEvent(new PointerEvent('pointermove', ptr));
    target.dispatchEvent(new MouseEvent('mousemove', base));
  }

  // ---------- typing ----------

  const isValueField = (el) =>
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'file'].includes(el.type));

  function setNativeValue(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  }

  function insertFallback(el, ch) {
    if (isValueField(el)) {
      let start = el.value.length, end = el.value.length;
      try {
        if (el.selectionStart != null) {
          start = el.selectionStart;
          end = el.selectionEnd;
        }
      } catch (e) {}
      setNativeValue(el, el.value.slice(0, start) + ch + el.value.slice(end));
      try {
        el.setSelectionRange(start + ch.length, start + ch.length);
      } catch (e) {}
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
    } else if (el.isContentEditable) {
      const sel = getSelection();
      if (sel.rangeCount) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        range.insertNode(document.createTextNode(ch));
        range.collapse(false);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
    }
  }

  function keyInfo(key) {
    const named = {
      Enter: [13, 'Enter'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Esc: [27, 'Escape'], Backspace: [8, 'Backspace'],
      Delete: [46, 'Delete'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'],
      ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
      Space: [32, 'Space']
    };
    if (named[key]) return { key: key === 'Space' ? ' ' : key === 'Esc' ? 'Escape' : key, code: named[key][1], keyCode: named[key][0] };
    const up = key.toUpperCase();
    const code = /^[A-Z]$/.test(up) ? `Key${up}` : /^[0-9]$/.test(key) ? `Digit${key}` : '';
    return { key, code, keyCode: up.charCodeAt(0) };
  }

  function keyEvent(type, target, info, mods = {}) {
    return target.dispatchEvent(
      new KeyboardEvent(type, {
        key: info.key,
        code: info.code,
        keyCode: info.keyCode,
        which: info.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        ctrlKey: !!mods.ctrl,
        shiftKey: !!mods.shift,
        altKey: !!mods.alt,
        metaKey: !!mods.meta
      })
    );
  }

  async function typeText(p) {
    let el = deepActiveElement();
    if (!el || el === document.body || el === document.documentElement) {
      throw new Error('No focused field. Pass ref/selector/text of an input or click it first.');
    }
    if (p.clear) {
      if (isValueField(el)) {
        try {
          el.select();
        } catch (e) {}
      } else document.execCommand('selectAll');
      if (!document.execCommand('delete') && isValueField(el)) {
        setNativeValue(el, '');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
      }
    }
    const text = String(p.text ?? '');
    const delay = Number(settings.typingDelay) || 0;
    const perChar = delay > 0 && text.length <= 300;
    const pieces = perChar ? [...text] : [text];
    for (const piece of pieces) {
      const info = keyInfo(piece.length === 1 ? piece : 'Unidentified');
      const go = keyEvent('keydown', el, info);
      if (go) {
        let ok = false;
        try {
          ok = document.execCommand('insertText', false, piece);
        } catch (e) {}
        if (!ok) insertFallback(el, piece);
      }
      keyEvent('keyup', el, info);
      if (perChar) await sleep(delay);
    }
    if (isValueField(el)) el.dispatchEvent(new Event('change', { bubbles: true }));
    return { text: `Typed ${text.length} chars into ${roleOf(el)} "${accName(el)}"` };
  }

  function focusables() {
    return [...walkElements(document.body)]
      .map(([el]) => el)
      .filter(
        (el) =>
          el.matches('a[href], button, input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable=true]') &&
          !el.disabled
      );
  }

  function scrollPage(dy) {
    window.scrollBy({ top: dy, behavior: 'smooth' });
  }

  async function pressKey(p) {
    const parts = String(p.key || '').split('+');
    const keyName = parts.pop();
    const mods = {};
    for (const m of parts.map((x) => x.toLowerCase())) {
      if (m === 'ctrl' || m === 'control') mods.ctrl = true;
      else if (m === 'shift') mods.shift = true;
      else if (m === 'alt' || m === 'option') mods.alt = true;
      else if (m === 'meta' || m === 'cmd' || m === 'command') mods.meta = true;
    }
    const info = keyInfo(keyName);
    const target = deepActiveElement() || document.body;
    const go = keyEvent('keydown', target, info, mods);
    const editable = isValueField(target) || target.isContentEditable;
    if (go) {
      const k = info.key;
      if ((mods.ctrl || mods.meta) && k.toLowerCase() === 'a') {
        if (isValueField(target)) target.select();
        else document.execCommand('selectAll');
      } else if (k === 'Enter') {
        if (target instanceof HTMLTextAreaElement || target.isContentEditable) document.execCommand('insertText', false, '\n');
        else if (target.form) target.form.requestSubmit();
        else if (target.matches?.('a, button, summary, [role=button], [role=link]')) target.click();
      } else if (k === 'Tab') {
        const list = focusables();
        const i = list.indexOf(target);
        const next = list[(i + (mods.shift ? -1 : 1) + list.length) % list.length];
        if (next) next.focus();
      } else if (k === 'Backspace' && editable) document.execCommand('delete');
      else if (k === 'Delete' && editable) document.execCommand('forwardDelete');
      else if (k === ' ' && target.matches?.('button, [role=button], [role=checkbox], input[type=checkbox], input[type=radio]')) target.click();
      else if (!editable && (k === 'PageDown' || k === ' ')) scrollPage(innerHeight * 0.85);
      else if (!editable && k === 'PageUp') scrollPage(-innerHeight * 0.85);
      else if (!editable && k === 'ArrowDown') scrollPage(60);
      else if (!editable && k === 'ArrowUp') scrollPage(-60);
      else if (!editable && k === 'End') scrollPage(1e7);
      else if (!editable && k === 'Home') scrollPage(-1e7);
      else if (k.length === 1 && !mods.ctrl && !mods.meta && editable) document.execCommand('insertText', false, k);
    }
    if (info.key.length === 1 && !mods.ctrl && !mods.meta) {
      target.dispatchEvent(new KeyboardEvent('keypress', { key: info.key, keyCode: info.keyCode, bubbles: true, composed: true }));
    }
    keyEvent('keyup', target, info, mods);
    return { text: `Pressed ${p.key}` };
  }

  // ---------- scrolling ----------

  function scrollableAncestor(el, dx, dy) {
    while (el && el !== document.body && el !== document.documentElement) {
      const cs = getComputedStyle(el);
      const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if ((dy && canY) || (dx && canX)) return el;
      el = el.parentElement || el.getRootNode()?.host;
    }
    return null;
  }

  async function doScroll(p) {
    const from = p.from;
    const el = resolveElement(p);
    if (el && !(p.dx || p.dy)) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      await settle(() => Math.round(el.getBoundingClientRect().top));
      const r = el.getBoundingClientRect();
      await animateTo(r.left + r.width / 2, r.top + r.height / 2, from);
      return { text: `Scrolled ${roleOf(el)} "${accName(el)}" into view` };
    }
    let px, py;
    if (el) {
      const r = el.getBoundingClientRect();
      px = r.left + r.width / 2;
      py = r.top + r.height / 2;
    } else if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
      px = p.x;
      py = p.y;
    } else {
      px = innerWidth / 2;
      py = innerHeight / 2;
    }
    await animateTo(px, py, from);
    const dx = Number(p.dx) || 0;
    const dy = Number(p.dy) || 0;
    if (p.moveOnly) return { x: px, y: py };
    const scroller = scrollableAncestor(deepElementFromPoint(px, py), dx, dy);
    const target = scroller || window;
    target.scrollBy({ left: dx, top: dy, behavior: 'smooth' });
    const read = () => (scroller ? `${scroller.scrollLeft},${scroller.scrollTop}` : `${scrollX},${scrollY}`);
    await settle(read);
    const se = document.scrollingElement || document.documentElement;
    return {
      text: scroller
        ? `Scrolled inner container to ${read()}`
        : `Scrolled page to y=${Math.round(scrollY)} of ${Math.max(0, se.scrollHeight - innerHeight)}`
    };
  }

  // ---------- commands ----------

  async function selectOption(p) {
    const el = resolveElement(p);
    if (!(el instanceof HTMLSelectElement)) throw new Error('Element is not a <select>. Click it and pick the option instead.');
    await ensureInView(el);
    const r = el.getBoundingClientRect();
    await animateTo(r.left + r.width / 2, r.top + r.height / 2, p.from);
    await pressFx(r.left + r.width / 2, r.top + r.height / 2);
    const want = String(p.value).toLowerCase();
    const opt =
      [...el.options].find((o) => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want) ||
      [...el.options].find((o) => o.text.toLowerCase().includes(want));
    if (!opt) throw new Error(`No option "${p.value}". Options: ${[...el.options].map((o) => o.text.trim()).join(' | ')}`);
    el.focus();
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { text: `Selected "${opt.text.trim()}"` };
  }

  async function waitFor(p) {
    const timeout = Math.min(60000, Number(p.timeout) || 10000);
    const t0 = Date.now();
    const check = () => {
      let found;
      if (p.selector) found = !!deepQuery(p.selector);
      else if (p.text) found = (document.body?.innerText || '').toLowerCase().includes(String(p.text).toLowerCase());
      else return true;
      return p.gone ? !found : found;
    };
    while (Date.now() - t0 < timeout) {
      if (check()) return { text: `Condition met after ${Date.now() - t0}ms` };
      await sleep(200);
    }
    throw new Error(`Timed out after ${timeout}ms`);
  }

  function getText(p) {
    const maxChars = Number(p.maxChars) || 30000;
    const root = p.selector ? deepQuery(p.selector) : document.body;
    if (!root) throw new Error(`No element matches ${p.selector}`);
    let t = (root.innerText || root.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    if (t.length > maxChars) t = t.slice(0, maxChars) + `\n… (truncated, ${t.length - maxChars} more chars)`;
    return { text: `Title: ${document.title}\nURL: ${location.href}\n\n${t}` };
  }

  async function demo(p) {
    const pts = [
      [innerWidth * 0.3, innerHeight * 0.35],
      [innerWidth * 0.7, innerHeight * 0.3],
      [innerWidth * 0.55, innerHeight * 0.65]
    ];
    for (const [x, y] of pts) {
      await animateTo(x, y, p.from);
      await pressFx(x, y);
      await sleep(200);
    }
    return { text: 'ok' };
  }

  const handlers = {
    ping: () => ({ ok: true }),
    viewport: () => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }),
    snapshot: (p) => snapshot(p),
    getText: (p) => getText(p),
    waitFor: (p) => waitFor(p),
    selectOption: (p) => selectOption(p),
    scroll: (p) => doScroll(p),
    demo: (p) => demo(p),
    cursorHidden: (p) => {
      setHidden(!!p.hidden);
      return { width: innerWidth, height: innerHeight };
    },
    move: async (p) => {
      await animateTo(p.x, p.y, p.from);
      return { text: `Cursor at ${Math.round(p.x)},${Math.round(p.y)}` };
    },
    // Locate a target and move the cursor there (used by trusted mode before real input).
    point: async (p) => {
      const { el, x, y } = await locate(p);
      await animateTo(x, y, p.from);
      return { x, y, label: el ? `${roleOf(el)} "${accName(el)}"` : `${Math.round(x)},${Math.round(y)}` };
    },
    pressFx: async (p) => {
      await pressFx(p.x, p.y, p.button);
      return { ok: true };
    },
    click: async (p) => {
      const { el, x, y } = await locate(p);
      await animateTo(x, y, p.from);
      const { target, note } = clickTarget(el, x, y);
      if (!target) throw new Error('Nothing at that point.');
      const what = el ? `${roleOf(el)} "${accName(el)}"` : `<${target.tagName.toLowerCase()}> at ${Math.round(x)},${Math.round(y)}`;
      const fx = pressFx(x, y, p.button);
      syntheticClick(target, x, y, p.button, Number(p.clickCount) || 1);
      await fx;
      return { text: `Clicked ${what}${note}` };
    },
    hover: async (p) => {
      const { el, x, y } = await locate(p);
      await animateTo(x, y, p.from);
      const target = clickTarget(el, x, y).target;
      if (target) syntheticHover(target, x, y);
      return { text: `Hovering ${el ? accName(el) : `${Math.round(x)},${Math.round(y)}`}`, x, y };
    },
    focus: async (p) => {
      // Click the field (moves cursor + focuses) before typing.
      const { el, x, y } = await locate(p);
      await animateTo(x, y, p.from);
      const { target } = clickTarget(el, x, y);
      const fx = pressFx(x, y);
      if (!p.trusted) {
        syntheticClick(target, x, y);
        const f = el && (el.matches(INTERACTIVE) ? el : el.querySelector('input, textarea, [contenteditable]'));
        if (f && deepActiveElement() !== f) f.focus({ preventScroll: true });
      }
      await fx;
      return { x, y };
    },
    type: (p) => typeText(p),
    key: (p) => pressKey(p)
  };

  // On extension pages (settings) this script is loaded directly and messages come via runtime.sendMessage.
  let myTabId = null;
  if (chrome.tabs && chrome.tabs.getCurrent) chrome.tabs.getCurrent((t) => (myTabId = t ? t.id : null));

  function listener(msg, _sender, sendResponse) {
    if (!msg || msg.__agentCursor !== true) return false;
    if (msg.targetTab != null && msg.targetTab !== myTabId) return false;
    recording = !!(msg.params && msg.params.recording);
    const h = handlers[msg.cmd];
    if (!h) {
      sendResponse({ error: `Unknown command ${msg.cmd}` });
      return false;
    }
    if (!['cursorHidden', 'ping', 'viewport'].includes(msg.cmd)) showIndicator(msg.params && msg.params.agent);
    Promise.resolve()
      .then(() => h(msg.params || {}))
      .then(
        (result) => {
          if (!['cursorHidden', 'ping', 'viewport'].includes(msg.cmd)) scheduleHide();
          sendResponse({ result: { ...result, pos } });
        },
        (err) => sendResponse({ error: String(err && err.message ? err.message : err), pos })
      );
    return true;
  }
  chrome.runtime.onMessage.addListener(listener);

  window.__agentCursor = {
    alive: () => {
      try {
        return !!chrome.runtime?.id;
      } catch (e) {
        return false;
      }
    },
    destroy: () => {
      try {
        chrome.runtime.onMessage.removeListener(listener);
        chrome.storage.onChanged.removeListener(onStorage);
      } catch (e) {}
      if (host) host.remove();
    }
  };
})();
