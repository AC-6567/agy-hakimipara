import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { compactModelMessage } from '../src/qq-model-view.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Issue #205: recordExtensionHistoryV2 writes SQLite raw_events (respecting config/owner guard) and handler logs appendActivity', async () => {
  const tmpDir = makeTempDir('hakimi-205-sqlite-');
  const dbDir = path.join(tmpDir, 'state');
  const extDir = path.join(tmpDir, 'extensions');
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });

  const sqliteMemory = createSqliteMemoryEngine({ stateDir: dbDir, log: () => {} });
  try {
    const conversations = new Map();
    const getState = (key) => {
      if (!conversations.has(key)) {
        conversations.set(key, {
          recentMessages: [],
          unread: [],
          modelSeenSeqs: [],
          lastUnreadSeq: 0,
          lastReadThroughSeq: 0,
        });
      }
      return conversations.get(key);
    };
    const cfgRef = {
      ownerQQ: '99999',
      socialV2: { context: { recentLimit: 100 }, memoryV2: { enabled: true } },
    };
    let isOwnerTarget = false;

    const rt = createSnapshotAndNoticesRuntime({
      getCfg: () => cfgRef,
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ conversations }),
      getSelfUserId: () => '88888',
      getSelfDisplayName: () => '哈基米',
      sqliteMemory,
      parsePlatformKey,
      isGroupSessionKey,
      getSocialV2State: getState,
      saveSocialV2State: () => {},
      isOwnerQqSessionKey: () => false,
      onOwnerPrivateIncomingV2: () => {},
      onOwnerPrivateSentV2: () => {},
      recordSmartChimeReply: () => {},
      redactKnownTokensOnly: (s) => String(s ?? ''),
      sanitizeDisplayName: (s) => String(s ?? '').trim(),
      describeAge: () => '0s',
      compactModelMessage,
      v2ToolEnabled: () => true,
      suggestQuietMsV2: () => 5000,
      ownerContext: {
        isTargetKey: () => isOwnerTarget,
        getActiveScopeId: () => '',
      },
      appendActivity: () => {},
      log: () => {},
    });

    const key = 'qq:group:777001';
    const beforeReplyMs = Date.now();
    rt.recordExtensionHistoryV2(key, {
      userMessage: { sender: '小明', userId: '20001', text: '查询天气北京', plain: '查询天气北京', messageId: 'm1' },
      replies: [{ extensionId: 'weather', reply: '北京晴转多云 22℃', historySummary: '[天气] 北京晴转多云 22℃' }],
    });
    const afterReplyMs = Date.now();

    const userHits = sqliteMemory.searchHistory({ scope: key, query: '查询天气北京', limit: 10 });
    const botHits = sqliteMemory.searchHistory({ scope: key, query: '晴转多云', limit: 10 });
    const userItem = userHits.items.find((it) => it.text === '查询天气北京');
    assert.ok(userItem, 'user message should be persisted to raw_events');
    assert.equal(userItem.isSelf, false);
    assert.equal(botHits.items.length, 1, 'extension reply summary should be persisted to raw_events');
    assert.equal(botHits.items[0].text, '[天气] 北京晴转多云 22℃');
    assert.equal(botHits.items[0].isSelf, true);
    assert.ok(botHits.items[0].createdAt >= beforeReplyMs && botHits.items[0].createdAt <= afterReplyMs, 'SQLite reply ts must use record time now rather than future replyTime');

    // memoryV2.enabled === false -> skip SQLite
    cfgRef.socialV2.memoryV2.enabled = false;
    rt.recordExtensionHistoryV2(key, {
      userMessage: { sender: '小明', userId: '20001', text: '禁用记忆关键词', plain: '禁用记忆关键词', messageId: 'm2' },
      replies: [{ extensionId: 'weather', reply: '禁用记忆回复摘要', historySummary: '禁用记忆回复摘要' }],
    });
    assert.equal(sqliteMemory.searchHistory({ scope: key, query: '禁用记忆关键词', limit: 10 }).items.length, 0);
    assert.equal(sqliteMemory.searchHistory({ scope: key, query: '禁用记忆回复摘要', limit: 10 }).items.length, 0);

    // ownerContext.isTargetKey === true -> skip SQLite
    cfgRef.socialV2.memoryV2.enabled = true;
    isOwnerTarget = true;
    rt.recordExtensionHistoryV2(key, {
      userMessage: { sender: '主人', userId: '99999', text: '主人隔离关键词', plain: '主人隔离关键词', messageId: 'm3' },
      replies: [{ extensionId: 'weather', reply: '主人隔离回复', historySummary: '主人隔离回复' }],
    });
    assert.equal(sqliteMemory.searchHistory({ scope: key, query: '主人隔离关键词', limit: 10 }).items.length, 0);

    // Verify incoming-command-and-chat-handler logs appendActivity & doesn't double-write userMessage on non-blocking onMessage
    isOwnerTarget = false;
    fs.writeFileSync(path.join(extDir, 'act-ext.mjs'), `
export default {
  id: 'act-ext',
  name: 'Activity Ext',
  version: '1.0.0',
  commands: {
    '/rolltest': () => ({ handled: true, reply: '掷出 6 点', recordToHistory: true, historySummary: '[骰子] 6点' }),
  },
  hooks: {
    onMessage({ text }) {
      if (text && text.startsWith('阻断测试')) {
        return { block: true, reply: '已由扩展答复', recordToHistory: true, historySummary: '[拦截] 已答复' };
      }
      if (text === '旁路提示') {
        return { block: false, reply: '旁路补充一句', recordToHistory: true, historySummary: '[旁路] 补充一句' };
      }
    },
  },
};
`, 'utf8');

    const mgr = createExtensionManager({ extensionsDir: extDir, stateDir: dbDir, sandbox: true });
    await mgr.init();
    try {
      const activities = [];
      const historyCalls = [];
      const st = getState('qq:group:777002');
      const testCfg = { ownerQQ: '99999', socialV2: { context: { recentLimit: 50 }, memoryV2: { enabled: true } } };
      const handler = createIncomingCommandAndChatHandler({
        MAX_MEDIA_COUNT: 4,
        MAX_MEDIA_STORE_PER_KEY: 50,
        getCfg: () => testCfg,
        getState: () => ({ sessions: {}, sessionPolicies: {} }),
        getApi: () => ({}),
        getBot: () => null,
        getWechatBot: () => null,
        getCurrentMode: () => 'reserved2',
        getSocial: () => ({}),
        getSocialV2: () => ({ paused: false, conversations }),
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
        factCheckAutoCooldown: new Map(),
        pendingFactCheckPrevCooldown: new Map(),
        pendingFactCheckByKey: new Map(),
        pendingIdiomByKey: new Map(),
        pendingWakeKeys: new Set(),
        repeatChain: { observe: () => ({ shouldRepeat: false }) },
        convKey: (kind, id) => `qq:${kind}:${id}`,
        matchesPlatformScopedList: () => true,
        modeAllowed: () => true,
        allowed: () => true,
        ignoredSender: () => false,
        isOwnerUser: (uid) => String(uid) === '99999',
        isSessionAllowedInCurrentMode: () => true,
        resolveGroupMemberName: async (_gid, qq) => String(qq),
        resolveReplyInfo: async () => null,
        extractMediaFromSegments: () => [],
        readRoleState: () => ({}),
        sendToQQ: async () => true,
        lastSendSucceeded: () => true,
        recordSentMessagesV2: () => {},
        recordExtensionHistoryV2: (k, payload) => {
          historyCalls.push({ key: k, payload });
          rt.recordExtensionHistoryV2(k, payload);
        },
        appendSocialV2Message: (k, sender, _text, plain, quoteTargetIsSelf, _isOwner, _msgId, _media, userId, _fwds, ts) => {
          sqliteMemory.recordEvent({
            scope: k,
            groupId: isGroupSessionKey(k) ? (parsePlatformKey(k)?.id || '') : '',
            userId: userId != null ? String(userId) : '',
            nickname: sender,
            text: plain,
            isSelf: false,
            isDirectToBot: Boolean(quoteTargetIsSelf),
            habitEvidence: false,
            ts: Number(ts) || Date.now(),
          });
        },
        feedSlangWindow: () => {},
        readThroughSeqV2: () => 0,
        acknowledgeMessagesV2: () => 0,
        resolveSessionWakeOverrideV2: () => null,
        isGroupMutedNow: () => false,
        hasAtAllWithoutExplicitSelf: () => false,
        isDirectedWakeReason: () => false,
        extendPendingMessageMergeV2: () => false,
        evaluateWakeTriggerV2: () => null,
        scheduleWakeV2: () => {},
        sanitizeDisplayName: (s) => String(s || '').trim(),
        sanitizeUntrustedText: (s) => String(s || ''),
        extensionManager: mgr,
        sqliteMemory,
        redactSensitiveText: (s) => String(s ?? '').replaceAll('tok-demo-secret-value-999', '[REDACTED]'),
        appendActivity: (msg) => activities.push(msg),
        log: () => {},
      });

      const makeEvent = (id, text) => ({
        post_type: 'message',
        message_type: 'group',
        group_id: 777002,
        user_id: 30001,
        self_id: 88888,
        message_id: id,
        raw_message: text,
        message: [{ type: 'text', data: { text } }],
        sender: { card: '阿喵', nickname: '阿喵' },
      });

      await handler.handleIncoming('group', '777002', makeEvent(1, '/rolltest'), testCfg);
      assert.ok(activities.some((a) => a.includes('[ext:act-ext]') && a.includes('/rolltest') && a.includes('[骰子] 6点')));

      await handler.handleIncoming('group', '777002', makeEvent(2, '阻断测试'), testCfg);
      assert.ok(activities.some((a) => a.includes('[ext:act-ext]') && a.includes('阻断测试') && a.includes('[拦截] 已答复')));

      await handler.handleIncoming('group', '777002', makeEvent(3, '旁路提示'), testCfg);
      assert.ok(activities.some((a) => a.includes('[ext:act-ext]') && a.includes('旁路提示') && a.includes('[旁路] 补充一句')));
      assert.equal(historyCalls[2].payload.userMessage, null, 'non-blocking onMessage must not duplicate userMessage in extension history');

      // Non-blocking onMessage: user message must be persisted BEFORE extension reply (userEv.id < replyEv.id)
      const nbUserHits = sqliteMemory.searchHistory({ scope: 'qq:group:777002', query: '旁路提示', limit: 10 });
      const nbReplyHits = sqliteMemory.searchHistory({ scope: 'qq:group:777002', query: '补充一句', limit: 10 });
      const nbUserItem = nbUserHits.items.find((it) => it.text === '旁路提示' && !it.isSelf);
      const nbReplyItem = nbReplyHits.items.find((it) => it.text === '[旁路] 补充一句' && it.isSelf);
      assert.ok(nbUserItem, 'non-blocking user message must be persisted to SQLite');
      assert.ok(nbReplyItem, 'non-blocking extension reply must be persisted to SQLite');
      assert.ok(nbUserItem.id < nbReplyItem.id, 'non-blocking extension reply must be inserted into SQLite after the triggering user message');

      // Activity redaction before truncation: 49 chars + registered token must NOT leak token prefix
      const leakedPrefix = 'tok-demo-se';
      const tokenPayload = `${'a'.repeat(49)}tok-demo-secret-value-999`;
      activities.length = 0;
      await handler.handleIncoming('group', '777002', makeEvent(4, `/rolltest ${tokenPayload}`), testCfg);
      const cmdActs = activities.filter((a) => a.includes('[ext:act-ext]'));
      assert.ok(cmdActs.length >= 1, 'slash command should emit [ext:act-ext] activity');
      assert.equal(cmdActs.some((a) => a.includes(leakedPrefix)), false, 'slash command activity must redact before truncating');

      activities.length = 0;
      await handler.handleIncoming('group', '777002', makeEvent(5, `阻断测试 ${tokenPayload}`), testCfg);
      const hookActs = activities.filter((a) => a.includes('[ext:act-ext]'));
      assert.ok(hookActs.length >= 1, 'onMessage should emit [ext:act-ext] activity');
      assert.equal(hookActs.some((a) => a.includes(leakedPrefix)), false, 'onMessage activity must redact before truncating');
    } finally {
      await mgr.close();
    }
  } finally {
    sqliteMemory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
