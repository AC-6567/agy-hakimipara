import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  LOCAL_VIDEO_POLICY_DEFAULTS,
  computeDynamicVideoRateCap,
  loadAndPruneLocalVideoCache,
  prepareLocalVideoWithCache,
} from '../src/native-media.js';
import { createMediaPipeline } from '../src/bridge/media-pipeline.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { resolveFfmpeg } from '../src/voice-core.js';

const LOCAL_URL_BASE = ['http:', '', 'localhost'].join('/');

function makeTinyPng(r = 220, g = 80, b = 60) {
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
  function chunk(type, data) {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(16 * (1 + 16 * 3));
  for (let y = 0; y < 16; y += 1) {
    const off = y * (1 + 16 * 3);
    raw[off] = 0;
    for (let x = 0; x < 16; x += 1) {
      const p = off + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function padMp4ToBytes(baseMp4, targetBytes, saltByte = 0x41) {
  const freeLen = Math.max(16, targetBytes - baseMp4.length);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(freeLen, 0);
  hdr.write('free', 4, 'ascii');
  const body = Buffer.alloc(freeLen - 8, 0);
  body[0] = saltByte;
  return Buffer.concat([baseMp4, hdr, body]);
}

function getLiveFfmpeg() {
  const cand = resolveFfmpeg();
  if (cand && spawnSync(cand, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0) {
    return cand;
  }
  return '';
}

function buildMinimalMp4(tagByte = 1) {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x00, 0x10, 0x6d, 0x64, 0x61, 0x74,
    tagByte, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
  ]);
}

test('1. 按时长动态码率封顶 computeDynamicVideoRateCap：短片高上限、长片自适应降码率与 14MB 目标体积单遍命中', async () => {
  const cap60 = computeDynamicVideoRateCap({
    targetMaxBytes: LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
    durationSec: 60,
    audioKbps: 48,
  });
  assert.ok(cap60.videoMaxKbps >= 1500 && cap60.videoMaxKbps <= 1800, `60s cap=${cap60.videoMaxKbps}`);
  assert.equal(cap60.bufsizeKbps, cap60.videoMaxKbps * 2);

  const cap300 = computeDynamicVideoRateCap({
    targetMaxBytes: LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
    durationSec: 300,
    audioKbps: 48,
  });
  assert.ok(cap300.videoMaxKbps >= 260 && cap300.videoMaxKbps <= 340, `300s cap=${cap300.videoMaxKbps}`);

  const cap600 = computeDynamicVideoRateCap({
    targetMaxBytes: LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
    durationSec: 600,
    audioKbps: 40,
  });
  assert.ok(cap600.videoMaxKbps >= 110 && cap600.videoMaxKbps <= 160, `600s cap=${cap600.videoMaxKbps}`);

  const cap1800 = computeDynamicVideoRateCap({
    targetMaxBytes: LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
    durationSec: 1800,
    audioKbps: 24,
  });
  assert.ok(cap1800.videoMaxKbps >= 28 && cap1800.videoMaxKbps <= 50, `1800s cap=${cap1800.videoMaxKbps}`);

  assert.deepEqual(computeDynamicVideoRateCap({ durationSec: 0 }), {
    totalTargetKbps: 0,
    videoMaxKbps: 0,
    bufsizeKbps: 0,
  });
});

test('2. 双槽并行压制 + local-video-cache.json 写前重读合并：2 个 >14MB 视频并发落盘不丢任何条目与 messageIndex', async (t) => {
  const liveFfmpeg = getLiveFfmpeg();
  if (!liveFfmpeg) {
    t.skip('未检测到本机 ffmpeg，跳过真实双槽并行转码验证');
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-dual-vid-merge-'));
  try {
    const stateDir = path.join(tmpRoot, 'state');
    const cacheDir = path.join(stateDir, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    const basePath1 = path.join(tmpRoot, 'raw1.mp4');
    const basePath2 = path.join(tmpRoot, 'raw2.mp4');
    execFileSync(liveFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=12:d=3',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '32k', basePath1,
    ], { windowsHide: true });
    execFileSync(liveFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=12:d=3',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '32k', basePath2,
    ], { windowsHide: true });

    const bigVid1 = padMp4ToBytes(fs.readFileSync(basePath1), 16 * 1024 * 1024, 0x11);
    const bigVid2 = padMp4ToBytes(fs.readFileSync(basePath2), 16 * 1024 * 1024, 0x22);

    const [r1, r2] = await Promise.all([
      prepareLocalVideoWithCache({
        buffer: bigVid1,
        stateDir,
        cacheDir,
        sessionKey: 'qq:group:777',
        messageId: 'fwd:vid1',
        durationSec: 3,
      }),
      prepareLocalVideoWithCache({
        buffer: bigVid2,
        stateDir,
        cacheDir,
        sessionKey: 'qq:group:777',
        messageId: 'fwd:vid2',
        durationSec: 3,
      }),
    ]);

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.transcoded, true);
    assert.equal(r2.transcoded, true);
    assert.notEqual(r1.videoKey, r2.videoKey);
    assert.ok(r1.bytes <= LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes);
    assert.ok(r2.bytes <= LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes);

    const mergedCache = loadAndPruneLocalVideoCache({ stateDir });
    assert.ok(mergedCache.entries[r1.videoKey], '写前合并必须保留并发视频 1 的缓存条目');
    assert.ok(mergedCache.entries[r2.videoKey], '写前合并必须保留并发视频 2 的缓存条目');
    assert.deepEqual(mergedCache.messageIndex['qq:group:777#fwd:vid1'], [r1.videoKey]);
    assert.deepEqual(mergedCache.messageIndex['qq:group:777#fwd:vid2'], [r2.videoKey]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('3. 服务端总预算不足提前降级九宫格 + 客户端断连 (req close) 秒杀排队的 FFmpeg 任务', async (t) => {
  const liveFfmpeg = getLiveFfmpeg();
  if (!liveFfmpeg) {
    t.skip('未检测到本机 ffmpeg，跳过九宫格提前降级与断连止损验证');
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fwd-budget-abort-'));
  try {
    const basePath = path.join(tmpRoot, 'clip.mp4');
    execFileSync(liveFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=10:d=4',
      '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      basePath,
    ], { windowsHide: true });
    const bigMp4 = padMp4ToBytes(fs.readFileSync(basePath), 16 * 1024 * 1024, 0x33);

    const sessionKey = 'qq:group:991122';
    const agentToken = 'tok_budget_test';
    const forwardMediaRefs = new Map();
    const forwardMediaKey = (m) => `video:${m?.file || ''}`;
    forwardMediaRefs.set(
      sessionKey,
      new Map([
        ['video:big1.mp4', { media: { kind: 'video', file: 'big1.mp4', summary: '大视频1.mp4' }, until: Date.now() + 600_000 }],
        ['video:big2.mp4', { media: { kind: 'video', file: 'big2.mp4', summary: '大视频2.mp4' }, until: Date.now() + 600_000 }],
      ]),
    );

    let slowDownloadAborted = false;
    const ctx = {
      STATE_DIR: tmpRoot,
      MAX_MEDIA_COUNT: 5,
      currentMode: 'reserved2',
      cfg: { socialV2: { tools: { getForwardMsg: true } } },
      canonicalV2Key: (k) => k,
      agentTokenOk: (_k, tok) => tok === agentToken,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      forwardMediaRefs,
      forwardMediaKey,
      fetchMediaData: async () => [],
      fetchOneBotAvBuffer: async (item, opts = {}) => {
        if (item.file === 'slow_abort.mp4') {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 5000);
            opts.signal?.addEventListener('abort', () => {
              slowDownloadAborted = true;
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          if (opts.signal?.aborted) return { error: '请求已取消', aborted: true };
        }
        return { buffer: bigMp4 };
      },
      log: () => {},
    };
    const handler = createWaitAndInspectRoutes(ctx);

    // 3a) budgetMs=6000 (< minTranscodeBudgetMs=15000)：跳过漫长完整转码，立即在 ~1s 内提前降级为 3x3 九宫格！
    let budgetResp = null;
    const t0 = Date.now();
    await handler(
      { method: 'POST', headers: { 'x-agent-token': agentToken } },
      {},
      new URL('/api/socialV2/forward-media', LOCAL_URL_BASE),
      {
        readBody: async () => ({
          key: sessionKey,
          media: [{ kind: 'video', file: 'big1.mp4', _displayIndex: 1 }],
          budgetMs: 6000,
          minTranscodeBudgetMs: 15000,
        }),
        sendJson: (payload) => { budgetResp = payload; },
      },
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(budgetResp?.ok, true);
    assert.equal(budgetResp?.videos?.length, 1);
    assert.equal(budgetResp.videos[0].ok, true);
    assert.equal(budgetResp.videos[0].mode, 'grid', '剩余预算不足以完成完整转码时必须提前自动降级为九宫格');
    assert.equal(budgetResp.videos[0].degradedByBudget, true);
    assert.ok(budgetResp.videos[0].data && budgetResp.videos[0].bytes > 100);
    assert.ok(elapsedMs < 5500, `提前降级九宫格耗时应远低于预算上限 (${elapsedMs}ms)`);

    // 3b) 客户端中途断开 HTTP 连接 (req.emit('close'))：立即触发 AbortSignal 止损退出
    forwardMediaRefs.get(sessionKey).set('video:slow_abort.mp4', {
      media: { kind: 'video', file: 'slow_abort.mp4' },
      until: Date.now() + 600_000,
    });
    const fakeReq = Object.assign(new EventEmitter(), {
      method: 'POST',
      headers: { 'x-agent-token': agentToken },
    });
    const fakeRes = Object.assign(new EventEmitter(), { writableEnded: false });
    let closedRespSent = false;
    const abortStart = Date.now();
    setTimeout(() => fakeReq.emit('close'), 80);
    await handler(
      fakeReq,
      fakeRes,
      new URL('/api/socialV2/forward-media', LOCAL_URL_BASE),
      {
        readBody: async () => ({
          key: sessionKey,
          media: [{ kind: 'video', file: 'slow_abort.mp4' }],
          budgetMs: 30000,
        }),
        sendJson: () => { closedRespSent = true; },
      },
    );
    const abortElapsed = Date.now() - abortStart;
    assert.equal(slowDownloadAborted, true, 'req close 必须立即传播 AbortSignal 中止拉流/转码任务');
    assert.equal(closedRespSent, false, '客户端已断连后不应再写回响应');
    assert.ok(abortElapsed < 1500, `断连止损应在毫秒级返回，实测 ${abortElapsed}ms`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('4. qq_get_forward_msg 图文拆批防连坐（MAX_MEDIA_COUNT=3 + 视频故障零连坐）与 >2 视频翻页提示 (videoOffset)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fwd-4vid-split-'));
  try {
    const png1 = makeTinyPng(220, 60, 60);
    const png2 = makeTinyPng(60, 200, 80);
    const png3 = makeTinyPng(60, 90, 230);
    const fakeImgs = new Map([
      ['p1.png', png1],
      ['p2.png', png2],
      ['p3.png', png3],
    ]);
    const fakeVids = new Map([
      ['v1.mp4', buildMinimalMp4(1)],
      ['v2.mp4', buildMinimalMp4(2)],
      ['v3.mp4', buildMinimalMp4(3)],
      ['v4.mp4', buildMinimalMp4(4)],
    ]);

    const sessionKey = 'qq:group:667788';
    const agentToken = 'tok_split_4vid';
    const messageMediaStore = new Map();
    const forwardMediaRefs = new Map();
    const seenForwardIds = new Map([[sessionKey, new Set(['fwd_4vid'])]]);
    const convState = {
      agentToken,
      unread: [{ seq: 1, messageId: '900', forwardIds: ['fwd_4vid'], text: '[转发消息 id=fwd_4vid]' }],
      recentMessages: [],
    };
    const socialV2 = { conversations: new Map([[sessionKey, convState]]), paused: false };
    const forwardMediaKey = (m) => `${m?.kind || 'image'}:${m?.file || ''}`;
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
        const buf = fakeImgs.get(file);
        return buf ? { base64: buf.toString('base64') } : {};
      },
      raw: async (action, params) => {
        assert.equal(action, 'get_forward_msg');
        assert.equal(params.id, 'fwd_4vid');
        return {
          messages: [
            {
              type: 'node',
              data: {
                name: '群友A',
                uin: '1001',
                time: 1700000001,
                content: [
                  { type: 'image', data: { file: 'p1.png' } },
                  { type: 'image', data: { file: 'p2.png' } },
                  { type: 'image', data: { file: 'p3.png' } },
                ],
              },
            },
            ...['v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4'].map((vf, idx) => ({
              type: 'node',
              data: {
                name: `视频分享${idx + 1}`,
                uin: String(2001 + idx),
                time: 1700000010 + idx,
                content: [{ type: 'video', data: { file: vf, summary: `片段${idx + 1}.mp4` } }],
              },
            })),
          ],
        };
      },
      call: async (action, params) => {
        if (action === 'get_file') {
          const buf = fakeVids.get(params.file);
          return buf ? { base64: buf.toString('base64') } : {};
        }
        return {};
      },
    };

    // 故意把 media.maxCount 设为 3（< 3 张图 + 2 个视频 = 5），验证图文拆批后绝不会触发 400 超限！
    const cfg = { socialV2: { media: { maxCount: 3, normalize: true }, tools: { getForwardMsg: true, getImages: true } } };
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

    const routeHandler = createWaitAndInspectRoutes({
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
    });

    let simulateVideoHttpFailure = false;
    const forwardMediaBatches = [];
    const callApi = async (urlStr, opts = {}) => {
      const method = opts.method || 'GET';
      const u = new URL(urlStr, LOCAL_URL_BASE);
      const bodyObj = opts.body ? JSON.parse(opts.body) : {};
      if (u.pathname === '/api/socialV2/forward-media') {
        const kinds = (bodyObj.media || []).map((m) => m.kind || 'image');
        forwardMediaBatches.push({ kinds, budgetMs: bodyObj.budgetMs });
        if (simulateVideoHttpFailure && kinds.includes('video')) {
          throw new Error('模拟视频批次转码服务超时');
        }
      }
      let resp = null;
      let status = 200;
      await routeHandler(
        { method, headers: { 'x-agent-token': agentToken, ...(opts.headers || {}) } },
        {},
        u,
        {
          readBody: async () => bodyObj,
          sendJson: (payload, code = 200) => { status = code; resp = payload; },
        },
      );
      if (status >= 400) throw new Error(resp?.error || `HTTP ${status}`);
      return resp;
    };

    const registeredTools = new Map();
    registerExtendedMediaTools({
      server: {
        tool(name, _desc, _schema, fn) {
          registeredTools.set(name, fn);
        },
      },
      cfg,
      agentApi: callApi,
      agentApiLongPoll: callApi,
      errorText: (e) => String(e || ''),
      serializeModelData: (d) => JSON.stringify(d),
    });
    const getFwdTool = registeredTools.get('qq_get_forward_msg');

    // 4a) 模拟视频批次彻底超时抛错：验证 3 张图片毫发无损返回（零连坐）！
    simulateVideoHttpFailure = true;
    const isolatedRes = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_4vid' });
    const isolatedImgs = isolatedRes.content.filter((c) => c.type === 'image');
    assert.equal(isolatedImgs.length, 3, '视频批次抛错时已拉取的 3 张图片必须完整返回（防连坐）');
    assert.match(isolatedRes.content[0].text, /模拟视频批次转码服务超时/);
    assert.equal(forwardMediaBatches.length, 2, '图片与视频必须拆为两个独立请求并发执行');
    assert.ok(forwardMediaBatches.every((b) => !(b.kinds.includes('video') && b.kinds.includes('image'))));
    assert.ok(forwardMediaBatches.every((b) => Number(b.budgetMs) > 0 && Number(b.budgetMs) <= 165_000));

    // 4b) 正常拉取第 1 页：返回 3 张图片 + 前 2 个视频，并明确提示剩余第 3~4 个视频与 videoOffset=2！
    simulateVideoHttpFailure = false;
    forwardMediaBatches.length = 0;
    const page1 = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_4vid' });
    assert.equal(page1.content.filter((c) => c.type === 'image').length, 3);
    assert.match(page1.content[0].text, /第 1~2 个 \/ 共 4 个/);
    assert.match(page1.content[0].text, /转发内视频 1 \(片段1\.mp4\) 已就绪/);
    assert.match(page1.content[0].text, /转发内视频 2 \(片段2\.mp4\) 已就绪/);
    assert.match(page1.content[0].text, /后面还有第 3~4 个视频尚未获取/);
    assert.match(page1.content[0].text, /videoOffset=2/);
    assert.match(page1.content[0].text, /fwd_fwd_4vid_4/);
    const page1Json = JSON.parse(page1.content[1].text);
    assert.equal(page1Json.totalVideos, 4);
    assert.deepEqual(page1Json.returnedVideoRange, [1, 2]);
    assert.equal(page1Json.hasMoreVideos, true);
    assert.equal(page1Json.nextVideoOffset, 2);

    // 4c) 传入 videoOffset=2 翻页拉取第 3~4 个视频：不重发前 3 张图片，也不重复倾倒聊天文本！
    const vidPage2 = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_4vid', videoOffset: 2 });
    assert.equal(vidPage2.content.filter((c) => c.type === 'image').length, 0, '纯视频翻页不应重复返回第一页图片');
    assert.match(vidPage2.content[0].text, /转发内视频 3 \(片段3\.mp4\) 已就绪/);
    assert.match(vidPage2.content[0].text, /转发内视频 4 \(片段4\.mp4\) 已就绪/);
    assert.doesNotMatch(vidPage2.content[0].text, /后面还有.*视频尚未获取/);
    const vidPage2Json = JSON.parse(vidPage2.content[1].text);
    assert.equal(vidPage2Json.messages, undefined, '视频翻页模式应省略重复转发聊天文本省 token');
    assert.deepEqual(vidPage2Json.returnedVideoRange, [3, 4]);
    assert.equal(vidPage2Json.hasMoreVideos, false);
    assert.equal(vidPage2Json.nextVideoOffset, null);

    // 4d) videoOffset 超出总数时友好提示已全部读完
    const vidDone = await getFwdTool({ key: sessionKey, token: agentToken, id: 'fwd_4vid', videoOffset: 4 });
    assert.match(vidDone.content[0].text, /videoOffset=4 已超出合并转发 fwd_4vid 的视频总数（共 4 个，已全部读完）/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
