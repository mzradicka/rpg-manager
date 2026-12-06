#!/usr/bin/env node
/**
 * generate-demo-campaign.mjs — issue #18 (task-36).
 *
 * Deterministically builds `server/bundled/cyberpunk-red-starter.zip`: the
 * "Redline at Kabuki Market" Cyberpunk RED starter campaign bundle (spec
 * Sections 1 & 4.A) containing `campaign.json` plus nine hand-rasterized
 * PNG assets — three 1600×900 maps (Kabuki Sector, Afterlife Alleyway
 * Ambush, Kiroshi Sub-Basement Vault) and six 256×256 portrait tokens.
 *
 * Zero external tooling: only Node built-ins (`node:zlib`, `node:fs/promises`,
 * `node:path`, `node:url`) and the workspace `jszip`. The PNG encoder is a
 * from-scratch IEEE-802.3 CRC32 + adaptive-filter + zlib deflater whose
 * output passes `hasValidImageSignature('image/png', header)` in
 * `server/src/routes/assets.ts` and fully round-trips through the bundled
 * decoder below. The bundle shape matches `CampaignExportBundle`
 * (`shared/src/types.ts`) and every check in `importCampaignZip`
 * (`server/src/services/exportImport.ts`).
 *
 * Reproducibility: all timestamps are pinned to 2026-01-01T00:00:00.000Z,
 * all randomness is seeded, and filters/deflate are deterministic.
 */

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { STARTER_TEMPLATES } from '../../shared/src/presets.ts';

/* ==========================================================================
 * Shared constants
 * ======================================================================== */

const NOW_ISO = '2026-01-01T00:00:00.000Z';
const ZIP_DATE = new Date(NOW_ISO);
const CAMPAIGN_ID = 'cpr-demo-campaign';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const outputPath = join(repoRoot, 'server', 'bundled', 'cyberpunk-red-starter.zip');

/** Deterministic PRNG (mulberry32) so every pixel is byte-reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ==========================================================================
 * PNG codec: IEEE-802.3 CRC32 + adaptive filtering + zlib IDAT
 * ======================================================================== */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, body) {
  const typeBuf = Buffer.from(type, 'latin1');
  const crcInput = Buffer.concat([typeBuf, body]);
  const out = Buffer.alloc(8 + body.length + 4);
  out.writeUInt32BE(body.length, 0);
  typeBuf.copy(out, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(crcInput), 8 + body.length);
  return out;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Encodes an RGBA canvas as a 8-bit truecolour PNG with per-row adaptive
 * filter selection (None/Sub/Up/Average/Paeth, minimum-sum-of-absolute-
 * deviations heuristic) and a single zlib-deflate level-9 IDAT chunk.
 */
function encodePng(canvas) {
  const { width, height, data } = canvas;
  const stride = width * 4;
  const bpp = 4;

  const raw = Buffer.alloc(height * (stride + 1));
  const cur = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  const cand = Buffer.alloc(stride);
  const best = Buffer.alloc(stride);
  const src = Buffer.from(data.buffer, data.byteOffset, data.length);

  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    src.copy(cur, 0, y * stride, (y + 1) * stride);

    let bestType = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let ft = 0; ft <= 4; ft += 1) {
      let score = 0;
      for (let i = 0; i < stride; i += 1) {
        let pred = 0;
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev[i];
        if (ft === 1) pred = left;
        else if (ft === 2) pred = up;
        else if (ft === 3) pred = (left + up) >> 1;
        else if (ft === 4) pred = paethPredictor(left, up, i >= bpp ? prev[i - bpp] : 0);
        const v = (cur[i] - pred) & 0xff;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = ft;
        cand.copy(best);
      }
    }

    raw[pos] = bestType;
    best.copy(raw, pos + 1);
    pos += stride + 1;
    cur.copy(prev);
  }

  const idat = deflateSync(raw, { level: 9 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Full decoder used only by the self-check: verifies the signature, every
 * chunk CRC, IHDR sanity, IDAT inflation and per-row filter reconstruction.
 * Throws on the first structural problem found.
 */
function decodePng(buf, label) {
  if (
    buf.length < 8 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47
  ) {
    throw new Error(`${label}: bad PNG signature`);
  }

  let off = 8;
  let width = 0;
  let height = 0;
  const idatParts = [];
  let sawIend = false;

  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(Buffer.concat([Buffer.from(type, 'latin1'), body])) !== crc) {
      throw new Error(`${label}: CRC mismatch in ${type} chunk`);
    }
    if (type === 'IHDR') {
      if (len !== 13 || body[8] !== 8 || body[9] !== 6 || body[12] !== 0) {
        throw new Error(`${label}: unsupported IHDR (need 8-bit RGBA, no interlace)`);
      }
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idatParts.push(body);
    } else if (type === 'IEND') {
      sawIend = true;
    }
    off += 12 + len;
  }

  if (!width || !height || idatParts.length === 0 || !sawIend) {
    throw new Error(`${label}: missing IHDR/IDAT/IEND`);
  }

  const filtered = inflateSync(Buffer.concat(idatParts));
  const stride = width * 4;
  const bpp = 4;
  if (filtered.length !== height * (stride + 1)) {
    throw new Error(`${label}: unexpected IDAT size ${filtered.length}`);
  }

  const out = Buffer.alloc(height * stride);
  let prevRow = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const ft = filtered[y * (stride + 1)];
    if (ft > 4) throw new Error(`${label}: bad filter type ${ft}`);
    const row = Buffer.from(filtered.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prevRow[i];
      const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
      let pred = 0;
      if (ft === 1) pred = left;
      else if (ft === 2) pred = up;
      else if (ft === 3) pred = (left + up) >> 1;
      else if (ft === 4) pred = paethPredictor(left, up, upLeft);
      row[i] = (row[i] + pred) & 0xff;
    }
    row.copy(out, y * stride);
    prevRow = row;
  }

  return { width, height, rgba: out };
}

/* ==========================================================================
 * RGBA canvas rasterizer (solid/gradient fills, rects, discs, rings, lines,
 * neon glow passes and a 5×7 pixel font — all blocky so zlib compresses hard)
 * ======================================================================== */

function hexToRgb(hex) {
  const v = Number.parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function mixRgb(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

class Canvas {
  constructor(width, height, base = '#000000') {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
    const [r, g, b] = hexToRgb(base);
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r;
      this.data[i + 1] = g;
      this.data[i + 2] = b;
      this.data[i + 3] = 255;
    }
  }

  blend(x, y, rgb, alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const i = (y * this.width + x) * 4;
    const d = this.data;
    const a = alpha >= 1 ? 1 : alpha;
    d[i] = Math.round(d[i] + (rgb[0] - d[i]) * a);
    d[i + 1] = Math.round(d[i + 1] + (rgb[1] - d[i + 1]) * a);
    d[i + 2] = Math.round(d[i + 2] + (rgb[2] - d[i + 2]) * a);
    d[i + 3] = 255;
  }

  fillRect(x, y, w, h, color, alpha = 1) {
    const rgb = typeof color === 'string' ? hexToRgb(color) : color;
    const x0 = Math.round(x);
    const y0 = Math.round(y);
    for (let yy = y0; yy < y0 + Math.round(h); yy += 1) {
      for (let xx = x0; xx < x0 + Math.round(w); xx += 1) this.blend(xx, yy, rgb, alpha);
    }
  }

  gradientRect(x, y, w, h, topHex, bottomHex) {
    const top = hexToRgb(topHex);
    const bottom = hexToRgb(bottomHex);
    const rows = Math.round(h);
    for (let r = 0; r < rows; r += 1) {
      const rgb = mixRgb(top, bottom, rows === 1 ? 0 : r / (rows - 1));
      this.fillRect(x, y + r, w, 1, rgb, 1);
    }
  }

  disc(cx, cy, radius, color, alpha = 1) {
    const rgb = typeof color === 'string' ? hexToRgb(color) : color;
    const r = Math.round(radius);
    for (let dy = -r; dy <= r; dy += 1) {
      const span = Math.floor(Math.sqrt(Math.max(0, r * r - dy * dy)));
      for (let dx = -span; dx <= span; dx += 1) this.blend(cx + dx, cy + dy, rgb, alpha);
    }
  }

  ring(cx, cy, radius, thickness, color, alpha = 1) {
    const rgb = typeof color === 'string' ? hexToRgb(color) : color;
    const r = Math.round(radius);
    const half = Math.round(thickness) / 2;
    for (let dy = -r - 1; dy <= r + 1; dy += 1) {
      for (let dx = -r - 1; dx <= r + 1; dx += 1) {
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d >= r - half && d <= r + half) this.blend(cx + dx, cy + dy, rgb, alpha);
      }
    }
  }

  line(x0, y0, x1, y1, thickness, color, alpha = 1) {
    const rgb = typeof color === 'string' ? hexToRgb(color) : color;
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    if (steps === 0) {
      this.disc(x0, y0, thickness / 2, rgb, alpha);
      return;
    }
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const x = Math.round(x0 + (x1 - x0) * t);
      const y = Math.round(y0 + (y1 - y0) * t);
      this.disc(x, y, Math.floor(thickness / 2), rgb, alpha);
    }
  }

  rectStroke(x, y, w, h, thickness, color, alpha = 1) {
    this.fillRect(x, y, w, thickness, color, alpha);
    this.fillRect(x, y + h - thickness, w, thickness, color, alpha);
    this.fillRect(x, y, thickness, h, color, alpha);
    this.fillRect(x + w - thickness, y, thickness, h, color, alpha);
  }

  /** Soft neon halo: expanding translucent discs under a hot core. */
  glowDisc(cx, cy, radius, colorHex, coreAlpha = 0.85) {
    this.disc(cx, cy, radius * 2.6, colorHex, 0.05);
    this.disc(cx, cy, radius * 1.9, colorHex, 0.08);
    this.disc(cx, cy, radius * 1.4, colorHex, 0.14);
    this.disc(cx, cy, radius, colorHex, coreAlpha);
  }

  /** Neon halo around a sign/panel: concentric strokes + solid core inset. */
  glowRect(x, y, w, h, colorHex) {
    this.rectStroke(x - 6, y - 6, w + 12, h + 12, 2, colorHex, 0.1);
    this.rectStroke(x - 3, y - 3, w + 6, h + 6, 2, colorHex, 0.25);
    this.rectStroke(x, y, w, h, 2, colorHex, 0.9);
  }
}

