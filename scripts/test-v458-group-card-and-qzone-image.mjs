import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGroupMemberAndReplyResolver } from '../src/bridge/group-member-reply-resolver.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { DEFAULT_QZONE_CONFIG, normalizeQzoneConfig } from '../src/qzone-client.js';
import { createCompanionAndSlowRuntime } from '../src/bridge/companion-and-slow-runtime.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';

test('Issue #246: 群聊身份提示词注入当前群名片与群名称，且名字唤醒识别群名片', async () => {
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: () => ({
      getGroupMemberInfo: async (_gid, uid) => ({
        user_id: uid,
        card: '测试群小猫',
        nickname: '全局哈基米',
      }),
    }),
    segmentsToText: () => '',
    extractMediaFromSegments: () => [],
    rememberSeenForwardIds: () => {},
    log: () => {},
  });

  // 未预热前返回空
  assert.equal(resolver.getCachedGroupMemberName('qq:group:123456', '469508057'), '');
  // 预热后命中群名片缓存
  const fetched = await resolver.resolveGroupMemberName('qq:group:123456', '469508057', 'qq');
  assert.equal(fetched, '测试群小猫');
  assert.equal(resolver.getCachedGroupMemberName('qq:group:123456', '469508057'), '测试群小猫');

  // selfIdentityTextV2 注入当前群名称、群名片与 QQ 昵称
  const snapRuntime = createSnapshotAndNoticesRuntime({
    STATE_DIR: os.tmpdir(),
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({}),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ conversations: new Map() }),
    getSelfUserId: () => '469508057',
    getSelfDisplayName: () => '全局哈基米',
    getCachedSelfGroupCard: (k) => resolver.getCachedGroupMemberName(k, '469508057'),
    getGroupNameByKey: (k) => (k === 'qq:group:123456' ? '周末摸鱼群' : ''),
    parsePlatformKey,
    isGroupSessionKey,
  });

  const groupIdentity = snapRuntime.selfIdentityTextV2('qq:group:123456');
  assert.match(groupIdentity, /周末摸鱼群/, '群聊身份头应包含当前群名称');
  assert.match(groupIdentity, /测试群小猫/, '群聊身份头应包含当前群名片');
  assert.match(groupIdentity, /全局哈基米/, '群聊身份头应保留全局 QQ 昵称');

  const privIdentity = snapRuntime.selfIdentityTextV2('qq:private:84047590');
  assert.doesNotMatch(privIdentity, /测试群小猫/, '私聊不应串入群名片');
  assert.match(privIdentity, /全局哈基米/);

  // getSelfNickCandidates 包含群名片以支持不 @ 直呼群名片唤醒
  const sendChain = createSendChainAndPromptQueue({
    SEND_TIMEOUT_MS: 5000,
    QUEUE_MAX: 10,
    KNOWN_AGENT_TOKENS: new Set(),
    EXTRA_PROTECTED_TOKENS: new Set(),
    cfg: {},
    api: {},
    isAgyBackend: false,
    social: {},
    socialV2: {},
    getSelfNickname: () => '全局哈基米',
    getCachedSelfGroupCard: (k) => resolver.getCachedGroupMemberName(k, '469508057'),
    wechatHealth: {},
    log: () => {},
  });
  const groupNicks = sendChain.getSelfNickCandidates('qq:group:123456');
  assert.ok(groupNicks.includes('测试群小猫'), '群聊名字唤醒候选应包含群名片');
  assert.ok(groupNicks.includes('全局哈基米'), '群聊名字唤醒候选应包含 QQ 昵称');
  const privNicks = sendChain.getSelfNickCandidates('qq:private:84047590');
  assert.ok(!privNicks.includes('测试群小猫'), '私聊名字候选不应包含群名片');
});

