import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_BILI_CONFIG, normalizeBiliConfig } from '../src/bili-client.js';
import {
  buildBiliDigestForwardNodes,
  createMediaAndVoiceActions,
} from '../src/bridge/v2-media-and-voice-actions.js';
import { handleSendBiliDigestForwardRoute } from '../src/routes/social-v2-wechat-file.js';
import { extractVideoFromSocialUrl, validatePublicTargetUrl } from '../src/social-video-extractor.js';
import { classifyExternalSessionRequest } from '../src/bridge/external-session-authorization.js';
import {
  evaluateScopedMcpAccess,
  hasExplicitBiliDigestIntent,
  hasExplicitBiliWatchIntent,
  resolveTurnReadOnlyPolicy,
} from '../src/v2-hybrid-speedup.js';

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function buildFakeMp4Buffer(label = 'bili-digest-video') {
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x69, 0x73, 0x6f, 0x32,
  ]);
  return Buffer.concat([header, Buffer.from(label.repeat(24), 'utf8')]);
}

function makeMediaActionsFixture(stateDir, botCallImpl) {
  const remembered = [];
  const actions = createMediaAndVoiceActions({
    ROOT: stateDir,
    CODE_ROOT: stateDir,
    STATE_DIR: stateDir,
    MAX_MEDIA_BYTES: 10 * 1024 * 1024,
    MAX_MEDIA_PIXELS: 40_000_000,
    MEDIA_FETCH_ALLOW_PORTS: new Set([80, 443]),
    cfg: { sendDelayMs: 0, socialV2: { tools: {} } },
    api: null,
    isAgyBackend: false,
    sqliteMemory: null,
    botPermissions: null,
    refImageStore: null,
    markReadCalledKeys: new Set(),
    sendToolSucceededSessions: new Set(),
    slangResearchingIds: new Set(),
    activeSendChainStore: { getStore: () => undefined },
    getBot: () => ({ call: botCallImpl }),
    getBotForKey: () => ({ call: botCallImpl }),
    getState: () => ({ sessions: {} }),
    getDshReady: () => true,
    getStickerEntries: () => [],
    setStickerEntries: () => {},
    getSlangEntries: () => [],
    getSelfDisplayName: () => '哈基米',
    getSelfUserId: () => '123456789',
    getSocialV2State: () => ({ unread: [], recentMessages: [], wakeConfig: {} }),
    saveSocialV2State: () => {},
    isOwnerQqSessionKey: () => false,
    onOwnerPrivateSentV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    voiceCfg: () => ({}),
    resolveVoicePathForV2: () => '',
    voiceBudgetCheck: () => {},
    voiceBudgetCommit: () => {},
    sendVoiceV2: async () => ({}),
    redactKnownTokensOnly: (s) => String(s ?? ''),
    shouldAuditKey: () => true,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    acknowledgeMessagesV2: () => 0,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    sendMessagesV2: async () => ({}),
    recordSentMessagesV2: () => {},
    captureSendGuard: () => () => {},
    v2ToolEnabled: () => true,
    getStickerImageData: async () => null,
    readStickerImageBuffer: async () => null,
    saveStickerStoreSafe: () => {},
    sendChainKey: (k) => String(k),
    sendChainFor: () => Promise.resolve(),
    rememberSendChain: () => {},
    resolveSessionRole: () => '',
    canonicalV2Key: (k) => String(k),
    ensureSlangLearnerSession: async () => {},
    waitLearnerTurn: async () => {},
    saveSlangStore: () => {},
    invalidateSlangLearnerSession: () => {},
    ownerContext: null,
    randInt: (a) => a,
    appendActivity: (x) => remembered.push(x),
    log: () => {},
  });
  return { actions, remembered };
}

test('normalizeBiliConfig handles digestForwardEnabled, digestForwardIncludeVideo, and digestForwardMaxVideoSec defaults and overrides', () => {
  assert.equal(DEFAULT_BILI_CONFIG.digestForwardEnabled, false);
  assert.equal(DEFAULT_BILI_CONFIG.digestForwardIncludeVideo, true);
  assert.equal(DEFAULT_BILI_CONFIG.digestForwardMaxVideoSec, 300);

  const def = normalizeBiliConfig({});
  assert.equal(def.digestForwardEnabled, false);
  assert.equal(def.digestForwardIncludeVideo, true);
  assert.equal(def.digestForwardMaxVideoSec, 300);

  const custom = normalizeBiliConfig({ digestForwardEnabled: true, digestForwardIncludeVideo: false, digestForwardMaxVideoSec: 0 });
  assert.equal(custom.digestForwardEnabled, true);
  assert.equal(custom.digestForwardIncludeVideo, false);
  assert.equal(custom.digestForwardMaxVideoSec, 0);

  const custom180 = normalizeBiliConfig({ digestForwardMaxVideoSec: 180 });
  assert.equal(custom180.digestForwardMaxVideoSec, 180);

  const capped = normalizeBiliConfig({ digestForwardMaxVideoSec: 9999 });
  assert.equal(capped.digestForwardMaxVideoSec, 1800);
});

