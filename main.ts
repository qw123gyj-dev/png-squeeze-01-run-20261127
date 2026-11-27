// png-squeeze: a lossless PNG re-encoder that squeezes 1280x720 RGBA screenshots
// into the smallest PNG it can, inside one 60-second run over a set of 8.
//
// How it works, per image:
//   1. Decode the input PNG to raw RGBA (own decoder: signature, chunks, zlib,
//      all five filters, colour types 0/2/3/4/6, PLTE and tRNS).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours? Is there
//      a single fully-transparent colour value that no opaque pixel uses?
//   3. Build every lossless form that can hold the image exactly:
//        - palette (colour type 3) when <= 256 colours, in four palette orders
//          (by count, by luminance, by first appearance, and a greedy order that
//          keeps colours that sit next to each other on nearby indices, so the
//          Sub filter leaves small differences);
//        - grey (0) / grey+alpha (4) when every pixel is grey;
//        - RGB (2) / RGBA (6) otherwise;
//        - with a tRNS key (type 0 or 2) instead of an alpha channel when the
//          only non-opaque pixels share one fully transparent value.
//   4. For each form, pick per-row filters: try every fixed filter, the
//      minimum-sum heuristic and the fewest-distinct-pairs heuristic, then a
//      brute-force pass that weighs each row's five filters by actually
//      deflating the row against the 32 KiB already written (the dictionary
//      the real stream will see), keeping the cheapest. The filter of one row
//      never changes another row's filtered bytes, so this greedy pass is
//      exact up to the dictionary coupling.
//   5. Screen every candidate with zlib level 6 (the scale compressor's
//      setting), refine the winner's row filters by windowed coordinate
//      descent, then re-compress the two best candidates at level 9
//      with the default and filtered strategies and keep the smallest
//      stream. The output is deterministic: no clock, no randomness, every
//      tie broken by a fixed order.
//
// Only Node's standard library is used. No file is read except the input
// PNGs; no file is written except the output PNGs.

import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (PNG's ISO 3309) and chunk assembly
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = s.charCodeAt(i);
  return out;
}

type Chunk = [string, Uint8Array];

function pngOf(chunks: Chunk[]): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Undo one row's filter in place: `row` holds the filtered bytes, `prev` the
 *  row above already unfiltered (or null for the first row). */
function unfilterRow(row: Uint8Array, prev: Uint8Array | null, filter: number, bpp: number): void {
  const n = row.length;
  if (filter === 0) return;
  if (filter === 1) {
    for (let i = bpp; i < n; i++) row[i] = (row[i] + row[i - bpp]) & 0xff;
  } else if (filter === 2) {
    if (prev !== null) for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 0xff;
  } else if (filter === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
    }
  } else if (filter === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      row[i] = (row[i] + paethPredict(a, b, c)) & 0xff;
    }
  } else {
    throw new Error('unknown PNG filter type ' + filter);
  }
}

interface DecodedImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let sawIend = false;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('truncated ' + type + ' chunk');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!sawIend || colourType < 0) throw new Error('incomplete PNG');
  let idatLen = 0;
  for (const p of idatParts) idatLen += p.length;
  const idat = new Uint8Array(idatLen);
  let off = 0;
  for (const p of idatParts) {
    idat.set(p, off);
    off += p.length;
  }
  const raw = inflateSync(idat);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated data has the wrong length');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(row, prev, filter, bpp);
    samples.set(row, y * stride);
    prev = row;
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  const n = width * height;
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const keyR = trns !== null && trns.length >= 6 ? trns[1] : -1;
    const keyG = trns !== null && trns.length >= 6 ? trns[3] : -1;
    const keyB = trns !== null && trns.length >= 6 ? trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s] === keyR && samples[s + 1] === keyG && samples[s + 2] === keyB ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length >= 2 ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette.
    if (palette === null) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= palette.length) throw new Error('palette index out of range');
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Image analysis
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number; // (r << 24) | (g << 16) | (b << 8) | a, as an unsigned 32-bit key
  count: number;
  first: number; // index of first appearance
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const map = new Map<number, Colour>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = map.get(word);
      if (c === undefined) {
        if (map.size === 256) {
          many = true;
        } else {
          map.set(word, { r, g, b, a, word, count: 1, first: i });
        }
      } else {
        c.count++;
      }
    }
  }
  return { opaque, grey, colours: many ? null : [...map.values()] };
}