/* 5×7 pixel font (uppercase + digits + sparse punctuation). */
const FONT = {
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '##..#', '#.#.#', '#..##', '#..##', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  1: ['...#.', '..##.', '...#.', '...#.', '...#.', '...#.', '#####'],
  2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  3: ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  4: ['#...#', '#...#', '#...#', '#####', '....#', '....#', '....#'],
  5: ['#####', '#....', '#####', '....#', '....#', '#...#', '.###.'],
  6: ['.###.', '#...#', '#....', '####.', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '.####', '....#', '#...#', '.###.'],
  '-': ['.....', '.....', '.....', '.###.', '.....', '.....', '.....'],
  ':': ['.....', '..#..', '.....', '.....', '..#..', '.....', '.....'],
  '.': ['.....', '.....', '.....', '.....', '.....', '.....', '..#..'],
  '/': ['....#', '....#', '...#.', '..#..', '.#...', '#....', '#....'],
};

function textWidth(str, scale) {
  return str.length * 6 * scale - scale;
}

/** Sparse ±strength luminance jitter: cyberpunk film grain that also keeps
 *  the deflated maps away from the bottom of the bundle size window. */
function addGrain(canvas, rand, density, strength) {
  const d = canvas.data;
  const pixels = canvas.width * canvas.height;
  const count = Math.round(pixels * density);
  for (let i = 0; i < count; i += 1) {
    const p = Math.floor(rand() * pixels) * 4;
    const jitter = Math.round((rand() * 2 - 1) * strength);
    d[p] = Math.min(255, Math.max(0, d[p] + jitter));
    d[p + 1] = Math.min(255, Math.max(0, d[p + 1] + jitter));
    d[p + 2] = Math.min(255, Math.max(0, d[p + 2] + jitter));
  }
}

/** Blits `str` in the 5×7 font at (x, y); each font pixel is scale×scale. */
function drawText(canvas, x, y, str, color, scale = 1, alpha = 1) {
  let cx = Math.round(x);
  for (const rawCh of String(str).toUpperCase()) {
    const glyph = FONT[rawCh] ?? FONT[' '];
    for (let gy = 0; gy < 7; gy += 1) {
      for (let gx = 0; gx < 5; gx += 1) {
        if (glyph[gy][gx] === '#') {
          canvas.fillRect(cx + gx * scale, Math.round(y) + gy * scale, scale, scale, color, alpha);
        }
      }
    }
    cx += 6 * scale;
  }
}

function drawTextShadowed(canvas, x, y, str, color, scale = 1) {
  drawText(canvas, x + scale, y + scale, str, '#000000', scale, 0.75);
  drawText(canvas, x, y, str, color, scale, 1);
}

/* ==========================================================================
 * Map painters (1600×900, three bespoke cyberpunk set-pieces)
 * ======================================================================== */

function paintKabukiSector() {
  const cv = new Canvas(1600, 900, '#04060d');
  const rand = mulberry32(0xc0ffee);

  // Night sky gradient ground plate.
  cv.gradientRect(0, 0, 1600, 900, '#070b18', '#0b0716');

  // Street grid.
  const hRoads = [120, 360, 600, 820];
  const vRoads = [110, 430, 750, 1070, 1390];
  for (const ry of hRoads) {
    cv.fillRect(0, ry, 1600, 52, '#0a0e1a');
    cv.fillRect(0, ry + 25, 1600, 2, '#232c44');
    for (let x = 20; x < 1600; x += 48) cv.fillRect(x, ry + 24, 18, 4, '#ffd23f', 0.35);
  }
  for (const rx of vRoads) {
    cv.fillRect(rx, 0, 52, 900, '#0a0e1a');
    cv.fillRect(rx + 25, 0, 2, 900, '#232c44');
    for (let y = 24; y < 900; y += 48) cv.fillRect(rx + 24, y, 4, 18, '#ffd23f', 0.3);
  }

  // Building blocks between the roads.
  const rowBands = [
    [0, 116],
    [176, 356],
    [416, 596],
    [656, 816],
  ];
  const colBands = [
    [0, 106],
    [166, 426],
    [486, 746],
    [806, 1066],
    [1126, 1386],
    [1446, 1600],
  ];
  const facadePalette = ['#111a2e', '#0f1626', '#141d33', '#0d1322', '#101a30'];
  const windowPalette = ['#ffd23f', '#22e6ff', '#ff2bd6', '#9ad450', '#ff8a3d'];

  for (const [ry0, ry1] of rowBands) {
    for (const [rx0, rx1] of colBands) {
      let bx = rx0 + 6;
      while (bx < rx1 - 30) {
        const bw = Math.min(rx1 - bx - 4, 46 + Math.floor(rand() * 66));
        let by = ry0 + 6;
        while (by < ry1 - 30) {
          const bh = Math.min(ry1 - by - 4, 40 + Math.floor(rand() * 60));
          const base = facadePalette[Math.floor(rand() * facadePalette.length)];
          cv.fillRect(bx, by, bw, bh, base);
          cv.rectStroke(bx, by, bw, bh, 1, '#26314c', 0.65);
          // Lit windows on a 10px lattice.
          for (let wy = by + 6; wy < by + bh - 6; wy += 10) {
            for (let wx = bx + 5; wx < bx + bw - 6; wx += 10) {
              if (rand() < 0.17) {
                const wc = windowPalette[Math.floor(rand() * windowPalette.length)];
                cv.fillRect(wx, wy, 3, 3, wc, 0.9);
              }
            }
          }
          // Occasional rooftop neon.
          if (rand() < 0.16) {
            const neon = windowPalette[Math.floor(rand() * windowPalette.length)];
            cv.glowDisc(bx + Math.floor(bw / 2), by + 8, 4, neon, 0.9);
          }
          by += bh + 8;
        }
        bx += bw + 10;
      }
    }
  }

  // Skyway ribbon across the bottom.
  cv.line(40, 878, 1560, 748, 26, '#0b1120', 1);
  cv.line(40, 878, 1560, 748, 2, '#38bdf8', 0.4);
  for (let x = 120; x < 1520; x += 140) {
    cv.fillRect(x, 754 + Math.round((1520 - x) * 0.082), 3, 26, '#20304c', 0.9);
  }

  // Landmark: Afterlife (red halo where the alley pin points).
  cv.fillRect(318, 442, 96, 66, '#1a0f16');
  cv.rectStroke(318, 442, 96, 66, 2, '#3a1c26', 1);
  cv.glowDisc(366, 475, 14, '#ff3548', 0.8);
  drawText(cv, 322, 516, 'AFTERLIFE', '#ff5470', 1, 0.95);

  // Landmark: Kiroshi tower (cyan spire block).
  cv.fillRect(1108, 214, 150, 132, '#101a2c');
  cv.rectStroke(1108, 214, 150, 132, 2, '#1e3a54', 1);
  for (let wy = 224; wy < 340; wy += 12) {
    cv.fillRect(1116, wy, 134, 3, '#1b4a66', 0.8);
  }
  cv.glowDisc(1183, 206, 9, '#22e6ff', 0.9);
  drawText(cv, 1118, 350, 'KIROSHI TWR', '#66e8ff', 1, 0.95);

  // Market string of neon stalls.
  for (let x = 770; x < 1060; x += 22) {
    const stall = windowPalette[Math.floor(rand() * windowPalette.length)];
    cv.fillRect(x, 664, 14, 9, stall, 0.85);
  }
  drawText(cv, 800, 690, 'MARKET ROW', '#ffd23f', 1, 0.9);

  // Title cartouche.
  drawTextShadowed(cv, 36, 34, 'KABUKI SECTOR', '#e8f4ff', 5);
  drawTextShadowed(cv, 40, 86, 'DISTRICT 7 // NEO-TOKYO', '#7f92b8', 2);
  drawText(cv, 1400, 872, 'SC-18', '#44557a', 2);

  // Compass tick.
  cv.ring(1536, 82, 26, 3, '#2c3a58', 0.9);
  cv.line(1536, 60, 1536, 104, 2, '#44557a', 0.9);
  cv.disc(1536, 60, 4, '#ff3548', 1);
  drawText(cv, 1524, 44, 'N', '#7f92b8', 1, 1);

  addGrain(cv, rand, 0.005, 10);
  return cv;
}