test('hasExplicitBiliWatchIntent & hasExplicitBiliDigestIntent recognize 省流 / 课代表 on QQ Bilibili card', () => {
  const cardMsg = {
    isSelf: false,
    plain: '[分享卡片 | 来源: 哔哩哔哩 | 标题: 测试视频 | 链接: https://www.bilibili.com/video/BV1xx411c7mD]',
  };
  const digestMsg = { isSelf: false, plain: '[@哈基米] 帮我省流一下' };
  const leaderMsg = { isSelf: false, plain: '猫猫 课代表总结一下这个视频' };
  const casualMsg = { isSelf: false, plain: '哈哈这个太好笑了' };

  assert.equal(hasExplicitBiliWatchIntent({
    unreadMessages: [cardMsg, digestMsg],
    selfNames: ['哈基米'],
  }), true);
  assert.equal(hasExplicitBiliDigestIntent({
    unreadMessages: [cardMsg, digestMsg],
    selfNames: ['哈基米'],
  }), true);
  assert.equal(hasExplicitBiliDigestIntent({
    unreadMessages: [cardMsg, leaderMsg],
    selfNames: ['哈基米'],
  }), true);

  // 未 @ 或提及猫猫时不得误触发
  assert.equal(hasExplicitBiliWatchIntent({
    unreadMessages: [cardMsg, { isSelf: false, plain: '有人省流一下吗' }],
    selfNames: ['哈基米'],
  }), false);
  assert.equal(hasExplicitBiliDigestIntent({
    unreadMessages: [cardMsg, { isSelf: false, plain: '有人省流一下吗' }],
    selfNames: ['哈基米'],
  }), false);

  // 普通随口闲聊无省流意图
  assert.equal(hasExplicitBiliDigestIntent({
    unreadMessages: [cardMsg, casualMsg],
    selfNames: ['哈基米'],
  }), false);
});

test('resolveTurnReadOnlyPolicy & evaluateScopedMcpAccess gate qq_send_bili_digest_forward by bili intent', () => {
  const lockedPolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    intentSniff: { needsBili: false },
  });
  const denied = evaluateScopedMcpAccess({
    boundKey: 'qq:group:900001',
    requestedKey: 'qq:group:900001',
    toolName: 'qq_send_bili_digest_forward',
    turnPolicy: lockedPolicy,
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.status, 403);

  const readOnlyBiliPolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    intentSniff: { needsBili: true, needsBiliDigest: false },
  });
  const deniedWithoutDigest = evaluateScopedMcpAccess({
    boundKey: 'qq:group:900001',
    requestedKey: 'qq:group:900001',
    toolName: '/api/socialV2/send-bili-digest-forward',
    turnPolicy: readOnlyBiliPolicy,
  });
  assert.equal(deniedWithoutDigest.allowed, false);
  assert.equal(deniedWithoutDigest.status, 403);

  const biliDigestPolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    intentSniff: { needsBili: true, needsBiliDigest: true },
  });
  const allowed = evaluateScopedMcpAccess({
    boundKey: 'qq:group:900001',
    requestedKey: 'qq:group:900001',
    toolName: '/api/socialV2/send-bili-digest-forward',
    turnPolicy: biliDigestPolicy,
  });
  assert.equal(allowed.allowed, true);
});

test('buildBiliDigestForwardNodes splits long summaries and includes optional video node', () => {
  const longSummary = '第一段内容。'.repeat(200);
  const nodes = buildBiliDigestForwardNodes({
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    title: '超长测试视频',
    author: '测试UP',
    durationText: '05:20',
    summary: longSummary,
    selfUserId: '10086',
    selfNickname: '猫猫',
    videoFileArg: 'base64://AAAA',
  });
  assert.ok(nodes.length >= 4);
  assert.match(nodes[0].data.content[0].data.text, /超长测试视频（05:20）/);
  assert.match(nodes[0].data.content[0].data.text, /UP主：测试UP/);
  assert.match(nodes[0].data.content[0].data.text, /BV1xx411c7mD/);
  assert.match(nodes[1].data.content[0].data.text, /📝 省流总结/);
  const lastNode = nodes[nodes.length - 1];
  assert.equal(lastNode.data.content[0].type, 'video');
  assert.equal(lastNode.data.content[0].data.file, 'base64://AAAA');
});

