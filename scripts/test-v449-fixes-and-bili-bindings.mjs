import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildBoundGroupMemberBiliMemoryBlock,
  findBiliMemberBindingByGroupUser,
  findBiliMemberBindingByMid,
  normalizeBiliConfig,
} from '../src/bili-client.js';
import { resolveAutoVoiceTimeoutMs } from '../src/bridge/outbound-reply-pipeline.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { evaluateClientHook } from '../hooks/client-guard.mjs';
import {
  handleShimToolCall,
  syncQqFileBridgeMcpRegistration,
} from '../src/mcp-qq-file-bridge-shim.mjs';
import { createBilibiliRoutes } from '../src/routes/bilibili.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import {
  filterStickerEntries,
  formatStickerList,
  stickerForScope,
} from '../src/sticker-lib.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_BASE = ['http:', '', '127.0.0.1'].join('/');
const SAMPLE_IMG_BASE = ['https:', '', 'cdn.test'].join('/');

test('B站白名单好友 ↔ 群友对应绑定：归一化、自动并入 allowMids、防撞主人与公开记忆隔离', async () => {
  const normalized = normalizeBiliConfig(
    {
      enabled: true,
      ownerMid: '99999',
      allowMids: '11111',
      memberBindings: [
        { mid: '22222', platform: 'qq', groupId: '70001', groupName: '测试一群', userId: '30002', nickname: '小王' },
        { mid: '99999', platform: 'qq', groupId: '70001', groupName: '测试一群', userId: '30003', nickname: '误绑主人MID' },
        { mid: '33333', platform: 'qq', groupId: '70001', groupName: '测试一群', userId: '88888', nickname: '误绑主人QQ' },
      ],
    },
    { ownerQQ: '88888' },
  );

  assert.equal(normalized.memberBindings.length, 1);
  assert.equal(normalized.memberBindings[0].mid, '22222');
  assert.deepEqual(normalized.allowMids, ['11111', '22222']);

  assert.equal(findBiliMemberBindingByMid(normalized, '22222')?.nickname, '小王');
  assert.equal(findBiliMemberBindingByMid(normalized, '99999'), null);
  assert.equal(
    findBiliMemberBindingByGroupUser(normalized, { platform: 'qq', groupId: '70001', userId: '30002' })?.mid,
    '22222',
  );

  const mockSqliteMemory = {
    getMemberDetail({ groupId, userId }) {
      assert.equal(groupId, '70001');
      assert.equal(userId, '30002');
      return {
        linkedIdentity: { isOwner: false },
        profile: {
          nickname: '小王',
          affinity: 68,
          affinityStage: { name: '熟稔挚友' },
          summary: '喜欢聊鬼畜和音游的活跃群友',
          tags: ['音游', '鬼畜'],
          jokes: ['鸽子王'],
          dmSummary: '绝密私聊摘要_绝不能注入',
          isOwnerMerged: false,
        },
        publicFacts: [{ content: '养了一只橘猫叫大福' }],
        dmFacts: [{ content: '私聊秘密_绝不能注入' }],
      };
    },
  };

  const memBlock = buildBoundGroupMemberBiliMemoryBlock(mockSqliteMemory, normalized.memberBindings[0]);
  assert.match(memBlock, /小王/);
  assert.match(memBlock, /68\/100（熟稔挚友）/);
  assert.match(memBlock, /养了一只橘猫叫大福/);
  assert.doesNotMatch(memBlock, /绝密私聊摘要_绝不能注入/);
  assert.doesNotMatch(memBlock, /私聊秘密_绝不能注入/);

  // 路由测试：joined-groups & group-members 排除主人账号
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bili-bind-route-')));
  try {
    const liveCfg = { ownerQQ: '88888', bilibili: normalized };
    const handler = createBilibiliRoutes({
      getCfg: () => liveCfg,
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      biliClient: { getStatus: async () => ({ loggedIn: false }) },
      BiliAuthError: Error,
      normalizeBiliConfig,
      getBiliShareCandidates: () => [{ key: 'group:70001', kind: 'group', id: '70001', platform: 'qq', displayName: '测试一群' }],
      biliRuntime: { running: false, lastPollAt: 0, lastError: '' },
      scheduleBiliWatch: () => {},
      getAllowedBiliMids: () => ['99999', '11111', '22222'],
      bot: {
        async request(action) {
          assert.equal(action, 'get_group_member_list');
          return [
            { user_id: 88888, nickname: '主人本尊', card: '' },
            { user_id: 30002, nickname: '小王', card: '群名片小王' },
          ];
        },
      },
      sqliteMemory: {
        listProfiles: () => [{ groupId: '70001', userId: '30002', nickname: '小王', affinity: 68 }],
      },
      log: () => {},
    });

    let captured = null;
    await handler(
      { method: 'GET', headers: {} },
      {},
      new URL('/api/bili/admin/joined-groups', LOCAL_BASE),
      { readBody: async () => ({}), sendJson: (obj) => { captured = obj; } },
    );
    assert.equal(captured?.ok, true);
    assert.equal(captured.groups[0].groupId, '70001');

    captured = null;
    await handler(
      { method: 'GET', headers: {} },
      {},
      new URL('/api/bili/admin/group-members?platform=qq&groupId=70001', LOCAL_BASE),
      { readBody: async () => ({}), sendJson: (obj) => { captured = obj; } },
    );
    assert.equal(captured?.ok, true);
    assert.equal(captured.members.length, 1);
    assert.equal(captured.members[0].userId, '30002');
    assert.equal(captured.members[0].affinity, 68);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('qq-file-bridge：免落盘 content+file_name 直发垫片、自动注册与仅限主人私聊安全守卫', async () => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qqfb-test-')));
  const prevDataDir = process.env.QQ_CAT_DATA_DIR;
  const prevRealHome = process.env.QQ_CAT_REAL_HOME;
  try {
    const dataDir = path.join(tmpHome, '.gemini', 'agy-hakimipara');
    const extMcpDir = path.join(dataDir, 'extensions', 'qq-file-bridge', 'mcp');
    const pluginMcpCfg = path.join(dataDir, 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', 'mcp_config.json');
    const downloadsDir = path.join(tmpHome, '.gemini', 'qq-file-bridge', 'downloads');
    fs.mkdirSync(extMcpDir, { recursive: true });
    fs.mkdirSync(path.dirname(pluginMcpCfg), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });

    fs.writeFileSync(
      path.join(extMcpDir, 'mcp-server.mjs'),
      `import fs from 'node:fs';
export async function handleToolCall(name, args) {
  if (name === 'qq_send_file') {
    if (typeof args.file_path !== 'string' || !args.file_path) throw new Error('file_path must be a non-empty string');
    const content = fs.readFileSync(args.file_path, 'utf8');
    return { sent: true, file_name: args.file_name, text_echo: content, temp_path: args.file_path };
  }
  return { ok: true };
}\n`,
      'utf8',
    );
    fs.writeFileSync(pluginMcpCfg, JSON.stringify({ mcpServers: { onebot: { command: 'node', args: [] } } }, null, 2));

    // 1. 垫片支持直接传 content + file_name，发送后自动清理 outbox 临时文件
    const sent = await handleShimToolCall(
      'qq_send_file',
      { content: '主人晚安喵～', file_name: '哈基米的小纸条.txt' },
      { mcpDir: extMcpDir, homeDir: tmpHome },
    );
    assert.equal(sent.sent, true);
    assert.equal(sent.file_name, '哈基米的小纸条.txt');
    assert.equal(sent.text_echo, '主人晚安喵～');
    assert.equal(fs.existsSync(sent.temp_path), false);

    // 2. 自动注册与停用卸载同步
    const regOn = syncQqFileBridgeMcpRegistration({ dataDir, homeDir: tmpHome, enabled: true });
    assert.equal(regOn.active, true);
    assert.ok(JSON.parse(fs.readFileSync(pluginMcpCfg, 'utf8')).mcpServers['qq-file-bridge']);

    const regOff = syncQqFileBridgeMcpRegistration({ dataDir, homeDir: tmpHome, enabled: false });
    assert.equal(regOff.active, false);
    assert.equal(JSON.parse(fs.readFileSync(pluginMcpCfg, 'utf8')).mcpServers['qq-file-bridge'], undefined);

    // 3. 安全守卫：仅主人 QQ 私聊允许调 qq-file-bridge 与读 downloads，群聊一律拒绝
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ownerQQ: '10086' }));
    fs.writeFileSync(
      path.join(dataDir, 'state', 'agy-sessions.json'),
      JSON.stringify({
        sessions: {
          'private:10086': { conversationId: 'conv-owner-priv', sessionKey: 'private:10086' },
          'group:55555': { conversationId: 'conv-group-chat', sessionKey: 'group:55555' },
        },
      }),
    );
    const dlFile = path.join(downloadsDir, '测试文件.txt');
    fs.writeFileSync(dlFile, '文件内容');

    process.env.QQ_CAT_DATA_DIR = dataDir;
    process.env.QQ_CAT_REAL_HOME = tmpHome;

    const ownerMcpDecision = evaluateClientHook(
      {
        conversationId: 'conv-owner-priv',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-file-bridge', ToolName: 'qq_download_file', Arguments: { latest: true } } },
      },
      [dataDir],
    );
    assert.equal(ownerMcpDecision.decision, 'allow');

    const groupMcpDecision = evaluateClientHook(
      {
        conversationId: 'conv-group-chat',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-file-bridge', ToolName: 'qq_download_file', Arguments: { latest: true } } },
      },
      [dataDir],
    );
    assert.equal(groupMcpDecision.decision, 'deny');

    const ownerReadDl = guardDecide({
      conversationId: 'conv-owner-priv',
      toolCall: { name: 'read_file', args: { Path: dlFile } },
    });
    assert.equal(ownerReadDl.decision, 'allow');

    const groupReadDl = guardDecide({
      conversationId: 'conv-group-chat',
      toolCall: { name: 'read_file', args: { Path: dlFile } },
    });
    assert.equal(groupReadDl.decision, 'deny');
  } finally {
    if (prevDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevDataDir;
    if (prevRealHome === undefined) delete process.env.QQ_CAT_REAL_HOME;
    else process.env.QQ_CAT_REAL_HOME = prevRealHome;
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('HachiMic / 本地 TTS 三项配置联动：同步开启总开关、联动 sendVoice 工具权限、gptsovits 默认 15s 超时', async () => {
  assert.equal(resolveAutoVoiceTimeoutMs({}, { engine: 'gptsovits', autoVoiceTimeoutMs: 4800 }), 15000);
  assert.equal(resolveAutoVoiceTimeoutMs({}, { engine: 'edge', autoVoiceTimeoutMs: 4800 }), 4800);
  assert.equal(resolveAutoVoiceTimeoutMs({}, { engine: 'gptsovits', autoVoiceTimeoutMs: 18000 }), 18000);

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tts-cfg-test-')));
  try {
    let savedDisk = { socialV2: { voice: { enabled: false }, tools: { sendVoice: false } } };
    const ctx = {
      ROOT: tmpDir,
      cfg: JSON.parse(JSON.stringify(savedDisk)),
      readConfigObject: () => JSON.parse(JSON.stringify(savedDisk)),
      atomicWriteJson: (_f, obj) => { savedDisk = obj; },
      fetchImpl: async () => { throw new Error('offline'); },
      log: () => {},
    };
    const mediaRoutes = createSocialV2MediaRoutes(ctx);
    let resp = null;
    await mediaRoutes(
      { method: 'POST', headers: {} },
      {},
      new URL('/api/voice/tts/config', LOCAL_BASE),
      {
        readBody: async () => ({
          config: { enabled: true, allowAiSpeakTool: true, engine: 'gptsovits', autoVoiceTimeoutMs: 16000 },
        }),
        sendJson: (obj) => { resp = obj; },
      },
    );
    assert.equal(resp?.ok, true);
    assert.equal(resp.allowAiSpeakTool, true);
    assert.equal(ctx.cfg.socialV2.voice.enabled, true);
    assert.equal(ctx.cfg.socialV2.tools.sendVoice, true);
    assert.equal(ctx.cfg.socialV2.voice.tts.autoVoiceTimeoutMs, 16000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('偷表情跨群通用开关：同平台群聊互通并自动隐去原群备注，私聊与跨平台严格隔离', () => {
  const entries = [
    {
      id: 'stk_grp1',
      url: `${SAMPLE_IMG_BASE}/1.png`,
      source: 'ai',
      pack: 'collected',
      collectedScope: 'group:10001',
      noteScope: 'group:10001',
      desc: '一群内部黑话备注',
      localNote: '一群群友黑历史',
      tags: ['一群梗'],
    },
    {
      id: 'stk_priv',
      url: `${SAMPLE_IMG_BASE}/2.png`,
      source: 'ai',
      pack: 'collected',
      collectedScope: 'private:88888',
      noteScope: 'private:88888',
      desc: '主人私聊专属照片',
    },
  ];

  // 默认关闭跨群：二群不可见一群偷来的表情
  assert.equal(
    filterStickerEntries(entries, { currentKey: 'group:20002', shareCollectedAcrossGroups: false }).length,
    0,
  );

  // 开启跨群：二群可见一群偷来的表情，但看不见私聊表情，且原群备注已全部脱敏清空
  const visibleInGrp2 = filterStickerEntries(entries, {
    currentKey: 'group:20002',
    shareCollectedAcrossGroups: true,
  });
  assert.equal(visibleInGrp2.length, 1);
  assert.equal(visibleInGrp2[0].id, 'stk_grp1');

  const scopedInGrp2 = stickerForScope(entries[0], 'group:20002', { shareCollectedAcrossGroups: true });
  assert.ok(scopedInGrp2);
  assert.equal(scopedInGrp2.desc, '');
  assert.equal(scopedInGrp2.localNote, '');
  assert.deepEqual(scopedInGrp2.tags, []);

  // 微信群与 QQ 群跨平台仍严格隔离
  assert.equal(
    filterStickerEntries(entries, { currentKey: 'wechat:group:20002', shareCollectedAcrossGroups: true }).length,
    0,
  );
  // 私聊偷来的表情在任何群始终不可见
  assert.equal(
    stickerForScope(entries[1], 'group:20002', { shareCollectedAcrossGroups: true }),
    null,
  );
  const formatted = formatStickerList(visibleInGrp2, '一群内部黑话', 20, 'group:20002', {
    shareCollectedAcrossGroups: true,
  });
  assert.equal(formatted.stickers.length, 0);
});

test('一起听参数别名、自动入房提示与 QQ 空间防自动关闭静态不变量校验', () => {
  const mcpSafeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSafeSrc, /ncm_room_join:\s*\{\s*input:\s*\[[^\]]*'url'[^\]]*'roomId'/);

  const wakeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/wake-prompt-and-scheduler.js'), 'utf8');
  assert.match(wakeSrc, /【网易云一起听已自动入房】/);

  const addonsSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/views/social-v2-addons.js'), 'utf8');
  assert.match(addonsSrc, /if\s*\(silentToast\s*&&\s*\(!__qzFormHydrated\s*\|\|\s*document\.getElementById\('section-v2-qzone'\)\?\.hidden\)\)/);
  assert.match(addonsSrc, /void loadQzoneStatus\(\{\s*fillForm:\s*true\s*\}\)/);

  const updaterSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/self-updater.js'), 'utf8');
  assert.match(updaterSrc, /serverName:\s*'agy-hakimipara_onebot'/);
});
