/**
 * 零外部依赖多格式图像 9x8 面积均值灰度解码器 (src/image-dhash-decoder.js)
 *
 * 为 dHash (64-bit 感知差值哈希) 在无 ffmpeg 环境下提供跨格式一致的像素级解码：
 * 1. PNG：支持 8-bit 灰度/RGB/灰度+Alpha/RGBA 及 1/2/4/8-bit PLTE 索引调色板 PNG；
 * 2. JPEG：纯 Node 内置 Baseline (SOF0/SOF1) 与 Progressive (SOF2) 8-bit Huffman + 2D IDCT 解码
 *    （支持 YCbCr 4:4:4 / 4:2:2 / 4:2:0、灰度、RGB/Adobe APP14、FF00 字节填充与 DRI 重启标记）；
 * 3. GIF：复用内置 LZW 首帧解码器提取首帧像素；
 * 4. BMP：支持 24/32-bit 未压缩位图；
 * 5. 系统原生兜底（WebP 等）：macOS 在缺少 ffmpeg 时可调用内置 /usr/bin/sips 转换后走内存解码。
 *
 * 所有格式统一采用与 `ffmpeg -vf scale=9:8:flags=area,format=gray` 一致的 9x8 面积均值下采样，
 * 确保同一张表情包跨 PNG / JPG / GIF 重压缩与缩放后 dHash 汉明距离稳定在 0~3 以内。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { decodeGifFirstFrameToPng } from './media-normalize.js';

const ZIGZAG_TO_NATURAL = new Uint8Array([
  0,  1,  8, 16,  9,  2,  3, 10,
  17, 24, 32, 25, 18, 11,  4,  5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13,  6,  7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// 预计算 8x8 IDCT 余弦基表：C(u) * cos((2x + 1) * u * pi / 16)
const IDCT_COS = (() => {
  const table = new Float32Array(64);
  const invSqrt2 = Math.SQRT1_2;
  for (let x = 0; x < 8; x += 1) {
    for (let u = 0; u < 8; u += 1) {
      const cu = u === 0 ? invSqrt2 : 1;
      table[x * 8 + u] = cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

/**
 * 将任意宽高的单通道灰度平面 (Uint8Array) 按面积均值缩放到 9x8 (72 字节)。
 */
