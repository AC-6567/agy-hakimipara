import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildGlobalCommandCatalog,
  handleGlobalHelpCommand,
  resolveOnMessagePluginSlash,
  resolveScopedExtensionCommand,
  rewriteUnifiedSlashForBuiltin,
} from '../src/command-hub.js';
import {
  authorizeGeneratedImageTask,
  clearGeneratedImageTasksForTest,
  verifyGeneratedImageResend,
} from '../src/generated-preview.js';
import { handleTrpgCommand } from '../src/trpg-dice.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';

const BASE_CFG = {
  ownerQQ: '10001',
  socialV2: {
    enabled: true,
    trpg: { enabled: true, ruleSet: 'coc7' },
    tabletop: { enabled: true },
    factCheck: { enabled: true },
    idiomAnalyzer: { enabled: true },
    tools: { sendExtractedVideo: true },
  },
};

function makeFakeExtensionManager(entries = []) {
  return {
    getMenuCatalog: () => entries,
    list: () => entries.map((e) => ({ ...e, enabled: true, loadFailed: false })),
  };
}

test('Issue #255: 全局 /help（/帮助、/菜单）支持分类总览、分页、模块/命令详情与权限过滤', () => {
  const extMgr = makeFakeExtensionManager([
    {
      id: 'group-duel',
      name: '恶魔轮盘',
      description: '群聊决斗小游戏',
      module: 'daily',
      moduleLabel: '日常互动',
      menuGroup: '娱乐互动',
      menuAliases: ['轮盘', '决斗'],
      menuCommands: [
        { cmd: '决斗', usage: '/决斗 @某人 [筹码]', desc: '向群友发起恶魔轮盘决斗', scope: 'group' },
        { cmd: '接战', usage: '/接战', desc: '接受当前决斗邀请', scope: 'group' },
      ],
      commands: ['/决斗', '/接战'],
    },
    {
      id: 'ops-ping',
      name: '回声诊断',
      description: '健康检查',
      module: 'ops',
      moduleLabel: '管理与运维',
      menuGroup: '实用工具',
      menuAliases: ['诊断'],
      menuCommands: [
        { cmd: '/ping', usage: '/ping', desc: '测试扩展响应', scope: 'all' },
        { cmd: '/secret-op', usage: '/secret-op', desc: '仅管理员可见操作', scope: 'all', ownerOnly: true },
      ],
      commands: ['/ping', '/secret-op'],
    },
  ]);

  // 普通群友调用 /help：能看到内置玩法和普通扩展命令，绝不能看到管理员命令
  const guestHelp = handleGlobalHelpCommand('/help', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: false });
  assert.equal(guestHelp.handled, true);
  assert.match(guestHelp.reply, /命令总览/);
  assert.doesNotMatch(guestHelp.reply, /\/reset/);
  assert.doesNotMatch(guestHelp.reply, /\/secret-op/);
  assert.match(guestHelp.reply, /\.help/);

  // 分页 /help 2 与别名 /帮助、/菜单
  const page2 = handleGlobalHelpCommand('/help 2', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: false });
  assert.equal(page2.handled, true);
  assert.match(page2.reply, /第 2\//);
  const aliasMenu = handleGlobalHelpCommand('/菜单', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: false });
  assert.equal(aliasMenu.handled, true);
  assert.match(aliasMenu.reply, /命令总览/);

  // 管理员调用 /help：包含控制台管理命令和管理员扩展命令
  const ownerCatalog = buildGlobalCommandCatalog({ cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: true });
  assert.ok(ownerCatalog.modules.some((m) => m.id === 'console-admin'));
  const ownerHelp = handleGlobalHelpCommand('/help 控制台管理', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: true });
  assert.match(ownerHelp.reply, /\/reset/);

  // 查模块与具体命令详情
  const modHelp = handleGlobalHelpCommand('/help 恶魔轮盘', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: false });
  assert.match(modHelp.reply, /恶魔轮盘/);
  assert.match(modHelp.reply, /\/决斗/);
  assert.match(modHelp.reply, /仅群聊/);

  const cmdHelp = handleGlobalHelpCommand('/help 决斗', { cfg: BASE_CFG, extensionManager: extMgr, kind: 'group', isOwner: false });
  assert.match(cmdHelp.reply, /恶魔轮盘/);
  assert.match(cmdHelp.reply, /仅群聊/);

  // 私聊下自动过滤掉 scope=group 的群聊专属命令
  const privCatalog = buildGlobalCommandCatalog({ cfg: BASE_CFG, extensionManager: extMgr, kind: 'private', isOwner: false });
  assert.ok(!privCatalog.modules.some((m) => m.id === 'group-duel'), '私聊不应展示仅群聊插件命令');

  // 即使禁用全部扩展（extensionManager=null），/help 仍正常列出内置命令
  const noExtHelp = handleGlobalHelpCommand('/help', { cfg: BASE_CFG, extensionManager: null, kind: 'group', isOwner: false });
  assert.equal(noExtHelp.handled, true);
  assert.match(noExtHelp.reply, /命令总览/);
});

