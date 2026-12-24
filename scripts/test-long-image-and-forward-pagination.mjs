import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  computeLongImageSlicePlan,
  normalizeImageForModel,
  shrinkPngInPureNode,
  sniffImage,
} from '../src/media-normalize.js';
import { createMediaPipeline, getImageDimensions } from '../src/bridge/media-pipeline.js';
import { discoverLocalFfmpegBinary, resetFfmpegProbeCache } from '../src/voice-core.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/**
 * 构造带水平彩色色带与文字模拟纹路的 RGB PNG（支持 700×12800 超长截图测试）。
 */
function makeBandedLongPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const off = y * stride;
    raw[off] = 0; // filter None
    // Top band (0..1279): Pure Red; Overlap zone (1280..1310): Pure Green; Mid (6000..7000): Yellow; Bottom (11500..end): Pure Blue
    let r = 240; let g = 240; let b = 245;
    if (y < 1260) { r = 220; g = 30; b = 30; }
    else if (y >= 1260 && y < 1310) { r = 20; g = 210; b = 40; }
    else if (y >= 6000 && y < 7000) { r = 230; g = 200; b = 20; }
    else if (y >= height - 900) { r = 25; g = 60; b = 230; }
    // Add deterministic pseudo-text stripes so compressed output exceeds trivial flat size
    const stripe = ((y % 29) < 4);
    for (let x = 0; x < width; x += 1) {
      const p = off + 1 + x * 3;
      if (stripe && x >= 60 && x <= 580 && ((x >> 3) % 3 !== 0)) {
        raw[p] = 25; raw[p + 1] = 25; raw[p + 2] = 25;
      } else {
        raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
      }
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function samplePngCenterRgb(pngBuf, relY = 0.5) {
  let width = 0; let height = 0; let colorType = 2;
  const idats = [];
  let pos = 8;
  while (pos + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.toString('ascii', pos + 4, pos + 8);
    const chunk = pngBuf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      colorType = chunk[9];
    } else if (type === 'IDAT') idats.push(chunk);
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idats));
  let prev = Buffer.alloc(stride);
  let curr = Buffer.alloc(stride);
  const targetY = Math.min(height - 1, Math.max(0, Math.floor(height * relY)));
  for (let y = 0; y <= targetY; y += 1) {
    const srcOff = y * (stride + 1);
    const f = inflated[srcOff];
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[srcOff + 1 + x];
      const left = x >= bpp ? curr[x - bpp] : 0;
      const up = y > 0 ? prev[x] : 0;
      const ul = (y > 0 && x >= bpp) ? prev[x - bpp] : 0;
      let paeth = left + up - ul;
      const pa = Math.abs(paeth - left);
      const pb = Math.abs(paeth - up);
      const pc = Math.abs(paeth - ul);
      const pr = (pa <= pb && pa <= pc) ? left : (pb <= pc ? up : ul);
      curr[x] = (f === 1 ? raw + left : f === 2 ? raw + up : f === 3 ? raw + ((left + up) >> 1) : f === 4 ? raw + pr : raw) & 0xff;
    }
    if (y === targetY) {
      const cx = Math.floor(width / 2) * bpp;
      return { width, height, r: curr[cx], g: curr[cx + 1], b: curr[cx + 2] };
    }
    [prev, curr] = [curr, prev];
  }
  return null;
}