export function areaAverageGrayTo9x8(gray, width, height) {
  if (!gray || width <= 0 || height <= 0 || gray.length < width * height) return null;
  const out = new Uint8Array(72);
  for (let gy = 0; gy < 8; gy += 1) {
    const y0f = (gy * height) / 8;
    const y1f = ((gy + 1) * height) / 8;
    const yStart = Math.max(0, Math.floor(y0f));
    const yEnd = Math.min(height, Math.max(yStart + 1, Math.ceil(y1f)));
    for (let gx = 0; gx < 9; gx += 1) {
      const x0f = (gx * width) / 9;
      const x1f = ((gx + 1) * width) / 9;
      const xStart = Math.max(0, Math.floor(x0f));
      const xEnd = Math.min(width, Math.max(xStart + 1, Math.ceil(x1f)));
      // 对超大分辨率图片限制单格采样步长以保持亚毫秒耗时
      const yStep = Math.max(1, Math.floor((yEnd - yStart) / 32));
      const xStep = Math.max(1, Math.floor((xEnd - xStart) / 32));
      let sum = 0;
      let weightSum = 0;
      for (let y = yStart; y < yEnd; y += yStep) {
        const wy = yStep === 1 ? (Math.min(y + 1, y1f) - Math.max(y, y0f)) : 1;
        if (wy <= 0) continue;
        const rowBase = y * width;
        for (let x = xStart; x < xEnd; x += xStep) {
          const wx = xStep === 1 ? (Math.min(x + 1, x1f) - Math.max(x, x0f)) : 1;
          if (wx <= 0) continue;
          const w = wx * wy;
          sum += gray[rowBase + x] * w;
          weightSum += w;
        }
      }
      out[gy * 9 + gx] = weightSum > 0 ? Math.min(255, Math.max(0, Math.round(sum / weightSum))) : 0;
    }
  }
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
 * 纯 Node 解码 PNG 为 9x8 面积均值灰度矩阵（支持 8-bit 灰度/RGB/GA/RGBA 与 1/2/4/8-bit PLTE 索引图）。
 */
export function tryDecodePngTo9x8Gray(buf, { maxOutputLength = 32 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  try {
    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let plte = null;
    let trns = null;
    const idatChunks = [];

    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > buf.length) break;
      if (type === 'IHDR' && len >= 13) {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
        interlace = buf[dataStart + 12];
      } else if (type === 'PLTE') {
        plte = buf.subarray(dataStart, dataEnd);
      } else if (type === 'tRNS') {
        trns = buf.subarray(dataStart, dataEnd);
      } else if (type === 'IDAT') {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      pos = dataEnd + 4;
    }

    if (!width || !height || width > 8192 || height > 8192 || width * height > 20_000_000 || interlace !== 0 || idatChunks.length === 0) {
      return null;
    }

    if (colorType === 3) {
      if (!plte || ![1, 2, 4, 8].includes(bitDepth)) return null;
      const rowBytes = Math.ceil((width * bitDepth) / 8);
      const raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength });
      if (raw.length < (rowBytes + 1) * height) return null;
      const pixels = new Uint8Array(width * height);
      let prevRow = new Uint8Array(rowBytes);
      const palEntries = Math.floor(plte.length / 3);
      for (let y = 0; y < height; y += 1) {
        const rowOffset = y * (rowBytes + 1);
        const filter = raw[rowOffset];
        const curRow = new Uint8Array(rowBytes);
        for (let x = 0; x < rowBytes; x += 1) {
          const val = raw[rowOffset + 1 + x];
          const a = x >= 1 ? curRow[x - 1] : 0;
          const b = prevRow[x];
          const c = x >= 1 ? prevRow[x - 1] : 0;
          if (filter === 0) curRow[x] = val;
          else if (filter === 1) curRow[x] = (val + a) & 0xff;
          else if (filter === 2) curRow[x] = (val + b) & 0xff;
          else if (filter === 3) curRow[x] = (val + ((a + b) >> 1)) & 0xff;
          else if (filter === 4) curRow[x] = (val + paethPredictor(a, b, c)) & 0xff;
          else return null;
        }
        for (let px = 0; px < width; px += 1) {
          let idx = 0;
          if (bitDepth === 8) idx = curRow[px];
          else if (bitDepth === 4) idx = (curRow[px >> 1] >> ((1 - (px & 1)) * 4)) & 0x0f;
          else if (bitDepth === 2) idx = (curRow[px >> 2] >> ((3 - (px & 3)) * 2)) & 0x03;
          else idx = (curRow[px >> 3] >> (7 - (px & 7))) & 0x01;
          if (idx >= palEntries) {
            pixels[y * width + px] = 255;
          } else {
            const alpha = (trns && idx < trns.length) ? trns[idx] : 255;
            const r = plte[idx * 3];
            const g = plte[idx * 3 + 1];
            const bl = plte[idx * 3 + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
            // 透明背景统一按白色底混合，避免 PNG 透明边转白底 JPG 后边缘色阶翻转
            pixels[y * width + px] = Math.round((lum * alpha + 255 * (255 - alpha)) / 255);
          }
        }
        prevRow = curRow;
      }
      return areaAverageGrayTo9x8(pixels, width, height);
    }

    if (bitDepth !== 8 && bitDepth !== 16) return null;
    const channelsMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
    const ch = channelsMap[colorType];
    if (!ch) return null;
    const bytesPerSample = bitDepth === 16 ? 2 : 1;
    const bpp = ch * bytesPerSample;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength });
    if (raw.length < (stride + 1) * height) return null;

    const pixels = new Uint8Array(width * height);
    let prevRow = new Uint8Array(stride);
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * (stride + 1);
      const filter = raw[rowOffset];
      const curRow = new Uint8Array(stride);
      for (let x = 0; x < stride; x += 1) {
        const val = raw[rowOffset + 1 + x];
        const a = x >= bpp ? curRow[x - bpp] : 0;
        const b = prevRow[x];
        const c = x >= bpp ? prevRow[x - bpp] : 0;
        if (filter === 0) curRow[x] = val;
        else if (filter === 1) curRow[x] = (val + a) & 0xff;
        else if (filter === 2) curRow[x] = (val + b) & 0xff;
        else if (filter === 3) curRow[x] = (val + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) curRow[x] = (val + paethPredictor(a, b, c)) & 0xff;
        else return null;
      }
      for (let px = 0; px < width; px += 1) {
        const idx = px * bpp;
        let lum = 0;
        if (ch === 1) {
          lum = curRow[idx];
        } else if (ch === 2) {
          const g = curRow[idx];
          const al = curRow[idx + bytesPerSample];
          lum = Math.round((g * al + 255 * (255 - al)) / 255);
        } else if (ch === 3) {
          lum = Math.round(0.299 * curRow[idx] + 0.587 * curRow[idx + bytesPerSample] + 0.114 * curRow[idx + 2 * bytesPerSample]);
        } else {
          const r = curRow[idx];
          const g = curRow[idx + bytesPerSample];
          const bl = curRow[idx + 2 * bytesPerSample];
          const al = curRow[idx + 3 * bytesPerSample];
          const rawLum = 0.299 * r + 0.587 * g + 0.114 * bl;
          lum = Math.round((rawLum * al + 255 * (255 - al)) / 255);
        }
        pixels[y * width + px] = lum;
      }
      prevRow = curRow;
    }
    return areaAverageGrayTo9x8(pixels, width, height);
  } catch {
    return null;
  }
}