test('Issue #255: 统一 / 前缀转写、重名 /插件名 命令消歧与 .help 保留跑团语义', () => {
  // 内置统一 / 前缀转写
  assert.equal(rewriteUnifiedSlashForBuiltin('/跑团 帮助', BASE_CFG), '.help');
  assert.equal(rewriteUnifiedSlashForBuiltin('/跑团 r 1d100', BASE_CFG), '.r 1d100');
  assert.equal(rewriteUnifiedSlashForBuiltin('/海龟汤', BASE_CFG), '.海龟汤');
  assert.equal(rewriteUnifiedSlashForBuiltin('/桌游', BASE_CFG), '.桌游');
  assert.equal(rewriteUnifiedSlashForBuiltin('/未知命令', BASE_CFG), null);

  // .help 保留跑团语义且提示全局 /help
  const trpgHelp = handleTrpgCommand({ text: '.help', sessionKey: 'qq:group:1', userId: '2', senderName: '测试', config: { enabled: true } });
  assert.equal(trpgHelp.handled, true);
  assert.match(trpgHelp.publicReply, /跑团骰娘指令速查/);
  assert.match(trpgHelp.publicReply, /\/help/);

  // 重名插件通过 /插件ID 命令 或 /插件名 命令 消歧
  const extMgr = makeFakeExtensionManager([
    { id: 'plug-a', name: '插件甲', commands: ['/roll'] },
    { id: 'plug-b', name: '插件乙', commands: ['/roll'] },
  ]);
  const s1 = resolveScopedExtensionCommand('/plug-b roll 6', extMgr);
  assert.deepEqual(s1, { extensionId: 'plug-b', innerCommand: '/roll 6' });
  const s2 = resolveScopedExtensionCommand('/插件甲 /roll 20', extMgr);
  assert.deepEqual(s2, { extensionId: 'plug-a', innerCommand: '/roll 20' });
});

test('Issue #255: 真实入站链路 0-Token 拦截 /help 且不唤醒模型，支持 /跑团 帮助 与定向消歧', async () => {
  const sent = [];
  let wakeCalled = 0;
  const testedCalls = [];
  const extMgr = {
    getMenuCatalog: () => [{ id: 'demo-ext', name: '演示插件', commands: ['/ping'], menuCommands: [{ cmd: '/ping', desc: '测试', scope: 'all' }] }],
    list: () => [{ id: 'demo-ext', name: '演示插件', enabled: true, loadFailed: false, commands: ['/ping'] }],
    testCommand: async (id, cmd) => {
      testedCalls.push({ id, cmd });
      return { ok: true, handled: true, reply: `pong from ${id}: ${cmd}` };
    },
    runCommand: async () => ({ handled: false }),
    runHook: async () => ({ block: false }),
  };

  const st = { recentMessages: [], unread: [], lastUnreadSeq: 0, lastReadSeq: 0 };
  const handler = createIncomingCommandAndChatHandler({
    MAX_MEDIA_COUNT: 4,
    MAX_MEDIA_STORE_PER_KEY: 50,
    getCfg: () => BASE_CFG,
    getState: () => ({ sessions: {}, sessionPolicies: {} }),
    getApi: () => ({}),
    getBot: () => null,
    getWechatBot: () => null,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({}),
    getSocialV2: () => ({ paused: false, conversations: new Map([['qq:group:999', st]]) }),
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    getSelfUserId: () => '88888',
    getSelfDisplayName: () => '哈基米',
    wechatHealth: {},
    sessionTransportMap: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    pending: new Map(),
    convKey: (kind, id) => `qq:${kind}:${id}`,
    matchesPlatformScopedList: () => true,
    modeAllowed: () => true,
    allowed: () => true,
    ignoredSender: () => false,
    isOwnerUser: () => false,
    isSessionAllowedInCurrentMode: () => true,
    resolveGroupMemberName: async (_g, u) => String(u),
    resolveReplyInfo: async () => null,
    extractMediaFromSegments: () => [],
    readRoleState: () => ({}),
    sendToQQ: async (_k, text) => { sent.push(text); return true; },
    lastSendSucceeded: () => true,
    recordSentMessagesV2: () => {},
    appendSocialV2Message: () => ({ seq: 1 }),
    evaluateWakeTriggerV2: () => null,
    scheduleWakeV2: () => { wakeCalled += 1; },
    extendPendingMessageMergeV2: () => {},
    resolveSessionWakeOverrideV2: () => null,
    feedSlangWindow: () => {},
    isGroupMutedNow: () => false,
    factCheckAutoCooldown: new Map(),
    hasAtAllWithoutExplicitSelf: () => false,
    repeatChain: { observe: () => ({ shouldRepeat: false }) },
    sanitizeDisplayName: (s) => String(s || ''),
    sanitizeUntrustedText: (s) => String(s || ''),
    extractForwardIds: () => [],
    extensionManager: extMgr,
    appendActivity: () => {},
    log: () => {},
  });

  const makeEvt = (text, mid) => ({
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    group_id: 999,
    user_id: 20002,
    self_id: 88888,
    message_id: mid,
    sender: { card: '普通群友' },
    message: [{ type: 'text', data: { text } }],
  });

  await handler.handleIncoming('group', '999', makeEvt('/help', 101), BASE_CFG);
  await handler.handleIncoming('group', '999', makeEvt('/demo-ext ping hi', 102), BASE_CFG);
  await handler.handleIncoming('group', '999', makeEvt('/跑团 帮助', 103), BASE_CFG);

  assert.equal(wakeCalled, 0, '0-Token 全局帮助与统一命令绝不唤醒大模型');
  assert.equal(sent.length, 3);
  assert.match(sent[0], /命令总览/);
  assert.equal(sent[1], 'pong from demo-ext: /ping hi');
  assert.equal(testedCalls.length, 1);
  assert.match(sent[2], /跑团骰娘指令速查/);
});

