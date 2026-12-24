import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseQqJsonCard, parseQqXmlCard } from '../src/qq-card-parser.js';
import { BILI_NATIVE_TARGET_MAX_BYTES, createBiliClient, normalizeBiliConfig, parseVideoIdentifier } from '../src/bili-client.js';
import { createBilibiliRoutes } from '../src/routes/bilibili.js';
import { hasExplicitBiliWatchIntent } from '../src/v2-hybrid-speedup.js';
import { detectFfmpegBinary } from '../src/bili-client.js';

// 1) QQ 哔哩哔哩小程序卡片与嵌套链接解析
{
  const miniAppCard = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    view: 'view_miniapp_demo',
    prompt: '[QQ小程序] 哔哩哔哩',
    meta: {
      detail_1: {
        appid: '1109937557',
        title: '哔哩哔哩',
        desc: '测试视频标题',
        qqdocurl: 'https:\\/\\/b23.tv\\/AbCd123?share_source=qq',
        pagepath: 'pages/video/video.html?bvid=BV1srUjzFEjY&p=2',
      },
    },
  });
  const parsed = parseQqJsonCard(miniAppCard);
  assert.equal(parsed.url, 'https://www.bilibili.com/video/BV1srUjzFEjY?p=2', '应优先从小程序卡片提取规范化 BV 链接与分 P');
  assert.match(parsed.text, /BV1srUjzFEjY\?p=2/);

  const xmlCard = `<msg serviceID="1" url=""><source name="哔哩哔哩"/><title>XML分享</title><item><summary>https://b23.tv/XyZ987</summary></item></msg>`;
  const parsedXml = parseQqXmlCard(xmlCard);
  assert.equal(parsedXml.url, 'https://b23.tv/XyZ987', '应从 XML 卡片正文提取 b23.tv 短链');

  const idObj = parseVideoIdentifier('https:\\/\\/www.bilibili.com\\/video\\/bv1srUjzFEjY?p=3');
  assert.deepEqual(idObj, { bvid: 'BV1srUjzFEjY', aid: '', page: 3 });
}

// 2) 明确指向性意图门控测试
{
  // 群友互发 B 站卡片闲聊，未 @ 或点名猫猫 -> 绝不引导看片
  assert.equal(
    hasExplicitBiliWatchIntent({
      unreadMessages: [
        { plain: '[分享卡片 | 来源: 哔哩哔哩 | 标题: 抽象猫猫 | 链接: https://www.bilibili.com/video/BV1srUjzFEjY]' },
        { plain: '哈哈哈哈笑死我了' },
      ],
      wakeReason: 'probability',
      isPrivate: false,
      isOwner: false,
      directedWake: false,
      selfNames: ['氖基米'],
    }),
    false,
    '群友随手分享链接未指向猫猫时不应触发看片引导',
  );

  // 群友 @猫猫 或点名要求看视频 -> 放行
  assert.equal(
    hasExplicitBiliWatchIntent({
      unreadMessages: [
        { plain: '[@氖基米] 帮我看看这个视频好笑不 https://www.bilibili.com/video/BV1srUjzFEjY' },
      ],
      wakeReason: 'at',
      isPrivate: false,
      isOwner: false,
      directedWake: true,
      selfNames: ['氖基米'],
    }),
    true,
    '群友 @猫猫 看视频时应放行',
  );

  // 群友先发卡片，紧接着下一条喊猫猫总结 -> 放行
  assert.equal(
    hasExplicitBiliWatchIntent({
      unreadMessages: [{ plain: '氖基米你帮我总结一下上面那个视频讲了啥' }],
      recentMessages: [{ plain: '[分享卡片 | 来源: 哔哩哔哩 | 链接: https://b23.tv/abc123]' }],
      wakeReason: 'name',
      isPrivate: false,
      isOwner: false,
      directedWake: true,
      selfNames: ['氖基米'],
    }),
    true,
    '群友点名要求总结刚发出的 B 站视频时应放行',
  );

  // 主人 / 私聊发 B 站链接 -> 放行
  assert.equal(
    hasExplicitBiliWatchIntent({
      unreadMessages: [{ plain: 'https://www.bilibili.com/video/BV1srUjzFEjY' }],
      wakeReason: 'private',
      isPrivate: true,
      isOwner: true,
      directedWake: true,
      selfNames: ['氖基米'],
    }),
    true,
    '私聊或主人发 B 站链接时应放行',
  );
}