function buildJpegHuffmanTable(lengths, symbols) {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);
  let code = 0;
  let symIdx = 0;
  for (let bits = 1; bits <= 16; bits += 1) {
    const count = lengths[bits - 1];
    if (count > 0) {
      valPtr[bits] = symIdx;
      minCode[bits] = code;
      code += count;
      maxCode[bits] = code - 1;
      symIdx += count;
    }
    code <<= 1;
  }
  // 8-bit 快速查找表加速最常见短码
  const fastBits = new Uint8Array(256);
  const fastSym = new Uint8Array(256);
  let p = 0;
  let hc = 0;
  for (let bits = 1; bits <= 8; bits += 1) {
    const count = lengths[bits - 1];
    for (let i = 0; i < count; i += 1) {
      const sym = symbols[p++];
      const shift = 8 - bits;
      const base = hc << shift;
      const span = 1 << shift;
      for (let j = 0; j < span; j += 1) {
        fastBits[base + j] = bits;
        fastSym[base + j] = sym;
      }
      hc += 1;
    }
    hc <<= 1;
  }
  return { minCode, maxCode, valPtr, symbols, fastBits, fastSym };
}

function idct8x8(dequantBlock, out8x8) {
  const tmp = new Float32Array(64);
  for (let y = 0; y < 8; y += 1) {
    const rowOff = y * 8;
    const c0 = dequantBlock[rowOff];
    const c1 = dequantBlock[rowOff + 1];
    const c2 = dequantBlock[rowOff + 2];
    const c3 = dequantBlock[rowOff + 3];
    const c4 = dequantBlock[rowOff + 4];
    const c5 = dequantBlock[rowOff + 5];
    const c6 = dequantBlock[rowOff + 6];
    const c7 = dequantBlock[rowOff + 7];
    if (c1 === 0 && c2 === 0 && c3 === 0 && c4 === 0 && c5 === 0 && c6 === 0 && c7 === 0) {
      const dc = c0 * Math.SQRT1_2;
      for (let x = 0; x < 8; x += 1) tmp[rowOff + x] = dc;
      continue;
    }
    for (let x = 0; x < 8; x += 1) {
      const cosOff = x * 8;
      tmp[rowOff + x] =
        c0 * IDCT_COS[cosOff] +
        c1 * IDCT_COS[cosOff + 1] +
        c2 * IDCT_COS[cosOff + 2] +
        c3 * IDCT_COS[cosOff + 3] +
        c4 * IDCT_COS[cosOff + 4] +
        c5 * IDCT_COS[cosOff + 5] +
        c6 * IDCT_COS[cosOff + 6] +
        c7 * IDCT_COS[cosOff + 7];
    }
  }
  for (let x = 0; x < 8; x += 1) {
    const r0 = tmp[x];
    const r1 = tmp[8 + x];
    const r2 = tmp[16 + x];
    const r3 = tmp[24 + x];
    const r4 = tmp[32 + x];
    const r5 = tmp[40 + x];
    const r6 = tmp[48 + x];
    const r7 = tmp[56 + x];
    for (let y = 0; y < 8; y += 1) {
      const cosOff = y * 8;
      const v =
        0.25 * (
          r0 * IDCT_COS[cosOff] +
          r1 * IDCT_COS[cosOff + 1] +
          r2 * IDCT_COS[cosOff + 2] +
          r3 * IDCT_COS[cosOff + 3] +
          r4 * IDCT_COS[cosOff + 4] +
          r5 * IDCT_COS[cosOff + 5] +
          r6 * IDCT_COS[cosOff + 6] +
          r7 * IDCT_COS[cosOff + 7]
        ) + 128;
      out8x8[y * 8 + x] = v <= 0 ? 0 : (v >= 255 ? 255 : Math.round(v));
    }
  }
}

/**
 * 纯 Node 内置 JPEG 解码器（支持 Baseline SOF0/SOF1 与 Progressive SOF2），输出 9x8 面积均值灰度矩阵。
 */