function paintAfterlifeAlleyway() {
  const cv = new Canvas(1600, 900, '#05070f');
  const rand = mulberry32(0xbadcafe);
  const litWindows = ['#ffd23f', '#ffb03d', '#c9d8ff'];

  cv.gradientRect(0, 0, 1600, 900, '#0a0c16', '#070510');

  // Upper facade.
  cv.fillRect(0, 0, 1600, 200, '#12141d');
  cv.gradientRect(0, 0, 1600, 60, '#181b26', '#12141d');
  for (let x = 24; x < 1570; x += 58) {
    for (let y = 26; y < 176; y += 40) {
      const lit = rand() < 0.3;
      cv.fillRect(x, y, 30, 24, lit ? '#1d2231' : '#0d0f16');
      cv.rectStroke(x, y, 30, 24, 1, '#262c3d', 0.8);
      if (lit) cv.fillRect(x + 6, y + 6, 18, 12, litWindows[Math.floor(rand() * litWindows.length)], 0.85);
    }
  }
  // Fire escapes on the upper wall.
  for (const fx of [300, 700, 1090, 1460]) {
    cv.fillRect(fx, 30, 76, 6, '#1b2130');
    cv.fillRect(fx, 92, 76, 6, '#1b2130');
    cv.fillRect(fx, 154, 76, 6, '#1b2130');
    cv.fillRect(fx + 8, 30, 4, 130, '#171c29');
    cv.fillRect(fx + 64, 30, 4, 130, '#171c29');
    for (let y = 36; y < 154; y += 20) cv.fillRect(fx + 30, y, 2, 14, '#232a3c', 0.9);
  }

  // Lower facade.
  cv.fillRect(0, 700, 1600, 200, '#10121a');
  cv.rectStroke(0, 700, 1600, 200, 2, '#1d2231', 0.9);
  for (let x = 30; x < 1560; x += 96) {
    cv.fillRect(x, 760, 54, 92, '#0b0d14');
    cv.rectStroke(x, 760, 54, 92, 2, '#1c2233', 1);
    cv.fillRect(x + 46, 800, 4, 8, '#5a6a8a', 0.9);
  }

  // Graffiti tags along both facades.
  const tagPalette = ['#ff2bd6', '#22e6ff', '#9ad450', '#f5c518', '#ff3548'];
  for (let i = 0; i < 70; i += 1) {
    const top = rand() < 0.5;
    const gx = Math.floor(rand() * 1560) + 12;
    const gy = top ? Math.floor(rand() * 40) + 172 : Math.floor(rand() * 30) + 706;
    const col = tagPalette[Math.floor(rand() * tagPalette.length)];
    const len = 14 + Math.floor(rand() * 46);
    cv.line(gx, gy, gx + len, gy + Math.floor(rand() * 12) - 6, 3, col, 0.7);
    if (rand() < 0.4) cv.line(gx + 4, gy + 8, gx + len - 6, gy + 10, 2, col, 0.5);
  }

  // Sidewalks + kerbs.
  cv.fillRect(0, 200, 1600, 40, '#191d28');
  cv.fillRect(0, 660, 1600, 40, '#191d28');
  cv.fillRect(0, 238, 1600, 3, '#242a38', 1);
  cv.fillRect(0, 659, 1600, 3, '#242a38', 1);

  // Street plate.
  cv.gradientRect(0, 241, 1600, 418, '#0c0e15', '#0a0c12');
  for (let x = 30; x < 1580; x += 96) cv.fillRect(x, 448, 44, 5, '#2f3648', 0.9);
  for (let x = 90; x < 1580; x += 210) {
    cv.fillRect(x, 300, 30, 16, '#08090d');
    cv.fillRect(x + 3, 303, 24, 2, '#1d2231', 0.9);
    cv.fillRect(x + 3, 309, 24, 2, '#1d2231', 0.9);
  }

  // Puddles with neon reflections.
  const refl = ['#ff2bd6', '#22e6ff', '#ff3548'];
  for (const [px, py, pr] of [
    [250, 560, 30],
    [640, 330, 24],
    [980, 600, 34],
    [420, 616, 20],
    [1320, 380, 26],
  ]) {
    cv.disc(px, py, pr, '#0d2230', 0.95);
    cv.disc(px - 4, py - 5, pr * 0.45, '#123246', 0.8);
    for (let i = 0; i < 4; i += 1) {
      cv.fillRect(px - pr + 8 + i * 10, py - 2 + (i % 2) * 6, 9, 2, refl[i % refl.length], 0.55);
    }
  }

  // Streetlight columns + warm pools.
  for (const lx of [180, 540, 900, 1260]) {
    cv.fillRect(lx, 150, 6, 92, '#232833');
    cv.fillRect(lx - 10, 148, 26, 8, '#2b3240');
    cv.glowDisc(lx + 3, 156, 9, '#ffe9b0', 0.9);
    cv.disc(lx + 3, 300, 86, '#ffe9b0', 0.05);
    cv.disc(lx + 3, 296, 52, '#ffe9b0', 0.07);
  }

  // Dumpster + parked smartcar inside the revealed entrance.
  cv.fillRect(520, 250, 112, 66, '#1e5f3a');
  cv.fillRect(520, 250, 112, 14, '#17482c');
  cv.line(534, 268, 618, 268, 2, '#0f3d22', 1);
  cv.fillRect(520, 302, 112, 4, '#0f3d22', 1);
  cv.fillRect(526, 272, 8, 34, '#9ad450', 0.5);
  cv.glowDisc(576, 240, 5, '#9ad450', 0.6);

  cv.fillRect(950, 560, 176, 62, '#3a2456');
  cv.fillRect(984, 540, 108, 26, '#241638');
  cv.line(950, 590, 1126, 590, 2, '#5b3f85', 1);
  cv.fillRect(1120, 570, 8, 12, '#ffe9b0', 0.9);
  cv.fillRect(950, 570, 8, 12, '#ff3548', 0.9);
  cv.disc(986, 626, 9, '#0b0d14', 1);
  cv.disc(1094, 626, 9, '#0b0d14', 1);

  // Afterlife entrance neon (left of the revealed zone).
  cv.fillRect(108, 96, 216, 66, '#171019');
  cv.glowRect(112, 100, 208, 58, '#ff3548');
  drawText(cv, 128, 116, 'AFTERLIFE', '#ff5470', 3, 1);
  cv.glowDisc(216, 186, 5, '#ff3548', 0.9);

  // Loading bay deep in the fog (right side).
  cv.fillRect(1052, 252, 252, 316, '#171c29');
  cv.rectStroke(1052, 252, 252, 316, 4, '#39415a', 1);
  cv.fillRect(1074, 282, 208, 262, '#262d3d');
  for (let x = 1074; x < 1282; x += 24) cv.fillRect(x, 282, 2, 262, '#1b2130', 1);
  cv.fillRect(1074, 282, 208, 4, '#39415a', 0.9);
  cv.line(1178, 282, 1178, 544, 4, '#12161f', 1);
  for (let x = 1052; x < 1304; x += 26) {
    cv.fillRect(x, 574, 13, 22, '#f5c518', 0.9);
    cv.fillRect(x + 13, 574, 13, 22, '#171c29', 1);
  }
  cv.fillRect(1042, 226, 272, 22, '#12182a');
  cv.glowDisc(1180, 240, 7, '#ff3548', 0.85);
  drawText(cv, 1090, 232, 'LOADER BAY 3', '#9aa7c4', 2, 0.95);
  cv.disc(1125, 425, 30, '#ff3548', 0.08);

  // Title strip along the street sky-gap.
  drawTextShadowed(cv, 360, 60, 'AFTERLIFE ALLEYWAY AMBUSH', '#dfe9ff', 3);
  drawText(cv, 360, 108, 'NIGHT MARKET APPROACH - 02:14 AM', '#7f92b8', 2, 0.9);

  addGrain(cv, rand, 0.005, 10);
  return cv;
}

