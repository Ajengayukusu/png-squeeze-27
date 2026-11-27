// png-squeeze-01: re-encode each 1280x720 RGBA screenshot as the smallest
// lossless PNG we can build with Node's built-in modules only.
//
// Method, per instance:
//   1. Decode the stored input PNG to a raw RGBA pixel buffer.
//   2. Lay the pixels out in every PNG colour form that can hold them
//      exactly: a palette (type 3, transparent entries first so tRNS stays
//      short, the rest by frequency or by luminance) when the image uses at
//      most 256 distinct RGBA colours; grey (0) or grey+alpha (4) when
//      every pixel is grey; RGB (2) when fully opaque; RGBA (6) otherwise;
//      and, when every see-through pixel is one fully transparent colour
//      that no opaque pixel uses, that colour keyed by tRNS on the grey or
//      RGB form instead of an alpha channel. A fully transparent pixel's
//      colour is preserved exactly by every one of these forms.
//   3. For each form, filter its rows several ways (fixed filters and two
//      per-row heuristics: the PNG spec's minimum-sum rule and a
//      fewest-distinct-byte-pairs rule) and screen the candidates by their
//      zlib level 6 size, PLTE and tRNS chunk bytes counted.
//   4. Re-deflate the winning filtered stream three ways and keep the
//      smallest: zlib at level 9 (default and filtered strategies), and
//      this file's own optimal-parsing deflate (hash-chain match finding,
//      then a shortest-path parse under the bit prices of Huffman codes
//      fitted to the parse itself, written out as one dynamic-Huffman
//      block in a zlib stream).
// Every choice is fixed by the data alone, never by a clock, so two runs
// of this program on the same set produce byte-identical answers.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
// signature + IHDR + one IDAT + IEND, the framing every answer pays.
const FRAMING = 8 + 25 + 12 + 12;

// ---------------------------------------------------------------- CRC32 ---

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ------------------------------------------------------------- PNG decode ---

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8; // signature
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      colorType = bytes[dataStart + 9];
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p))));
  const stride = width * channels;
  const rows = new Uint8Array(stride * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[rowOff + x - channels] : 0;
      const up = y > 0 ? rows[upOff + x] : 0;
      const upLeft = y > 0 && x >= channels ? rows[upOff + x - channels] : 0;
      let v = raw[src++];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      rows[rowOff + x] = v;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(rows);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < rows.length; i += 3, j += 4) {
      rgba[j] = rows[i];
      rgba[j + 1] = rows[i + 1];
      rgba[j + 2] = rows[i + 2];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < rows.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = rows[i];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < rows.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = rows[i];
      rgba[j + 3] = rows[i + 1];
    }
  } else if (colorType === 3 && palette) {
    for (let i = 0, j = 0; i < rows.length; i++, j += 4) {
      const idx = rows[i];
      rgba[j] = palette[idx * 3];
      rgba[j + 1] = palette[idx * 3 + 1];
      rgba[j + 2] = palette[idx * 3 + 2];
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ----------------------------------------------------------------- forms ----

interface Form {
  colorType: number;
  bpp: number; // bytes per pixel in the stored rows
  samples: Uint8Array; // HEIGHT rows of WIDTH * bpp, unfiltered
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // PLTE + tRNS chunk bytes in the finished file
}

interface Analysis {
  counts: Map<number, number> | null; // RGBA word -> count, null when > 256
  allGrey: boolean;
  allOpaque: boolean;
}

function analyse(rgba: Uint8Array): Analysis {
  const counts = new Map<number, number>();
  let many = false;
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  return { counts: many ? null : counts, allGrey, allOpaque };
}

// The single fully transparent colour value an image may key by tRNS:
// every pixel is opaque or exactly this value at alpha 0, and no opaque
// pixel holds it. Returns the grey value (type 0) or packed RGB (type 2),
// or -1 when there is no such key.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[i] : ((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) >>> 0;
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] !== 255) continue;
    const v = grey ? rgba[i] : ((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) >>> 0;
    if (v === key) return -1;
  }
  return key;
}