export function tryDecodeJpegTo9x8Gray(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  try {
    const quantTables = [null, null, null, null];
    const dcTables = [null, null, null, null];
    const acTables = [null, null, null, null];
    let width = 0;
    let height = 0;
    let progressive = false;
    let components = null;
    let compById = new Map();
    let maxH = 1;
    let maxV = 1;
    let mcuCols = 0;
    let mcuRows = 0;
    let restartInterval = 0;
    let adobeTransform = -1;
    let hasJfif = false;
    let decodedAnyScan = false;

    let pos = 2;
    while (pos + 2 <= buf.length) {
      if (buf[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) break;
      const marker = buf[pos++];
      if (marker === 0xd9) break; // EOI
      if (marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;
      const segStart = pos + 2;
      const segEnd = pos + segLen;

      if (marker === 0xe0 && segLen >= 16 && buf.toString('ascii', segStart, segStart + 5) === 'JFIF\0') {
        hasJfif = true;
      } else if (marker === 0xee && segLen >= 14 && buf.toString('ascii', segStart, segStart + 5) === 'Adobe') {
        adobeTransform = buf[segStart + 11];
      } else if (marker === 0xdd && segLen >= 4) {
        restartInterval = buf.readUInt16BE(segStart);
      } else if (marker === 0xdb) {
        let p = segStart;
        while (p < segEnd) {
          const pqTq = buf[p++];
          const precision = pqTq >> 4;
          const tq = pqTq & 0x0f;
          if (tq > 3) return null;
          const qt = new Int32Array(64);
          if (precision === 0) {
            if (p + 64 > segEnd) return null;
            for (let i = 0; i < 64; i += 1) qt[ZIGZAG_TO_NATURAL[i]] = buf[p++];
          } else {
            if (p + 128 > segEnd) return null;
            for (let i = 0; i < 64; i += 1) {
              qt[ZIGZAG_TO_NATURAL[i]] = buf.readUInt16BE(p);
              p += 2;
            }
          }
          quantTables[tq] = qt;
        }
      } else if (marker === 0xc4) {
        let p = segStart;
        while (p + 17 <= segEnd) {
          const tcTh = buf[p++];
          const tc = tcTh >> 4;
          const th = tcTh & 0x0f;
          if (th > 3 || (tc !== 0 && tc !== 1)) return null;
          const lengths = new Uint8Array(16);
          let totalSyms = 0;
          for (let i = 0; i < 16; i += 1) {
            lengths[i] = buf[p++];
            totalSyms += lengths[i];
          }
          if (p + totalSyms > segEnd) return null;
          const symbols = new Uint8Array(buf.subarray(p, p + totalSyms));
          p += totalSyms;
          const table = buildJpegHuffmanTable(lengths, symbols);
          if (tc === 0) dcTables[th] = table;
          else acTables[th] = table;
        }
      } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const precision = buf[segStart];
        if (precision !== 8) return null;
        height = buf.readUInt16BE(segStart + 1);
        width = buf.readUInt16BE(segStart + 3);
        const nf = buf[segStart + 5];
        if (!width || !height || width > 8192 || height > 8192 || width * height > 20_000_000) return null;
        if (nf !== 1 && nf !== 3 && nf !== 4) return null;
        if (segStart + 6 + nf * 3 > segEnd) return null;
        progressive = marker === 0xc2;
        components = [];
        compById = new Map();
        maxH = 1;
        maxV = 1;
        for (let i = 0; i < nf; i += 1) {
          const cid = buf[segStart + 6 + i * 3];
          const hv = buf[segStart + 7 + i * 3];
          const h = hv >> 4;
          const v = hv & 0x0f;
          const tq = buf[segStart + 8 + i * 3];
          if (!h || !v || h > 4 || v > 4 || tq > 3) return null;
          if (h > maxH) maxH = h;
          if (v > maxV) maxV = v;
          const comp = { index: i, id: cid, h, v, tq, blocksX: 0, blocksY: 0, blocks: null };
          components.push(comp);
          compById.set(cid, comp);
        }
        mcuCols = Math.ceil(width / (maxH * 8));
        mcuRows = Math.ceil(height / (maxV * 8));
        const isRgbSpace = components.length === 3 && !hasJfif && (
          adobeTransform === 0 ||
          (components[0].id === 82 && components[1].id === 71 && components[2].id === 66)
        );
        for (let i = 0; i < components.length; i += 1) {
          const c = components[i];
          c.blocksX = mcuCols * c.h;
          c.blocksY = mcuRows * c.v;
          c.keepCoeffs = (i === 0) || isRgbSpace;
          c.blocks = c.keepCoeffs ? new Int16Array(c.blocksX * c.blocksY * 64) : null;
        }
      } else if (marker === 0xda) {
        if (!components) return null;
        const ns = buf[segStart];
        if (ns < 1 || ns > 4 || segStart + 1 + ns * 2 + 3 > segEnd) return null;
        const scanComps = [];
        for (let i = 0; i < ns; i += 1) {
          const cid = buf[segStart + 1 + i * 2];
          const tdTa = buf[segStart + 2 + i * 2];
          const comp = compById.get(cid);
          if (!comp) return null;
          scanComps.push({
            comp,
            td: tdTa >> 4,
            ta: tdTa & 0x0f,
            dcPred: 0,
          });
        }
        const ss = buf[segStart + 1 + ns * 2];
        const se = buf[segStart + 2 + ns * 2];
        const ahAl = buf[segStart + 3 + ns * 2];
        const ah = ahAl >> 4;
        const al = ahAl & 0x0f;

        let scanPos = segEnd;
        let bitBuf = 0;
        let bitCnt = 0;
        let markerHit = 0;

        const fillBits = (need) => {
          while (bitCnt < need) {
            if (markerHit) {
              bitBuf = (bitBuf << 8) | 0xff;
              bitCnt += 8;
              continue;
            }
            if (scanPos >= buf.length) {
              markerHit = 0xd9;
              bitBuf = (bitBuf << 8) | 0xff;
              bitCnt += 8;
              continue;
            }
            const b = buf[scanPos++];
            if (b === 0xff) {
              let nextPos = scanPos;
              while (nextPos < buf.length && buf[nextPos] === 0xff) nextPos += 1;
              if (nextPos >= buf.length) {
                scanPos = nextPos;
                markerHit = 0xd9;
                bitBuf = (bitBuf << 8) | 0xff;
                bitCnt += 8;
                continue;
              }
              const m = buf[nextPos];
              if (m === 0x00) {
                scanPos = nextPos + 1;
                bitBuf = (bitBuf << 8) | 0xff;
                bitCnt += 8;
              } else {
                // 停在 0xFF 标记处，留给外层段循环或 RST 同步消费
                scanPos -= 1;
                markerHit = m;
                bitBuf = (bitBuf << 8) | 0xff;
                bitCnt += 8;
              }
            } else {
              bitBuf = (bitBuf << 8) | b;
              bitCnt += 8;
            }
          }
        };

        const readBits = (n) => {
          if (n === 0) return 0;
          if (bitCnt < n) fillBits(n);
          bitCnt -= n;
          return (bitBuf >>> bitCnt) & ((1 << n) - 1);
        };

        const receiveExtend = (n) => {
          if (n === 0) return 0;
          const v = readBits(n);
          return v < (1 << (n - 1)) ? v - ((1 << n) - 1) : v;
        };

        const decodeHuff = (tab) => {
          if (!tab) throw new Error('missing huffman table');
          if (bitCnt < 8) fillBits(8);
          const peek8 = (bitBuf >>> (bitCnt - 8)) & 0xff;
          const fb = tab.fastBits[peek8];
          if (fb > 0) {
            bitCnt -= fb;
            return tab.fastSym[peek8];
          }
          let code = peek8;
          bitCnt -= 8;
          for (let len = 9; len <= 16; len += 1) {
            if (bitCnt < 1) fillBits(1);
            bitCnt -= 1;
            code = (code << 1) | ((bitBuf >>> bitCnt) & 1);
            if (code <= tab.maxCode[len]) {
              return tab.symbols[tab.valPtr[len] + (code - tab.minCode[len])];
            }
          }
          throw new Error('bad huffman code');
        };

        let eobRun = 0;
        const consumeRestart = () => {
          bitBuf = 0;
          bitCnt = 0;
          markerHit = 0;
          if (scanPos + 1 < buf.length && buf[scanPos] === 0xff) {
            let p = scanPos;
            while (p < buf.length && buf[p] === 0xff) p += 1;
            if (p < buf.length && buf[p] >= 0xd0 && buf[p] <= 0xd7) {
              scanPos = p + 1;
            }
          }
          for (const sc of scanComps) sc.dcPred = 0;
          eobRun = 0;
        };

        const scratch = new Int16Array(64);
        const decodeBlockBaseline = (sc, dstArr, dstOff) => {
          const dcTab = dcTables[sc.td];
          const acTab = acTables[sc.ta];
          const s = decodeHuff(dcTab);
          const diff = receiveExtend(s);
          sc.dcPred += diff;
          if (dstArr) dstArr[dstOff] = sc.dcPred;
          let k = 1;
          while (k < 64) {
            const rs = decodeHuff(acTab);
            const r = rs >> 4;
            const sz = rs & 0x0f;
            if (sz === 0) {
              if (r === 15) {
                k += 16;
                continue;
              }
              break;
            }
            k += r;
            if (k >= 64) break;
            const val = receiveExtend(sz);
            if (dstArr) dstArr[dstOff + ZIGZAG_TO_NATURAL[k]] = val;
            k += 1;
          }
        };

        const decodeBlockProgDcFirst = (sc, dstArr, dstOff) => {
          const s = decodeHuff(dcTables[sc.td]);
          const diff = receiveExtend(s);
          sc.dcPred += diff;
          if (dstArr) dstArr[dstOff] = sc.dcPred << al;
        };

        const decodeBlockProgDcRefine = (dstArr, dstOff) => {
          const bit = readBits(1);
          if (dstArr && bit) dstArr[dstOff] |= (1 << al);
        };

        const decodeBlockProgAcFirst = (sc, dstArr, dstOff) => {
          if (eobRun > 0) {
            eobRun -= 1;
            return;
          }
          const acTab = acTables[sc.ta];
          let k = ss;
          while (k <= se) {
            const rs = decodeHuff(acTab);
            const r = rs >> 4;
            const sz = rs & 0x0f;
            if (sz === 0) {
              if (r < 15) {
                eobRun = (1 << r) + readBits(r) - 1;
                break;
              }
              k += 16;
              continue;
            }
            k += r;
            if (k > se) break;
            const val = receiveExtend(sz) << al;
            if (dstArr) dstArr[dstOff + ZIGZAG_TO_NATURAL[k]] = val;
            k += 1;
          }
        };

        const decodeBlockProgAcRefine = (sc, dstArr, dstOff) => {
          const p1 = 1 << al;
          const m1 = (-1) << al;
          const acTab = acTables[sc.ta];
          let k = ss;
          const refineNonZero = () => {
            if (!dstArr) return;
            const idx = dstOff + ZIGZAG_TO_NATURAL[k];
            const cur = dstArr[idx];
            if (cur !== 0 && readBits(1)) {
              if (cur > 0) dstArr[idx] += p1;
              else dstArr[idx] += m1;
            }
          };
          if (eobRun === 0) {
            while (k <= se) {
              const rs = decodeHuff(acTab);
              let r = rs >> 4;
              const sz = rs & 0x0f;
              let newVal = 0;
              if (sz === 0) {
                if (r < 15) {
                  eobRun = (1 << r) + readBits(r);
                  break;
                }
              } else {
                if (sz !== 1) return;
                newVal = readBits(1) ? p1 : m1;
              }
              while (k <= se) {
                const hasCoef = dstArr ? dstArr[dstOff + ZIGZAG_TO_NATURAL[k]] !== 0 : false;
                if (hasCoef) {
                  refineNonZero();
                } else {
                  if (r === 0) break;
                  r -= 1;
                }
                k += 1;
              }
              if (newVal !== 0 && k <= se && dstArr) {
                dstArr[dstOff + ZIGZAG_TO_NATURAL[k]] = newVal;
              }
              k += 1;
            }
          }
          if (eobRun > 0) {
            while (k <= se) {
              if (dstArr && dstArr[dstOff + ZIGZAG_TO_NATURAL[k]] !== 0) {
                refineNonZero();
              }
              k += 1;
            }
            eobRun -= 1;
          }
        };

        try {
          let mcuCount = 0;
          if (ns === 1) {
            const sc = scanComps[0];
            const c = sc.comp;
            const visBlocksX = Math.ceil((width * c.h) / (maxH * 8));
            const visBlocksY = Math.ceil((height * c.v) / (maxV * 8));
            for (let by = 0; by < visBlocksY; by += 1) {
              for (let bx = 0; bx < visBlocksX; bx += 1) {
                if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
                  consumeRestart();
                }
                const dstArr = c.blocks;
                const dstOff = dstArr ? (by * c.blocksX + bx) * 64 : 0;
                if (!progressive) decodeBlockBaseline(sc, dstArr || scratch, dstArr ? dstOff : 0);
                else if (ss === 0 && ah === 0) decodeBlockProgDcFirst(sc, dstArr, dstOff);
                else if (ss === 0 && ah > 0) decodeBlockProgDcRefine(dstArr, dstOff);
                else if (ss > 0 && ah === 0) decodeBlockProgAcFirst(sc, dstArr, dstOff);
                else decodeBlockProgAcRefine(sc, dstArr, dstOff);
                mcuCount += 1;
              }
            }
          } else {
            for (let my = 0; my < mcuRows; my += 1) {
              for (let mx = 0; mx < mcuCols; mx += 1) {
                if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
                  consumeRestart();
                }
                for (let ci = 0; ci < ns; ci += 1) {
                  const sc = scanComps[ci];
                  const c = sc.comp;
                  const dstArr = c.blocks;
                  for (let vy = 0; vy < c.v; vy += 1) {
                    const by = my * c.v + vy;
                    for (let hx = 0; hx < c.h; hx += 1) {
                      const bx = mx * c.h + hx;
                      const dstOff = dstArr ? (by * c.blocksX + bx) * 64 : 0;
                      if (!progressive) decodeBlockBaseline(sc, dstArr || scratch, dstArr ? dstOff : 0);
                      else if (ss === 0 && ah === 0) decodeBlockProgDcFirst(sc, dstArr, dstOff);
                      else if (ss === 0 && ah > 0) decodeBlockProgDcRefine(dstArr, dstOff);
                      else if (ss > 0 && ah === 0) decodeBlockProgAcFirst(sc, dstArr, dstOff);
                      else decodeBlockProgAcRefine(sc, dstArr, dstOff);
                    }
                  }
                }
                mcuCount += 1;
              }
            }
          }
          decodedAnyScan = true;
        } catch {
          // Progressive 后续精细化扫描若遇截断，只要首轮亮度已解出仍可正常产出 9x8 缩略图
          if (!decodedAnyScan) return null;
        }
        pos = scanPos;
        continue;
      }
      pos = segEnd;
    }

    if (!components || !decodedAnyScan || !components[0]?.blocks) return null;

    const reconstructPlane = (comp) => {
      const qt = quantTables[comp.tq];
      if (!qt) return null;
      const planeW = comp.blocksX * 8;
      const planeH = comp.blocksY * 8;
      const plane = new Uint8Array(planeW * planeH);
      const dequant = new Float32Array(64);
      const blockPixels = new Uint8Array(64);
      for (let by = 0; by < comp.blocksY; by += 1) {
        for (let bx = 0; bx < comp.blocksX; bx += 1) {
          const bOff = (by * comp.blocksX + bx) * 64;
          for (let i = 0; i < 64; i += 1) {
            dequant[i] = comp.blocks[bOff + i] * qt[i];
          }
          idct8x8(dequant, blockPixels);
          const py0 = by * 8;
          const px0 = bx * 8;
          for (let r = 0; r < 8; r += 1) {
            const dstRow = (py0 + r) * planeW + px0;
            const srcRow = r * 8;
            for (let col = 0; col < 8; col += 1) {
              plane[dstRow + col] = blockPixels[srcRow + col];
            }
          }
        }
      }
      const cropW = Math.min(planeW, Math.ceil((width * comp.h) / maxH));
      const cropH = Math.min(planeH, Math.ceil((height * comp.v) / maxV));
      return { plane, planeW, cropW, cropH };
    };

    const isRgb = components.length === 3 && components[1].keepCoeffs && components[2].keepCoeffs;
    if (isRgb) {
      const rPl = reconstructPlane(components[0]);
      const gPl = reconstructPlane(components[1]);
      const bPl = reconstructPlane(components[2]);
      if (!rPl || !gPl || !bPl) return null;
      const gray = new Uint8Array(width * height);
      for (let y = 0; y < height; y += 1) {
        const ry = Math.min(rPl.cropH - 1, Math.floor((y * components[0].v) / maxV));
        const gy = Math.min(gPl.cropH - 1, Math.floor((y * components[1].v) / maxV));
        const by = Math.min(bPl.cropH - 1, Math.floor((y * components[2].v) / maxV));
        for (let x = 0; x < width; x += 1) {
          const rx = Math.min(rPl.cropW - 1, Math.floor((x * components[0].h) / maxH));
          const gx = Math.min(gPl.cropW - 1, Math.floor((x * components[1].h) / maxH));
          const bx = Math.min(bPl.cropW - 1, Math.floor((x * components[2].h) / maxH));
          const r = rPl.plane[ry * rPl.planeW + rx];
          const g = gPl.plane[gy * gPl.planeW + gx];
          const bl = bPl.plane[by * bPl.planeW + bx];
          gray[y * width + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * bl);
        }
      }
      return areaAverageGrayTo9x8(gray, width, height);
    }

    const yPl = reconstructPlane(components[0]);
    if (!yPl) return null;
    if (yPl.cropW === yPl.planeW) {
      return areaAverageGrayTo9x8(yPl.plane, yPl.cropW, yPl.cropH);
    }
    const cropped = new Uint8Array(yPl.cropW * yPl.cropH);
    for (let y = 0; y < yPl.cropH; y += 1) {
      const srcOff = y * yPl.planeW;
      cropped.set(yPl.plane.subarray(srcOff, srcOff + yPl.cropW), y * yPl.cropW);
    }
    return areaAverageGrayTo9x8(cropped, yPl.cropW, yPl.cropH);
  } catch {
    return null;
  }
}