function paintKiroshiVault() {
  const cv = new Canvas(1600, 900, '#07090f');
  const rand = mulberry32(0x51a5ce);

  cv.gradientRect(0, 0, 1600, 900, '#0a0d14', '#06080e');

  // Perimeter wall band.
  cv.fillRect(0, 0, 1600, 56, '#04060a');
  cv.fillRect(0, 844, 1600, 56, '#04060a');
  cv.fillRect(0, 0, 56, 900, '#04060a');
  cv.fillRect(1544, 0, 56, 900, '#04060a');
  for (let x = 56; x < 1544; x += 104) {
    cv.fillRect(x, 0, 2, 56, '#0d1220');
    cv.fillRect(x, 844, 2, 56, '#0d1220');
  }

  // Floor tiles.
  for (let ty = 56; ty < 844; ty += 79) {
    cv.fillRect(56, ty, 1488, 2, '#111826', 0.9);
  }
  for (let tx = 56; tx < 1544; tx += 79) {
    cv.fillRect(tx, 56, 2, 788, '#111826', 0.9);
  }
  for (let ty = 56; ty < 844; ty += 158) {
    for (let tx = 56; tx < 1544; tx += 158) {
      cv.fillRect(tx + 2, ty + 2, 77, 77, '#0b0f16', 0.55);
    }
  }

  // Server rack columns (left + right walls) with LED chatter.
  const ledPalette = ['#3aff7a', '#22e6ff', '#f5c518', '#ff3548'];
  for (const rackX of [78, 214, 1322, 1458]) {
    cv.fillRect(rackX, 130, 110, 600, '#131a29');
    cv.rectStroke(rackX, 130, 110, 600, 2, '#1e2740', 1);
    for (let ry = 146; ry < 716; ry += 26) {
      cv.fillRect(rackX + 8, ry, 94, 14, '#0d131f');
      cv.fillRect(rackX + 12, ry + 4, 26, 2, '#26314c', 0.9);
      const leds = 3 + Math.floor(rand() * 3);
      for (let l = 0; l < leds; l += 1) {
        const col = ledPalette[Math.floor(rand() * ledPalette.length)];
        cv.fillRect(rackX + 66 + l * 10, ry + 5, 4, 4, col, 0.95);
      }
    }
  }

  // Cable runs converging on the vault.
  const cablePts = [
    [330, 180, 560, 300, 660, 380],
    [330, 660, 560, 560, 660, 500],
    [1270, 180, 1040, 300, 940, 380],
    [1270, 660, 1040, 560, 940, 500],
  ];
  for (const cable of cablePts) {
    cv.line(cable[0], cable[1], cable[2], cable[3], 7, '#12304a', 0.9);
    cv.line(cable[2], cable[3], cable[4], cable[5], 7, '#12304a', 0.9);
    cv.line(cable[0], cable[1], cable[2], cable[3], 2, '#22e6ff', 0.25);
    cv.line(cable[2], cable[3], cable[4], cable[5], 2, '#22e6ff', 0.25);
    cv.disc(cable[4], cable[5], 5, '#22e6ff', 0.5);
  }

  // The vault itself.
  cv.disc(800, 450, 196, '#0e1420', 1);
  cv.ring(800, 450, 190, 16, '#2a3450', 1);
  cv.ring(800, 450, 168, 6, '#1c2438', 1);
  for (let a = 0; a < 12; a += 1) {
    const ang = (a / 12) * Math.PI * 2;
    cv.line(
      800 + Math.cos(ang) * 96,
      450 + Math.sin(ang) * 96,
      800 + Math.cos(ang) * 164,
      450 + Math.sin(ang) * 164,
      7,
      '#232c44',
      1,
    );
    cv.disc(800 + Math.cos(ang) * 178, 450 + Math.sin(ang) * 178, 5, '#39415a', 1);
  }
  cv.disc(800, 450, 92, '#141b2a', 1);
  cv.ring(800, 450, 92, 5, '#22e6ff', 0.5);
  cv.disc(800, 450, 56, '#0c1322', 1);
  cv.glowDisc(800, 450, 26, '#22e6ff', 0.7);
  cv.disc(800, 450, 10, '#d8fbff', 0.95);
  for (let a = 0; a < 4; a += 1) {
    const ang = Math.PI / 4 + (a / 4) * Math.PI * 2;
    cv.line(800, 450, 800 + Math.cos(ang) * 52, 450 + Math.sin(ang) * 52, 8, '#39415a', 1);
  }
  drawText(cv, 742, 432, 'K-7B', '#66e8ff', 2, 0.9);

  // Access terminal on the right.
  cv.fillRect(1120, 660, 170, 96, '#151d2e');
  cv.fillRect(1132, 672, 146, 46, '#0f3a44');
  for (let sy = 676; sy < 716; sy += 6) cv.fillRect(1136, sy, 138, 2, '#22e6ff', 0.3);
  cv.glowDisc(1205, 695, 12, '#22e6ff', 0.5);
  drawText(cv, 1132, 726, 'VAULT CTRL', '#7f92b8', 2, 0.95);

  // Entrance hatch (bottom center) with hazard chevrons.
  cv.fillRect(690, 830, 230, 70, '#0a0e15');
  for (let x = 690; x < 920; x += 26) {
    cv.fillRect(x, 890, 13, 10, '#f5c518', 0.9);
    cv.fillRect(x + 13, 890, 13, 10, '#171c29', 1);
  }
  drawText(cv, 736, 852, 'SEALED', '#9aa7c4', 2, 0.9);

  // Ceiling security cams.
  for (const [cx, cy, flip] of [
    [96, 96, 1],
    [1504, 96, -1],
    [96, 804, 1],
    [1504, 804, -1],
  ]) {
    cv.fillRect(cx - 14 * flip, cy - 8, 28, 16, '#1d2231');
    cv.line(cx, cy, cx + 26 * flip, cy + 18, 6, '#232a3c', 1);
    cv.glowDisc(cx + 28 * flip, cy + 20, 4, '#ff3548', 0.9);
  }

  drawTextShadowed(cv, 372, 26, 'KIROSHI SUB-BASEMENT VAULT', '#9fe8f4', 3);
  drawText(cv, 120, 862, 'AUTHORIZED PERSONNEL ONLY', '#44557a', 2, 1);

  addGrain(cv, rand, 0.005, 10);
  return cv;
}

/* ==========================================================================
 * Portrait painters (256×256 stylized cyberpunk token busts)
 * ======================================================================== */

/** Common badge: dark gradient disc, accent rim, faint scanlines. */
function portraitBadge(accent) {
  const cv = new Canvas(256, 256, '#05060b');
  cv.disc(128, 128, 126, '#0a0d18', 1);
  for (let r = 0; r < 6; r += 1) {
    cv.disc(128, 128, 120 - r * 18, accent, 0.05);
  }
  for (let y = 8; y < 248; y += 4) cv.fillRect(16, y, 224, 1, '#141a2c', 0.35);
  cv.ring(128, 128, 121, 6, accent, 0.85);
  cv.ring(128, 128, 112, 2, accent, 0.3);
  return cv;
}

/** Shared bust: shoulders + neck + head shell, returns skin rgb-free. */
function portraitBust(cv, skinHex, clothHex) {
  for (let y = 182; y < 246; y += 1) {
    const half = Math.min(110, 56 + Math.round((y - 182) * 0.62));
    cv.fillRect(128 - half, y, half * 2, 1, clothHex);
  }
  cv.rectStroke(30, 196, 196, 52, 3, '#000000', 0.25);
  cv.fillRect(110, 146, 36, 46, skinHex);
  cv.disc(128, 104, 46, skinHex);
  cv.fillRect(84, 104, 88, 42, skinHex);
  cv.fillRect(82, 96, 6, 18, skinHex);
  cv.fillRect(168, 96, 6, 18, skinHex);
  cv.fillRect(96, 132, 64, 16, skinHex);
}

function eyesWith(cv, glowHex, patch = null) {
  cv.fillRect(96, 96, 24, 8, '#0b0e16', 0.9);
  cv.fillRect(136, 96, 24, 8, '#0b0e16', 0.9);
  cv.glowDisc(108, 100, 4, glowHex, 0.95);
  cv.glowDisc(148, 100, 4, glowHex, 0.95);
  if (patch === 'left') {
    cv.fillRect(92, 90, 34, 22, '#14161d', 1);
    cv.glowDisc(108, 100, 5, '#ff3548', 0.9);
  }
}

function paintVexPortrait() {
  const cv = portraitBadge('#22e6ff');
  const rand = mulberry32(0x9e0);
  portraitBust(cv, '#d9b48f', '#161a2c');
  // Hood shell.
  for (let y = 40; y < 112; y += 1) {
    const half = 58 - Math.abs(y - 76) * 0.4;
    cv.fillRect(128 - half, y, half * 2, 1, '#131a30');
  }
  cv.fillRect(66, 88, 18, 74, '#131a30');
  cv.fillRect(172, 88, 18, 74, '#131a30');
  cv.rectStroke(64, 44, 128, 66, 2, '#22e6ff', 0.35);
  // Purple fringe + cyan visor.
  for (let x = 86; x < 170; x += 8) {
    cv.fillRect(x, 74 - Math.floor(rand() * 8), 6, 12, '#8a2be2', 0.9);
  }
  cv.fillRect(88, 92, 80, 16, '#0b0e16', 1);
  cv.rectStroke(88, 92, 80, 16, 2, '#22e6ff', 0.9);
  for (let x = 92; x < 164; x += 6) cv.fillRect(x, 96 + (x % 12 === 0 ? 2 : 0), 3, 3, '#22e6ff', 0.8);
  // Jaw + data glitch sparks.
  cv.fillRect(112, 128, 32, 4, '#0b0e16', 0.6);
  for (let i = 0; i < 26; i += 1) {
    const col = rand() < 0.5 ? '#22e6ff' : '#ff2bd6';
    cv.fillRect(Math.floor(rand() * 232) + 12, Math.floor(rand() * 224) + 14, 3, 2, col, 0.7);
  }
  // Chest conduit.
  cv.line(100, 208, 156, 208, 4, '#22e6ff', 0.5);
  return cv;
}

function paintBrickPortrait() {
  const cv = portraitBadge('#ff8a3d');
  portraitBust(cv, '#9c7a5c', '#3a2f28');
  // Shaved sides + orange mohawk.
  cv.fillRect(78, 76, 12, 40, '#241a12');
  cv.fillRect(166, 76, 12, 40, '#241a12');
  for (let i = 0; i < 9; i += 1) {
    const h = 22 + ((i * 7) % 3) * 6;
    cv.fillRect(114 + i * 2, 62 - h, 14, h + 8, i % 2 ? '#ff8a3d' : '#d96a24');
  }
  // Brow, chrome cheek plates, red eyes.
  cv.fillRect(88, 88, 80, 8, '#6e543f');
  eyesWith(cv, '#ff3548');
  cv.fillRect(86, 112, 22, 14, '#aab4c4', 0.95);
  cv.fillRect(148, 112, 22, 14, '#aab4c4', 0.95);
  cv.line(90, 118, 106, 124, 2, '#5a6478', 1);
  cv.line(150, 124, 166, 118, 2, '#5a6478', 1);
  cv.fillRect(104, 138, 48, 6, '#241a12', 0.9);
  // Studded collar.
  for (let x = 92; x <= 160; x += 12) cv.glowDisc(x, 176, 3, '#c9d4e4', 0.9);
  return cv;
}

function paintDocNovaPortrait() {
  const cv = portraitBadge('#3aff7a');
  portraitBust(cv, '#8a6a52', '#1f5a54');
  // Silver sweep + headlamp.
  for (let y = 56; y < 86; y += 1) {
    const half = 48 - Math.abs(y - 71) * 0.8;
    cv.fillRect(128 - half, y, half * 2, 1, '#b8c4d0');
  }
  cv.fillRect(112, 60, 32, 10, '#ffe9b0', 0.9);
  cv.glowDisc(128, 64, 5, '#ffd23f', 0.9);
  // Green goggles band.
  cv.fillRect(82, 90, 92, 20, '#10241e');
  cv.rectStroke(82, 90, 92, 20, 2, '#3aff7a', 0.9);
  cv.disc(106, 100, 9, '#0c1f19');
  cv.disc(150, 100, 9, '#0c1f19');
  cv.glowDisc(106, 100, 4, '#3aff7a', 0.95);
  cv.glowDisc(150, 100, 4, '#3aff7a', 0.95);
  // Surgical mask.
  cv.fillRect(96, 118, 64, 30, '#dfe6ee');
  cv.line(96, 122, 82, 112, 3, '#dfe6ee', 1);
  cv.line(160, 122, 174, 112, 3, '#dfe6ee', 1);
  cv.line(100, 132, 156, 132, 2, '#a9b6c4', 1);
  cv.line(100, 140, 156, 140, 2, '#a9b6c4', 1);
  // Apron stain + tool loop.
  cv.fillRect(104, 208, 40, 26, '#17443f');
  cv.line(150, 214, 176, 240, 4, '#8fa3b8', 0.9);
  return cv;
}

