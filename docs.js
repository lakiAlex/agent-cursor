// Tabs (Settings / Setup guide) and the setup guide's live config examples.
(() => {
  const $ = (id) => document.getElementById(id);
  const DEFAULT_PATHS = {
    docServer: '/path/to/agent-cursor/bridge/server.js',
    docNode: 'node'
  };
  let paths = { ...DEFAULT_PATHS };
  let port = AgentCursorShapes.DEFAULTS.port;

  // ---------- page tabs ----------

  function showTab(name, anchor) {
    if (name !== 'docs') name = 'settings';
    for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
    for (const a of document.querySelectorAll('.tabs a')) a.classList.toggle('active', a.dataset.tab === name);
    $('crumb').textContent = name === 'docs' ? 'Setup guide' : 'Settings';
    document.title = `Agent Cursor ${name === 'docs' ? 'setup guide' : 'settings'}`;
    const target = anchor && document.getElementById(anchor);
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }

  function route() {
    const h = location.hash.slice(1);
    if (h.startsWith('d-')) showTab('docs', h);
    else showTab(h);
  }
  window.addEventListener('hashchange', route);
  route();

  // ---------- agent tool tabs ----------

  function showTool(tool) {
    for (const b of document.querySelectorAll('.tool-tabs button')) b.classList.toggle('active', b.dataset.tool === tool);
    for (const t of document.querySelectorAll('.tool')) t.hidden = t.dataset.tool !== tool;
  }
  document.querySelector('.tool-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) showTool(b.dataset.tool);
  });
  // The "Other tools" link in Requirements points at the tab button.
  document.querySelector('a[href="#d-cli"]')?.addEventListener('click', (e) => {
    e.preventDefault();
    showTool('other');
    $('d-connect').scrollIntoView();
  });

  // ---------- templated examples ----------

  const tpls = [...document.querySelectorAll('.tpl')];
  for (const el of tpls) el.dataset.tpl = el.textContent;

  function render() {
    for (const el of tpls) {
      el.textContent = el.dataset.tpl
        .replaceAll('{{SERVER}}', paths.docServer || DEFAULT_PATHS.docServer)
        .replaceAll('{{NODE}}', paths.docNode || 'node')
        .replaceAll('{{PORT}}', String(port));
    }
  }

  for (const id of Object.keys(DEFAULT_PATHS)) {
    $(id).addEventListener('input', () => {
      paths[id] = $(id).value.trim();
      chrome.storage.local.set({ [id]: paths[id] });
      render();
    });
  }

  Promise.all([chrome.storage.local.get(DEFAULT_PATHS), chrome.storage.sync.get({ port })]).then(([p, s]) => {
    paths = { ...DEFAULT_PATHS, ...p };
    port = s.port;
    for (const id of Object.keys(DEFAULT_PATHS)) $(id).value = paths[id];
    render();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'sync' && c.port) {
      port = c.port.newValue;
      render();
    }
  });

  // ---------- copy buttons ----------

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('.copy');
    if (!b) return;
    const pre = b.closest('.code').querySelector('pre');
    try {
      await navigator.clipboard.writeText(pre.textContent);
      b.textContent = 'Copied';
    } catch (err) {
      b.textContent = 'Failed';
    }
    setTimeout(() => (b.textContent = 'Copy'), 1200);
  });

  // ---------- table of contents highlight ----------

  const links = [...document.querySelectorAll('.toc a')];
  const obs = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        for (const a of links) a.classList.toggle('current', a.getAttribute('href') === `#${en.target.id}`);
      }
    },
    { rootMargin: '-130px 0px -60% 0px' }
  );
  for (const s of document.querySelectorAll('.doc section')) obs.observe(s);
})();