/**
 * 纯 Node 解码 GIF 首帧为 9x8 面积均值灰度矩阵。
 */
export function tryDecodeGifTo9x8Gray(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 14) return null;
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x38) return null;
  try {
    const decoded = decodeGifFirstFrameToPng(buf, { maxLongEdge: 144, maxBytes: 2 * 1024 * 1024 });
    if (!decoded?.buffer) return null;
    return tryDecodePngTo9x8Gray(decoded.buffer);
  } catch {
    return null;
  }
}

/**
 * 纯 Node 解码 24/32-bit 未压缩 BMP 为 9x8 面积均值灰度矩阵。
 */
export function tryDecodeBmpTo9x8Gray(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 54) return null;
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  try {
    const pixelOffset = buf.readUInt32LE(10);
    const dibSize = buf.readUInt32LE(14);
    if (dibSize < 40) return null;
    const width = buf.readInt32LE(18);
    const rawHeight = buf.readInt32LE(22);
    const topDown = rawHeight < 0;
    const height = Math.abs(rawHeight);
    const bpp = buf.readUInt16LE(28);
    const compression = buf.readUInt32LE(30);
    if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return null;
    if ((bpp !== 24 && bpp !== 32) || (compression !== 0 && compression !== 3)) return null;
    const bytesPerPixel = bpp >> 3;
    const rowStride = ((width * bytesPerPixel + 3) & ~3);
    if (pixelOffset + rowStride * height > buf.length) return null;
    const gray = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      const srcY = topDown ? y : (height - 1 - y);
      const rowBase = pixelOffset + srcY * rowStride;
      for (let x = 0; x < width; x += 1) {
        const p = rowBase + x * bytesPerPixel;
        const bl = buf[p];
        const g = buf[p + 1];
        const r = buf[p + 2];
        const al = bytesPerPixel === 4 ? buf[p + 3] : 255;
        const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
        gray[y * width + x] = bytesPerPixel === 4 && al < 255 && al > 0
          ? Math.round((lum * al + 255 * (255 - al)) / 255)
          : Math.round(lum);
      }
    }
    return areaAverageGrayTo9x8(gray, width, height);
  } catch {
    return null;
  }
}

