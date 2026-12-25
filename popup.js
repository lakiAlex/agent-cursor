const $ = (id) => document.getElementById(id);

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: 'status' });
  AgentCursorUI.applyStatus(s, $('status'), $('statusText'));
  AgentCursorUI.renderAgents($('agents'), s, true, refresh);
}

chrome.storage.sync.get(AgentCursorShapes.DEFAULTS).then((s) => {
  $('enabled').checked = s.enabled;
});
$('enabled').addEventListener('change', (e) => chrome.storage.sync.set({ enabled: e.target.checked }).then(() => setTimeout(refresh, 300)));
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('howto').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#docs') });
  window.close();
});
$('demo').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'demo' });
  if (r && r.error) {
    $('hint').dataset.error = '1';
    $('hint').textContent = r.error;
  } else window.close();
});

refresh();
setInterval(refresh, 1500);