test('1. 超长截图 (700x12800) 智能竖切规划、FFmpeg 单通竖切与零 FFmpeg 纯 Node PNG 分段清晰度验证', async () => {
  const plan = computeLongImageSlicePlan(700, 12800);
  assert.ok(plan);
  assert.equal(plan.isLongImage, true);
  assert.equal(plan.axis, 'vertical');
  assert.equal(plan.aspectRatio, 18.29);
  assert.ok(plan.overlapPx >= 80 && plan.overlapPx <= 120, `overlapPx (${plan.overlapPx}) should be within 80~120px`);
  assert.equal(plan.sliceCount, 11);
  assert.equal(plan.slices[0].startPx, 0);
  assert.equal(plan.slices[1].startPx, plan.slices[0].endPx - plan.overlapPx, 'consecutive slices must overlap by overlapPx');
  assert.equal(plan.slices[plan.sliceCount - 1].endPx, 12800, 'final slice must cover right to bottom edge');
  assert.equal(computeLongImageSlicePlan(800, 1200), null, 'ordinary 2:3 image must not be marked as long image');

  const tallPng = makeBandedLongPng(700, 12800);

  // 1a) FFmpeg auto-first-slice & explicit slice pagination
  const s1Ffmpeg = await normalizeImageForModel(tallPng, 'image/png', {
    maxModelBytes: 120 * 1024,
    maxLongEdge: 1152,
    autoSliceLongImage: true,
  });
  assert.equal(s1Ffmpeg.ok, true);
  assert.equal(s1Ffmpeg.isLongImage, true);
  assert.deepEqual(s1Ffmpeg.originalSize, { width: 700, height: 12800 });
  assert.equal(s1Ffmpeg.sliceIndex, 1);
  assert.equal(s1Ffmpeg.sliceCount, 11);
  assert.equal(s1Ffmpeg.autoSlicedFirstPage, true);
  assert.equal(s1Ffmpeg.hasMoreSlices, true);
  assert.equal(s1Ffmpeg.nextSliceIndex, 2);
  assert.ok(s1Ffmpeg.buffer.length <= 120 * 1024);
  const s1Dims = getImageDimensions(s1Ffmpeg.buffer);
  assert.ok(s1Dims.width >= 500, `HD slice width (${s1Dims.width}px) must avoid 63px barcode degradation`);
  assert.ok(s1Dims.height >= 950 && s1Dims.height <= 1152);

  // 1b) Zero-FFmpeg pure-Node PNG crop+scale fallback: verify distinct color bands & overlap zone across slices 1, 2, 11
  const s1Pure = shrinkPngInPureNode(tallPng, { maxLongEdge: 1152, maxBytes: 120 * 1024, cropRect: plan.slices[0] });
  const s2Pure = shrinkPngInPureNode(tallPng, { maxLongEdge: 1152, maxBytes: 120 * 1024, cropRect: plan.slices[1] });
  const s11Pure = shrinkPngInPureNode(tallPng, { maxLongEdge: 1152, maxBytes: 120 * 1024, cropRect: plan.slices[10] });
  assert.ok(s1Pure?.buffer && s2Pure?.buffer && s11Pure?.buffer);
  const s11Meta = await normalizeImageForModel(tallPng, 'image/png', { maxModelBytes: 120 * 1024, maxLongEdge: 1152, sliceIndex: 11 });
  assert.equal(s11Meta.ok, true);
  assert.equal(s11Meta.hasMoreSlices, false);
  assert.equal(s11Meta.nextSliceIndex, null);
  const topSample = samplePngCenterRgb(s1Pure.buffer, 0.25);
  assert.ok(topSample.width >= 500, 'Pure-Node PNG slice must preserve >= 500px readable width');
  assert.ok(topSample.r > 180 && topSample.g < 80, 'Slice 1 top must capture Red band');
  // Overlap zone (1260..1310 = Green) sits near bottom of Slice 1 (0..1330) AND near top of Slice 2 (1232..2562)!
  const overlapInS1 = samplePngCenterRgb(s1Pure.buffer, 1285 / 1330);
  const overlapInS2 = samplePngCenterRgb(s2Pure.buffer, (1285 - 1232) / 1330);
  assert.ok(overlapInS1.g > 150 && overlapInS1.r < 90, 'Overlap line must appear near bottom of Slice 1');
  assert.ok(overlapInS2.g > 150 && overlapInS2.r < 90, 'Overlap line must ALSO appear near top of Slice 2 (no cut characters)');
  const bottomSample = samplePngCenterRgb(s11Pure.buffer, 0.75);
  assert.ok(bottomSample.b > 170 && bottomSample.r < 80, 'Final slice must capture Blue bottom band');

  // 1c) Scheme 1 whole-image overview metadata + out-of-range sliceIndex validation
  const overview = await normalizeImageForModel(tallPng, 'image/png', {
    maxModelBytes: 120 * 1024,
    maxLongEdge: 1152,
    autoSliceLongImage: false,
  });
  assert.equal(overview.ok, true);
  assert.equal(overview.isLongImage, true);
  assert.equal(overview.sliceCount, 11);
  assert.match(overview.note, /超长图 700×12800/);

  const outOfBounds = await normalizeImageForModel(tallPng, 'image/png', { sliceIndex: 15 });
  assert.equal(outOfBounds.ok, false);
  assert.match(outOfBounds.error, /超出该超长图总段数/);
});