const MACOS_SIPS_BIN = '/usr/bin/sips';
function hasMacosSips() {
  return process.platform === 'darwin' && fs.existsSync(MACOS_SIPS_BIN);
}

/**
 * macOS 无 ffmpeg 时通过内置 sips 解码 WebP 等图片为 9x8 灰度矩阵（同步版）。
 */
export function tryDecodeWithSystemToolSync(buf, ext = '.webp') {
  if (!hasMacosSips() || !Buffer.isBuffer(buf) || buf.length < 12) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sips-'));
  const inFile = path.join(tmpDir, `in${ext || '.webp'}`);
  const outFile = path.join(tmpDir, 'out.png');
  try {
    fs.writeFileSync(inFile, buf);
    const res = spawnSync(MACOS_SIPS_BIN, ['-Z', '128', '-s', 'format', 'png', inFile, '--out', outFile], {
      stdio: 'ignore',
      timeout: 5000,
    });
    if (res.status === 0 && fs.existsSync(outFile)) {
      return tryDecodePngTo9x8Gray(fs.readFileSync(outFile));
    }
  } catch {}
  finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  return null;
}

/**
 * macOS 无 ffmpeg 时通过内置 sips 解码 WebP 等图片为 9x8 灰度矩阵（异步版）。
 */