// 3) 1 天本地视频缓存 + 3 天看片笔记缓存 + 点播时长配额（群友 10m / 主人 30m / 超长头尾各 5m）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bili-v448-test-'));
try {
  // 构造合法最小 MP4 buffer（含 ftyp box；若本机有 ffmpeg 则生成一个极轻真实 mp4）
  let sampleMp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom'),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from('isommp41'),
    Buffer.alloc(2048, 0x00),
  ]);
  const liveFfmpeg = detectFfmpegBinary();
  if (liveFfmpeg) {
    const genPath = path.join(tmpRoot, 'fixture.mp4');
    execFileSync(liveFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=10:r=8',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '32k',
      '-movflags', '+faststart',
      genPath,
    ], { windowsHide: true });
    sampleMp4 = fs.readFileSync(genPath);
  }

  let fakeNow = Date.UTC(2026, 11, 21, 12, 0, 0);
  let streamFetchCount = 0;
  assert.equal(BILI_NATIVE_TARGET_MAX_BYTES, 14 * 1024 * 1024, 'B站原生视频体积上限应为 14MB');
  let mockDurationSec = 240; // 4 分钟（群友 10 分钟内完整直看）
  let activeStreamMp4 = sampleMp4;

  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    if (u.pathname.endsWith('/x/web-interface/nav')) {
      return Response.json({
        code: 0,
        data: {
          isLogin: false,
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      });
    }
    if (u.pathname.endsWith('/x/frontend/finger/spi')) {
      return Response.json({ code: 0, data: { b_3: 'BUVID3_TEST', b_4: 'BUVID4_TEST' } });
    }
    if (u.pathname.includes('/x/web-interface/wbi/view') || u.pathname.includes('/x/web-interface/view')) {
      const bv = u.searchParams.get('bvid') || 'BV1srUjzFEjY';
      const isLong = bv.startsWith('BV1Long');
      const aidMap = {
        BV1srUjzFEjY: 114514,
        BV1LongVid01: 9990001,
        BV1LongVid02: 9990002,
        BV1LongVid03: 9990003,
        BV1LongVid04: 9990004,
        BV120MbVid01: 9990020,
      };
      const aidNum = aidMap[bv] || 114514;
      return Response.json({
        code: 0,
        data: {
          bvid: bv,
          aid: aidNum,
          cid: aidNum + 100000,
          title: isLong ? `超长视频 ${bv}` : '原生多模态测试视频',
          desc: '测试简介',
          duration: mockDurationSec,
          pic: 'https://i0.hdslb.com/bfs/archive/test.jpg',
          owner: { mid: 1001, name: '测试UP主' },
          stat: { view: 12345, like: 666 },
          pages: [{ page: 1, cid: aidNum + 100000, part: 'P1', duration: mockDurationSec }],
        },
      });
    }
    if (u.pathname.includes('/playurl')) {
      return Response.json({
        code: 0,
        data: {
          durl: [{
            url: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/demo.mp4',
            size: activeStreamMp4.length,
          }],
        },
      });
    }
    if (u.hostname.endsWith('bilivideo.com')) {
      streamFetchCount += 1;
      return new Response(activeStreamMp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
    }
    if (u.pathname.includes('/x/player/wbi/v2')) {
      return Response.json({ code: 0, data: { subtitle: { subtitles: [] } } });
    }
    if (u.pathname.includes('/x/v2/reply')) {
      return Response.json({ code: 0, data: { replies: [] } });
    }
    return Response.json({ code: 0, data: {} });
  };

  const client = createBiliClient({
    dataDir: tmpRoot,
    fetchImpl: mockFetch,
    now: () => fakeNow,
    throttleGapMs: 0,
  });

  // A) 首次原生观看（4 分钟视频，群友身份 -> full，零转码直存，1 天视频缓存 + 3 天记录缓存）
  const first = await client.readVideo('BV1srUjzFEjY', { visual: 'native', isOwner: false, sessionKey: 'qq:group:100' });
  assert.equal(first.video?.ok, true);
  assert.equal(first.video?.mode, 'native');
  assert.equal(first.video?.clipMode, 'full');
  assert.equal(first.video?.alreadyWatched, false);
  assert.ok(first.video?.filePath && fs.existsSync(first.video.filePath), '首次应写入本地 mp4 缓存');
  assert.match(path.basename(first.video.filePath), /^bili_[0-9a-f]{16}\.mp4$/i);
  assert.equal(streamFetchCount, 1);

  // 验证 guard-hook 允许读取 bili_*.mp4 且拒绝读取 bili-video-cache.json
  const guardHookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', 'guard-hook.mjs');
  const guardEnv = { ...process.env, QQ_CAT_DATA_DIR: tmpRoot };
  const allowOut = JSON.parse(
    execFileSync(process.execPath, [guardHookPath], {
      env: guardEnv,
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { Path: first.video.filePath } }),
      encoding: 'utf8',
    }),
  );
  assert.equal(allowOut.decision, 'allow', 'guard-hook 必须免弹窗放行 media-cache 下的 bili_*.mp4');

  const denyOut = JSON.parse(
    execFileSync(process.execPath, [guardHookPath], {
      env: guardEnv,
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { Path: path.join(tmpRoot, 'state', 'bili-video-cache.json') } }),
      encoding: 'utf8',
    }),
  );
  assert.equal(denyOut.decision, 'deny', 'guard-hook 必须拒绝读取 state 下的 bili-video-cache.json');

  // B) 看完后通过路由保存 3 天看片笔记
  const routeHandler = createBilibiliRoutes({
    getCfg: () => ({ bilibili: { enabled: false }, socialV2: { tools: {} } }),
    normalizeBiliConfig,
    resolveAgentTokenIdentity: (tok) => (tok === 'owner-tok'
      ? { valid: true, kind: 'qq-owner', key: 'qq:private:1' }
      : { valid: tok === 'group-tok', kind: 'qq-group', key: 'qq:group:100' }),
    biliClient: client,
  });
  let noteResp = null;
  await routeHandler(
    { method: 'POST', headers: { 'x-agent-token': 'group-tok' } },
    null,
    new URL('http://localhost/api/bili/agent/video-note'),
    {
      readBody: async () => ({ target: 'BV1srUjzFEjY', note: '画面是蓝色测试片段，4分钟高能总结：猫猫很喜欢这个梗。' }),
      sendJson: (data) => { noteResp = data; },
    },
  );
  assert.equal(noteResp?.ok, true);
  assert.match(noteResp?.watchNote, /猫猫很喜欢这个梗/);

  // C) 2 小时后再次调用 -> 命中 3 天看片笔记缓存，返回 watchNote、不返回 filePath、零下载
  fakeNow += 2 * 3600 * 1000;
  const second = await client.readVideo('BV1srUjzFEjY', { visual: 'native', isOwner: false });
  assert.equal(second.video?.alreadyWatched, true);
  assert.equal(second.video?.mode, 'cached-watched');
  assert.equal(second.video?.fileCached, true);
  assert.equal(second.video?.filePath, undefined);
  assert.match(second.video?.watchNote, /猫猫很喜欢这个梗/);
  assert.equal(streamFetchCount, 1);

  // D) 1 天内显式 forceRewatch=true -> 零下载复用本地 1 天 mp4
  const rewatchWithin1d = await client.readVideo('BV1srUjzFEjY', { visual: 'native', forceRewatch: true });
  assert.equal(rewatchWithin1d.video?.cached, true);
  assert.equal(rewatchWithin1d.video?.filePath, first.video.filePath);
  assert.equal(streamFetchCount, 1);

  // E) 26 小时后（超过 1 天视频缓存，未超 3 天看片笔记）-> 本地 mp4 被自动清理，但 3 天看片笔记仍在！
  fakeNow += 25 * 3600 * 1000;
  const after1d = await client.readVideo('BV1srUjzFEjY', { visual: 'native', isOwner: false });
  assert.equal(fs.existsSync(first.video.filePath), false, '超过 1 天后本地 mp4 应自动清理释放空间');
  assert.equal(after1d.video?.alreadyWatched, true, '1~3 天内仍应命中 3 天看片笔记去重缓存');
  assert.equal(after1d.video?.fileCached, false);
  assert.equal(after1d.video?.filePath, undefined);
  assert.match(after1d.video?.watchNote, /猫猫很喜欢这个梗/);
  assert.equal(streamFetchCount, 1, '1~3 天内常规再次聊到不应重新下载视频');

  // F) 超过 3 天后（+74h）-> 整条缓存过期，重新下载观看
  fakeNow += 74 * 3600 * 1000;
  const after3d = await client.readVideo('BV1srUjzFEjY', { visual: 'native', isOwner: false });
  assert.equal(after3d.video?.alreadyWatched, false);
  assert.ok(after3d.video?.filePath && fs.existsSync(after3d.video.filePath));
  assert.equal(streamFetchCount, 2);

  // G) 点播时长权限测试：
  // 1. 默认边界：群友 10 分钟（600s）完整直看、主人 25 分钟（1500s <= 30m）完整直看
  mockDurationSec = 600;
  const group10m = await client.readVideo('BV1LongVid03', { visual: 'native', isOwner: false });
  assert.equal(group10m.video?.ok, true);
  assert.equal(group10m.video?.clipMode, 'full', '群友点播 10 分钟以内（含 10 分钟）应完整直看');
  assert.equal(group10m.video?.fullLimitSec, 600);

  mockDurationSec = 1500;
  const owner25m = await client.readVideo('BV1LongVid04', { visual: 'native', isOwner: true });
  assert.equal(owner25m.video?.ok, true);
  assert.equal(owner25m.video?.clipMode, 'full', '主人点播 25 分钟（<=30 分钟）应完整直看');
  assert.equal(owner25m.video?.fullLimitSec, 1800);

  // 2. 真实 FFmpeg 头尾拼接 & 主人从群友 head-tail-5m 缓存自动升级为完整版 / head-tail-15m
  if (liveFfmpeg) {
    mockDurationSec = 10;
    const scaleOpts = { groupFullMaxSec: 6, ownerFullMaxSec: 15, groupHeadTailSec: 3, ownerHeadTailSec: 4 };
    const groupLong = await client.readVideo('BV1LongVid01', { visual: 'native', isOwner: false, ...scaleOpts });
    assert.equal(groupLong.video?.ok, true);
    assert.equal(groupLong.video?.clipMode, 'head-tail-5m', '群友点播超限视频应自动拼接头尾各5分钟档');
    assert.equal(groupLong.video?.headSec, 3);
    assert.equal(groupLong.video?.tailStartSec, 7);
    assert.ok(groupLong.video?.filePath && fs.existsSync(groupLong.video.filePath));

    // 主人点播同一个视频（在主人完整限额内）-> 自动升级为完整版（不困在群友头尾拼接缓存里）
    const ownerFull = await client.readVideo('BV1LongVid01', { visual: 'native', isOwner: true, ...scaleOpts });
    assert.equal(ownerFull.video?.ok, true);
    assert.equal(ownerFull.video?.clipMode, 'full', '主人点播限额内视频应从头尾版升级为完整版');
    assert.ok(ownerFull.video?.filePath && fs.existsSync(ownerFull.video.filePath));

    // 群友再聊同一个视频 -> 主人已看过完整版，直接命中缓存免重看！
    const groupAfterOwner = await client.readVideo('BV1LongVid01', { visual: 'native', isOwner: false, ...scaleOpts });
    assert.equal(groupAfterOwner.video?.alreadyWatched, true);
    assert.equal(groupAfterOwner.video?.clipMode, 'full');
    assert.equal(groupAfterOwner.video?.filePath, undefined);

    // 群友先点播超长视频（head-tail-5m）-> 主人再点播超 30m 上限视频自动升级为 head-tail-15m！
    const overScaleOpts = { groupFullMaxSec: 4, ownerFullMaxSec: 8, groupHeadTailSec: 2, ownerHeadTailSec: 4 };
    const groupOver = await client.readVideo('BV1LongVid02', { visual: 'native', isOwner: false, ...overScaleOpts });
    assert.equal(groupOver.video?.clipMode, 'head-tail-5m');
    assert.equal(groupOver.video?.headSec, 2);
    assert.equal(groupOver.video?.tailStartSec, 8);

    const ownerOverLimit = await client.readVideo('BV1LongVid02', { visual: 'native', isOwner: true, ...overScaleOpts });
    assert.equal(ownerOverLimit.video?.ok, true);
    assert.equal(ownerOverLimit.video?.clipMode, 'head-tail-15m', '主人点播超 30 分钟上限视频应升级拼接头尾各 15 分钟');
    assert.equal(ownerOverLimit.video?.headSec, 4);
    assert.equal(ownerOverLimit.video?.tailStartSec, 6);

    // 群友再聊同一个超长视频 -> 已命中主人更长的 head-tail-15m 缓存，免重看！
    const groupAfterOwner15m = await client.readVideo('BV1LongVid02', { visual: 'native', isOwner: false, ...overScaleOpts });
    assert.equal(groupAfterOwner15m.video?.alreadyWatched, true);
    assert.equal(groupAfterOwner15m.video?.clipMode, 'head-tail-15m');
    assert.equal(groupAfterOwner15m.video?.filePath, undefined);

    // 3. 20MB (>14MB, <=28MB) B站视频流必须触发 FFmpeg 压缩至 <=14MB，且 >14MB 历史缓存在 forceRewatch 时必须重压
    const twentyMbTarget = 20 * 1024 * 1024;
    const freeLen = twentyMbTarget - sampleMp4.length;
    const freeHdr = Buffer.alloc(8);
    freeHdr.writeUInt32BE(freeLen, 0);
    freeHdr.write('free', 4, 'ascii');
    const twentyMbMp4 = Buffer.concat([sampleMp4, freeHdr, Buffer.alloc(freeLen - 8, 0)]);
    activeStreamMp4 = twentyMbMp4;
    mockDurationSec = 10;

    const bili20m = await client.readVideo('BV120MbVid01', { visual: 'native', isOwner: false });
    assert.equal(bili20m.video?.ok, true, '20MB B站视频应成功压缩落盘');
    assert.equal(bili20m.video?.transcoded, true, '20MB (>14MB) B站视频必须触发 FFmpeg 压缩');
    assert.ok(bili20m.video?.bytes > 0 && bili20m.video.bytes <= BILI_NATIVE_TARGET_MAX_BYTES);
    assert.ok(fs.statSync(bili20m.video.filePath).size <= BILI_NATIVE_TARGET_MAX_BYTES);

    fs.writeFileSync(bili20m.video.filePath, twentyMbMp4);
    const biliRecompressed = await client.readVideo('BV120MbVid01', { visual: 'native', forceRewatch: true });
    assert.equal(biliRecompressed.video?.ok, true);
    assert.equal(biliRecompressed.video?.cached, false);
    assert.equal(biliRecompressed.video?.transcoded, true);
    assert.ok(biliRecompressed.video.bytes <= BILI_NATIVE_TARGET_MAX_BYTES);
    assert.ok(fs.statSync(biliRecompressed.video.filePath).size <= BILI_NATIVE_TARGET_MAX_BYTES);
    activeStreamMp4 = sampleMp4;
  }

  console.log('ALL BILI NATIVE VIDEO (v4.4.8) TESTS PASSED!');
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
}