test('Issue #253: QQ 空间说说 postImageMode 配置归一化与图库按文案动态轮换', async () => {
  assert.equal(DEFAULT_QZONE_CONFIG.postImageMode, 'dynamic');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'gallery' }).postImageMode, 'gallery');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'selfie' }).postImageMode, 'selfie');
  assert.equal(normalizeQzoneConfig({ linkStudioSelfie: false }).postImageMode, 'none');
  assert.equal(normalizeQzoneConfig({ postImageMode: 'invalid' }).postImageMode, 'dynamic');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-qzone-dyn-'));
  const stateDir = path.join(tmpRoot, 'state');
  const refDir = path.join(stateDir, 'ref-images');
  fs.mkdirSync(refDir, { recursive: true });
  const coffeeImg = path.join(refDir, 'coffee.png');
  const beachImg = path.join(refDir, 'beach.png');
  fs.writeFileSync(coffeeImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(beachImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  try {
    const rt = createCompanionAndSlowRuntime({
      ROOT: tmpRoot,
      CODE_ROOT: tmpRoot,
      STATE_DIR: stateDir,
      getCfg: () => ({ qzone: { enabled: true, postImageMode: 'gallery' } }),
      getApi: () => ({}),
      getBot: () => null,
      getIsAgyBackend: () => false,
      getDshReady: () => false,
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ paused: false }),
      getSelfDisplayName: () => '哈基米',
      getSelfUserId: () => '469508057',
      getSemanticAux: () => null,
      getFetchMediaData: () => null,
      proxyAwareFetch: fetch,
      genericWakeCounter: { count: 0 },
      genericChannelLocks: new Map(),
      pendingNcmEventByKey: new Map(),
      learnerSessions: new Map(),
      learnerCollectors: new Map(),
      waitLearnerTurn: async () => {},
      ensureChatModel: async () => {},
      currentRoleHintV2: () => '',
      sharedMemory: null,
      refImageStore: {
        list: () => [
          { id: 'img-coffee', name: '下午茶咖啡', tags: ['咖啡', '下午茶'], filePath: coffeeImg },
          { id: 'img-beach', name: '海边日落', tags: ['海边', '日落'], filePath: beachImg },
        ],
        resolveFilePath: (id) => (id === 'img-coffee' ? coffeeImg : beachImg),
      },
      runtimeDb: null,
      slowWorkerPool: null,
      sqliteMemory: null,
      readRoleState: () => ({}),
      readRoleContent: () => '',
      readJsonSafe: () => ({}),
      atomicWriteJson: () => {},
      convKey: (k, id) => `qq:${k}:${id}`,
      canonicalV2Key: (k) => k,
      isSessionAllowedInCurrentMode: () => true,
      ensureWakeableV2: async () => {},
      getSocialV2State: () => ({}),
      saveSocialV2State: () => {},
      sendWakePromptV2: async () => {},
      isSilentMarker: () => false,
      hasKnownTokenFragment: () => false,
      rememberProtectedCredential: () => {},
      resolveSelfAvatarPath: () => coffeeImg,
      redactKnownTokensOnly: (t) => t,
      appendActivity: () => {},
      log: () => {},
    });
    rt.stopQzoneAutoScheduler?.();
    rt.agyDailySchedule?.stopAutoScheduler?.();
    rt.autoHealWatchdog?.stop?.();

    const imgs1 = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'gallery' },
      content: '今天去海边看日落啦，海风吹着太舒服了',
    });
    assert.deepEqual(imgs1, [beachImg], '海边日落文案应优先匹配海边日落配图而非固定默认图');

    const imgs2 = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'gallery' },
      content: '泡了一杯冰美式咖啡配下午茶',
    });
    assert.deepEqual(imgs2, [coffeeImg], '咖啡文案应匹配下午茶咖啡配图');

    const imgsNone = await rt.resolveDynamicQzoneImages({
      qCfg: { postImageMode: 'none' },
      content: '纯文字说说',
    });
    assert.deepEqual(imgsNone, [], 'postImageMode=none 时不配图');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
