// Saves the cursor path, clicks and screen changes of a recording for Shotnix (a macOS screen recorder and video editor),
// so its Auto Zoom and Speed Up Idle Moments work on the video as they do on its own recordings.
//
// Shotnix finds the data by an ID kept in an extended attribute on the video file, which survives
// renaming and moving. The format is VideoDemoRecordingMetadata in the Shotnix source.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ATTRIBUTE = 'com.shotnix.recording-id';
const APPLE_EPOCH = 978307200; // 2001-01-01 in Unix seconds

const ACTION_TAIL = 0.3; // Seconds after an action in which the page still shows its result

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// Leaves out page changes between the agent's actions. The agent is thinking then, and an animation on
// the page would keep Shotnix from seeing the pause.
function duringActions({ activity, actions }) {
  if (!actions) return activity; // No actions, or an older extension that does not send them.
  return activity.filter((t) => actions.some((a) => t >= a.start && t <= a.end + ACTION_TAIL));
}

// Pointer times are Unix seconds. origin is the time of the first video frame.
function toMetadata(video, pointer) {
  const at = (t) => clamp(t - pointer.origin, 0, video.seconds);
  const samples = pointer.samples
    .map(([t, x, y]) => ({ time: at(t), x, y }))
    .sort((a, b) => a.time - b.time);
  const clicks = pointer.clicks
    .filter((c) => c.time >= pointer.origin && c.time - pointer.origin < video.seconds)
    .map((c) => ({
      id: crypto.randomUUID().toUpperCase(),
      time: at(c.time),
      endTime: at(c.time + 0.11),
      x: clamp(c.x, 0, 1),
      y: clamp(c.y, 0, 1),
      button: c.button === 'left' || c.button === 'right' ? c.button : 'other'
    }));
  return {
    videoURLPath: video.path,
    createdAt: Date.now() / 1000 - APPLE_EPOCH,
    duration: video.seconds,
    sourceWidth: video.width,
    sourceHeight: video.height,
    fps: video.fps,
    // The agent cursor is part of the picture, so Shotnix must not draw a second one.
    nativeCursorVisible: true,
    renderCursor: false,
    pointPixelScale: pointer.scale,
    cursorSamples: samples,
    clickEvents: clicks,
    // Left out when the extension is an older version that does not send it.
    ...(pointer.activity ? { screenActivity: duringActions(pointer).map(at).sort((a, b) => a - b) } : {})
  };
}

// Returns true when the data was saved. Does nothing if Shotnix has never been used on this Mac.
function saveForShotnix(video, pointer) {
  if (process.platform !== 'darwin' || pointer.origin == null) return false;
  if (!pointer.samples.length && !pointer.clicks.length && !(pointer.activity || []).length) return false;
  const root = path.join(os.homedir(), 'Library', 'Application Support', 'Shotnix');
  if (!fs.existsSync(root)) return false;
  const id = crypto.randomUUID().toUpperCase();
  const dir = path.join(root, 'VideoMetadata');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('/usr/bin/xattr', ['-w', ATTRIBUTE, id, video.path]);
  fs.writeFileSync(path.join(dir, `id-${id}.json`), JSON.stringify(toMetadata(video, pointer)), { flag: 'wx' });
  return true;
}

module.exports = { saveForShotnix };
