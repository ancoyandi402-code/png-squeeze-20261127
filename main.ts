// PNG Squeeze entry — a small lossless PNG re-encoder.
//
// The set is eight 1280x720 RGBA screenshots, each handed to us as a stored
// (uncompressed) PNG. This program reads each one, works out the cheapest
// exact way to write it back — palette when the picture has few colours,
// grey or plain RGB when the alpha channel carries nothing, one transparent
// key instead of an alpha channel when the picture allows it — and then
// picks, row by row, the PNG filter that compresses best, before squeezing
// the whole thing once more with zlib at its hardest level.
//
// Nothing here is random and nothing reads the clock: the same input always
// gives the same bytes. Only Node's own built-ins are used (fs, path, zlib).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const PIC_WIDTH = 1280;
const PIC_HEIGHT = 720;
const INSTANCE_IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
const INPUT_ROOT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_ROOT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crcOf(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------ PNG writing

function writeChunk(kind: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = kind.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crcOf(out, 4, 8 + data.length));
  return out;
}

function headerChunk(width: number, height: number, colourType: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // not interlaced
  return writeChunk('IHDR', ihdr);
}

function joinChunks(parts: Uint8Array[]): Uint8Array {
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function buildPng(
  width: number,
  height: number,
  colourType: number,
  palette: Uint8Array | null,
  transparent: Uint8Array | null,
  idat: Uint8Array,
): Uint8Array {
  const parts: Uint8Array[] = [headerChunk(width, height, colourType)];
  if (palette !== null) parts.push(writeChunk('PLTE', palette));
  if (transparent !== null) parts.push(writeChunk('tRNS', transparent));
  parts.push(writeChunk('IDAT', idat));
  parts.push(writeChunk('IEND', new Uint8Array(0)));
  return joinChunks(parts);
}

// ------------------------------------------------------------ PNG reading

function paethPredictor(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const pa = Math.abs(estimate - left);
  const pb = Math.abs(estimate - up);
  const pc = Math.abs(estimate - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(file: Uint8Array): DecodedImage {
  if (
    file.length < 8 ||
    file[0] !== 0x89 || file[1] !== 0x50 || file[2] !== 0x4e || file[3] !== 0x47 ||
    file[4] !== 0x0d || file[5] !== 0x0a || file[6] !== 0x1a || file[7] !== 0x0a
  ) {
    throw new Error('not a PNG file');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let pos = 8;
  while (pos + 8 <= file.length) {
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const length = view.getUint32(pos);
    const kind = String.fromCharCode(file[pos + 4], file[pos + 5], file[pos + 6], file[pos + 7]);
    const data = file.subarray(pos + 8, pos + 8 + length);
    if (kind === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (kind === 'PLTE') {
      palette = data;
    } else if (kind === 'IDAT') {
      idatParts.push(data);
    } else if (kind === 'IEND') {
      break;
    }
    pos += 12 + length;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('only 8-bit non-interlaced PNG input');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const idatLen = idatParts.reduce((a, p) => a + p.length, 0);
  const idat = new Uint8Array(idatLen);
  let at = 0;
  for (const p of idatParts) {
    idat.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(idat);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let predicted = 0;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) predicted = paethPredictor(a, b, c);
      else throw new Error('unknown filter ' + filter);
      out[x] = (row[x] + predicted) & 0xff;
    }
    prev.set(out.subarray(0, stride));
    // Expand the row's channels into RGBA.
    if (colourType === 6) {
      // Already RGBA in place; nothing to move.
    } else if (colourType === 2) {
      for (let px = width - 1; px >= 0; px--) {
        out[px * 4] = out[px * 3];
        out[px * 4 + 1] = out[px * 3 + 1];
        out[px * 4 + 2] = out[px * 3 + 2];
        out[px * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let px = width - 1; px >= 0; px--) {
        const g = out[px];
        out[px * 4] = g;
        out[px * 4 + 1] = g;
        out[px * 4 + 2] = g;
        out[px * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let px = width - 1; px >= 0; px--) {
        out[px * 4] = out[px * 2];
        out[px * 4 + 1] = out[px * 2];
        out[px * 4 + 2] = out[px * 2];
        out[px * 4 + 3] = out[px * 2 + 1];
      }
    } else if (colourType === 3) {
      if (palette === null) throw new Error('palette image without PLTE');
      for (let px = width - 1; px >= 0; px--) {
        const idx = out[px];
        out[px * 4] = palette[idx * 3];
        out[px * 4 + 1] = palette[idx * 3 + 1];
        out[px * 4 + 2] = palette[idx * 3 + 2];
        out[px * 4 + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------ image survey

interface ColourEntry {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Survey {
  allOpaque: boolean;
  allGrey: boolean;
  colours: ColourEntry[] | null;
}

function surveyImage(rgba: Uint8Array): Survey {
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  let allOpaque = true;
  let allGrey = true;
  const tally = new Map<number, number>();
  let tooMany = false;
  for (let i = 0; i < pixels; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) allOpaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) allGrey = false;
    if (!tooMany) {
      const w = words[i];
      const seen = tally.get(w);
      if (seen === undefined) {
        if (tally.size === 256) tooMany = true;
        else tally.set(w, 1);
      } else tally.set(w, seen + 1);
    }
  }
  let colours: ColourEntry[] | null = null;
  if (!tooMany) {
    colours = [...tally.entries()].map(([word, count]) => ({
      word,
      r: word & 0xff,
      g: (word >>> 8) & 0xff,
      b: (word >>> 16) & 0xff,
      a: (word >>> 24) & 0xff,
      count,
    }));
  }
  return { allOpaque, allGrey, colours };
}

// One fully transparent value the picture could key on instead of an alpha
// channel: every see-through pixel is that exact value at alpha 0, and no
// solid pixel shares it. Returns the value (grey byte, or packed RGB), or -1.
function transparentValue(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ------------------------------------------------------------ sample forms

interface Form {
  colourType: number;
  bytesPerPixel: number;
  samples: Uint8Array;
  palette: Uint8Array | null;
  transparent: Uint8Array | null;
  tries: (number | 'minsum' | 'pairs' | 'brute')[];
}

function samplesFor(rgba: Uint8Array, colourType: number): Uint8Array {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const per = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * per);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += per) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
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

function paletteForm(rgba: Uint8Array, colours: ColourEntry[], byLuminance: boolean): Form {
  const luminance = (c: ColourEntry) => 299 * c.r + 587 * c.g + 114 * c.b;
  const ordered = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const lookup = new Map<number, number>();
  ordered.forEach((c, i) => lookup.set(c.word, i));
  const palette = new Uint8Array(ordered.length * 3);
  let seeThrough = 0;
  ordered.forEach((c, i) => {
    palette[i * 3] = c.r;
    palette[i * 3 + 1] = c.g;
    palette[i * 3 + 2] = c.b;
    if (c.a !== 255) seeThrough = i + 1;
  });
  const transparent =
    seeThrough === 0 ? null : Uint8Array.from(ordered.slice(0, seeThrough), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, pixels);
  const indices = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) indices[i] = lookup.get(words[i]) as number;
  return {
    colourType: 3,
    bytesPerPixel: 1,
    samples: indices,
    palette,
    transparent,
    tries: byLuminance ? [0, 'minsum', 'pairs', 'brute'] : [0, 'brute'],
  };
}

function formsFor(rgba: Uint8Array, survey: Survey): Form[] {
  const forms: Form[] = [];
  if (survey.colours !== null) {
    forms.push(paletteForm(rgba, survey.colours, false));
    forms.push(paletteForm(rgba, survey.colours, true));
    if (!survey.allGrey) return forms;
  }
  const key = survey.allOpaque ? -1 : transparentValue(rgba, survey.allGrey);
  let colourType: number;
  let transparent: Uint8Array | null = null;
  if (survey.allGrey) {
    colourType = survey.allOpaque || key !== -1 ? 0 : 4;
    if (key !== -1) transparent = Uint8Array.of(0, key);
  } else {
    colourType = survey.allOpaque || key !== -1 ? 2 : 6;
    if (key !== -1) {
      transparent = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const per = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  forms.push({
    colourType,
    bytesPerPixel: per,
    samples: samplesFor(rgba, colourType),
    palette: null,
    transparent,
    tries: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ------------------------------------------------------------ row filters

function filterRow(
  kind: number,
  row: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  for (let x = 0; x < row.length; x++) {
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prev === null ? 0 : prev[x];
    const upLeft = x >= bpp && prev !== null ? prev[x - bpp] : 0;
    let predicted = 0;
    if (kind === 0) predicted = 0;
    else if (kind === 1) predicted = left;
    else if (kind === 2) predicted = up;
    else if (kind === 3) predicted = (left + up) >> 1;
    else predicted = paethPredictor(left, up, upLeft);
    out[x] = (row[x] - predicted) & 0xff;
  }
}

function signedTotal(row: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// How many different neighbouring byte pairs a row holds.
function pairCount(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const SCREEN_LEVEL = { level: 6, memLevel: 8 };

// Filter every row of `samples` by `choice`, into a fresh buffer.
function filterImage(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const probe = new Uint8Array(stride + 1);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, row, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let picked = 0;
    let bestCost = Infinity;
    const history = raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, row, prev, bpp, trial[t]);
      let cost: number;
      if (choice === 'minsum') {
        cost = signedTotal(trial[t]);
      } else if (choice === 'pairs') {
        cost = pairCount(trial[t], seen, ++stamp);
      } else {
        probe[0] = t;
        probe.set(trial[t], 1);
        cost =
          history.length === 0
            ? deflateSync(probe, { level: 4, memLevel: 9 }).length
            : deflateSync(probe, { level: 4, memLevel: 9, dictionary: history }).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        picked = t;
      }
    }
    raw[at] = picked;
    raw.set(trial[picked], at + 1);
  }
  return raw;
}

// ------------------------------------------------------------ the squeeze

const FINAL_DEFLATE = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
];

function squeezeImage(rgba: Uint8Array, width: number, height: number): { png: Uint8Array; note: string } {
  const survey = surveyImage(rgba);
  const forms = formsFor(rgba, survey);
  // Screen every form and filter choice at level 6 and keep the three
  // cheapest: the level-6 winner is not always the level-9 winner, so the
  // final squeeze re-runs the shortlist at the hardest level.
  const shortlist: { form: Form; raw: Uint8Array; stream: Uint8Array; total: number; choice: FilterChoice }[] = [];
  for (const form of forms) {
    const extra =
      (form.palette === null ? 0 : 12 + form.palette.length) +
      (form.transparent === null ? 0 : 12 + form.transparent.length);
    for (const choice of form.tries) {
      const raw = filterImage(form.samples, width, height, form.bytesPerPixel, choice);
      const stream = deflateSync(raw, SCREEN_LEVEL);
      const total = stream.length + extra;
      shortlist.push({ form, raw, stream, total, choice });
    }
  }
  shortlist.sort((a, b) => a.total - b.total);
  const finalists = shortlist.slice(0, 3);
  let bestPng: Uint8Array | null = null;
  let bestNote = '';
  for (const entry of finalists) {
    // Squeeze each finalist at the hardest level, plain and filtered
    // strategy, keeping whichever stream is smallest — including the
    // level-6 screened stream, since level 9 is not always smaller.
    let bestStream: Uint8Array = entry.stream;
    for (const opts of FINAL_DEFLATE) {
      const attempt = deflateSync(entry.raw, opts);
      if (attempt.length < bestStream.length) bestStream = attempt;
    }
    const png = buildPng(
      width,
      height,
      entry.form.colourType,
      entry.form.palette,
      entry.form.transparent,
      bestStream as Uint8Array,
    );
    if (bestPng === null || png.length < bestPng.length) {
      bestPng = png;
      bestNote =
        'type ' + entry.form.colourType + ' filter ' + String(entry.choice) + ' screened ' + entry.total;
    }
  }
  if (bestPng === null) throw new Error('no form tried');
  return { png: bestPng, note: bestNote };
}

// ------------------------------------------------------------ the set

function main(): number {
  for (const id of INSTANCE_IDS) {
    const inFile = join(INPUT_ROOT, id, 'image.png');
    const file = readFileSync(inFile);
    const image = decodePng(new Uint8Array(file.buffer, file.byteOffset, file.byteLength));
    if (image.width !== PIC_WIDTH || image.height !== PIC_HEIGHT) {
      throw new Error(id + ' is ' + image.width + 'x' + image.height + ', not 1280x720');
    }
    const squeezed = squeezeImage(image.rgba, image.width, image.height);
    const png = squeezed.png;
    const outDir = join(OUTPUT_ROOT, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
    process.stderr.write(id + ': ' + png.length + ' bytes (' + squeezed.note + ')\n');
  }
  return 0;
}

process.exit(main());
