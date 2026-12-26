// Turns screencast frames into a constant frame rate H.264 stream and sends it to the bridge,
// which writes the MP4 file.
const MAX_DECODING = 12;
const MAX_ENCODING = 30;
const COMPARE_EVERY = 0.1; // seconds
const COMPARE_WIDTH = 480;

let ws = null;
let encoder = null;
let width = 0;
let height = 0;
let fps = 60;
let t0 = null; // time of frame 0, in seconds
let last = -1; // index of the last encoded frame
let held = null; // bitmap shown until the next frame arrives
let canvas = null;
let decoding = 0;
let chain = Promise.resolve();
let fillTimer = null;
let failed = false;
let path = null;
let small = null; // canvas with a reduced copy of the picture, for finding changes
let lastPixels = null;
let lastCompared = -Infinity;
let icc = null; // JPEG segment with the Display P3 profile, for frames from a P3 screen

const now = () => Date.now() / 1000;

function fail(message) {
  if (failed) return;
  failed = true;
  clearInterval(fillTimer);
  postMessage({ type: 'error', message, path });
  if (ws) ws.close();
}

onmessage = (e) => {
  const m = e.data;
  if (m.type === 'start') start(m).catch((err) => fail(err.message));
  else if (m.type === 'frame') frame(m.data, m.time);
  else if (m.type === 'pointer' || m.type === 'action') {
    if (!failed) ws.send(JSON.stringify(m));
  } else if (m.type === 'stop') chain = chain.then(stop).catch((err) => fail(err.message));
};

// Screencast frames have the colors of the screen but carry no color profile, so on a P3 screen they
// would look washed out. The browser writes the profile into JPEGs made from a P3 canvas.
async function p3Profile() {
  const canvas = new OffscreenCanvas(1, 1);
  canvas.getContext('2d', { colorSpace: 'display-p3' });
  const blob = await canvas.convertToBlob({ type: 'image/jpeg' });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  for (let i = 2; i + 4 < bytes.length && bytes[i] === 0xff && bytes[i + 1] !== 0xda; ) {
    const size = 2 + view.getUint16(i + 2);
    if (bytes[i + 1] === 0xe2) return bytes.slice(i, i + size);
    i += size;
  }
  return null;
}

async function start(m) {
  ({ width, height, fps } = m);
  const config = {
    codec: 'avc1.640034',
    width,
    height,
    framerate: fps,
    bitrate: Math.round(width * height * fps * 0.1),
    latencyMode: 'quality',
    avc: { format: 'avc' }
  };
  const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
  if (!support || !support.supported) throw new Error(`This browser cannot encode H.264 video at ${width}x${height}.`);
  encoder = new VideoEncoder({ output: onChunk, error: (err) => fail(`Encoder: ${err.message}`) });
  encoder.configure(config);
  if (m.p3) icc = await p3Profile();

  ws = new WebSocket(`ws://127.0.0.1:${m.port}/recording`);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'start', name: m.name, width, height, fps, scale: m.scale }));
  ws.onclose = () => fail('Lost connection to the bridge.');
  ws.onmessage = (e) => {
    const r = JSON.parse(e.data);
    if (r.type === 'error') return fail(r.message);
    if (r.type === 'ready') {
      path = r.path;
      fillTimer = setInterval(() => {
        if (!decoding) fillTo(Math.floor((now() - 0.3 - t0) * fps));
      }, 100);
    }
    if (r.type === 'saved') {
      failed = true; // The close that follows is expected.
      ws.close();
    }
    postMessage(r);
  };
}

function onChunk(chunk, meta) {
  const dc = meta && meta.decoderConfig;
  if (dc && dc.description) {
    const d = dc.description;
    const bytes = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
    ws.send(JSON.stringify({ type: 'config', avcC: btoa(String.fromCharCode(...bytes)) }));
  }
  // Header: frame index (4 bytes), keyframe flag (1 byte).
  const buf = new Uint8Array(5 + chunk.byteLength);
  new DataView(buf.buffer).setUint32(0, Math.round((chunk.timestamp * fps) / 1e6));
  buf[4] = chunk.type === 'key' ? 1 : 0;
  chunk.copyTo(buf.subarray(5));
  ws.send(buf);
}