function paletteForm(rgba: Uint8Array, counts: Map<number, number>, order: string): Form {
  const lum = (key: number) => 299 * ((key >>> 24) & 0xff) + 587 * ((key >>> 16) & 0xff) + 114 * ((key >>> 8) & 0xff);
  const entries = [...counts.entries()].sort((x, y) => {
    const ax = x[0] & 0xff;
    const ay = y[0] & 0xff;
    const tx = ax === 255 ? 1 : 0;
    const ty = ay === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first
    if (tx === 0 && ax !== ay) return ax - ay; // then by alpha
    if (order === 'luminance') return lum(x[0]) - lum(y[0]) || x[0] - y[0];
    return y[1] - x[1] || x[0] - y[0]; // then by frequency
  });
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  let trnsLen = 0;
  entries.forEach(([key], i) => {
    indexOf.set(key, i);
    plte[i * 3] = (key >>> 24) & 0xff;
    plte[i * 3 + 1] = (key >>> 16) & 0xff;
    plte[i * 3 + 2] = (key >>> 8) & 0xff;
    if ((key & 0xff) !== 255) trnsLen = i + 1;
  });
  const trns = trnsLen > 0 ? Uint8Array.from(entries.slice(0, trnsLen), ([key]) => key & 0xff) : null;
  const samples = new Uint8Array(WIDTH * HEIGHT);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    samples[j] = indexOf.get(key) ?? 0;
  }
  return {
    colorType: 3,
    bpp: 1,
    samples,
    plte,
    trns,
    overhead: 12 + plte.length + (trns ? 12 + trns.length : 0),
  };
}

function channelForm(rgba: Uint8Array, colorType: number, pick: number[], trns: Uint8Array | null): Form {
  const channels = pick.length;
  const samples = new Uint8Array(WIDTH * HEIGHT * channels);
  for (let p = 0, j = 0; p < WIDTH * HEIGHT; p++) {
    for (const c of pick) samples[j++] = rgba[p * 4 + c];
  }
  return {
    colorType,
    bpp: channels,
    samples,
    plte: null,
    trns,
    overhead: trns ? 12 + trns.length : 0,
  };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { counts, allGrey, allOpaque } = analyse(rgba);
  const forms: Form[] = [];
  if (counts !== null) {
    forms.push(paletteForm(rgba, counts, 'count'));
    forms.push(paletteForm(rgba, counts, 'luminance'));
    if (!allGrey) return forms;
  }
  const key = allOpaque ? -1 : transparentKey(rgba, allGrey);
  if (allGrey) {
    if (allOpaque) forms.push(channelForm(rgba, 0, [0], null));
    else if (key !== -1) forms.push(channelForm(rgba, 0, [0], Uint8Array.of(0, key)));
    else forms.push(channelForm(rgba, 4, [0, 3], null));
  } else if (allOpaque) {
    forms.push(channelForm(rgba, 2, [0, 1, 2], null));
  } else if (key !== -1) {
    forms.push(channelForm(rgba, 2, [0, 1, 2], Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff)));
  } else {
    forms.push(channelForm(rgba, 6, [0, 1, 2, 3], null));
  }
  return forms;
}

// -------------------------------------------------------------- filtering ---

function filterRowInto(f: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  for (let x = 0; x < stride; x++) {
    const v = cur[x];
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let r: number;
    if (f === 0) r = v;
    else if (f === 1) r = v - left;
    else if (f === 2) r = v - up;
    else if (f === 3) r = v - ((left + up) >> 1);
    else r = v - paeth(left, up, upLeft);
    out[x] = r & 0xff;
  }
}