test('sendBiliDigestForwardV2 sends embedded video, rejects traversal, falls back, and supports text-only', async () => {
  const tmpDir = makeTempDir('bili-digest-send-');
  try {
    const cacheDir = path.join(tmpDir, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedMp4 = path.join(cacheDir, 'bili_0123456789abcdef.mp4');
    fs.writeFileSync(cachedMp4, buildFakeMp4Buffer('bili-native'));
    const outsideMp4 = path.join(tmpDir, 'outside.mp4');
    fs.writeFileSync(outsideMp4, buildFakeMp4Buffer('outside'));

    // 1. Direct embedded forward with video
    const calls1 = [];
    const { actions: a1 } = makeMediaActionsFixture(tmpDir, async (action, params) => {
      calls1.push({ action, params });
      return { message_id: 101 };
    });
    const r1 = await a1.sendBiliDigestForwardV2('qq:group:888001', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '测试视频',
      summary: '一句话省流：很可爱。',
      videoFilePath: cachedMp4,
      includeVideo: true,
    });
    assert.equal(r1.mode, 'forward_with_video');
    assert.equal(r1.videoIncluded, true);
    assert.equal(r1.videoEmbeddedInForward, true);
    assert.equal(calls1.length, 1);
    assert.equal(calls1[0].action, 'send_group_forward_msg');
    assert.equal(calls1[0].params.messages.at(-1).data.content[0].type, 'video');

    // 2. Reject path traversal outside media-cache
    await assert.rejects(
      () => a1.sendBiliDigestForwardV2('qq:group:888001', {
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        summary: '测试越界',
        videoFilePath: outsideMp4,
        includeVideo: true,
      }),
      /受控缓存目录/,
    );

    // 3. Fallback to forward_plus_video when embedded video forward fails
    const calls3 = [];
    const { actions: a3 } = makeMediaActionsFixture(tmpDir, async (action, params) => {
      calls3.push({ action, params });
      if (action === 'send_group_forward_msg' && params.messages.some((n) => n.data.content[0].type === 'video')) {
        throw new Error('unsupported video segment in forward');
      }
      return { message_id: action === 'send_group_forward_msg' ? 201 : 202 };
    });
    const r3 = await a3.sendBiliDigestForwardV2('qq:group:888001', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '降级测试',
      summary: '一句话省流：降级发送。',
      videoFilePath: cachedMp4,
      includeVideo: true,
    });
    assert.equal(r3.mode, 'forward_plus_video');
    assert.equal(r3.videoIncluded, true);
    assert.equal(r3.videoEmbeddedInForward, false);
    assert.equal(r3.messageId, 201);
    assert.equal(r3.videoMessageId, 202);
    assert.ok(calls3.some((c) => c.action === 'send_group_msg' && c.params.message[0].type === 'video'));

    // 4. Text-only forward when includeVideo is false
    const calls4 = [];
    const { actions: a4 } = makeMediaActionsFixture(tmpDir, async (action, params) => {
      calls4.push({ action, params });
      return { message_id: 301 };
    });
    const r4 = await a4.sendBiliDigestForwardV2('qq:group:888001', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '纯文字',
      summary: '只有省流文字和链接。',
      videoFilePath: cachedMp4,
      includeVideo: false,
    });
    assert.equal(r4.mode, 'forward_text_only');
    assert.equal(r4.videoIncluded, false);
    assert.equal(r4.videoEmbeddedInForward, false);
    assert.equal(calls4[0].params.messages.some((n) => n.data.content[0].type === 'video'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleSendBiliDigestForwardRoute enforces switches, cache reuse, fallback on extract fail, permissions, and throughSeq', async () => {
  const tmpDir = makeTempDir('bili-digest-route-');
  try {
    const cacheDir = path.join(tmpDir, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedMp4 = path.join(cacheDir, 'bili_abcdef0123456789.mp4');
    fs.writeFileSync(cachedMp4, buildFakeMp4Buffer('route-cache'));

    const runRoute = async (ctx, body, headers = { 'x-agent-token': 'tok-ok' }) => {
      let resp = null;
      const handled = await handleSendBiliDigestForwardRoute(
        ctx,
        { method: 'POST', headers },
        new URL('http://127.0.0.1/api/socialV2/send-bili-digest-forward'),
        {
          readBody: async () => body,
          sendJson: (payload, status = 200) => { resp = { status, payload }; },
        },
      );
      assert.equal(handled, true);
      return resp;
    };

    const st = {
      unread: [{ seq: 11, plain: 'test' }],
      recentMessages: [],
      wakeConfig: { infinite: true, noActionCount: 1 },
      lastAiReplyAt: 0,
      lastActionAt: 0,
    };
    const makeCtx = (overrides = {}) => ({
      STATE_DIR: tmpDir,
      currentMode: 'reserved2',
      cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true } },
      socialV2: { paused: false },
      agentTokenOk: (_k, t) => t === 'tok-ok',
      v2SessionAllowed: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      shouldAuditKey: () => true,
      hasKnownTokenFragment: () => false,
      botPermissions: { evaluate: () => ({ allowed: true }) },
      biliClient: {
        getVideoCache: () => ({ entries: {} }),
        saveVideoWatchNote: async () => ({ ok: true }),
      },
      sendBiliDigestForwardV2: async (_k, opts) => ({
        messageId: 901,
        mode: opts.videoFilePath ? 'forward_with_video' : 'forward_text_only',
        videoIncluded: Boolean(opts.videoFilePath),
        videoEmbeddedInForward: Boolean(opts.videoFilePath),
      }),
      getSocialV2State: () => st,
      requestedReadThroughSeqV2: (_s, b) => Number(b.throughSeq),
      acknowledgeMessagesV2: (s, seq) => {
        const before = s.unread.length;
        s.unread = s.unread.filter((m) => m.seq > seq);
        return before - s.unread.length;
      },
      ensureWakeableV2: () => {},
      cancelReplyCheckV2: () => {},
      markReadCalledKeys: new Set(),
      sendToolSucceededSessions: new Set(),
      state: { sessions: { 'qq:group:888001': 'sess-1' } },
      recordSentMessagesV2: () => {},
      saveSocialV2State: () => {},
      log: () => {},
      appendActivity: () => {},
      ...overrides,
    });

    // 1. 403 when digestForwardEnabled is false
    const rDisabled = await runRoute(
      makeCtx({ cfg: { bilibili: { enabled: true, digestForwardEnabled: false } } }),
      { key: 'qq:group:888001', target: 'BV1xx411c7mD', summary: '省流测试' },
    );
    assert.equal(rDisabled.status, 403);
    assert.match(rDisabled.payload.error, /省流打包合并转发/);

    // 2. 403 when group sendForward permission denied
    const rPermDenied = await runRoute(
      makeCtx({ botPermissions: { evaluate: () => ({ allowed: false, reason: '群内禁止合并转发' }) } }),
      { key: 'qq:group:888001', target: 'BV1xx411c7mD', summary: '省流测试' },
    );
    assert.equal(rPermDenied.status, 403);
    assert.match(rPermDenied.payload.error, /禁止合并转发/);

    // 3. Reuses cached MP4 from biliClient.getVideoCache() and marks throughSeq read
    let passedOpts = null;
    let savedNote = '';
    const rCached = await runRoute(
      makeCtx({
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1xx411c7mD:p1': {
                bvid: 'BV1xx411c7mD',
                page: 1,
                title: '缓存命中标题',
                durationSec: 95,
                filePath: cachedMp4,
              },
            },
          }),
          saveVideoWatchNote: async (_u, { note }) => { savedNote = note; return { ok: true }; },
        },
        sendBiliDigestForwardV2: async (_k, opts) => {
          passedOpts = opts;
          return { messageId: 902, mode: 'forward_with_video', videoIncluded: true, videoEmbeddedInForward: true };
        },
      }),
      { key: 'qq:group:888001', target: 'BV1xx411c7mD', summary: '缓存视频省流总结', throughSeq: 11 },
    );
    assert.equal(rCached.status, 200);
    assert.equal(rCached.payload.ok, true);
    assert.equal(rCached.payload.videoReusedFromCache, true);
    assert.equal(rCached.payload.videoIncluded, true);
    assert.equal(rCached.payload.markedRead, true);
    assert.equal(rCached.payload.turnCompleted, true);
    assert.equal(passedOpts.title, '缓存命中标题');
    assert.equal(passedOpts.videoFilePath, cachedMp4);
    assert.equal(savedNote, '');
    assert.equal(st.wakeConfig.confirmedBy, 'send_bili_digest_forward_through_seq');

    // 4. Gracefully degrades to text-only forward when extractor fails
    const rDegraded = await runRoute(
      makeCtx({
        socialVideoLookupFn: async () => [{ address: '127.0.0.1', family: 4 }], // SSRF block triggers extract error
      }),
      { key: 'qq:group:888001', target: 'BV1yy411c7mD', summary: '降级纯文字省流' },
    );
    assert.equal(rDegraded.status, 200);
    assert.equal(rDegraded.payload.ok, true);
    assert.equal(rDegraded.payload.mode, 'forward_text_only');
    assert.equal(rDegraded.payload.videoIncluded, false);
    assert.ok(rDegraded.payload.videoSkippedReason);

    // 5. Skips video completely (even if cached MP4 exists) when duration > digestForwardMaxVideoSec (180s)
    let longExtractCalled = false;
    const rTooLong = await runRoute(
      makeCtx({
        cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true, digestForwardMaxVideoSec: 180 } },
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1long12345:p1': {
                bvid: 'BV1long12345',
                page: 1,
                title: '超长视频测试',
                ownerName: '长片UP',
                durationSec: 520,
                transcoded: true,
                filePath: cachedMp4,
              },
            },
          }),
          saveVideoWatchNote: async () => ({ ok: true }),
        },
        socialVideoFetchFn: async () => {
          longExtractCalled = true;
          throw new Error('should not download');
        },
      }),
      { key: 'qq:group:888001', target: 'BV1long12345', summary: '长片仅发文字链接' },
    );
    assert.equal(rTooLong.status, 200);
    assert.equal(rTooLong.payload.ok, true);
    assert.equal(rTooLong.payload.mode, 'forward_text_only');
    assert.equal(rTooLong.payload.videoIncluded, false);
    assert.equal(rTooLong.payload.durationSec, 520);
    assert.equal(rTooLong.payload.maxVideoSec, 180);
    assert.match(rTooLong.payload.videoSkippedReason, /180s/);
    assert.equal(longExtractCalled, false);

    // 6. Prefers native extraction over transcoded=true cached MP4 when duration <= 180s, and falls back to cache if extract fails
    let transcodeFallbackUsed = false;
    const rNativePreferred = await runRoute(
      makeCtx({
        cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true, digestForwardMaxVideoSec: 180 } },
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1trsc12345:p1': {
                bvid: 'BV1trsc12345',
                page: 1,
                title: '转码缓存片',
                ownerName: '短片UP',
                durationSec: 120,
                transcoded: true,
                filePath: cachedMp4,
              },
            },
          }),
          saveVideoWatchNote: async () => ({ ok: true }),
        },
        socialVideoLookupFn: async () => [{ address: '127.0.0.1', family: 4 }], // force native extract error to verify fallback
        sendBiliDigestForwardV2: async (_k, opts) => {
          transcodeFallbackUsed = opts.videoFilePath === cachedMp4;
          return { messageId: 909, mode: 'forward_with_video', videoIncluded: true, videoEmbeddedInForward: true };
        },
      }),
      { key: 'qq:group:888001', target: 'BV1trsc12345', summary: '短片优先原画失败兜底缓存' },
    );
    assert.equal(rNativePreferred.status, 200);
    assert.equal(rNativePreferred.payload.videoIncluded, true);
    assert.equal(transcodeFallbackUsed, true);

    // 7. Backfills duration/metadata via biliClient.readVideo(..., visual: 'none') using real durationSec contract and skips extraction
    let readVideoArgs = null;
    let metaExtractEntered = false;
    const rMetaBackfill = await runRoute(
      makeCtx({
        cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true } },
        biliClient: {
          getVideoCache: () => ({ entries: {} }),
          readVideo: async (t, opts) => {
            readVideoArgs = { t, opts };
            return {
              bvid: 'BV1meta12345',
              title: '元信息回填标题',
              owner: { name: '元信息UP' },
              durationSec: 360,
              durationText: '6:00',
            };
          },
          saveVideoWatchNote: async () => ({ ok: true }),
        },
        socialVideoFetchFn: async () => {
          metaExtractEntered = true;
          throw new Error('must not enter extractor when readVideo durationSec exceeds limit');
        },
        socialVideoLookupFn: async () => {
          metaExtractEntered = true;
          throw new Error('must not enter extractor lookup when readVideo durationSec exceeds limit');
        },
      }),
      { key: 'qq:group:888001', target: 'BV1meta12345', summary: '元信息回填省流', durationText: '0:15' },
    );
    assert.equal(rMetaBackfill.status, 200);
    assert.equal(readVideoArgs.opts.visual, 'none');
    assert.equal(metaExtractEntered, false);
    assert.equal(rMetaBackfill.payload.videoIncluded, false);
    assert.equal(rMetaBackfill.payload.durationSec, 360);
    assert.equal(rMetaBackfill.payload.maxVideoSec, 300);
    assert.match(rMetaBackfill.payload.videoSkippedReason, /300s/);

    // 8. Caller durationText cannot override cached durationSec or bypass unverified duration check
    const rSpoofedShort = await runRoute(
      makeCtx({
        cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true, digestForwardMaxVideoSec: 180 } },
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1spoof1234:p1': {
                bvid: 'BV1spoof1234',
                page: 1,
                title: '伪造短时长测试',
                durationSec: 420,
                filePath: cachedMp4,
              },
            },
          }),
        },
      }),
      { key: 'qq:group:888001', target: 'BV1spoof1234', summary: '请求伪造0:10', durationText: '0:10' },
    );
    assert.equal(rSpoofedShort.status, 200);
    assert.equal(rSpoofedShort.payload.videoIncluded, false);
    assert.equal(rSpoofedShort.payload.durationSec, 420);

    const rUnknownDur = await runRoute(
      makeCtx({
        cfg: { bilibili: { enabled: true, digestForwardEnabled: true, digestForwardIncludeVideo: true, digestForwardMaxVideoSec: 180 } },
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1nodur1234:p1': {
                bvid: 'BV1nodur1234',
                page: 1,
                title: '未知时长缓存',
                durationSec: 0,
                filePath: cachedMp4,
              },
            },
          }),
          readVideo: async () => ({ bvid: 'BV1nodur1234', title: '未知时长缓存', durationSec: 0 }),
        },
        socialVideoLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
      { key: 'qq:group:888001', target: 'BV1nodur1234', summary: '未知时长不得放行附件', durationText: '0:20' },
    );
    assert.equal(rUnknownDur.status, 200);
    assert.equal(rUnknownDur.payload.videoIncluded, false);

    // 9. Turn-level digest authorization, group media quota, session rotation pre-capture, waitBudgetMs/taskId, and Whale receipts
    const deniedLeaseMap = new Map([
      ['qq:group:888001', { enforceActionGate: true, allowedCategories: ['bili'], expiresAt: Date.now() + 60_000 }],
    ]);
    const rNoDigestLease = await runRoute(
      makeCtx({ activeTurnReadOnlyLeases: deniedLeaseMap }),
      { key: 'qq:group:888001', target: 'BV1lease1234', summary: '只有普通B站读取租约' },
    );
    assert.equal(rNoDigestLease.status, 403);

    const rExternalNoIntent = await runRoute(
      makeCtx(),
      { key: 'qq:group:888001', target: 'BV1extno1234', summary: '外部回合无省流意图' },
      { 'x-agent-token': 'tok-ok', 'x-hakimi-external-turn': '1' },
    );
    assert.equal(rExternalNoIntent.status, 403);

    const rQuotaDegraded = await runRoute(
      makeCtx({
        botPermissions: {
          evaluate: ({ action }) => (action === 'sendImage'
            ? { allowed: false, reason: '群媒体配额已耗尽' }
            : { allowed: true }),
        },
        biliClient: {
          getVideoCache: () => ({
            entries: {
              'BV1quota1234:p1': { bvid: 'BV1quota1234', page: 1, durationSec: 60, filePath: cachedMp4 },
            },
          }),
        },
      }),
      { key: 'qq:group:888001', target: 'BV1quota1234', summary: '群媒体配额拦截视频但保留文字' },
    );
    assert.equal(rQuotaDegraded.status, 200);
    assert.equal(rQuotaDegraded.payload.videoIncluded, false);
    assert.match(rQuotaDegraded.payload.videoSkippedReason, /配额/);

    // Session rotation during slow readVideo aborts delivery before sendBiliDigestForwardV2
    const mutableSessions = { 'qq:group:888001': 'sess-before' };
    let staleSendCalled = false;
    const rRotated = await runRoute(
      makeCtx({
        state: { sessions: mutableSessions },
        biliClient: {
          getVideoCache: () => ({ entries: {} }),
          readVideo: async () => {
            mutableSessions['qq:group:888001'] = 'sess-after-reset';
            return { bvid: 'BV1rotat1234', title: '慢准备', durationSec: 40 };
          },
        },
        sendBiliDigestForwardV2: async (_k, opts) => {
          opts.sendGuard();
          staleSendCalled = true;
          return { messageId: 999, mode: 'forward_text_only', videoIncluded: false };
        },
      }),
      { key: 'qq:group:888001', target: 'BV1rotat1234', summary: '重置后不得发出', includeVideo: false },
    );
    assert.equal(rRotated.status, 409);
    assert.equal(staleSendCalled, false);

    // Full outbound audit blocks sensitive author/title on WeChat and tracks Whale queued -> delivered via onReceipt
    const rBadAuthor = await runRoute(
      makeCtx({
        hasKnownTokenFragment: (txt) => String(txt).includes('KNOWN_RUNTIME_TOK_99'),
        whaleWechatAdapter: { isTransportReady: () => true },
      }),
      {
        key: 'wechat:group:700000001',
        target: 'BV1wxsec1234',
        title: '正常标题',
        author: 'UP_KNOWN_RUNTIME_TOK_99',
        summary: '干净摘要',
        includeVideo: false,
      },
    );
    assert.equal(rBadAuthor.status, 403);

    let capturedTextReceipt = null;
    let capturedFileReceipt = null;
    const wxState = {
      unread: [{ seq: 21, plain: '省流' }],
      recentMessages: [],
      wakeConfig: { infinite: true, noActionCount: 1 },
    };
    const wxCtx = makeCtx({
      getSocialV2State: () => wxState,
      biliClient: {
        getVideoCache: () => ({
          entries: {
            'BV1wxack1234:p1': { bvid: 'BV1wxack1234', page: 1, title: '微信回执片', durationSec: 50, filePath: cachedMp4 },
          },
        }),
      },
      whaleWechatAdapter: {
        isTransportReady: () => true,
        enqueueAsyncTextMessage: (_k, _txt, opts) => {
          capturedTextReceipt = opts?.onReceipt;
          return { id: 'wx_txt_1' };
        },
        enqueueFileSend: async (_k, _fp, opts) => {
          capturedFileReceipt = opts?.onReceipt;
          return { actionId: 'wx_file_1', bytes: 128 };
        },
      },
    });
    const rWxQueued = await runRoute(
      wxCtx,
      { key: 'wechat:group:700000001', target: 'BV1wxack1234', summary: '微信异步队列省流', throughSeq: 21 },
    );
    assert.equal(rWxQueued.status, 200);
    assert.equal(rWxQueued.payload.queued, true);
    assert.equal(rWxQueued.payload.deliveryStatus, 'queued');
    assert.equal(rWxQueued.payload.videoIncluded, false);
    assert.equal(rWxQueued.payload.videoQueued, true);
    assert.equal(rWxQueued.payload.markedRead, false);
    assert.equal(wxState.unread.length, 1);

    capturedTextReceipt({ ok: true });
    assert.equal(wxState.unread.length, 1); // still waiting on file receipt
    capturedFileReceipt({ ok: true });
    assert.equal(wxState.unread.length, 0);

    const rWxPolled = await runRoute(
      wxCtx,
      { key: 'wechat:group:700000001', taskId: rWxQueued.payload.taskId },
    );
    assert.equal(rWxPolled.status, 200);
    assert.equal(rWxPolled.payload.deliveryStatus, 'delivered');
    assert.equal(rWxPolled.payload.videoIncluded, true);
    assert.equal(rWxPolled.payload.fromTaskQuery, true);

    // waitBudgetMs returns 202 in_progress and subsequent taskId query returns completed without duplicate delivery
    let slowDeliveries = 0;
    let releaseSlow = null;
    const slowCtx = makeCtx({
      sendBiliDigestForwardV2: async () => {
        slowDeliveries += 1;
        await new Promise((r) => { releaseSlow = r; });
        return { messageId: 777, mode: 'forward_text_only', videoIncluded: false, videoEmbeddedInForward: false };
      },
    });
    const r202 = await runRoute(
      slowCtx,
      { key: 'qq:group:888001', target: 'BV1slowt1234', summary: '慢投递预算测试', includeVideo: false, waitBudgetMs: 25 },
    );
    assert.equal(r202.status, 202);
    assert.equal(r202.payload.status, 'in_progress');
    assert.ok(r202.payload.taskId);
    releaseSlow();
    const rDone = await runRoute(
      slowCtx,
      { key: 'qq:group:888001', taskId: r202.payload.taskId, waitBudgetMs: 500 },
    );
    assert.equal(rDone.status, 200);
    assert.equal(rDone.payload.messageId, 777);
    assert.equal(slowDeliveries, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractVideoFromSocialUrl throws VIDEO_TOO_LONG before downloading video bytes when duration exceeds maxDurationSec', async () => {
  const tmpDir = makeTempDir('bili-ext-dur-');
  try {
    let streamRequested = false;
    await assert.rejects(
      () => extractVideoFromSocialUrl('https://www.bilibili.com/video/BV1xx411c7mD', {
        stateDir: tmpDir,
        maxDurationSec: 180,
        allowYtDlpFallback: false,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async (urlStr) => {
          if (urlStr.includes('/x/web-interface/view')) {
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 0,
                data: { bvid: 'BV1xx411c7mD', aid: 1, cid: 2, title: '长视频', owner: { name: 'UP' }, duration: 240 },
              }),
            };
          }
          if (urlStr.includes('/x/player/playurl')) {
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 0,
                data: { durl: [{ url: 'https://cdn.example.com/long.mp4' }] },
              }),
            };
          }
          streamRequested = true;
          throw new Error('must not request video stream when duration exceeds limit');
        },
      }),
      (err) => err?.code === 'VIDEO_TOO_LONG' && err.durationSec === 240,
    );
    assert.equal(streamRequested, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validatePublicTargetUrl falls back via dohResolveFn on Clash Fake-IP and still blocks private DoH results', async () => {
  const fakeIpLookup = async () => [
    { address: '198.18.1.49', family: 4 },
    { address: 'fdfe:dcba:9876::125', family: 6 },
  ];

  // 1. Valid public IP returned by DoH resolves cleanly
  const okRes = await validatePublicTargetUrl('https://www.bilibili.com/video/BV1cgkezXEtK', {
    lookupFn: fakeIpLookup,
    dohResolveFn: async () => [{ address: '183.232.239.21', family: 4 }],
  });
  assert.equal(okRes.pinnedIp, '183.232.239.21');
  assert.equal(okRes.family, 4);

  // 2. Private IP returned by DoH must still be blocked
  await assert.rejects(
    () => validatePublicTargetUrl('https://www.bilibili.com/video/BV1cgkezXEtK', {
      lookupFn: fakeIpLookup,
      dohResolveFn: async () => [{ address: '10.0.0.1', family: 4 }],
    }),
    /安全拦截/,
  );

  // 3. Empty DoH result must still block Fake-IP
  await assert.rejects(
    () => validatePublicTargetUrl('https://www.bilibili.com/video/BV1cgkezXEtK', {
      lookupFn: fakeIpLookup,
      dohResolveFn: async () => [],
    }),
    /安全拦截/,
  );
});