function paintKestrelPortrait() {
  const cv = portraitBadge('#ff2bd6');
  portraitBust(cv, '#d9a06b', '#4a1f5c');
  // Wild magenta spikes.
  const spikes = [
    [70, 60, 12, 30],
    [86, 44, 12, 34],
    [102, 34, 12, 34],
    [118, 28, 14, 36],
    [136, 32, 12, 34],
    [152, 42, 12, 34],
    [168, 56, 12, 30],
    [60, 82, 14, 26],
    [182, 82, 14, 26],
  ];
  for (const [sx, sy, sw, sh] of spikes) {
    cv.fillRect(sx, sy, sw, sh, '#ff2bd6');
    cv.fillRect(sx + 2, sy + 4, sw - 4, 6, '#ff6de4', 0.9);
  }
  cv.fillRect(80, 66, 96, 26, '#c918a6');
  eyesWith(cv, '#22e6ff');
  // Eyeliner + star cheek patch + mic.
  cv.fillRect(92, 90, 32, 3, '#ff2bd6', 0.9);
  cv.fillRect(132, 90, 32, 3, '#ff2bd6', 0.9);
  cv.fillRect(146, 120, 10, 10, '#ffd23f');
  cv.fillRect(142, 124, 18, 2, '#ffd23f');
  cv.fillRect(150, 116, 2, 18, '#ffd23f');
  cv.fillRect(164, 130, 22, 8, '#20242e');
  cv.line(164, 134, 150, 150, 3, '#20242e', 1);
  cv.glowDisc(186, 134, 4, '#22e6ff', 0.9);
  // Collar glowstick.
  cv.line(96, 186, 160, 186, 4, '#ff2bd6', 0.7);
  return cv;
}

function paintChromejawPortrait() {
  const cv = portraitBadge('#ff3548');
  portraitBust(cv, '#c9cdd6', '#191c24');
  // Shaved scalp with chrome inlay + scar.
  cv.disc(128, 84, 46, '#20242e', 0.92);
  cv.fillRect(84, 74, 88, 6, '#9aa4b2', 0.9);
  cv.line(146, 62, 158, 92, 3, '#ff8a8a', 0.8);
  eyesWith(cv, '#ffd23f', 'left');
  // Chromed jaw assembly.
  cv.fillRect(96, 112, 64, 36, '#9aa4b2');
  cv.rectStroke(96, 112, 64, 36, 2, '#5a6478', 1);
  for (let x = 100; x < 158; x += 8) cv.fillRect(x, 116, 3, 18, '#20242e', 0.9);
  cv.line(100, 126, 156, 126, 2, '#d8e2ee', 0.9);
  cv.disc(88, 128, 8, '#6a7488');
  cv.disc(168, 128, 8, '#6a7488');
  cv.glowDisc(88, 128, 3, '#ff3548', 0.9);
  // Armor harness.
  cv.line(96, 200, 128, 232, 8, '#2a2f3c', 1);
  cv.line(160, 200, 128, 232, 8, '#2a2f3c', 1);
  cv.glowDisc(128, 214, 6, '#ff3548', 0.85);
  return cv;
}

function paintK9Portrait() {
  const cv = portraitBadge('#8fa3ff');
  // Robotic hound head: layered steel plates.
  for (let y = 92; y < 176; y += 1) {
    const half = 74 - Math.round((y - 92) * 0.28);
    cv.fillRect(128 - half, y, half * 2, 1, '#2f3644');
  }
  cv.rectStroke(56, 92, 144, 84, 3, '#46506a', 1);
  // Snout + grille.
  cv.fillRect(92, 148, 72, 40, '#20242e');
  cv.line(92, 148, 164, 148, 2, '#46506a', 1);
  for (let x = 98; x < 160; x += 10) cv.fillRect(x, 156, 4, 26, '#12161f', 1);
  cv.line(104, 184, 152, 184, 3, '#9aa4b2', 0.9);
  // Sensor slit eyes.
  cv.fillRect(74, 108, 36, 10, '#12161f');
  cv.fillRect(146, 108, 36, 10, '#12161f');
  cv.glowDisc(92, 113, 6, '#ff3548', 0.95);
  cv.glowDisc(164, 113, 6, '#ff3548', 0.95);
  // Ear plates + antenna.
  cv.fillRect(60, 60, 26, 40, '#39415a');
  cv.fillRect(170, 60, 26, 40, '#39415a');
  cv.line(60, 60, 86, 46, 6, '#46506a', 1);
  cv.line(196, 60, 170, 46, 6, '#46506a', 1);
  cv.line(196, 66, 206, 30, 3, '#8fa3ff', 0.9);
  cv.glowDisc(207, 27, 4, '#ffd23f', 0.95);
  // Rivets + Arasaka stamp.
  for (let x = 66; x < 192; x += 16) cv.disc(x, 98, 2, '#9aa4b2', 0.9);
  cv.disc(128, 82, 12, '#39415a', 1);
  cv.glowDisc(128, 82, 5, '#ff3548', 0.9);
  drawText(cv, 102, 200, 'K-9', '#8fa3ff', 2, 0.95);
  cv.line(40, 236, 108, 236, 4, '#2f3644', 1);
  cv.line(148, 236, 216, 236, 4, '#2f3644', 1);
  return cv;
}

/* ==========================================================================
 * Campaign bundle (spec Section 4.A — every field mirrors CampaignExportBundle)
 * ======================================================================== */

const clone = (value) => JSON.parse(JSON.stringify(value));