function signedSum(buf: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairsCost(buf: Uint8Array): number {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < buf.length; i++) {
    const p = (buf[i - 1] << 8) | buf[i];
    if (pairSeen[p] !== pairStamp) {
      pairSeen[p] = pairStamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs';

// The filtered scanline stream of one form under one filter choice.
function filteredStream(form: Form, choice: FilterChoice): Uint8Array {
  const stride = WIDTH * form.bpp;
  const out = new Uint8Array(HEIGHT * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < HEIGHT; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRowInto(choice, cur, prev, form.bpp, trial);
      out.set(trial, at + 1);
      continue;
    }
    const cost = choice === 'minsum' ? signedSum : pairsCost;
    let best = Infinity;
    let bestFilter = 0;
    for (let f = 0; f < 5; f++) {
      filterRowInto(f, cur, prev, form.bpp, trial);
      const c = cost(trial);
      if (c < best) {
        best = c;
        bestFilter = f;
      }
    }
    out[at] = bestFilter;
    filterRowInto(bestFilter, cur, prev, form.bpp, trial);
    out.set(trial, at + 1);
  }
  return out;
}

// ------------------------------------------------- optimal-parsing deflate --
//
// A deflate compressor written for this entry: hash-chain match finding,
// then a shortest-path (optimal) parse priced by Huffman code lengths
// fitted to the parse's own symbol statistics, emitted as one
// dynamic-Huffman block inside a zlib stream. It exists because zlib's
// lazy parse leaves a few percent of these screenshots' bytes behind.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length and distance symbol lookups. The length symbol runs to 285, past
// a byte's range, so its table is 16-bit.
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
  for (let l = lo; l <= hi; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1;
  for (let d = lo; d <= hi; d++) {
    DIST_SYM[d] = s;
    DIST_SYM_EXTRA[d] = DIST_EXTRA[s];
  }
}

// Length-limited Huffman code lengths by package-merge.
function codeLengths(freq: Float64Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  const leaves = used.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  let level = leaves;
  for (let lvl = 1; lvl < maxLen; lvl++) {
    const packaged: { w: number; syms: number[] }[] = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      packaged.push({ w: level[i].w + level[i + 1].w, syms: level[i].syms.concat(level[i + 1].syms) });
    }
    level = leaves.concat(packaged).sort((a, b) => a.w - b.w);
  }
  const take = 2 * used.length - 2;
  const counts = new Map<number, number>();
  for (let i = 0; i < take && i < level.length; i++) {
    for (const s of level[i].syms) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  for (const [s, c] of counts) lengths[s] = c;
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Uint32Array {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array<number>(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array<number>(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}

interface Matches {
  len: Uint16Array; // longest match at each position (0 when under 3)
  dist: Uint16Array; // its distance
  nearLen: Uint16Array; // the nearest match's length
  nearDist: Uint16Array; // the nearest match's distance
}

// The length of the match between data[a..] and data[b..], capped: four
// bytes at a time, then the tail byte by byte.
function matchLength(data: Uint8Array, a: number, b: number, cap: number): number {
  let l = 0;
  while (l + 4 <= cap) {
    const x =
      (data[a + l] | (data[a + l + 1] << 8) | (data[a + l + 2] << 16) | (data[a + l + 3] << 24)) ^
      (data[b + l] | (data[b + l + 1] << 8) | (data[b + l + 2] << 16) | (data[b + l + 3] << 24));
    if (x !== 0) {
      if ((x & 0xff) === 0) {
        l++;
        if ((x & 0xffff) === 0) {
          l++;
          if ((x & 0xffffff) === 0) l++;
        }
      }
      return l;
    }
    l += 4;
  }
  while (l < cap && data[a + l] === data[b + l]) l++;
  return l;
}

function findMatches(data: Uint8Array, maxChain: number): Matches {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  const HASH_BITS = 15;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 3 <= n; i++) {
    const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
    const h = ((v * 0x9e3779b1) >>> (32 - HASH_BITS)) & ((1 << HASH_BITS) - 1);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let firstLen = 0;
    let firstDist = 0;
    let searched = 0;
    const maxPossible = Math.min(258, n - i);
    while (cand >= 0 && searched < maxChain) {
      const d = i - cand;
      if (d > 32768) break;
      searched++;
      // A candidate only matters if it can beat the best length so far:
      // the byte just past that length must agree.
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        const l = matchLength(data, cand, i, maxPossible);
        if (l >= 3) {
          if (firstLen === 0) {
            firstLen = l;
            firstDist = d;
          }
          if (l > bestLen) {
            bestLen = l;
            bestDist = d;
            if (l >= maxPossible) break;
            if (l >= 96 && searched >= 16) break;
            if (l >= 24 && searched >= 48) break;
          }
        }
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      len[i] = bestLen;
      dist[i] = bestDist;
      nearLen[i] = firstLen;
      nearDist[i] = firstDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist, nearLen, nearDist };
}

interface Token {
  lit?: number;
  len?: number;
  dist?: number;
}

function greedyTokens(data: Uint8Array, m: Matches): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < data.length) {
    if (m.len[i] >= 3) {
      tokens.push({ len: m.len[i], dist: m.dist[i] });
      i += m.len[i];
    } else {
      tokens.push({ lit: data[i] });
      i += 1;
    }
  }
  return tokens;
}

function statsOf(tokens: Token[]): { llFreq: Float64Array; distFreq: Float64Array } {
  const llFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) llFreq[t.lit]++;
    else {
      llFreq[LEN_SYM[t.len as number]]++;
      distFreq[DIST_SYM[t.dist as number]]++;
    }
  }
  llFreq[256]++;
  return { llFreq, distFreq };
}

// The shortest-path parse: dp[i] is the cheapest price in bits of the
// suffix data[i..] under the given code lengths, end-of-block included.
function optimalParse(data: Uint8Array, m: Matches, llLen: Uint8Array, distLen: Uint8Array): Token[] {
  const n = data.length;
  // A symbol the current code gives no length has no code to write with:
  // price it out of the parse, or the path would claim matches it cannot
  // emit. The tables written at the end are rebuilt from the final parse's
  // own statistics, so every symbol it uses has a real code there.
  const BIG = 1e9;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = llLen[s] === 0 ? BIG : llLen[s];
  const lenPrice = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenPrice[l] = (llLen[LEN_SYM[l]] === 0 ? BIG : llLen[LEN_SYM[l]]) + LEN_SYM_EXTRA[l];
  const distPrice = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distPrice[d] = (distLen[DIST_SYM[d]] === 0 ? BIG : distLen[DIST_SYM[d]]) + DIST_SYM_EXTRA[d];

  const dp = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n); // 0 = literal, else the match length
  const choiceDist = new Uint16Array(n);
  dp[n] = litCost[256];
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + dp[i + 1];
    let bestL = 0;
    let bestD = 0;
    const L = m.len[i];
    if (L >= 3) {
      const dPrice = distPrice[m.dist[i]];
      for (let l = 3; l <= L; l++) {
        const c = lenPrice[l] + dPrice + dp[i + l];
        if (c < best) {
          best = c;
          bestL = l;
          bestD = m.dist[i];
        }
      }
      // The nearest match, when it is a different and cheaper distance.
      if (m.nearDist[i] !== m.dist[i] && m.nearLen[i] >= 3) {
        const nd = distPrice[m.nearDist[i]];
        if (nd < dPrice) {
          const NL = m.nearLen[i];
          for (let l = 3; l <= NL; l++) {
            const c = lenPrice[l] + nd + dp[i + l];
            if (c < best) {
              best = c;
              bestL = l;
              bestD = m.nearDist[i];
            }
          }
        }
      }
    }
    dp[i] = best;
    choiceLen[i] = bestL;
    choiceDist[i] = bestD;
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < n) {
    const l = choiceLen[i];
    if (l === 0) {
      tokens.push({ lit: data[i] });
      i += 1;
    } else {
      tokens.push({ len: l, dist: choiceDist[i] });
      i += l;
    }
  }
  return tokens;
}