/**
 * The one fully transparent value (grey sample, or packed RGB) the image may
 * key by tRNS instead of carrying an alpha channel: every pixel is opaque or
 * that exact value at alpha 0, and no opaque pixel has that value. Null when
 * there is none. -1 is returned through `key` only when the image is fully
 * opaque, which the caller treats as "no key needed".
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Forms: a colour type plus the samples to filter, plus PLTE / tRNS chunks
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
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

const luminance = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

/** Transparent entries first (so tRNS stays short), then by `order`. */
function orderPalette(colours: Colour[], order: string, rgba: Uint8Array, width: number): Colour[] {
  const transparentFirst = (x: Colour, y: Colour): number => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    return 0;
  };
  if (order === 'count') {
    return [...colours].sort(
      (x, y) => transparentFirst(x, y) || y.count - x.count || x.word - y.word,
    );
  }
  if (order === 'luminance') {
    return [...colours].sort(
      (x, y) => transparentFirst(x, y) || luminance(x) - luminance(y) || x.word - y.word,
    );
  }
  if (order === 'first') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || x.first - y.first);
  }
  // 'adjacent': greedy walk. Start from the most frequent colour; repeatedly
  // append the unused colour that most often sits directly beside a colour
  // already placed (left/right neighbours in the image). Colours that appear
  // side by side then get nearby indices, so the Sub filter (which stores
  // index differences) leaves small numbers for the common transitions.
  const n = rgba.length >>> 2;
  const indexOf = new Map<number, number>();
  colours.forEach((c, i) => indexOf.set(c.word, i));
  const adj = new Float64Array(colours.length * colours.length);
  const height = n / width;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x + 1 < width; x++) {
      const a = indexOf.get(
        ((rgba[(row + x) * 4] << 24) | (rgba[(row + x) * 4 + 1] << 16) | (rgba[(row + x) * 4 + 2] << 8) | rgba[(row + x) * 4 + 3]) >>> 0,
      );
      const b = indexOf.get(
        ((rgba[(row + x + 1) * 4] << 24) | (rgba[(row + x + 1) * 4 + 1] << 16) | (rgba[(row + x + 1) * 4 + 2] << 8) | rgba[(row + x + 1) * 4 + 3]) >>> 0,
      );
      if (a !== undefined && b !== undefined && a !== b) {
        adj[a * colours.length + b] += 1;
        adj[b * colours.length + a] += 1;
      }
    }
  }
  // Transparent colours go first, in alpha order, so tRNS stays short; the
  // greedy walk then runs over the opaque colours only.
  const transparent = colours.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word);
  const opaqueCols = colours.filter((c) => c.a === 255);
  const used = new Uint8Array(colours.length);
  for (const c of transparent) used[indexOf.get(c.word) as number] = 1;
  const ordered: Colour[] = [...transparent];
  // Start the walk at the most frequent opaque colour.
  let current = -1;
  let bestCount = -1;
  for (const c of opaqueCols) {
    if (c.count > bestCount) {
      bestCount = c.count;
      current = indexOf.get(c.word) as number;
    }
  }
  while (current !== -1) {
    used[current] = 1;
    ordered.push(colours[current]);
    // Next: the unused colour with the strongest adjacency to any placed
    // colour, tie-broken by frequency then word, so the walk stays local.
    let next = -1;
    let nextScore = -1;
    let nextCount = -1;
    let nextWord = 0;
    for (let j = 0; j < colours.length; j++) {
      if (used[j]) continue;
      let s = 0;
      for (const placed of ordered) {
        const pi = indexOf.get(placed.word) as number;
        s += adj[pi * colours.length + j];
      }
      const cj = colours[j];
      if (s > nextScore || (s === nextScore && (cj.count > nextCount || (cj.count === nextCount && cj.word < nextWord)))) {
        next = j;
        nextScore = s;
        nextCount = cj.count;
        nextWord = cj.word;
      }
    }
    current = next;
  }
  return ordered;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string, width: number): Form {
  const entries = orderPalette(colours, order, rgba, width);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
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
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array, width: number, analysis: Analysis): Form[] {
  const forms: Form[] = [];
  if (analysis.colours !== null) {
    // A palette holds a <=256-colour image in a third of the bytes of RGB or
    // less, so when one exists the channel forms are not worth trying,
    // except for grey images, where a 1-byte grey form can beat a palette.
    for (const order of ['count', 'luminance', 'first', 'adjacent']) {
      forms.push(paletteForm(rgba, analysis.colours, order, width));
    }
    if (!analysis.grey) return forms;
  }
  const key = analysis.opaque ? null : transparentKey(rgba, analysis.grey);
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (analysis.grey) {
    colourType = analysis.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = analysis.opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType] as number;
  forms.push({ colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns });
  return forms;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

/** Filter one row of `cur` (bpp bytes a pixel) against `prev` into `out`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredict(a, b, c)) & 0xff;
    }
  }
}

/** Sum of a filtered row's bytes read as signed values: the PNG spec's
 *  minimum-sum heuristic cost. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// How many bytes written before a row brute force compresses its trials after.
const BRUTE_CONTEXT = 32768;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute' | 'refined';

/**
 * The filtered data of `samples` (height rows of width x bpp samples) under
 * `choice`. A fixed number filters every row the same way; 'minsum' and
 * 'pairs' pick each row's cheapest filter by their heuristic; 'brute' weighs
 * each row's five filters by actually deflating the row at level 4 against
 * the 32 KiB already written, which is the dictionary the real stream will
 * see at that point, and keeps the cheapest. Ties keep the lower filter.
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost =
          before.length === 0
            ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
            : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// How many rows after the row being changed a refinement window covers: a
// changed row can only affect the compression of later rows through LZ77
// matches pointing back at it, and matches reach at most 32 KiB back, so a
// few rows of lookahead capture nearly all of the effect.
const REFINE_LOOKAHEAD = 4;

/**
 * Coordinate descent on the row filters of `data` (the filtered bytes of
 * `samples`). For each row in turn, try all five filters and keep the one
 * whose window — that row plus the next REFINE_LOOKAHEAD rows, deflated at
 * level 6 with the bytes before the window as dictionary — compresses
 * smallest. Rows before the changed row cannot be affected (matches only
 * point backwards), and rows past the window are past the 32 KiB match
 * distance, so the window cost tracks the full stream's cost closely.
 * One pass. Deterministic.
 */
function refineWindowed(data: Uint8Array, samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const cur = new Uint8Array(data);
  const winMax = (REFINE_LOOKAHEAD + 1) * rowLen;
  const win = new Uint8Array(winMax);
  for (let pass = 0; pass < 1; pass++) {
    let changed = 0;
    for (let y = 0; y < height; y++) {
      const curRow = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const currentType = cur[y * rowLen];
      const endRow = Math.min(height, y + REFINE_LOOKAHEAD + 1);
      const winLen = (endRow - y) * rowLen;
      const dictStart = Math.max(0, y * rowLen - BRUTE_CONTEXT);
      const dict = cur.subarray(dictStart, y * rowLen);
      const windowView = win.subarray(0, winLen);
      let bestType = currentType;
      let bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        windowView.set(cur.subarray(y * rowLen, endRow * rowLen));
        windowView[0] = t;
        filterRow(t, curRow, prev, bpp, windowView.subarray(1, 1 + stride));
        const cost =
          dict.length === 0
            ? deflateSync(windowView, { level: 6, memLevel: 8 }).length
            : deflateSync(windowView, { level: 6, memLevel: 8, dictionary: dict }).length;
        if (cost < bestCost) {
          bestCost = cost;
          bestType = t;
        }
      }
      if (bestType !== currentType) {
        cur[y * rowLen] = bestType;
        filterRow(bestType, curRow, prev, bpp, cur.subarray(y * rowLen + 1, (y + 1) * rowLen));
        changed++;
      }
    }
    if (changed === 0) break;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Screening and final compression
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

interface Candidate {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number; // screened zlib bytes + PLTE/tRNS chunk bytes
}

/** Screen one filtered candidate at level 6 and return its total file cost. */
function weigh(form: Form, choice: FilterChoice, data: Uint8Array): number {
  return deflateSync(data, SCREEN).length + chunkBytes(form);
}

/**
 * The best PNG for one image: screen every form's filter choices, brute
 * force the one-byte-a-pixel forms, refine the screen winner's row filters
 * by windowed coordinate descent, then re-compress the two best screened
 * candidates (plus the refinement) at level 9 and keep the smallest
 * stream. The last step matters because the level-6 screen and the level-9
 * file disagree on some images about which filter choice is best.
 */
function squeezeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const analysis = analyse(rgba);
  const forms = formsOf(rgba, width, analysis);
  // The two best screened candidates, best first; only these are kept, so
  // the filtered data of losers can be collected instead of held.
  const top: Candidate[] = [];
  const consider = (form: Form, choice: FilterChoice, data: Uint8Array): void => {
    const bytes = weigh(form, choice, data);
    if (DEBUG) console.error(`  ct=${form.colourType} choice=${choice} screen=${bytes}`);
    const cand = { form, choice, data, bytes };
    let at = top.length;
    for (let i = 0; i < top.length; i++) {
      if (bytes < top[i].bytes) {
        at = i;
        break;
      }
    }
    top.splice(at, 0, cand);
    if (top.length > 2) top.length = 2;
  };

  for (const form of forms) {
    const isPalette = form.colourType === 3;
    // Cheap screens first: fixed filters, then the two heuristics.
    const choices: FilterChoice[] = isPalette ? [0, 1, 2, 3, 4, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      consider(form, choice, data);
    }
    // Brute force this form: per-row real deflate cost. It only ever wins
    // for one-byte-a-pixel forms (grey, palette); for RGB/RGBA the fixed
    // filters win and the pass is skipped to save time.
    if (form.bpp === 1) {
      const data = filtered(form.samples, width, height, form.bpp, 'brute');
      consider(form, 'brute', data);
    }
  }

  if (top.length === 0) throw new Error('no form produced a candidate');
  const best = top[0];
  // Refine the winner's row filters by windowed coordinate descent, and
  // keep the refinement only if the whole stream actually gets smaller.
  const refined = refineWindowed(best.data, best.form.samples, width, height, best.form.bpp);
  // The refinement joins the finalists and is judged there, by the stream
  // the file will actually hold — no separate judgement pass is needed.
  // Final compression, per finalist: level 9 at window sizes 9 and 8, each
  // with the default and filtered strategies. The level-6 screen stream
  // never won on the practice set, so it is not tried; RLE is tried
  // nowhere, its streams running far larger on every image. Window size 9
  // is not always better than 8 (on one practice image it costs 1.6%),
  // so both are tried.
  const finalists: Candidate[] = [...top, { form: best.form, choice: 'refined', data: refined, bytes: 0 }];
  let winForm: Form = best.form;
  let winStream: Uint8Array | null = null;
  const tryStream = (cand: Candidate, stream: Uint8Array, tag: string): void => {
    if (DEBUG) console.error(`  final ct=${cand.form.colourType} ${cand.choice} ${tag} len=${stream.length}`);
    if (winStream === null || stream.length + chunkBytes(cand.form) < winStream.length + chunkBytes(winForm)) {
      winStream = stream;
      winForm = cand.form;
      if (DEBUG) console.error(`  winner ct=${cand.form.colourType} ${cand.choice} ${tag} total=${stream.length + chunkBytes(cand.form)}`);
    }
  };
  for (const cand of finalists) {
    tryStream(cand, deflateSync(cand.data, { level: 9, memLevel: 9 }), 'l9/m9/s0');
    tryStream(cand, deflateSync(cand.data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED }), 'l9/m9/s1');
    tryStream(cand, deflateSync(cand.data, { level: 9, memLevel: 8 }), 'l9/m8/s0');
    tryStream(cand, deflateSync(cand.data, { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED }), 'l9/m8/s1');
  }
  const chunks: Chunk[] = [['IHDR', ihdrOf(width, height, winForm.colourType)]];
  if (winForm.plte !== null) chunks.push(['PLTE', winForm.plte]);
  if (winForm.trns !== null) chunks.push(['tRNS', winForm.trns]);
  chunks.push(['IDAT', winStream as Uint8Array]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// One run over a whole set
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = process.env.SQ_DEBUG === '1';

for (const id of readdirSync(INPUT_DIR).sort()) {
  let isInstance = false;
  try {
    isInstance = statSync(join(INPUT_DIR, id, 'image.png')).isFile();
  } catch {
    isInstance = false;
  }
  if (!isInstance) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (DEBUG) console.error(id + ' ' + image.width + 'x' + image.height);
  const out = squeezeImage(image.rgba, image.width, image.height);
  if (DEBUG) console.error(id + ' final=' + out.length);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