test('Issue #255 补齐: 仅通过 onMessage 处理的旧插件支持统一 / 别名转发与重名消歧', () => {
  const singleMgr = makeFakeExtensionManager([
    {
      id: 'group-duel',
      name: '恶魔轮盘',
      menuAliases: ['轮盘'],
      menuCommands: [{ cmd: '决斗', desc: '发起决斗', scope: 'group' }],
      commands: [],
    },
  ]);
  const u1 = resolveOnMessagePluginSlash('/决斗 @小明 10', singleMgr);
  assert.deepEqual(u1, { mode: 'unified', extensionId: 'group-duel', rewrittenText: '决斗 @小明 10' });

  const conflictMgr = makeFakeExtensionManager([
    { id: 'group-duel', name: '恶魔轮盘', menuCommands: [{ cmd: '决斗', scope: 'group' }], commands: [] },
    { id: 'duel-v2', name: '西部决斗', menuCommands: [{ cmd: '决斗', scope: 'group' }], commands: [] },
  ]);
  const amb = resolveOnMessagePluginSlash('/决斗 @小明', conflictMgr);
  assert.equal(amb?.mode, 'ambiguous');
  assert.match(amb.reply, /\/group-duel 决斗/);
  assert.match(amb.reply, /\/duel-v2 决斗/);

  const scoped = resolveOnMessagePluginSlash('/duel-v2 决斗 @小明', conflictMgr);
  assert.deepEqual(scoped, { mode: 'scoped', extensionId: 'duel-v2', rewrittenText: '决斗 @小明' });
});

test('Issue #165 补齐: 群聊并发多用户未绑定成图禁止按 mtime 推测归属', () => {
  clearGeneratedImageTasksForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-165-conc-'));
  const convDir = path.join(tmpRoot, 'conv_conc');
  fs.mkdirSync(convDir, { recursive: true });
  const imgFile = path.join(convDir, 'unbound.png');
  fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const now = Date.now();
  try {
    authorizeGeneratedImageTask({ key: 'qq:group:888', requesterUserId: '101', conversationId: 'conv_conc', now: now - 5000 });
    authorizeGeneratedImageTask({ key: 'qq:group:888', requesterUserId: '202', conversationId: 'conv_conc', now: now - 1000 });

    const resA = verifyGeneratedImageResend({
      file: imgFile,
      key: 'qq:group:888',
      requesterUserIds: ['202'],
      brainRoots: [tmpRoot],
      conversationId: 'conv_conc',
      now,
    });
    assert.equal(resA.allowed, false, '存在多位群成员并发活跃任务时，未绑定图片禁止按 mtime 推测归属');
    assert.equal(resA.code, 'resend_unbound_artifact');
    assert.match(resA.error, /并发/);
  } finally {
    clearGeneratedImageTasksForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Issue #256 补齐: release.yml 包含 checks:read 权限与目标 tag CI 全绿发布门禁', () => {
  const wf = fs.readFileSync(path.join(process.cwd(), '.github/workflows/release.yml'), 'utf8');
  assert.match(wf, /checks:\s*read/);
  assert.match(wf, /Verify CI passed for target tag commit/);
  assert.match(wf, /test-and-audit \(ubuntu-latest\)/);
  assert.match(wf, /test-and-audit \(windows-latest\)/);
});
