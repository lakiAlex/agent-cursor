// Writes one H.264 video track to an MP4 file. Frames go to disk as they arrive, the index is added at the end.
'use strict';

const fs = require('fs');

const TICKS = 256; // timescale units per frame

const u16 = (...v) => {
  const b = Buffer.alloc(v.length * 2);
  v.forEach((x, i) => b.writeUInt16BE(x, i * 2));
  return b;
};
const u32 = (...v) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
  return b;
};
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};
const full = (type, flags, ...parts) => box(type, u32(flags), ...parts);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

class Mp4Writer {
  constructor(file, { width, height, fps }) {
    Object.assign(this, { file, width, height, fps });
    this.samples = [];
    this.avcC = null;
    // Fails if the file exists, so a recording never overwrites anything.
    this.fd = fs.openSync(file, 'wx');
    const ftyp = box('ftyp', Buffer.from('isom'), u32(0x200), Buffer.from('isomiso2avc1mp41'));
    this.mdatStart = ftyp.length;
    // 64-bit mdat size, filled in by finish().
    this.write(Buffer.concat([ftyp, u32(1), Buffer.from('mdat'), u32(0, 0)]), 0);
    this.offset = ftyp.length + 16;
  }

  write(buf, at) {
    let done = 0;
    while (done < buf.length) done += fs.writeSync(this.fd, buf, done, buf.length - done, at + done);
  }

  add(index, key, data) {
    this.write(data, this.offset);
    this.samples.push({ index, key, size: data.length, offset: this.offset });
    this.offset += data.length;
  }

  // Returns the duration in seconds, or 0 when there was nothing to save.
  finish(frames) {
    const s = this.samples;
    if (!s.length || !this.avcC) {
      fs.closeSync(this.fd);
      fs.unlinkSync(this.file);
      return 0;
    }
    const total = Math.max(frames || 0, s[s.length - 1].index + 1);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(this.offset - this.mdatStart));
    this.write(size, this.mdatStart + 8);
    this.write(this.moov(total), this.offset);
    fs.closeSync(this.fd);
    return total / this.fps;
  }

  moov(total) {
    const { samples: s, width, height } = this;
    const timescale = this.fps * TICKS;
    const duration = total * TICKS;

    const stts = [];
    s.forEach((x, i) => {
      const delta = ((i + 1 < s.length ? s[i + 1].index : total) - x.index) * TICKS;
      const run = stts[stts.length - 1];
      if (run && run[1] === delta) run[0]++;
      else stts.push([1, delta]);
    });
    const keys = [];
    s.forEach((x, i) => x.key && keys.push(i + 1));
    const offsets = Buffer.alloc(s.length * 8);
    s.forEach((x, i) => offsets.writeBigUInt64BE(BigInt(x.offset), i * 8));

    const avc1 = box(
      'avc1',
      u32(0),
      u16(0, 1),
      u32(0, 0, 0, 0),
      u16(width, height),
      u32(0x480000, 0x480000, 0),
      u16(1),
      Buffer.alloc(32),
      u16(24, 0xffff),
      box('avcC', this.avcC)
    );
    const stbl = box(
      'stbl',
      full('stsd', 0, u32(1), avc1),
      full('stts', 0, u32(stts.length, ...stts.flat())),
      full('stss', 0, u32(keys.length), u32(...keys)),
      full('stsc', 0, u32(1, 1, 1, 1)),
      full('stsz', 0, u32(0, s.length), u32(...s.map((x) => x.size))),
      full('co64', 0, u32(s.length), offsets)
    );
    const minf = box(
      'minf',
      full('vmhd', 1, u16(0, 0, 0, 0)),
      box('dinf', full('dref', 0, u32(1), full('url ', 1))),
      stbl
    );
    const mdia = box(
      'mdia',
      full('mdhd', 0, u32(0, 0, timescale, duration), u16(0x55c4, 0)),
      full('hdlr', 0, u32(0), Buffer.from('vide'), u32(0, 0, 0), Buffer.from('Video\0')),
      minf
    );
    const tkhd = full('tkhd', 3, u32(0, 0, 1, 0, duration, 0, 0), u16(0, 0, 0, 0), MATRIX, u32(width * 65536, height * 65536));
    const mvhd = full('mvhd', 0, u32(0, 0, timescale, duration, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, Buffer.alloc(24), u32(2));
    return box('moov', mvhd, box('trak', tkhd, mdia));
  }
}

module.exports = { Mp4Writer };
