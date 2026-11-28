// png-squeeze entry: a lossless PNG re-encoder that squeezes 1280x720 RGBA screenshots.
//
// Strategy, per instance:
//   1. Decode the stored input PNG to raw RGBA.
//   2. Analyse it: is it grey (R=G=B everywhere)? opaque (alpha 255 everywhere)?
//      How many distinct RGBA colours does it hold?
//   3. Pick the cheapest representations to try:
//      - grey          -> colour type 0 (opaque) or 4 (grey+alpha), 1-2 bytes/px
//      - <=256 colours -> palette, colour type 3 (+tRNS when any alpha < 255)
//      - opaque        -> RGB, colour type 2, 3 bytes/px
//      - otherwise     -> RGBA, colour type 6, 4 bytes/px
//      Grey images only try grey; flat images try palette and RGBA; rich opaque
//      images try RGB and RGBA; alpha images only try RGBA.
//   4. For each representation, filter every row with each of None, Sub, Up,
//      Average and Paeth (per-row adaptive choice by residual magnitude was
//      measured and consistently lost to fixed filters on this kind of
//      screenshot), deflate at level 6 and keep the smallest.
//   5. Re-deflate the winner at level 9 (worth ~1% on every representation;
//      the whole set costs only a few CPU-seconds, far inside the 60s wall).
//   6. Write a minimal PNG: IHDR, PLTE (type 3 only), tRNS (type 3 only,
//      when needed), one IDAT holding one zlib stream, IEND. Bit depth 8,
//      no interlace, no other chunks.
//
// Deterministic: fixed candidate sets, no clock, no environment input, no
// randomness. Node 22 stdlib only (node:fs, node:path, node:zlib).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG polynomial) ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---- PNG decoding (bit depth 8, colour types 0/2/3/4/6, filters 0-4) ----
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  if (interlace !== 0) throw new Error('interlaced');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error('unsupported colour type ' + colourType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = pos;
    for (let x = 0; x < stride; x++) {
      let v = raw[rowStart + x];
      const a = x >= channels ? raw[rowStart + x - channels] : 0;
      const b = y > 0 ? raw[rowStart + x - stride] : 0;
      const c = x >= channels && y > 0 ? raw[rowStart + x - channels - stride] : 0;
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paethPredictor(a, b, c)) & 255;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      raw[rowStart + x] = v;
    }
    pos += stride;
    for (let px = 0; px < width; px++) {
      const s = rowStart + px * channels;
      const d = (y * width + px) * 4;
      if (colourType === 6) {
        rgba[d] = raw[s];
        rgba[d + 1] = raw[s + 1];
        rgba[d + 2] = raw[s + 2];
        rgba[d + 3] = raw[s + 3];
      } else if (colourType === 2) {
        rgba[d] = raw[s];
        rgba[d + 1] = raw[s + 1];
        rgba[d + 2] = raw[s + 2];
        rgba[d + 3] = 255;
      } else if (colourType === 0) {
        rgba[d] = raw[s];
        rgba[d + 1] = raw[s];
        rgba[d + 2] = raw[s];
        rgba[d + 3] = trns && raw[s] === trns[0] ? 0 : 255;
      } else if (colourType === 4) {
        rgba[d] = raw[s];
        rgba[d + 1] = raw[s];
        rgba[d + 2] = raw[s];
        rgba[d + 3] = raw[s + 1];
      } else if (colourType === 3) {
        const pi = raw[s] * 3;
        rgba[d] = palette[pi];
        rgba[d + 1] = palette[pi + 1];
        rgba[d + 2] = palette[pi + 2];
        rgba[d + 3] = trns && raw[s] < trns.length ? trns[raw[s]] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---- Filtering: one fixed filter over a whole packed buffer ----
function filterBuffer(data, width, height, bpp, filterType) {
  const rowBytes = width * bpp;
  const out = Buffer.alloc(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    const outBase = y * (rowBytes + 1);
    out[outBase] = filterType;
    if (filterType === 0) {
      data.copy(out, outBase + 1, base, base + rowBytes);
      continue;
    }
    const prev = y > 0 ? base - rowBytes : -1;
    for (let x = 0; x < rowBytes; x++) {
      const v = data[base + x];
      const a = x >= bpp ? data[base + x - bpp] : 0;
      const b = prev >= 0 ? data[prev + x] : 0;
      const c = x >= bpp && prev >= 0 ? data[prev + x - bpp] : 0;
      let f = 0;
      if (filterType === 1) f = a;
      else if (filterType === 2) f = b;
      else if (filterType === 3) f = (a + b) >> 1;
      else if (filterType === 4) f = paethPredictor(a, b, c);
      out[outBase + 1 + x] = (v - f) & 255;
    }
  }
  return out;
}

// ---- PNG writing (IHDR, PLTE, tRNS, single IDAT, IEND) ----
function encodePng(width, height, colourType, palette, trns, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (colourType === 3) parts.push(chunk('PLTE', palette));
  if (colourType === 3 && trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- Per-instance encode ----
const FILTERS = [0, 1, 2, 3, 4]; // None, Sub, Up, Average, Paeth

function tryRepresentation(data, width, height, bpp) {
  let best = null;
  for (const ft of FILTERS) {
    const filtered = filterBuffer(data, width, height, bpp, ft);
    const compressed = deflateSync(filtered, { level: 6 });
    if (!best || compressed.length < best.compressed.length) {
      best = { filtered, compressed };
    }
  }
  return best;
}

function encodeInstance(rgba, width, height) {
  const pixels = width * height;
  let grey = true;
  let opaque = true;
  const colours = new Map();
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (colours.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!colours.has(key)) colours.set(key, colours.size);
    }
  }

  const candidates = [];
  if (grey) {
    // Colour type 0 (opaque) or 4 (grey+alpha).
    const bpp = opaque ? 1 : 2;
    const data = Buffer.alloc(pixels * bpp);
    for (let i = 0; i < pixels; i++) {
      data[i * bpp] = rgba[i * 4];
      if (!opaque) data[i * bpp + 1] = rgba[i * 4 + 3];
    }
    candidates.push({ colourType: opaque ? 0 : 4, bpp, data, palette: null, trns: null });
  } else if (colours.size <= 256) {
    // Palette, colour type 3. First-occurrence order (frequency order
    // measured no different on the practice set).
    const palette = Buffer.alloc(colours.size * 3);
    const trns = Buffer.alloc(colours.size);
    let anyTransparent = false;
    for (const [key, idx] of colours) {
      palette[idx * 3] = (key >>> 24) & 255;
      palette[idx * 3 + 1] = (key >>> 16) & 255;
      palette[idx * 3 + 2] = (key >>> 8) & 255;
      const a = key & 255;
      trns[idx] = a;
      if (a !== 255) anyTransparent = true;
    }
    // tRNS holds alpha up to the last non-opaque entry.
    let trnsOut = null;
    if (anyTransparent) {
      let last = colours.size - 1;
      while (last > 0 && trns[last] === 255) last--;
      trnsOut = trns.subarray(0, last + 1);
    }
    const data = Buffer.alloc(pixels);
    for (let i = 0; i < pixels; i++) {
      const o = i * 4;
      data[i] = colours.get((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]);
    }
    candidates.push({ colourType: 3, bpp: 1, data, palette, trns: trnsOut });
    // Safety net: RGBA can win when <=256 colours are arranged noisily
    // (dithered gradients), where palette indices look random.
    const rgbaData = Buffer.from(rgba);
    candidates.push({ colourType: 6, bpp: 4, data: rgbaData, palette: null, trns: null });
  } else if (opaque) {
    // RGB, colour type 2, and RGBA, colour type 6.
    const rgb = Buffer.alloc(pixels * 3);
    for (let i = 0; i < pixels; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    candidates.push({ colourType: 2, bpp: 3, data: rgb, palette: null, trns: null });
    candidates.push({ colourType: 6, bpp: 4, data: Buffer.from(rgba), palette: null, trns: null });
  } else {
    candidates.push({ colourType: 6, bpp: 4, data: Buffer.from(rgba), palette: null, trns: null });
  }

  let winner = null;
  for (const cand of candidates) {
    const best = tryRepresentation(cand.data, width, height, cand.bpp);
    if (!winner || best.compressed.length < winner.compressed.length) {
      winner = { ...cand, filtered: best.filtered, compressed: best.compressed };
    }
  }
  // Re-deflate the winner at level 9; worth ~1% on every representation.
  const redo = deflateSync(winner.filtered, { level: 9 });
  if (redo.length < winner.compressed.length) winner.compressed = redo;
  return encodePng(width, height, winner.colourType, winner.palette, winner.trns, winner.compressed);
}

// ---- Main: one run over the whole set ----
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { rgba, width, height } = decodePng(
    new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))),
  );
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeInstance(rgba, width, height));
}
