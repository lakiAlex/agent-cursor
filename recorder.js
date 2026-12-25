// Offscreen page. Passes messages between the background worker and the encoder, which runs in its
// own worker because timers in hidden pages are throttled.
const port = chrome.runtime.connect({ name: 'recorder' });
const worker = new Worker('recorder-worker.js');
port.onMessage.addListener((msg) => worker.postMessage(msg));
worker.onmessage = (e) => port.postMessage(e.data);
worker.onerror = (e) => port.postMessage({ type: 'error', message: e.message || 'Encoder crashed.' });
