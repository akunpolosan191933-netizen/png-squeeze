import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c;
}

function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function decodePng(buf: Buffer): { width: number; height: number; colorType: number; rgba: Buffer } {
  if (
    buf[0] !== 137 ||
    buf[1] !== 80 ||
    buf[2] !== 78 ||
    buf[3] !== 71 ||
    buf[4] !== 13 ||
    buf[5] !== 10 ||
    buf[6] !== 26 ||
    buf[7] !== 10
  ) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  const compressed = Buffer.concat(idatChunks);
  const inflated = zlib.inflateSync(compressed);

  const rgba = Buffer.alloc(width * height * 4);
  let scanlineOffset = 0;
  const rowBytes = width * 4;

  // Input is type 6, unfiltered (filter 0)
  for (let y = 0; y < height; y++) {
    const filterType = inflated[scanlineOffset++];
    if (filterType !== 0) {
      throw new Error(`Unexpected input filter type: ${filterType}`);
    }
    const rowData = inflated.subarray(scanlineOffset, scanlineOffset + rowBytes);
    rowData.copy(rgba, y * rowBytes);
    scanlineOffset += rowBytes;
  }

  return { width, height, colorType, rgba };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function chooseTypeAndEncodePixels(rgba: Buffer, width: number, height: number) {
  const colorCounts = new Map<string, { count: number; r: number; g: number; b: number; a: number }>();
  let allGrayscale = true;
  let allOpaque = true;

  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];

    if (r !== g || g !== b) {
      allGrayscale = false;
    }
    if (a !== 255) {
      allOpaque = false;
    }

    const key = `${r},${g},${b},${a}`;
    let entry = colorCounts.get(key);
    if (!entry) {
      entry = { count: 0, r, g, b, a };
      colorCounts.set(key, entry);
    }
    entry.count++;
  }

  const uniqueColors = Array.from(colorCounts.values());

  if (allGrayscale) {
    if (allOpaque) {
      // Type 0: Greyscale
      const pixelData = Buffer.alloc(width * height);
      for (let i = 0, pIdx = 0; i < rgba.length; i += 4, pIdx++) {
        pixelData[pIdx] = rgba[i];
      }
      return { colorType: 0, pixelData, bpp: 1, plte: null, trns: null };
    } else {
      // Type 4: Greyscale + Alpha
      const pixelData = Buffer.alloc(width * height * 2);
      for (let i = 0, pIdx = 0; i < rgba.length; i += 4, pIdx += 2) {
        pixelData[pIdx] = rgba[i];
        pixelData[pIdx + 1] = rgba[i + 3];
      }
      return { colorType: 4, pixelData, bpp: 2, plte: null, trns: null };
    }
  }

  // Try palette (type 3) if <= 256 unique colours and not grayscale
  if (uniqueColors.length <= 256) {
    uniqueColors.sort((x, y) => y.count - x.count);
    const colorToIdx = new Map<string, number>();
    const plte = Buffer.alloc(uniqueColors.length * 3);
    let hasAlpha = false;

    for (let i = 0; i < uniqueColors.length; i++) {
      const c = uniqueColors[i];
      colorToIdx.set(`${c.r},${c.g},${c.b},${c.a}`, i);
      plte[i * 3] = c.r;
      plte[i * 3 + 1] = c.g;
      plte[i * 3 + 2] = c.b;
      if (c.a < 255) {
        hasAlpha = true;
      }
    }

    let trns: Buffer | null = null;
    if (hasAlpha) {
      trns = Buffer.alloc(uniqueColors.length);
      for (let i = 0; i < uniqueColors.length; i++) {
        trns[i] = uniqueColors[i].a;
      }
    }

    const pixelData = Buffer.alloc(width * height);
    for (let i = 0, pIdx = 0; i < rgba.length; i += 4, pIdx++) {
      const key = `${rgba[i]},${rgba[i + 1]},${rgba[i + 2]},${rgba[i + 3]}`;
      pixelData[pIdx] = colorToIdx.get(key)!;
    }

    return { colorType: 3, pixelData, bpp: 1, plte, trns };
  }

  if (allOpaque) {
    // Type 2: RGB
    const pixelData = Buffer.alloc(width * height * 3);
    for (let i = 0, pIdx = 0; i < rgba.length; i += 4, pIdx += 3) {
      pixelData[pIdx] = rgba[i];
      pixelData[pIdx + 1] = rgba[i + 1];
      pixelData[pIdx + 2] = rgba[i + 2];
    }
    return { colorType: 2, pixelData, bpp: 3, plte: null, trns: null };
  } else {
    // Type 6: RGBA
    return { colorType: 6, pixelData: rgba, bpp: 4, plte: null, trns: null };
  }
}