test('console UI wires #biliDigestForwardEnabled, #biliDigestForwardIncludeVideo, and #biliDigestForwardMaxVideoSec', () => {
  const html = fs.readFileSync('public/partials/03-media-platforms.html', 'utf8');
  const js = fs.readFileSync('public/views/bilibili.js', 'utf8');
  assert.match(html, /id="biliDigestForwardEnabled"/);
  assert.match(html, /id="biliDigestForwardIncludeVideo"/);
  assert.match(html, /id="biliDigestForwardMaxVideoSec"/);
  assert.match(js, /biliDigestForwardEnabled/);
  assert.match(js, /biliDigestForwardIncludeVideo/);
  assert.match(js, /biliDigestForwardMaxVideoSec/);
  assert.match(js, /digestForwardEnabled/);
  assert.match(js, /digestForwardIncludeVideo/);
  assert.match(js, /digestForwardMaxVideoSec/);
});

test('bridge.js passes sendBiliDigestForwardV2 into launchBridgeConsoleServer runtimeParams', () => {
  const src = fs.readFileSync('src/bridge.js', 'utf8');
  const startIdx = src.indexOf('launchBridgeConsoleServer({');
  assert.ok(startIdx >= 0, 'launchBridgeConsoleServer call must exist');
  const endIdx = src.indexOf('function loadSocialV2State()', startIdx);
  assert.ok(endIdx > startIdx);
  const block = src.slice(startIdx, endIdx);
  assert.match(block, /\bsendBiliDigestForwardV2\b/, 'runtimeParams must include sendBiliDigestForwardV2');
});