export async function tryDecodeWithSystemToolAsync(buf, ext = '.webp') {
  if (!hasMacosSips() || !Buffer.isBuffer(buf) || buf.length < 12) return null;
  let tmpDir = '';
  try {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hakimi-sips-'));
    const inFile = path.join(tmpDir, `in${ext || '.webp'}`);
    const outFile = path.join(tmpDir, 'out.png');
    await fs.promises.writeFile(inFile, buf);
    const ok = await new Promise((resolve) => {
      let settled = false;
      const child = spawn(MACOS_SIPS_BIN, ['-Z', '128', '-s', 'format', 'png', inFile, '--out', outFile], {
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        resolve(false);
      }, 5000);
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      child.once('error', () => finish(false));
      child.once('close', (code) => finish(code === 0));
    });
    if (ok) {
      const pngBuf = await fs.promises.readFile(outFile).catch(() => null);
      if (pngBuf) return tryDecodePngTo9x8Gray(pngBuf);
    }
  } catch {}
  finally {
    if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  return null;
}

/**
 * 纯内存零子进程快速解码（PNG / JPEG / GIF / BMP），失败返回 null。
 */
export function tryDecodePureJsTo9x8Gray(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return tryDecodePngTo9x8Gray(buf);
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return tryDecodeJpegTo9x8Gray(buf);
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return tryDecodeGifTo9x8Gray(buf);
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return tryDecodeBmpTo9x8Gray(buf);
  }
  return null;
}
