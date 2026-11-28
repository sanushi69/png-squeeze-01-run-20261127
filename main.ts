// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Approach (from the kit's own published scale/reference design):
//   * pick the cheapest colour form: palette (<=256 colours, transparent
//     entries first, ordered by count or by luminance), grey / grey+alpha,
//     RGB / RGBA, or grey/RGB with a tRNS key when the only non-opaque
//     pixels are fully transparent in one colour no opaque pixel uses;
//   * pick each scanline's filter per row: fixed filters, the minimum-sum
//     heuristic, the fewest-distinct-byte-pairs heuristic, or brute force
//     (each filter tried and weighed by zlib at level 4 after the 32 KiB
//     already written, smallest kept);
//   * screen every (form, filter choice) with zlib level 6, re-compress the
//     winner at level 9 (default and Z_FILTERED strategies, keep smaller)
//     and write a minimal PNG (IHDR, PLTE, tRNS, IDAT, IEND only).
// Deterministic: no clock, no randomness, fixed iteration order.
import { createDeflate, deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const BRUTE_CONTEXT = 32768;

// ---- CRC32 ----
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer | Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---- PNG filters ----
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  for (let i = 0; i < stride; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred: number;
    if (t === 0) pred = 0;
    else if (t === 1) pred = a;
    else if (t === 2) pred = b;
    else if (t === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[i] = (cur[i] - pred) & 0xff;
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v > 127 ? 256 - v : v;
  }
  return s;
}
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row: Uint8Array): number {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---- PNG decode (input is a stored RGBA PNG, filters handled generally) ----
function decodePng(buf: Buffer): Uint8Array {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (width !== W || height !== H || bitDepth !== 8) {
    throw new Error(`unexpected image ${width}x${height} depth ${bitDepth} type ${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * bpp;
  const rgba = new Uint8Array(W * H * 4);
  let prev = new Uint8Array(stride);
  let src = 0;
  for (let y = 0; y < H; y++) {
    const f = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const v = row[i];
      let r: number;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else r = v + paeth(a, b, c);
      cur[i] = r & 0xff;
    }
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (colorType === 6) {
        rgba[o] = cur[x * 4];
        rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2];
        rgba[o + 3] = cur[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = cur[x * 3];
        rgba[o + 1] = cur[x * 3 + 1];
        rgba[o + 2] = cur[x * 3 + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = cur[x * 2];
        rgba[o + 1] = cur[x * 2];
        rgba[o + 2] = cur[x * 2];
        rgba[o + 3] = cur[x * 2 + 1];
      } else {
        rgba[o] = cur[x];
        rgba[o + 1] = cur[x];
        rgba[o + 2] = cur[x];
        rgba[o + 3] = 255;
      }
    }
    prev = cur;
  }
  return rgba;
}

// ---- Image analysis ----
interface Colour {
  key: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  counts.forEach((count, key) => {
    colours.push({
      key,
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      count,
    });
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) that tRNS can key, or null.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[i] : (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] !== 255) continue;
    const v = grey ? rgba[i] : (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key)!;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    filters: order === 'luminance' ? [0, 'minsum', 'brute'] : [0],
  };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = ct === 0 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---- Filter a whole form once per row, once per filter choice, in one pass ----
type Choice = number | string;
function screenForm(form: Form): { data: Uint8Array; bytes: number } {
  const stride = W * form.bpp;
  const size = H * (stride + 1);
  const choices = form.filters;
  const outs: Uint8Array[] = choices.map(() => new Uint8Array(size));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const trialRow = new Uint8Array(stride + 1); // filter byte + row, for brute
  const chunkBytes =
    (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

  for (let y = 0; y < H; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, form.bpp, trial[t]);
    for (let ci = 0; ci < choices.length; ci++) {
      const choice = choices[ci];
      let t: number;
      if (typeof choice === 'number') {
        t = choice;
      } else if (choice === 'minsum') {
        t = 0;
        let best = Infinity;
        for (let k = 0; k < 5; k++) {
          const s = signedSum(trial[k]);
          if (s < best) {
            best = s;
            t = k;
          }
        }
      } else if (choice === 'pairs') {
        t = 0;
        let best = Infinity;
        for (let k = 0; k < 5; k++) {
          const s = pairsOf(trial[k]);
          if (s < best) {
            best = s;
            t = k;
          }
        }
      } else {
        // brute: each filter tried, weighed by zlib level 4 after the
        // 32 KiB already written for this choice; smallest kept.
        t = 0;
        let best = Infinity;
        const before = outs[ci].subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        for (let k = 0; k < 5; k++) {
          trialRow[0] = k;
          trialRow.set(trial[k], 1);
          const len = deflateSync(trialRow, { level: 4, memLevel: 9, dictionary: before }).length;
          if (len < best) {
            best = len;
            t = k;
          }
        }
      }
      outs[ci][at] = t;
      outs[ci].set(trial[t], at + 1);
    }
  }

  let bestData: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (let ci = 0; ci < choices.length; ci++) {
    const zlib = deflateSync(outs[ci], { level: 6, memLevel: 8 });
    const bytes = zlib.length + chunkBytes;
    if (bytes < bestBytes) {
      bestBytes = bytes;
      bestData = outs[ci];
    }
  }
  return { data: bestData!, bytes: bestBytes };
}

// Compress with zlib level 9, forcing a new deflate block (Z_SYNC_FLUSH)
// every `split` input bytes: fresh Huffman tables per segment beat zlib's
// own block decisions by ~1-2% on this data. Deterministic: split points
// are fixed byte offsets, never the clock.
function deflateSplit(data: Uint8Array, split: number, strategy: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    let pos = 0;
    const step = (): void => {
      if (pos >= data.length) {
        d.end();
        return;
      }
      const end = Math.min(data.length, pos + split);
      d.write(Buffer.from(data.subarray(pos, end)), () => {
        if (end < data.length) {
          d.flush(zlibConstants.Z_SYNC_FLUSH, () => {
            pos = end;
            step();
          });
        } else {
          pos = end;
          step();
        }
      });
    };
    step();
  });
}

// ---- Encode RGBA to a minimal PNG ----
async function encodePng(rgba: Uint8Array): Promise<Buffer> {
  let best: { form: Form; data: Uint8Array } | null = null;
  let bestBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const { data, bytes } = screenForm(form);
    if (bytes < bestBytes) {
      bestBytes = bytes;
      best = { form, data };
    }
  }
  const { form, data } = best!;
  // Final compression at level 9: one-shot (default and Z_FILTERED) and
  // block-split variants; keep the smallest stream.
  const candidates: Buffer[] = [
    deflateSync(data, { level: 9, memLevel: 9 }),
    deflateSync(data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED }),
  ];
  for (const [split, strategy] of [
    [262144, zlibConstants.Z_DEFAULT_STRATEGY],
    [393216, zlibConstants.Z_DEFAULT_STRATEGY],
    [524288, zlibConstants.Z_DEFAULT_STRATEGY],
    [262144, zlibConstants.Z_FILTERED],
  ] as const) {
    candidates.push(await deflateSplit(data, split, strategy));
  }
  let idat = candidates[0];
  for (const c of candidates) if (c.length < idat.length) idat = c;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- Main: one run answers every instance in /input ----
async function main(): Promise<void> {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const rgba = decodePng(readFileSync(join(I, id, 'image.png')));
    const png = await encodePng(rgba);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), png);
  }
}
main();