test('classifyExternalSessionRequest authorizes /api/socialV2/send-bili-digest-forward via social session token', () => {
  const hit = classifyExternalSessionRequest(
    {
      method: 'POST',
      headers: {
        'x-agent-call': '1',
        'x-hakimi-external-turn': '1',
        'x-agent-token': 'soc-tok-1',
      },
    },
    '/api/socialV2/send-bili-digest-forward',
    {
      isLoopback: true,
      isSidecarReq: false,
      lookupSocialSession: (t) => (t === 'soc-tok-1' ? ['qq:group:888001'] : null),
      lookupBiliSession: () => null,
    },
  );
  assert.equal(hit.allowed, true);
  assert.equal(hit.externalBiliDm, false);

  const deniedBiliDm = classifyExternalSessionRequest(
    {
      method: 'POST',
      headers: {
        'x-agent-call': '1',
        'x-hakimi-external-turn': '1',
        'x-agent-token': 'bili-tok-1',
      },
    },
    '/api/socialV2/send-bili-digest-forward',
    {
      isLoopback: true,
      isSidecarReq: false,
      lookupSocialSession: () => null,
      lookupBiliSession: (t) => (t === 'bili-tok-1' ? ['bili-dm:1001'] : null),
    },
  );
  assert.equal(deniedBiliDm.allowed, false);
});