test('2. 跨平台本机 FFmpeg 零配置自动发现覆盖 ShareX / Conda / Miniforge / Homebrew / Winget', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ff-disc-'));
  try {
    resetFfmpegProbeCache();
    const sharexBin = path.join(tmpHome, 'Documents', 'ShareX', 'Tools', 'ffmpeg.exe');
    fs.mkdirSync(path.dirname(sharexBin), { recursive: true });
    fs.writeFileSync(sharexBin, 'MZ-fake');
    const winFound = discoverLocalFfmpegBinary({
      platform: 'win32',
      env: { PATH: '', ProgramFiles: path.join(tmpHome, 'PF'), 'ProgramFiles(x86)': path.join(tmpHome, 'PF86') },
      homeDir: tmpHome,
      includeDriveScan: false,
    });
    assert.equal(winFound?.path, sharexBin);
    assert.equal(winFound?.via, 'sharex');

    const condaHome = path.join(tmpHome, 'mac-user');
    const miniforgeBin = path.join(condaHome, 'miniforge3', 'bin', 'ffmpeg');
    fs.mkdirSync(path.dirname(miniforgeBin), { recursive: true });
    fs.writeFileSync(miniforgeBin, '#!/bin/sh\n');
    // Note: if /opt/homebrew or /usr/local doesn't exist on Linux VM, darwin falls through to miniforge3!
    if (!fs.existsSync('/opt/homebrew/bin/ffmpeg') && !fs.existsSync('/usr/local/bin/ffmpeg')) {
      const macFound = discoverLocalFfmpegBinary({
        platform: 'darwin',
        env: { PATH: '' },
        homeDir: condaHome,
      });
      assert.equal(macFound?.path, miniforgeBin);
      assert.equal(macFound?.via, 'conda');
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('3. 合并转发聊天记录 >5 张图片分页读取 (imageOffset)、单张放大 (imageIndex) 与转发内超长图切片 (sliceIndex) 全链路验证', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fwd-12img-'));
  try {
    const smallCard = makeBandedLongPng(160, 120);
    const longShot = makeBandedLongPng(700, 12800);
    const fakeImages = new Map();
    for (let i = 1; i <= 12; i += 1) {
      fakeImages.set(`img_${i}.png`, i === 7 ? longShot : smallCard);
    }

    const sessionKey = 'qq:group:889900';
    const agentToken = 'tok_fwd_12';
    const messageMediaStore = new Map();
    const forwardMediaRefs = new Map();
    const seenForwardIds = new Map([[sessionKey, new Set(['fwd_12_test'])]]);
    const convState = {
      agentToken,
      unread: [{ seq: 10, messageId: '501', forwardIds: ['fwd_12_test'], text: '[转发消息 id=fwd_12_test]' }],
      recentMessages: [],
    };
    const socialV2 = { conversations: new Map([[sessionKey, convState]]), paused: false };

    const forwardMediaKey = (m) => `${m?.kind || 'image'}:${m?.file || m?.url || ''}`;
    const rememberForwardMedia = (k, msgs) => {
      let map = forwardMediaRefs.get(k);
      if (!map) forwardMediaRefs.set(k, (map = new Map()));
      for (const msg of msgs || []) {
        for (const m of msg?.media || []) {
          map.set(forwardMediaKey(m), { media: m, until: Date.now() + 600_000 });
        }
      }
    };

    const bot = {
      getImage: async ({ file }) => {
        const buf = fakeImages.get(file);
        return buf ? { base64: buf.toString('base64') } : {};
      },
      raw: async (action, params) => {
        assert.equal(action, 'get_forward_msg');
        if (params.id === 'fwd_12_test') {
          // Top-level has 6 images (img_1..img_6) + nested forward fwd_nested_6 with 8 nodes containing img_7..img_12
          const topNodes = [];
          for (let i = 1; i <= 6; i += 1) {
            topNodes.push({
              type: 'node',
              data: {
                name: `群友${i}`,
                uin: String(10000 + i),
                time: 1700000000 + i,
                content: [{ type: 'image', data: { file: `img_${i}.png` } }],
              },
            });
          }
          topNodes.push({
            type: 'node',
            data: {
              name: '套娃分享者',
              uin: '20000',
              time: 1700000099,
              content: [{ type: 'forward', data: { id: 'fwd_nested_6' } }],
            },
          });
          return { messages: topNodes };
        }
        if (params.id === 'fwd_nested_6') {
          // First 3 nodes are text, nodes 4..9 carry img_7 (ultra-long!) .. img_12 (verifies nested >3 nodes fix!)
          const nestedNodes = [
            { type: 'node', data: { name: 'A', uin: '1', content: '铺垫1' } },
            { type: 'node', data: { name: 'B', uin: '2', content: '铺垫2' } },
            { type: 'node', data: { name: 'C', uin: '3', content: '铺垫3' } },
          ];
          for (let i = 7; i <= 12; i += 1) {
            nestedNodes.push({
              type: 'node',
              data: {
                name: `内层群友${i}`,
                uin: String(30000 + i),
                content: [{ type: 'image', data: { file: `img_${i}.png` } }],
              },
            });
          }
          return { messages: nestedNodes };
        }
        throw new Error(`unexpected forward id ${params.id}`);
      },
    };

    const cfg = { socialV2: { media: { maxCount: 5, normalize: true }, tools: { getForwardMsg: true, getImages: true } } };
    const mediaPipeline = createMediaPipeline({
      rootDir: tmpDir,
      getCfg: () => cfg,
      getCurrentMode: () => 'reserved2',
      getBot: () => bot,
      getSocialV2: () => socialV2,
      getSocialV2State: (k) => socialV2.conversations.get(k),
      getMessageMediaStore: () => messageMediaStore,
      extractMediaFromSegments: () => [],
    });

    const ctx = {
      STATE_DIR: tmpDir,
      MAX_MEDIA_COUNT: mediaPipeline.MAX_MEDIA_COUNT,
      MAX_MEDIA_STORE_PER_KEY: 500,
      cfg,
      currentMode: 'reserved2',
      bot,
      getBotForKey: () => bot,
      socialV2,
      getSocialV2State: (k) => socialV2.conversations.get(k),
      seenForwardIds,
      forwardMediaRefs,
      forwardMediaKey,
      rememberForwardMedia,
      messageMediaStore,
      canonicalV2Key: (k) => k,
      agentTokenOk: (k, tok) => socialV2.conversations.get(k)?.agentToken === tok,
      modeAllowed: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      findMessageMedia: mediaPipeline.findMessageMedia,
      fetchMediaData: mediaPipeline.fetchMediaData,
      fetchOneBotAvBuffer: mediaPipeline.fetchOneBotAvBuffer,
      log: () => {},
      appendActivity: () => {},
    };
    const routeHandler = createWaitAndInspectRoutes(ctx);

    const callApi = async (urlStr, opts = {}) => {
      const method = opts.method || 'GET';
      const u = new URL(urlStr, 'http://localhost');
      const bodyObj = opts.body ? JSON.parse(opts.body) : {};
      let resp = null;
      let status = 200;
      const handled = await routeHandler(
        { method, headers: { 'x-agent-token': agentToken, ...(opts.headers || {}) } },
        {},
        u,
        {
          readBody: async () => bodyObj,
          sendJson: (payload, code = 200) => { status = code; resp = payload; },
        },
      );
      assert.equal(handled, true, `Route ${method} ${u.pathname} should be handled`);
      if (status >= 400) throw new Error(resp?.error || `HTTP ${status}`);
      return resp;
    };

    // Register qq_get_forward_msg on a minimal mock MCP server to test exact MCP tool pagination & slicing
    const registeredTools = new Map();
    registerExtendedMediaTools({
      server: {
        tool(name, _desc, _schema, handler) {
          registeredTools.set(name, handler);
        },
      },
      cfg,
      z: {
        string: () => ({ optional() { return this; }, describe() { return this; }, min() { return this; }, max() { return this; } }),
        number: () => ({ int() { return this; }, min() { return this; }, max() { return this; }, positive() { return this; }, optional() { return this; }, describe() { return this; } }),
        boolean: () => ({ optional() { return this; }, describe() { return this; } }),
        union: () => ({ optional() { return this; }, describe() { return this; } }),
        enum: () => ({ optional() { return this; }, describe() { return this; } }),
        array: () => ({ optional() { return this; }, describe() { return this; }, min() { return this; }, max() { return this; } }),
        object: () => ({ optional() { return this; }, describe() { return this; } }),
      },
      agentApi: callApi,
      serializeModelData: (d) => JSON.stringify(d),
    });

    const getFwdTool = registeredTools.get('qq_get_forward_msg');
    assert.equal(typeof getFwdTool, 'function');

    // Page 1 (default imageOffset=0): returns images 1..5 and explicitly warns images 6..12 remain!
    const page1 = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_12_test' });
    const page1Images = page1.content.filter((c) => c.type === 'image');
    assert.equal(page1Images.length, 5, 'Page 1 returns first 5 images within inline budget');
    assert.match(page1.content[0].text, /第 1~5 张 \/ 共 12 张/);
    assert.match(page1.content[0].text, /后面还有第 6~12 张图片尚未查看/);
    assert.match(page1.content[0].text, /imageOffset=5/);

    // Page 2 (imageOffset=5): returns images 6..10 (including long screenshot #7 auto-sliced to HD Slice 1/11!)
    const page2 = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_12_test', imageOffset: 5 });
    const page2Images = page2.content.filter((c) => c.type === 'image');
    assert.equal(page2Images.length, 5, 'Page 2 returns images 6..10');
    assert.match(page2.content[0].text, /转发内图片 6/);
    assert.match(page2.content[0].text, /转发内图片 7.*超长图 700×12800/);
    assert.match(page2.content[0].text, /转发内超长图分段提示（图片 7：当前第 1\/11 段/);
    assert.match(page2.content[0].text, /imageOffset=10/);
    const page2Json = JSON.parse(page2.content[1].text);
    assert.equal(page2Json.totalImages, 12);
    assert.deepEqual(page2Json.returnedImageRange, [6, 10]);
    assert.equal(page2Json.messages, undefined, 'Follow-up pagination omits redundant 50-message text dump');

    // Page 3 (imageOffset=10): returns final images 11..12
    const page3 = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_12_test', imageOffset: 10 });
    const page3Images = page3.content.filter((c) => c.type === 'image');
    assert.equal(page3Images.length, 2, 'Page 3 returns remaining images 11..12');
    assert.match(page3.content[0].text, /转发内图片 11/);
    assert.match(page3.content[0].text, /转发内图片 12/);
    assert.doesNotMatch(page3.content[0].text, /后面还有/);

    // Zoom + Slice (imageIndex=7, sliceIndex=2): reads HD Slice 2 of forwarded long screenshot #7
    const zoomSlice2 = await getFwdTool({
      key: sessionKey,
      token: agentToken,
      id: 'fwd_12_test',
      imageIndex: 7,
      sliceIndex: 2,
    });
    const zoomImgs = zoomSlice2.content.filter((c) => c.type === 'image');
    assert.equal(zoomImgs.length, 1);
    assert.match(zoomSlice2.content[0].text, /高清切片第 2\/11 段/);
    const zDims = sniffImage(Buffer.from(zoomImgs[0].data, 'base64'));
    assert.ok(zDims.width >= 500, `Forwarded long screenshot slice 2 must stay HD (${zDims.width}x${zDims.height})`);

    // Direct /api/images/message on forwarded node synthetic mediaMessageId (fwd_fwd_nested_6_4 = image #7) ALSO works!
    const directSlice11 = await callApi(
      `/api/images/message?key=${encodeURIComponent(sessionKey)}&messageId=fwd_fwd_nested_6_4&sliceIndex=11`,
    );
    assert.equal(directSlice11.ok, true);
    assert.equal(directSlice11.hasLongImage, true);
    assert.equal(directSlice11.images[0].isLongImage, true);
    assert.equal(directSlice11.images[0].sliceIndex, 11);
    assert.equal(directSlice11.images[0].hasMoreSlices, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('4. bili_search_videos / bili_read_video / music_* 兼容多余 key 参数、区分缺参 token 与失效 token、并显式声明必传 token（无需传 key）', async () => {
  const { createBilibiliRoutes } = await import('../src/routes/bilibili.js');
  const mcpSafeSrc = fs.readFileSync(path.join(process.cwd(), 'src/mcp-onebot-safe.js'), 'utf8');
  const readHistSrc = fs.readFileSync(path.join(process.cwd(), 'src/onebot-mcp/read-and-history-tools.js'), 'utf8');

  // Descriptions explicitly remind model: 必传 token，无需传 key
  assert.match(mcpSafeSrc, /bili_search_videos:.*必传 token，无需传 key/);
  assert.match(mcpSafeSrc, /bili_read_video:.*必传 token，无需传 key/);
  assert.match(mcpSafeSrc, /music_listen:.*必传 token，无需传 key/);
  assert.match(mcpSafeSrc, /music_search:.*必传 token，无需传 key/);
  assert.match(mcpSafeSrc, /toleratesExtraSessionKey/);
  assert.match(readHistSrc, /'bili_search_videos',[\s\S]{0,120}必传 token，无需传 key/);
  assert.match(readHistSrc, /'bili_read_video',[\s\S]{0,140}必传 token，无需传 key/);

  const biliRoute = createBilibiliRoutes({
    getCfg: () => ({ bilibili: { enabled: true }, socialV2: { tools: {} } }),
    normalizeBiliConfig: (c) => c || { enabled: true },
    biliClient: {
      searchVideos: async (kw) => ({ ok: true, items: [{ title: `命中:${kw}`, bvid: 'BV1test' }] }),
      readVideo: async (target) => ({ ok: true, bvid: target, title: '测试视频' }),
    },
    resolveAgentTokenIdentity: (tok) => (
      tok === 'tok_valid_group'
        ? { valid: true, kind: 'qq-group', key: 'qq:group:123', mid: '' }
        : { valid: false, kind: 'invalid', key: '', mid: '' }
    ),
    verifyDesktopOwnerCall: () => false, // Simulate active group-chat wake turn
    getAllowedBiliMids: () => [],
  });

  const invokeBili = async (urlPath, headers = {}) => {
    let status = 200;
    let out = null;
    await biliRoute(
      { method: 'GET', headers: { 'x-agent-call': '1', ...headers } },
      {},
      new URL(urlPath, 'http://localhost'),
      {
        readBody: async () => ({}),
        sendJson: (payload, code = 200) => { status = code; out = payload; },
      },
    );
    return { status, out };
  };

  // 4a) Missing token -> explicit "缺少必填参数 token" + "无需传 key"
  const missingRes = await invokeBili('/api/bili/agent/search?keyword=hakimi');
  assert.equal(missingRes.status, 403);
  assert.equal(missingRes.out?.code, 'missing_agent_token');
  assert.match(missingRes.out?.error || '', /缺少必填参数 token/);
  assert.match(missingRes.out?.error || '', /无需传 key/);

  // 4b) Expired / wrong token -> explicit "传入的 token 已失效"
  const badRes = await invokeBili('/api/bili/agent/search?keyword=hakimi', { 'x-agent-token': 'tok_expired' });
  assert.equal(badRes.status, 403);
  assert.equal(badRes.out?.code, 'invalid_agent_token');
  assert.match(badRes.out?.error || '', /传入的 token 已失效/);

  // 4c) Valid token succeeds
  const okRes = await invokeBili('/api/bili/agent/search?keyword=hakimi', { 'x-agent-token': 'tok_valid_group' });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.out?.ok, true);
});
