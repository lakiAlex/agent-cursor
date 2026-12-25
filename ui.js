// Shared helpers for the popup and options page: connection status and agent list.
(function (g) {
  const prettyName = (raw) => AgentCursorShapes.prettyName(raw);

  function initials(label) {
    const words = label.split(/\s+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : label.slice(0, 2)).toUpperCase();
  }

  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    return `${Math.round(m / 60)}h ago`;
  }

  function duration(ms) {
    const m = Math.floor(ms / 60000);
    if (m < 1) return 'under a minute';
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h ${m % 60} min`;
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function stateOf(s) {
    return !s.enabled ? 'disabled' : s.connected ? 'connected' : 'waiting';
  }

  function statusText(s) {
    const state = stateOf(s);
    if (state === 'disabled') return 'Disabled';
    if (state === 'waiting') return 'Waiting for agent';
    const n = (s.agents || []).length;
    return n === 0 ? 'Bridge connected' : n === 1 ? '1 agent connected' : `${n} agents connected`;
  }

  // One listener per list: rows are re-rendered every refresh, so handlers live on the container.
  function bindControls(el, onChange) {
    if (el.dataset.bound) return;
    el.dataset.bound = '1';
    el.addEventListener('click', (e) => {
      const t = e.target.closest('[data-remove]');
      if (!t) return;
      t.closest('.agent').remove();
      chrome.runtime.sendMessage({ type: 'agent_remove', id: t.dataset.remove }).then(onChange);
    });
  }

  function renderAgents(el, s, compact = false, onChange = () => {}) {
    bindControls(el, onChange);
    const list = s.connected ? s.agents || [] : [];
    const now = s.now || Date.now();
    if (!list.length) {
      el.innerHTML = `<div class="agents-empty">${
        !s.enabled
          ? 'Agent Cursor is turned off.'
          : 'No agent connected. Start an AI tool that has the agent-cursor MCP server.'
      }</div>`;
      return;
    }
    el.innerHTML = list
      .map((a) => {
        const label = prettyName(a.name);
        const active = a.lastActive && now - a.lastActive < 4000;
        const last = a.lastTool ? `${esc(a.lastTool.replace(/_/g, ' '))} · ${ago(now - a.lastActive)}` : 'No actions yet';
        const remove = a.id
          ? `<button class="agent-remove" data-remove="${esc(a.id)}" title="Disconnect this agent" aria-label="Disconnect ${esc(label)}">&times;</button>`
          : '';
        return `<div class="agent">
          <div class="agent-mark">${esc(initials(label))}</div>
          <div class="agent-main">
            <div class="agent-name">${esc(label)}${a.version ? `<span class="agent-ver">${esc(a.version)}</span>` : ''}</div>
            <div class="agent-meta${compact && active ? ' active' : ''}">${compact ? last : a.since ? `Connected ${duration(now - a.since)}` : ''}</div>
          </div>
          ${compact ? '' : `<div class="agent-last${active ? ' active' : ''}">${last}</div>`}
          ${remove}
        </div>`;
      })
      .join('');
  }

  function applyStatus(s, statusEl, textEl) {
    statusEl.dataset.state = stateOf(s);
    textEl.textContent = statusText(s);
  }

  g.AgentCursorUI = { prettyName, renderAgents, applyStatus, stateOf };
})(globalThis);