test('sendBiliDigestForwardV2 stops on indeterminate timeout, re-runs sendGuard, preserves partialSuccess, supports videoOnly & reply/at checks', async () => {
  const tmpDir = makeTempDir('bili-digest-hardening-');
  try {
    const cacheDir = path.join(tmpDir, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedMp4 = path.join(cacheDir, 'bili_1122334455667788.mp4');
    fs.writeFileSync(cachedMp4, buildFakeMp4Buffer('hardening'));

    // 1. Indeterminate timeout on embedded forward must NOT retry file:// or fallback text forward
    let timeoutCalls = 0;
    const { actions: aTimeout } = makeMediaActionsFixture(tmpDir, async () => {
      timeoutCalls += 1;
      const err = new Error('OneBot call timed out');
      err.code = 'ETIMEDOUT';
      throw err;
    });
    await assert.rejects(
      () => aTimeout.sendBiliDigestForwardV2('qq:group:888001', {
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        summary: '超时防重发',
        videoFilePath: cachedMp4,
        includeVideo: true,
      }),
      /timed out/,
    );
    assert.equal(timeoutCalls, 1);

    // 2. Partial success when text forward succeeds but standalone video fails deterministically + videoOnly recovery
    const partialCalls = [];
    const { actions: aPartial } = makeMediaActionsFixture(tmpDir, async (action, params) => {
      partialCalls.push({ action, params });
      if (action === 'send_group_forward_msg') {
        if (params.messages.some((n) => n.data.content[0].type === 'video')) {
          throw new Error('video node unsupported');
        }
        return { message_id: 501 };
      }
      if (action === 'send_group_msg' && params.message[0]?.type === 'video') {
        throw new Error('video upload rejected by peer');
      }
      return { message_id: 502 };
    });
    const rPartial = await aPartial.sendBiliDigestForwardV2('qq:group:888001', {
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      summary: '文字先达部分成功',
      videoFilePath: cachedMp4,
      includeVideo: true,
      atUserId: '23456789',
    });
    assert.equal(rPartial.partialSuccess, true);
    assert.equal(rPartial.messageId, 501);
    assert.equal(rPartial.anchorMessageId, 502);
    assert.equal(rPartial.canRetryVideoOnly, true);
    assert.equal(rPartial.videoIncluded, false);

    // videoOnly recovery sends only the standalone video
    const voCalls = [];
    const { actions: aVo } = makeMediaActionsFixture(tmpDir, async (action, params) => {
      voCalls.push({ action, params });
      return { message_id: 601 };
    });
    const rVo = await aVo.sendBiliDigestForwardV2('qq:group:888001', {
      videoFilePath: cachedMp4,
      videoOnly: true,
    });
    assert.equal(rVo.mode, 'video_only_recovery');
    assert.equal(rVo.videoIncluded, true);
    assert.equal(rVo.videoMessageId, 601);
    assert.equal(voCalls.length, 1);
    assert.equal(voCalls[0].action, 'send_group_msg');

    // Reject atUserId in private chat
    await assert.rejects(
      () => aVo.sendBiliDigestForwardV2('qq:private:23456789', {
        summary: '私聊禁at',
        atUserId: '23456789',
        includeVideo: false,
      }),
      /私聊不支持 atUserId/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractVideoFromSocialUrl selects requested ?p=N page cid/duration and blocks VIDEO_TOO_LONG before yt-dlp fallback', async () => {
  const tmpDir = makeTempDir('bili-ext-page-');
  try {
    const requestedUrls = [];
    await assert.rejects(
      () => extractVideoFromSocialUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2', {
        stateDir: tmpDir,
        page: 2,
        maxDurationSec: 180,
        allowYtDlpFallback: true,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async (urlStr) => {
          requestedUrls.push(urlStr);
          if (urlStr.includes('/x/web-interface/view')) {
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 0,
                data: {
                  bvid: 'BV1xx411c7mD',
                  aid: 1,
                  cid: 1001,
                  title: '多P合集',
                  owner: { name: 'UP' },
                  duration: 90,
                  pages: [
                    { page: 1, cid: 1001, part: 'P1短', duration: 90 },
                    { page: 2, cid: 2002, part: 'P2长', duration: 420 },
                  ],
                },
              }),
            };
          }
          if (urlStr.includes('/x/player/playurl')) {
            // Even when playurl fails (which normally triggers yt-dlp fallback), VIDEO_TOO_LONG must block first!
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ code: -404, message: 'no durl' }),
            };
          }
          throw new Error('unexpected request to ' + urlStr);
        },
      }),
      (err) => err?.code === 'VIDEO_TOO_LONG' && err.durationSec === 420,
    );
    assert.ok(requestedUrls.some((u) => u.includes('cid=2002')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