class BitWriter {
  bytes: number[] = [];
  buf = 0;
  count = 0;
  bits(value: number, len: number): void {
    this.buf |= value << this.count;
    this.count += len;
    while (this.count >= 8) {
      this.bytes.push(this.buf & 0xff);
      this.buf >>>= 8;
      this.count -= 8;
    }
    this.buf &= (1 << this.count) - 1;
  }
  // Huffman codes are packed most-significant-bit first in deflate.
  bitsRev(value: number, len: number): void {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((value >>> i) & 1);
    this.bits(rev, len);
  }
  finish(): Buffer {
    if (this.count > 0) {
      this.bytes.push(this.buf & 0xff);
      this.buf = 0;
      this.count = 0;
    }
    return Buffer.from(this.bytes);
  }
}

// One dynamic-Huffman deflate block holding the tokens.
function emitBlock(tokens: Token[], llLen: Uint8Array, distLen: Uint8Array): Buffer {
  const llCodes = canonicalCodes(llLen);
  const distCodes = canonicalCodes(distLen);
  let hlit = 288;
  while (hlit > 257 && llLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(llLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // Run-length encode the code-length sequence (symbols 16, 17, 18).
  const rle: { sym: number; extra?: number; ebits?: number }[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rle.push({ sym: 18, extra: take - 11, ebits: 7 });
        r -= take;
      }
      while (r >= 3) {
        const take = Math.min(r, 10);
        rle.push({ sym: 17, extra: take - 3, ebits: 3 });
        r -= take;
      }
      while (r > 0) {
        rle.push({ sym: 0 });
        r--;
      }
    } else {
      rle.push({ sym: v });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rle.push({ sym: 16, extra: take - 3, ebits: 2 });
        r -= take;
      }
      while (r > 0) {
        rle.push({ sym: v });
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = codeLengths(clFreq, 7);
  const usedCl: number[] = [];
  for (let s = 0; s < 19; s++) if (clLen[s] > 0) usedCl.push(s);
  if (usedCl.length === 1) {
    // A one-symbol alphabet still needs a complete prefix code.
    const other = usedCl[0] === 0 ? 1 : 0;
    clLen[other] = 1;
    clLen[usedCl[0]] = 1;
  }
  const clCodes = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  const w = new BitWriter();
  w.bits(1, 1); // BFINAL
  w.bits(2, 2); // BTYPE: dynamic Huffman
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[ORDER[k]], 3);
  for (const r of rle) {
    w.bitsRev(clCodes[r.sym], clLen[r.sym]);
    if (r.ebits) w.bits(r.extra as number, r.ebits);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.bitsRev(llCodes[t.lit], llLen[t.lit]);
    } else {
      const len = t.len as number;
      const sym = LEN_SYM[len];
      w.bitsRev(llCodes[sym], llLen[sym]);
      if (LEN_SYM_EXTRA[len]) w.bits(len - LEN_BASE[sym - 257], LEN_SYM_EXTRA[len]);
      const dist = t.dist as number;
      const dsym = DIST_SYM[dist];
      w.bitsRev(distCodes[dsym], distLen[dsym]);
      if (DIST_SYM_EXTRA[dist]) w.bits(dist - DIST_BASE[dsym], DIST_SYM_EXTRA[dist]);
    }
  }
  w.bitsRev(llCodes[256], llLen[256]);
  return w.finish();
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 65521 * 16) b %= 65521;
  }
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