function starterTemplate(presetId, templateId) {
  const preset = STARTER_TEMPLATES.find((t) => t.id === presetId);
  if (!preset) throw new Error(`Missing starter template ${presetId}`);
  return {
    id: templateId,
    campaignId: CAMPAIGN_ID,
    name: preset.name,
    category: preset.category,
    description: preset.description,
    schema: clone(preset.schema),
    isPreset: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

const THREAT_TEMPLATE = {
  id: 'cpr-tpl-threat',
  campaignId: CAMPAIGN_ID,
  name: 'Threat Profile',
  category: 'npc',
  description:
    'Adversary sheet for Cyberpunk RED one-shots: role, armor, the ten stats, HP pool, attacks, mounted cyberware and post-fight loot. Rules-free containers — tune the numbers to your table.',
  schema: [
    {
      id: 'profile',
      title: 'Threat Profile',
      columns: 2,
      fields: [
        {
          key: 'threat_role',
          label: 'Threat Role',
          type: 'select',
          options: [
            'Solo',
            'Bruiser',
            'Netrunner',
            'Trauma Team',
            'Combat Drone',
            'Fixer',
            'Cyberpsycho',
            'Bodyguard',
          ],
        },
        { key: 'affiliation', label: 'Affiliation', type: 'text' },
        {
          key: 'rating',
          label: 'Rating',
          type: 'select',
          options: ['Minor', 'Standard', 'Elite', 'Boss'],
        },
        { key: 'armor', label: 'Armor', type: 'number', defaultValue: 0, unit: 'SP' },
      ],
    },
    {
      id: 'stats',
      title: 'Combat Stats',
      columns: 3,
      fields: [
        { key: 'int', label: 'INT', type: 'number', defaultValue: 2 },
        { key: 'ref', label: 'REF', type: 'number', defaultValue: 2 },
        { key: 'dex', label: 'DEX', type: 'number', defaultValue: 2 },
        { key: 'tech', label: 'TECH', type: 'number', defaultValue: 2 },
        { key: 'cool', label: 'COOL', type: 'number', defaultValue: 2 },
        { key: 'will', label: 'WILL', type: 'number', defaultValue: 2 },
        { key: 'luck', label: 'LUCK', type: 'number', defaultValue: 2 },
        { key: 'move', label: 'MOVE', type: 'number', defaultValue: 2 },
        { key: 'body', label: 'BODY', type: 'number', defaultValue: 2 },
        { key: 'emp', label: 'EMP', type: 'number', defaultValue: 2 },
      ],
    },
    {
      id: 'resources',
      title: 'Hits & Threat',
      columns: 2,
      fields: [
        { key: 'hp', label: 'HP', type: 'resource', defaultValue: { current: 30, max: 30 } },
        { key: 'initiative', label: 'Initiative', type: 'dice_expr', defaultValue: '1d10+REF' },
      ],
    },
    {
      id: 'attacks',
      title: 'Attacks & Cyberware',
      columns: 1,
      fields: [
        { key: 'attacks', label: 'Attacks', type: 'textarea', placeholder: 'Weapon, damage, range.' },
        { key: 'cyberware', label: 'Installed Cyberware', type: 'inventory', defaultValue: [] },
        { key: 'loot', label: 'Carried Loot', type: 'inventory', defaultValue: [] },
      ],
    },
    {
      id: 'notes',
      title: 'Notes',
      columns: 1,
      fields: [{ key: 'notes', label: 'Battle Notes', type: 'textarea' }],
    },
  ],
  isPreset: false,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const FACTION_TEMPLATE = {
  id: 'cpr-tpl-faction',
  campaignId: CAMPAIGN_ID,
  name: 'Faction Dossier',
  category: 'faction',
  description:
    'Corp, gang or fixer-cartel dossier: reach, headquarters, public face, income, allies, enemies and the GM-only secrets layer for Night City power games.',
  schema: [
    {
      id: 'identity',
      title: 'Public Face',
      columns: 2,
      fields: [
        {
          key: 'reach',
          label: 'Reach',
          type: 'select',
          options: ['Neighborhood', 'Citywide', 'Regional', 'Global'],
        },
        { key: 'hq', label: 'Headquarters', type: 'text' },
        { key: 'face', label: 'Public Face', type: 'text' },
        { key: 'income', label: 'Monthly Income', type: 'number', unit: 'eurodollars' },
      ],
    },
    {
      id: 'agenda',
      title: 'Agenda & Assets',
      columns: 1,
      fields: [
        { key: 'goals', label: 'Goals', type: 'textarea' },
        { key: 'assets_pool', label: 'Favor Pool', type: 'resource', defaultValue: { current: 5, max: 10 } },
        { key: 'allies', label: 'Allies', type: 'tags', defaultValue: [] },
        { key: 'enemies', label: 'Enemies', type: 'tags', defaultValue: [] },
        { key: 'assets', label: 'Material Assets', type: 'inventory', defaultValue: [] },
      ],
    },
    {
      id: 'gm',
      title: 'GM Eyes Only',
      columns: 1,
      fields: [
        { key: 'secrets', label: 'Secrets', type: 'textarea' },
        { key: 'hooks', label: 'Adventure Hooks', type: 'textarea' },
      ],
    },
  ],
  isPreset: false,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const ASSET_DEFS = [
  { id: 'cpr-asset-map-kabuki', name: 'kabuki-sector-1600x900.png', width: 1600, height: 900, paint: paintKabukiSector },
  { id: 'cpr-asset-map-alleyway', name: 'afterlife-alleyway-ambush-1600x900.png', width: 1600, height: 900, paint: paintAfterlifeAlleyway },
  { id: 'cpr-asset-map-vault', name: 'kiroshi-sub-basement-vault-1600x900.png', width: 1600, height: 900, paint: paintKiroshiVault },
  { id: 'cpr-asset-portrait-vex', name: 'vex-zerocool-256x256.png', width: 256, height: 256, paint: paintVexPortrait },
  { id: 'cpr-asset-portrait-brick', name: 'brick-256x256.png', width: 256, height: 256, paint: paintBrickPortrait },
  { id: 'cpr-asset-portrait-docnova', name: 'doc-nova-256x256.png', width: 256, height: 256, paint: paintDocNovaPortrait },
  { id: 'cpr-asset-portrait-kestrel', name: 'kestrel-256x256.png', width: 256, height: 256, paint: paintKestrelPortrait },
  { id: 'cpr-asset-portrait-chromejaw', name: 'chromejaw-razor-256x256.png', width: 256, height: 256, paint: paintChromejawPortrait },
  { id: 'cpr-asset-portrait-k9', name: 'arasaka-k9-unit-256x256.png', width: 256, height: 256, paint: paintK9Portrait },
];

function buildAssets() {
  const pngs = [];
  for (const def of ASSET_DEFS) {
    const canvas = def.paint();
    const png = encodePng(canvas);
    const decoded = decodePng(png, def.id);
    if (decoded.width !== def.width || decoded.height !== def.height) {
      throw new Error(`${def.id}: encoded ${decoded.width}x${decoded.height}, expected ${def.width}x${def.height}`);
    }
    // Magic-byte parity with hasValidImageSignature('image/png', header).
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
      throw new Error(`${def.id}: PNG signature mismatch`);
    }
    pngs.push({ ...def, png });
  }

  const assets = pngs.map(({ id, name, png }) => ({
    id,
    campaignId: CAMPAIGN_ID,
    uploaderUserId: null,
    originalName: name,
    mimeType: 'image/png',
    sizeBytes: png.length,
    storageRelPath: `${CAMPAIGN_ID}/${id}.png`,
    createdAt: NOW_ISO,
    archivePath: `assets/${id}.png`,
  }));

  return { pngs, assets };
}

function crewEntity(id, name, portraitId, data, tags, gmNotes) {
  return {
    id,
    campaignId: CAMPAIGN_ID,
    templateId: 'cpr-tpl-neon-streetrunner',
    ownerUserId: null,
    name,
    category: 'character',
    portraitAssetId: portraitId,
    data,
    gmNotes,
    tags,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function threatEntity(id, name, portraitId, data, tags, gmNotes) {
  return {
    id,
    campaignId: CAMPAIGN_ID,
    templateId: 'cpr-tpl-threat',
    ownerUserId: null,
    name,
    category: 'npc',
    portraitAssetId: portraitId,
    data,
    gmNotes,
    tags,
    visibilityMode: 'gm_only',
    visibleOnDisplay: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function buildEntities() {
  return [
    crewEntity(
      'cpr-ent-vex',
      'Vex "ZeroCool"',
      'cpr-asset-portrait-vex',
      {
        handle: 'ZeroCool',
        role: 'Netrunner',
        pronouns: 'they/them',
        concept: 'Ex-Kiroshi black-hat who jacked the redline chip mid-heist and never logged out clean.',
        int: 9,
        ref: 7,
        dex: 6,
        tech: 8,
        cool: 5,
        will: 6,
        luck: 3,
        move: 5,
        body: 3,
        emp: 4,
        humanity: { current: 38, max: 61 },
        hp: { current: 22, max: 22 },
        cyberware: [
          { id: 'cpr-inv-vex-1', name: 'Mk. IV custom cyberdeck', quantity: 1, weight: 2.5, equipped: true, notes: 'Still wearing Kiroshi ICE scars' },
          { id: 'cpr-inv-vex-2', name: 'Neural link (slot 4)', quantity: 1, equipped: true },
          { id: 'cpr-inv-vex-3', name: 'Kiroshi Optics Mk. III (stolen)', quantity: 1, equipped: true },
        ],
        gear: [
          { id: 'cpr-inv-vex-4', name: 'Guntech Smart Pistol', quantity: 1, weight: 1.2, equipped: true },
          { id: 'cpr-inv-vex-5', name: 'Trauma medpatch', quantity: 4, weight: 0.1 },
          { id: 'cpr-inv-vex-6', name: 'Redline data chip', quantity: 1, notes: 'The reason half of Kabuki wants them dead' },
        ],
        street_cred: 7,
        reputation: 'Ghost of the Net — Kiroshi flags their ghost-ID on sight.',
        contacts: 'Doc Nova (ripper); "Mama" Kwan (fixer); Sgt. Alvarez (NCPD, off-books).',
        notes: 'Hands shake when offline. Says the chip hums louder at night.',
      },
      ['crew', 'netrunner', 'hot-pursuit'],
      'The chip pays out big on the black market — but selling it paints a target on the whole crew.',
    ),
    crewEntity(
      'cpr-ent-brick',
      'Brick',
      'cpr-asset-portrait-brick',
      {
        handle: 'Brick',
        role: 'Solo',
        pronouns: 'he/him',
        concept: 'Gangers-turned-enforcer with subdermal armor, a soft spot for street kids and a very loud revolver.',
        int: 5,
        ref: 6,
        dex: 5,
        tech: 4,
        cool: 7,
        will: 6,
        luck: 4,
        move: 5,
        body: 9,
        emp: 3,
        humanity: { current: 24, max: 54 },
        hp: { current: 40, max: 40 },
        cyberware: [
          { id: 'cpr-inv-brick-1', name: 'Dermal plating (SP 12)', quantity: 1, equipped: true },
          { id: 'cpr-inv-brick-2', name: 'Reinforced tendons', quantity: 1, equipped: true },
          { id: 'cpr-inv-brick-3', name: 'Chromed fist knuckles', quantity: 1, equipped: true },
        ],
        gear: [
          { id: 'cpr-inv-brick-4', name: 'Predator .50 revolver', quantity: 1, weight: 3.1, equipped: true },
          { id: 'cpr-inv-brick-5', name: 'Gao-Solos SMG', quantity: 1, weight: 4.4 },
          { id: 'cpr-inv-brick-6', name: 'Frag grenade', quantity: 2, weight: 0.5 },
        ],
        street_cred: 6,
        reputation: 'Two stories tall, half the patience.',
        contacts: 'Afterlife bar staff; 6th Street alumni he avoids.',
        notes: 'Carries the crew exit plan taped inside his duster.',
      },
      ['crew', 'solo', 'muscle'],
      'Owes the Afterlife bouncer a favor; will not start jobs on club turf.',
    ),
    crewEntity(
      'cpr-ent-docnova',
      'Doc Nova',
      'cpr-asset-portrait-docnova',
      {
        handle: 'Doc Nova',
        role: 'Medtech',
        pronouns: 'she/her',
        concept: 'Back-alley ripperdoc who patches the crew cheaper than Trauma Team and asks fewer questions.',
        int: 8,
        ref: 6,
        dex: 6,
        tech: 9,
        cool: 6,
        will: 8,
        luck: 4,
        move: 4,
        body: 5,
        emp: 7,
        humanity: { current: 52, max: 66 },
        hp: { current: 27, max: 27 },
        cyberware: [
          { id: 'cpr-inv-nova-1', name: 'Militech Precision Optic', quantity: 1, equipped: true },
          { id: 'cpr-inv-nova-2', name: 'Data lock', quantity: 1, equipped: true },
          { id: 'cpr-inv-nova-3', name: 'Bio-monitor', quantity: 1, equipped: true },
        ],
        gear: [
          { id: 'cpr-inv-nova-4', name: 'Trauma scanner', quantity: 1, weight: 1.8, equipped: true },
          { id: 'cpr-inv-nova-5', name: 'Synth-flesh kit', quantity: 4, weight: 0.4 },
          { id: 'cpr-inv-nova-6', name: 'Bulldog 6 heavy revolver', quantity: 1, weight: 2.2 },
        ],
        street_cred: 8,
        reputation: 'If it still has a pulse, Nova can keep it.',
        contacts: 'Clinic 18 nurses; a Kiroshi supply diver on payroll.',
        notes: 'Only ripperdoc Vex trusts not to jack the deck.',
      },
      ['crew', 'medtech', 'support'],
      'Keep her clinic out of the crossfire; she is the crew’s only respawn.',
    ),
    crewEntity(
      'cpr-ent-kestrel',
      'Kestrel',
      'cpr-asset-portrait-kestrel',
      {
        handle: 'Kestrel',
        role: 'Media',
        pronouns: 'she/her',
        concept: 'Pirate-net caster streaming Night City’s underbelly live, with enough scandal to blackmailer anyone.',
        int: 7,
        ref: 6,
        dex: 7,
        tech: 6,
        cool: 8,
        will: 5,
        luck: 6,
        move: 6,
        body: 4,
        emp: 6,
        humanity: { current: 44, max: 60 },
        hp: { current: 24, max: 24 },
        cyberware: [
          { id: 'cpr-inv-kes-1', name: 'Vocal modulator', quantity: 1, equipped: true },
          { id: 'cpr-inv-kes-2', name: 'Subvocal mic array', quantity: 1, equipped: true },
          { id: 'cpr-inv-kes-3', name: 'Cockpit boost (reflex coprocessor)', quantity: 1, equipped: true },
        ],
        gear: [
          { id: 'cpr-inv-kes-4', name: 'Magpie cam-drone', quantity: 1, weight: 0.8, equipped: true, notes: 'Live feed, 40 min battery' },
          { id: 'cpr-inv-kes-5', name: 'Armored jacket', quantity: 1, weight: 3.0, equipped: true },
          { id: 'cpr-inv-kes-6', name: 'Hold-out pistol', quantity: 1, weight: 0.6 },
        ],
        street_cred: 9,
        reputation: 'The only crew that shows corpo crime with timestamps.',
        contacts: 'New Media Collective; a Mox leader who owes her a story.',
        notes: 'If her stream dies mid-job, assume the worst.',
      },
      ['crew', 'media', 'eyes-and-ears'],
      'Her raw footage from the market heist is the crew’s insurance file.',
    ),
    threatEntity(
      'cpr-ent-chromejaw',
      'Chromejaw Razor',
      'cpr-asset-portrait-chromejaw',
      {
        threat_role: 'Solo',
        affiliation: 'Kiroshi black ops (plausible deniability)',
        rating: 'Elite',
        armor: 16,
        int: 6,
        ref: 9,
        dex: 8,
        tech: 5,
        cool: 9,
        will: 7,
        luck: 5,
        move: 8,
        body: 8,
        emp: 2,
        hp: { current: 38, max: 38 },
        initiative: '1d10+9',
        attacks: 'Smart SMG 3-round burst (7d6+1, guided); mono-katana when cornered (4d6+2, AP).',
        cyberware: [
          { id: 'cpr-inv-cj-1', name: 'Air-gapped Sandevistan', quantity: 1, equipped: true },
          { id: 'cpr-inv-cj-2', name: 'Gorilla arms', quantity: 1, equipped: true },
          { id: 'cpr-inv-cj-3', name: 'Chrome jaw + target launcher', quantity: 1, equipped: true },
        ],
        loot: [
          { id: 'cpr-inv-cj-4', name: 'Kiroshi bay keycard', quantity: 1 },
          { id: 'cpr-inv-cj-5', name: 'Corpo credstick', quantity: 1, notes: '€$500 untraceable' },
        ],
        notes: 'Talking buys thirty seconds. He always counts them.',
      },
      ['threat', 'kiroshi', 'solo'],
      'Wants the redline chip recovered intact. Holds Loader Bay 3 as an overwatch post — players stay blind to him until the alley fog is pushed back.',
    ),
    threatEntity(
      'cpr-ent-k9',
      'Arasaka K-9 Unit',
      'cpr-asset-portrait-k9',
      {
        threat_role: 'Combat Drone',
        affiliation: 'Arasaka counter-intrusion detail',
        rating: 'Standard',
        armor: 21,
        int: 3,
        ref: 9,
        dex: 9,
        tech: 6,
        cool: 2,
        will: 2,
        luck: 0,
        move: 9,
        body: 7,
        emp: 0,
        hp: { current: 28, max: 28 },
        initiative: '2d6+9',
        attacks: 'Taser fangs (2d6+2 + stun); belly-mounted MG (6d6, suppressive).',
        cyberware: [
          { id: 'cpr-inv-k9-1', name: 'Thermal + motion tracker suite', quantity: 1, equipped: true },
          { id: 'cpr-inv-k9-2', name: 'Hydraulic jaw servos', quantity: 1, equipped: true },
        ],
        loot: [
          { id: 'cpr-inv-k9-3', name: 'Military-grade sensor core', quantity: 1, notes: 'Fences for €$1,200 if wiped' },
        ],
        notes: 'Docked, cold, and loud only after the vault seal trips.',
      },
      ['threat', 'arasaka', 'drone'],
      'Patrols the vault sub-basement. If the crew pries Kiroshi’s door, the seal pings Arasaka and the K-9 wakes before they reach the street.',
    ),
  ];
}

function buildScenes() {
  return [
    {
      id: 'cpr-scene-kabuki',
      campaignId: CAMPAIGN_ID,
      parentSceneId: null,
      name: 'Kabuki Sector',
      mapType: 'world',
      width: 1600,
      height: 900,
      backgroundColor: '#04060d',
      backgroundAssetId: 'cpr-asset-map-kabuki',
      grid: {
        type: 'none',
        cellSize: 64,
        offsetX: 0,
        offsetY: 0,
        color: '#1c2740',
        opacity: 0.35,
        snap: false,
        showCoordinates: false,
      },
      fog: { enabled: false, defaultHidden: false, operations: [] },
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
      sortOrder: 0,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      id: 'cpr-scene-alleyway',
      campaignId: CAMPAIGN_ID,
      parentSceneId: 'cpr-scene-kabuki',
      name: 'Afterlife Alleyway Ambush',
      mapType: 'battle',
      width: 1600,
      height: 900,
      backgroundColor: '#05070f',
      backgroundAssetId: 'cpr-asset-map-alleyway',
      grid: {
        type: 'square',
        cellSize: 50,
        offsetX: 0,
        offsetY: 0,
        color: '#38bdf8',
        opacity: 0.28,
        snap: true,
        showCoordinates: true,
      },
      fog: {
        enabled: true,
        defaultHidden: true,
        operations: [
          {
            id: 'cpr-fog-alley-entrance',
            mode: 'reveal',
            shape: 'rect',
            x: 50,
            y: 200,
            width: 650,
            height: 500,
          },
        ],
      },
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
      sortOrder: 1,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      id: 'cpr-scene-vault',
      campaignId: CAMPAIGN_ID,
      parentSceneId: 'cpr-scene-kabuki',
      name: 'Kiroshi Sub-Basement Vault',
      mapType: 'battle',
      width: 1600,
      height: 900,
      backgroundColor: '#07090f',
      backgroundAssetId: 'cpr-asset-map-vault',
      grid: {
        type: 'square',
        cellSize: 50,
        offsetX: 0,
        offsetY: 0,
        color: '#22e6ff',
        opacity: 0.26,
        snap: true,
        showCoordinates: true,
      },
      fog: {
        enabled: true,
        defaultHidden: true,
        operations: [
          {
            id: 'cpr-fog-vault-airlock',
            mode: 'reveal',
            shape: 'rect',
            x: 50,
            y: 300,
            width: 350,
            height: 300,
          },
        ],
      },
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
      sortOrder: 2,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ];
}

function buildTokens() {
  const token = (id, sceneId, entityId, name, imageAssetId, x, y, color, visibilityMode, visibleOnDisplay) => ({
    id,
    campaignId: CAMPAIGN_ID,
    sceneId,
    entityId,
    ownerUserId: null,
    name,
    imageAssetId,
    x,
    y,
    sizeCells: 1,
    rotation: 0,
    color,
    showLabel: true,
    locked: false,
    visibilityMode,
    visibleOnDisplay,
    meta: {},
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });

  return [
    token('cpr-tok-vex', 'cpr-scene-alleyway', 'cpr-ent-vex', 'Vex "ZeroCool"', 'cpr-asset-portrait-vex', 225, 325, '#22e6ff', 'all_players', true),
    token('cpr-tok-brick', 'cpr-scene-alleyway', 'cpr-ent-brick', 'Brick', 'cpr-asset-portrait-brick', 425, 375, '#ff8a3d', 'all_players', true),
    token('cpr-tok-docnova', 'cpr-scene-alleyway', 'cpr-ent-docnova', 'Doc Nova', 'cpr-asset-portrait-docnova', 275, 525, '#3aff7a', 'all_players', true),
    token('cpr-tok-kestrel', 'cpr-scene-alleyway', 'cpr-ent-kestrel', 'Kestrel', 'cpr-asset-portrait-kestrel', 175, 425, '#ff2bd6', 'all_players', true),
    // all_players on purpose: the alley fog is what hides him (spec §1 invariant 2).
    token('cpr-tok-chromejaw', 'cpr-scene-alleyway', 'cpr-ent-chromejaw', 'Chromejaw Razor', 'cpr-asset-portrait-chromejaw', 1125, 425, '#ff3548', 'all_players', true),
    token('cpr-tok-k9', 'cpr-scene-vault', 'cpr-ent-k9', 'Arasaka K-9 Unit', 'cpr-asset-portrait-k9', 925, 475, '#8fa3ff', 'gm_only', false),
  ];
}

function buildPins() {
  return [
    {
      id: 'cpr-pin-alleyway',
      campaignId: CAMPAIGN_ID,
      sceneId: 'cpr-scene-kabuki',
      x: 366,
      y: 475,
      label: 'Afterlife Alleyway',
      description: 'Side-street ambush zone. The crew went dark here twenty minutes into the redline job.',
      icon: 'door',
      color: '#ff3548',
      linkType: 'scene',
      targetSceneId: 'cpr-scene-alleyway',
      targetEntityId: null,
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
      createdAt: NOW_ISO,
    },
    {
      id: 'cpr-pin-vault',
      campaignId: CAMPAIGN_ID,
      sceneId: 'cpr-scene-kabuki',
      x: 1183,
      y: 280,
      label: 'Kiroshi Sub-Basement',
      description: 'GM staging: vault breach, Arasaka patrol routes, the chip’s original cage.',
      icon: 'lock',
      color: '#22e6ff',
      linkType: 'scene',
      targetSceneId: 'cpr-scene-vault',
      targetEntityId: null,
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
      createdAt: NOW_ISO,
    },
  ];
}

function buildTurnTracker() {
  const entry = (id, label, initiative, entityId, tokenId, visibleToPlayers, active) => ({
    id,
    label,
    initiative,
    entityId,
    tokenId,
    visibleToPlayers,
    active,
  });

  return {
    round: 1,
    visibleToPlayers: true,
    visibleOnDisplay: true,
    entries: [
      entry('cpr-turn-1', 'Chromejaw Razor', 22, 'cpr-ent-chromejaw', 'cpr-tok-chromejaw', false, true),
      entry('cpr-turn-2', 'Vex "ZeroCool"', 19, 'cpr-ent-vex', 'cpr-tok-vex', true, false),
      entry('cpr-turn-3', 'Kestrel', 17, 'cpr-ent-kestrel', 'cpr-tok-kestrel', true, false),
      entry('cpr-turn-4', 'Arasaka K-9 Unit', 16, 'cpr-ent-k9', 'cpr-tok-k9', false, false),
      entry('cpr-turn-5', 'Brick', 13, 'cpr-ent-brick', 'cpr-tok-brick', true, false),
      entry('cpr-turn-6', 'Doc Nova', 11, 'cpr-ent-docnova', 'cpr-tok-docnova', true, false),
    ],
  };
}

function buildBundle(assets) {
  return {
    version: 1,
    exportedAt: NOW_ISO,
    campaign: {
      id: CAMPAIGN_ID,
      name: 'Redline at Kabuki Market',
      description:
        'A Cyberpunk RED starter one-shot in Night City’s Kabuki Market: the crew jacked a redline data chip out of a Kiroshi courier, and now a corpo solo is closing the alley around them. Ships with three linked scenes, six populated entities, custom maps, portraits and a round-1 initiative to drop straight into.',
      ownerGmId: 'cpr-demo-gm',
      activeSceneId: 'cpr-scene-alleyway',
      settings: { allowPlayerMapBrowse: true, allowPlayerDrawing: false },
      turnTracker: buildTurnTracker(),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    templates: [
      starterTemplate('preset-minimal-homebrew', 'cpr-tpl-minimal-homebrew'),
      starterTemplate('preset-neon-streetrunner', 'cpr-tpl-neon-streetrunner'),
      starterTemplate('preset-high-fantasy-adventurer', 'cpr-tpl-high-fantasy-adventurer'),
      THREAT_TEMPLATE,
      FACTION_TEMPLATE,
    ],
    entities: buildEntities(),
    scenes: buildScenes(),
    tokens: buildTokens(),
    drawings: [],
    pins: buildPins(),
    assets,
  };
}

/* ==========================================================================
 * Bundle static validation (mirrors the checks importCampaignZip performs)
 * ======================================================================== */

function validateBundle(bundle) {
  const fail = (message) => {
    throw new Error(`bundle invalid: ${message}`);
  };
  if (bundle.version !== 1) fail('version must be 1');
  if (bundle.campaign.activeSceneId !== 'cpr-scene-alleyway') fail('activeSceneId mismatch');
  if (bundle.scenes.length !== 3) fail('expected 3 scenes');
  if (bundle.entities.length !== 6) fail('expected 6 entities');
  if (bundle.pins.length !== 2) fail('expected 2 pins');
  if (bundle.assets.length !== 9) fail('expected 9 assets');
  if (bundle.tokens.length !== 6) fail('expected 6 tokens');

  const sceneIds = new Set(bundle.scenes.map((s) => s.id));
  for (const scene of bundle.scenes) {
    if (scene.parentSceneId && !sceneIds.has(scene.parentSceneId)) fail(`scene ${scene.id}: dangling parent`);
    if (scene.parentSceneId === scene.id) fail(`scene ${scene.id}: self parent`);
    if (!['none', 'square', 'hex_pointy', 'hex_flat'].includes(scene.grid.type)) fail(`scene ${scene.id}: bad grid`);
    if (!Array.isArray(scene.fog.operations)) fail(`scene ${scene.id}: fog operations missing`);
  }
  const entityIds = new Set(bundle.entities.map((e) => e.id));
  const templateIds = new Set(bundle.templates.map((t) => t.id));
  const assetIds = new Set(bundle.assets.map((a) => a.id));
  for (const entity of bundle.entities) {
    if (entity.templateId && !templateIds.has(entity.templateId)) fail(`entity ${entity.id}: bad template`);
    if (entity.portraitAssetId && !assetIds.has(entity.portraitAssetId)) fail(`entity ${entity.id}: bad portrait`);
  }
  const tokenIds = new Set(bundle.tokens.map((t) => t.id));
  for (const t of bundle.tokens) {
    if (!sceneIds.has(t.sceneId)) fail(`token ${t.id}: bad scene`);
    if (t.entityId && !entityIds.has(t.entityId)) fail(`token ${t.id}: bad entity`);
    if (t.imageAssetId && !assetIds.has(t.imageAssetId)) fail(`token ${t.id}: bad image`);
  }
  for (const p of bundle.pins) {
    if (!sceneIds.has(p.sceneId)) fail(`pin ${p.id}: bad scene`);
    if (p.linkType === 'scene' && !sceneIds.has(p.targetSceneId)) fail(`pin ${p.id}: bad target`);
    if (p.linkType === 'entity' && !entityIds.has(p.targetEntityId)) fail(`pin ${p.id}: bad target`);
  }
  for (const a of bundle.assets) {
    if (!/^assets\/[a-zA-Z0-9_.-]+\.png$/.test(a.archivePath)) fail(`asset ${a.id}: bad archivePath`);
    if (a.mimeType !== 'image/png') fail(`asset ${a.id}: bad mime`);
  }
  const tracker = bundle.campaign.turnTracker;
  if (tracker.round !== 1 || tracker.entries.length !== 6) fail('turnTracker shape');
  for (const e of tracker.entries) {
    if (!entityIds.has(e.entityId)) fail(`turn entry ${e.id}: bad entity`);
    if (!tokenIds.has(e.tokenId)) fail(`turn entry ${e.id}: bad token`);
  }

  // Fog invariant from spec §1: Chromejaw sits inside unrevealed alley fog,
  // the crew sits inside the revealed entrance.
  const alley = bundle.scenes.find((s) => s.id === 'cpr-scene-alleyway');
  const [reveal] = alley.fog.operations;
  const inReveal = (x, y) =>
    x >= reveal.x && x <= reveal.x + reveal.width && y >= reveal.y && y <= reveal.y + reveal.height;
  if (inReveal(1125, 425)) fail('Chromejaw token must sit inside alley fog');
  for (const [x, y] of [
    [225, 325],
    [425, 375],
    [275, 525],
    [175, 425],
  ]) {
    if (!inReveal(x, y)) fail(`crew position (${x},${y}) outside revealed entrance`);
  }
}

/* ==========================================================================
 * Main
 * ======================================================================== */

async function main() {
  const { pngs, assets } = buildAssets();
  const bundle = buildBundle(assets);
  validateBundle(bundle);

  const json = `${JSON.stringify(bundle, null, 2)}\n`;

  const zip = new JSZip();
  zip.file('campaign.json', json, { date: ZIP_DATE });
  // Pre-create the folder entry with the pinned date; otherwise JSZip
  // auto-creates it with `new Date()` and the archive stops being reproducible.
  zip.file('assets/', null, { dir: true, date: ZIP_DATE });
  for (const { id, png } of pngs) {
    zip.file(`assets/${id}.png`, png, { date: ZIP_DATE });
  }

  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  if (zipBuffer.length < 100_000 || zipBuffer.length > 400_000) {
    throw new Error(
      `bundle size ${zipBuffer.length} bytes is outside the 100000..400000 window — retune asset detail`,
    );
  }

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, zipBuffer);

  // Round-trip audit of the bytes actually on disk.
  const { readFileSync } = await import('node:fs');
  const onDisk = readFileSync(outputPath);
  const repacked = await JSZip.loadAsync(onDisk);
  const manifest = JSON.parse(await repacked.files['campaign.json'].async('string'));
  if (manifest.version !== 1) throw new Error('re-read manifest version mismatch');
  let checkedAssets = 0;
  for (const asset of manifest.assets) {
    const bytes = await repacked.files[asset.archivePath].async('nodebuffer');
    const decoded = decodePng(bytes, asset.archivePath);
    if (decoded.width * decoded.height <= 0 || bytes.length !== asset.sizeBytes) {
      throw new Error(`${asset.archivePath}: size/decode mismatch`);
    }
    checkedAssets += 1;
  }

  console.log(`bundled ${outputPath.replace(`${repoRoot}/`, '')}`);
  for (const { id, png } of pngs) {
    console.log(`  ${id}: ${png.length.toLocaleString('en-US')} bytes PNG`);
  }
  console.log(`  campaign.json: ${json.length.toLocaleString('en-US')} bytes text`);
  console.log(
    `  ${checkedAssets} assets verified (PNG sig + CRC32 + IDAT), zip ${zipBuffer.length.toLocaleString('en-US')} bytes`,
  );
}

main().catch((error) => {
  console.error('generate-demo-campaign failed:', error);
  process.exitCode = 1;
});