function frame(data, time) {
  if (failed || decoding >= MAX_DECODING) return;
  decoding++;
  const decoded = fetch(`data:image/jpeg;base64,${data}`)
    .then((r) => r.arrayBuffer())
    .then((b) => createImageBitmap(new Blob(icc ? [b.slice(0, 2), icc, b.slice(2)] : [b], { type: 'image/jpeg' })));
  chain = chain
    .then(() => decoded)
    .then(fit)
    .then((bmp) => push(bmp, time))
    .catch((err) => fail(err.message))
    .finally(() => decoding--);
}

// The recorded tab can move to a window with another size. The video keeps its own.
// Drawing also converts P3 frames to sRGB, which the encoder does not do.
function fit(bmp) {
  if (!icc && bmp.width === width && bmp.height === height) return bmp;
  if (!canvas) canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const s = Math.min(width / bmp.width, height / bmp.height);
  // Differences of a few pixels are rounding, so fill the frame instead of leaving a black line.
  const close = Math.abs(bmp.width * s - width) < 4 && Math.abs(bmp.height * s - height) < 4;
  const w = close ? width : bmp.width * s;
  const h = close ? height : bmp.height * s;
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, (width - w) / 2, (height - h) / 2, w, h);
  bmp.close();
  return canvas.transferToImageBitmap();
}

function push(bmp, time) {
  if (failed) return bmp.close();
  if (t0 === null) {
    t0 = Math.max(time, now() - 0.2);
    ws.send(JSON.stringify({ type: 'origin', time: t0 }));
    ws.send(JSON.stringify({ type: 'activity', times: [] }));
  }
  if (time - lastCompared >= COMPARE_EVERY) {
    lastCompared = time;
    if (changed(bmp)) ws.send(JSON.stringify({ type: 'activity', times: [time] }));
  }
  const exact = (time - t0) * fps;
  let index = Math.max(0, Math.round(exact));
  // Frames do not arrive on exact 1/60 s steps. Let one run slightly ahead rather than drop it.
  if (index <= last && last + 1 - exact <= 1) index = last + 1;
  if (index > last) fillTo(index - 1);
  if (held) held.close();
  held = bmp;
  if (index > last && encoder.encodeQueueSize < MAX_ENCODING) encode(index);
}

// Whether the page looks different than at the last comparison. The browser also sends frames that are
// the same as before, so receiving one is not enough.
function changed(bmp) {
  if (!small) {
    small = new OffscreenCanvas(COMPARE_WIDTH, Math.round((COMPARE_WIDTH * height) / width));
    small.getContext('2d', { alpha: false }).imageSmoothingQuality = 'medium';
  }
  const ctx = small.getContext('2d');
  ctx.drawImage(bmp, 0, 0, small.width, small.height);
  const pixels = ctx.getImageData(0, 0, small.width, small.height).data;
  const before = lastPixels;
  lastPixels = pixels;
  if (!before) return false;
  let different = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const d = Math.abs(pixels[i] - before[i]) + Math.abs(pixels[i + 1] - before[i + 1]) + Math.abs(pixels[i + 2] - before[i + 2]);
    if (d > 40 && ++different >= 3) return true;
  }
  return false;
}

// Repeats the current picture while the page does not change. If the encoder is behind, the gap is
// left out and the previous frame is shown longer.
function fillTo(index) {
  if (!held || failed) return;
  while (last < index) {
    if (encoder.encodeQueueSize > MAX_ENCODING / 2) return;
    encode(last + 1);
  }
}

function encode(index) {
  const vf = new VideoFrame(held, { timestamp: Math.round((index * 1e6) / fps), duration: Math.round(1e6 / fps) });
  encoder.encode(vf, { keyFrame: index === 0 || Math.floor(index / (fps * 2)) !== Math.floor(last / (fps * 2)) });
  vf.close();
  last = index;
}

async function stop() {
  if (failed) return;
  clearInterval(fillTimer);
  if (!held) throw new Error('The page did not produce any frames.');
  const end = Math.max(last, Math.floor((now() - t0) * fps));
  fillTo(end);
  await encoder.flush();
  ws.send(JSON.stringify({ type: 'end', frames: end + 1 }));
}