// The whole zlib stream of one filtered scanline stream, compressed by
// the optimal-parsing deflate above. Short streams are cheap to search
// harder, so they get a longer chain and one more fitting round; the
// effort is set by the data's size alone, never by a clock.
function deflateOptimal(data: Uint8Array): Buffer {
  const deep = data.length <= 1500000;
  const matches = findMatches(data, deep ? 256 : 96);
  let tokens = greedyTokens(data, matches);
  const rounds = deep ? 3 : 2;
  for (let iter = 0; iter < rounds; iter++) {
    const { llFreq, distFreq } = statsOf(tokens);
    tokens = optimalParse(data, matches, codeLengths(llFreq, 15), codeLengths(distFreq, 15));
  }
  // The written tables come from the final parse's own statistics, so
  // every symbol it uses has a real code.
  const { llFreq, distFreq } = statsOf(tokens);
  const llLen = codeLengths(llFreq, 15);
  const distLen = codeLengths(distFreq, 15);
  const usedD: number[] = [];
  for (let s = 0; s < 30; s++) if (distLen[s] > 0) usedD.push(s);
  if (usedD.length === 0) {
    distLen[0] = 1;
    distLen[1] = 1;
  } else if (usedD.length === 1) {
    const other = usedD[0] === 0 ? 1 : 0;
    distLen[other] = 1;
    distLen[usedD[0]] = 1;
  }
  const body = emitBlock(tokens, llLen, distLen);
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  body.copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + body.length);
  return out;
}

// ---------------------------------------------------------------- encode ----

function ihdr(colorType: number): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(WIDTH, 0);
  data.writeUInt32BE(HEIGHT, 4);
  data[8] = 8; // bit depth 8, always: the checker reads nothing else
  data[9] = colorType;
  return chunk('IHDR', data);
}

function encodePng(form: Form, idat: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr(form.colorType)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

const CHANNEL_CHOICES: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs'];
const PALETTE_CHOICES: FilterChoice[] = [0, 'minsum', 'pairs'];

function squeeze(image: DecodedImage): Buffer {
  // Screen every form and filter choice by zlib level 6 size.
  let winForm: Form | null = null;
  let winStream: Uint8Array | null = null;
  let winSize = Infinity;
  for (const form of formsOf(image.rgba)) {
    const choices = form.colorType === 3 ? PALETTE_CHOICES : CHANNEL_CHOICES;
    for (const choice of choices) {
      const stream = filteredStream(form, choice);
      const size = deflateSync(stream, { level: 6 }).length + form.overhead + FRAMING;
      if (size < winSize) {
        winSize = size;
        winForm = form;
        winStream = stream;
      }
    }
  }
  const form = winForm as Form;
  const stream = winStream as Uint8Array;
  // The winner's stream, deflated three ways; the smallest file wins.
  let idat: Buffer = deflateSync(stream, { level: 9 });
  const filtered = deflateSync(stream, { level: 9, strategy: zlibConstants.Z_FILTERED });
  if (filtered.length < idat.length) idat = filtered;
  const mine = deflateOptimal(stream);
  if (mine.length < idat.length) idat = mine;
  return encodePng(form, idat);
}

// ------------------------------------------------------------------ main ----

for (const id of IDS) {
  const input = readFileSync(`/input/${id}/image.png`);
  const image = decodePng(new Uint8Array(input));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(`${id}: unexpected size ${image.width}x${image.height}`);
  }
  const png = squeeze(image);
  mkdirSync(`/output/${id}`, { recursive: true });
  writeFileSync(`/output/${id}/image.png`, png);
}