function filterRows(pixelData: Buffer, width: number, height: number, bpp: number): { adaptive: Buffer; paeth: Buffer } {
  const rowBytes = width * bpp;
  const adaptiveScanlines = Buffer.alloc(height * (1 + rowBytes));
  const paethScanlines = Buffer.alloc(height * (1 + rowBytes));
  let adaptOffset = 0;
  let paethOffset = 0;

  let prevRow: Buffer | null = null;

  for (let y = 0; y < height; y++) {
    const row = pixelData.subarray(y * rowBytes, (y + 1) * rowBytes);
    const candidates: Buffer[] = [];

    // Filter 0: None
    const f0 = Buffer.alloc(rowBytes);
    row.copy(f0);
    candidates.push(f0);

    // Filter 1: Sub
    const f1 = Buffer.alloc(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      f1[i] = (row[i] - left) & 0xFF;
    }
    candidates.push(f1);

    // Filter 2: Up
    const f2 = Buffer.alloc(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const up = prevRow ? prevRow[i] : 0;
      f2[i] = (row[i] - up) & 0xFF;
    }
    candidates.push(f2);

    // Filter 3: Average
    const f3 = Buffer.alloc(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prevRow ? prevRow[i] : 0;
      const avg = Math.floor((left + up) / 2);
      f3[i] = (row[i] - avg) & 0xFF;
    }
    candidates.push(f3);

    // Filter 4: Paeth
    const f4 = Buffer.alloc(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prevRow ? prevRow[i] : 0;
      const upLeft = (i >= bpp && prevRow) ? prevRow[i - bpp] : 0;
      const p = paeth(left, up, upLeft);
      f4[i] = (row[i] - p) & 0xFF;
    }
    candidates.push(f4);

    let bestFilter = 0;
    let minScore = Infinity;

    for (let f = 0; f < 5; f++) {
      let score = 0;
      const cand = candidates[f];
      for (let i = 0; i < cand.length; i++) {
        const val = cand[i];
        const signed = val > 127 ? val - 256 : val;
        score += Math.abs(signed);
      }
      if (score < minScore) {
        minScore = score;
        bestFilter = f;
      }
    }

    adaptiveScanlines[adaptOffset++] = bestFilter;
    candidates[bestFilter].copy(adaptiveScanlines, adaptOffset);
    adaptOffset += rowBytes;

    paethScanlines[paethOffset++] = 4;
    f4.copy(paethScanlines, paethOffset);
    paethOffset += rowBytes;

    prevRow = row;
  }

  return { adaptive: adaptiveScanlines, paeth: paethScanlines };
}

function encodePng(
  width: number,
  height: number,
  colorType: number,
  plte: Buffer | null,
  trns: Buffer | null,
  filtered: { adaptive: Buffer; paeth: Buffer }
): Buffer {
  // Deterministic work rule: BOTH zlib strategies (default and Z_FILTERED at level 9) only when that scheme's filtered data is under 1,000,000 bytes, otherwise only the default strategy.
  function deflateScheme(scanlines: Buffer): Buffer {
    if (scanlines.length < 1000000) {
      const def1 = zlib.deflateSync(scanlines, { level: 9 });
      const def2 = zlib.deflateSync(scanlines, { level: 9, strategy: zlib.constants.Z_FILTERED });
      return def1.length <= def2.length ? def1 : def2;
    } else {
      return zlib.deflateSync(scanlines, { level: 9 });
    }
  }

  const compAdaptive = deflateScheme(filtered.adaptive);
  const compPaeth = deflateScheme(filtered.paeth);
  const zlibCompressed = compAdaptive.length <= compPaeth.length ? compAdaptive : compPaeth;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = colorType;
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const chunks: Buffer[] = [sig, makeChunk('IHDR', ihdrData)];

  if (plte) {
    chunks.push(makeChunk('PLTE', plte));
  }
  if (trns) {
    chunks.push(makeChunk('tRNS', trns));
  }

  chunks.push(makeChunk('IDAT', zlibCompressed));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));

  return Buffer.concat(chunks);
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

  if (!fs.existsSync(inputDir)) {
    console.error(`Input directory does not exist: ${inputDir}`);
    process.exit(1);
  }

  const entries = fs.readdirSync(inputDir, { withFileTypes: true });
  const ids = entries
    .filter((e) => e.isDirectory() && /^i\d+$/.test(e.name))
    .map((e) => e.name)
    .sort();

  for (const id of ids) {
    const inImagePath = path.join(inputDir, id, 'image.png');
    if (!fs.existsSync(inImagePath)) continue;

    const fileBuf = fs.readFileSync(inImagePath);
    const { width, height, rgba } = decodePng(fileBuf);
    const { colorType, pixelData, bpp, plte, trns } = chooseTypeAndEncodePixels(rgba, width, height);
    const filtered = filterRows(pixelData, width, height, bpp);
    const outPng = encodePng(width, height, colorType, plte, trns, filtered);

    const outSubDir = path.join(outputDir, id);
    fs.mkdirSync(outSubDir, { recursive: true });
    const outImagePath = path.join(outSubDir, 'image.png');
    fs.writeFileSync(outImagePath, outPng);

    console.log(`${id} ${outPng.length}`);
  }
}

main();
