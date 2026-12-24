import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluateScopedMcpAccess,
  resolveTurnReadOnlyPolicy,
  sniffWakePromptIntents,
} from '../src/v2-hybrid-speedup.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { cleanupArchivedCatConversations } from '../src/client-ls-maintenance.js';
import { syncQuotaSenseSnapshots } from '../src/quota-sense-sync.js';
import {
  isQqAdminOrOwner,
  normalizeAccessMode,
  normalizeAdminQQs,
  parseIncomingMessageSegments,
} from '../src/bridge/bootstrap-fs-and-lock.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createIdentityResolver } from '../src/identity-links.js';
import { compactModelMessage } from '../src/qq-model-view.js';
import { normalizeRepeatChainConfig } from '../src/group-enhancements.js';
import { classifyOwnerProactiveEvent } from '../src/owner-proactive.js';
import { createCompanionStateManager } from '../src/companion-state.js';
import { DEFAULT_DAY_TYPES, normalizeAgyScheduleConfig } from '../src/agy-daily-schedule.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Issue #165: group chat unlocks comic drawing & image delivery while keeping casual manga talk locked', () => {
  const comicSniff = sniffWakePromptIntents({
    unreadMessages: [{ plain: '把这个故事画成四格漫画', isSelf: false }],
    wakeReason: 'at',
  });
  assert.equal(comicSniff.needsImageGen, true, '画成四格漫画 must trigger needsImageGen');
  const comicPolicy = resolveTurnReadOnlyPolicy({
    isGroup: true,
    isOwnerSession: false,
    fastPathEnabled: true,
    scopedReadOnlyMcp: 'auto',
    intentSniff: comicSniff,
  });
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'qq:group:100',
      requestedKey: 'qq:group:100',
      toolName: 'qq_send_generated_image',
      turnPolicy: comicPolicy,
    }).allowed,
    true,
  );
  assert.equal(
    evaluateScopedMcpAccess({
      boundKey: 'qq:group:100',
      requestedKey: 'qq:group:100',
      toolName: 'qq_codex_generate_image',
      turnPolicy: comicPolicy,
    }).allowed,
    true,
  );

  for (const deliveryText of ['请发图', '把刚才生成的图片发出来', '重发刚才的图']) {
    const delivSniff = sniffWakePromptIntents({
      unreadMessages: [{ plain: deliveryText, isSelf: false }],
      wakeReason: 'at',
    });
    assert.equal(delivSniff.needsImageDelivery, true, `${deliveryText} must trigger needsImageDelivery`);
    assert.equal(delivSniff.needsImageGen, false, `${deliveryText} should only unlock delivery, not new image generation`);
    const delivPolicy = resolveTurnReadOnlyPolicy({
      isGroup: true,
      isOwnerSession: false,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: delivSniff,
    });
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'qq:group:100',
        requestedKey: 'qq:group:100',
        toolName: 'qq_send_generated_image',
        turnPolicy: delivPolicy,
      }).allowed,
      true,
      `${deliveryText} must allow qq_send_generated_image`,
    );
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'qq:group:100',
        requestedKey: 'qq:group:100',
        toolName: 'qq_codex_generate_image',
        turnPolicy: delivPolicy,
      }).allowed,
      false,
      `${deliveryText} must keep qq_codex_generate_image locked`,
    );
  }

  for (const casualText of ['我喜欢漫画', '这部动画的画面和画风真不错', '今天好困想发呆']) {
    const casualSniff = sniffWakePromptIntents({
      unreadMessages: [{ plain: casualText, isSelf: false }],
      wakeReason: 'at',
    });
    assert.equal(casualSniff.needsImageGen, false, `${casualText} must not trigger needsImageGen`);
    assert.equal(casualSniff.needsImageDelivery, false, `${casualText} must not trigger needsImageDelivery`);
    const casualPolicy = resolveTurnReadOnlyPolicy({
      isGroup: true,
      isOwnerSession: false,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: casualSniff,
    });
    const sendRes = evaluateScopedMcpAccess({
      boundKey: 'qq:group:100',
      requestedKey: 'qq:group:100',
      toolName: 'qq_send_generated_image',
      turnPolicy: casualPolicy,
    });
    assert.equal(sendRes.allowed, false);
    assert.equal(sendRes.code, 'scoped_mcp_intent_locked');
  }
});

test('Issue #173 polish: mcp-onebot-safe ncm_room_join input aliases include target', () => {
  const safeMcpSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.match(safeMcpSrc, /ncm_room_join:\s*\{\s*input:\s*\[[^\]]*'target'/);
});

test('Issue #168: 0-Token intercepted onMessage & slash command opt-in recordToHistory writes recentMessages without wake', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue168-'));
  try {
    const extDir = path.join(tmpDir, 'extensions');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    fs.writeFileSync(
      path.join(extDir, 'heybox-mock.mjs'),
      [
        'export default {',
        '  id: "heybox-mock",',
        '  name: "小黑盒模拟",',
        '  version: "1.0.0",',
        '  commands: {',
        '    "/查战绩": ({ args }) => ({',
        '      handled: true,',
        '      reply: `战绩详情卡片：${args}\\n段位：无畏战神\\nKD：1.42`,',
        '      recordToHistory: true,',
        '      historySummary: `[小黑盒] 已为群友查询 ${args} 的战绩（无畏战神，KD 1.42）`,',
        '    }),',
        '    "/静默指令": () => ({ handled: true, reply: "不记入上下文的纯指令" }),',
        '  },',
        '  hooks: {',
        '    onMessage({ text }) {',
        '      if (text && text.includes("小黑盒热榜")) {',
        '        return {',
        '          block: true,',
        '          reply: "1. 黑神话：悟空\\n2. 三角洲行动\\n3. 无畏契约",',
        '          recordToHistory: true,',
        '          historySummary: "[小黑盒热榜] 已展示今日热榜前三：黑神话、三角洲行动、无畏契约",',
        '        };',
        '      }',
        '    },',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    );

    const mgr = createExtensionManager({
      extensionsDir: extDir,
      stateDir,
      sandbox: true,
    });
    await mgr.init();
    try {
      const sentToQq = [];
      const recordedBotSummaries = [];
      let wakeCount = 0;
      const st = {
        recentMessages: [],
        unread: [],
        lastUnreadSeq: 5,
        lastReadSeq: 5,
      };

      const testCfg = { ownerQQ: '99999', socialV2: { context: { recentLimit: 50 } } };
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
        getSocialV2: () => ({ paused: false, conversations: new Map([['qq:group:12345', st]]) }),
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
        isOwnerUser: (uid) => String(uid) === '99999',
        isSessionAllowedInCurrentMode: () => true,
        resolveGroupMemberName: async (_gid, qq) => String(qq),
        resolveReplyInfo: async () => null,
        extractMediaFromSegments: () => [],
        readRoleState: () => ({}),
        sendToQQ: async (key, text) => { sentToQq.push({ key, text }); return true; },
        lastSendSucceeded: () => true,
        recordSentMessagesV2: (key, msgs) => {
          recordedBotSummaries.push({ key, msgs });
          for (const m of msgs) {
            st.recentMessages.push({ seq: ++st.lastUnreadSeq, sender: '哈基米', plain: m, text: m, isSelf: true, time: Date.now() });
            st.lastReadSeq = st.lastUnreadSeq;
          }
        },
        appendSocialV2Message: () => { throw new Error('intercepted 0-token turn must not enter unread queue'); },
        scheduleWakeV2: () => { wakeCount += 1; },
        sanitizeDisplayName: (s) => String(s || '').trim(),
        sanitizeUntrustedText: (s) => String(s || ''),
        extensionManager: mgr,
        appendActivity: () => {},
        log: () => {},
      });

      // 1) onMessage 0-Token 拦截 + recordToHistory: true
      await handler.handleIncoming('group', '12345', {
        post_type: 'message',
        message_type: 'group',
        group_id: 12345,
        user_id: 22222,
        self_id: 88888,
        message_id: 701,
        raw_message: '看看小黑盒热榜',
        message: [{ type: 'text', data: { text: '看看小黑盒热榜' } }],
        sender: { card: '阿良', nickname: '阿良' },
      }, testCfg);

      assert.equal(sentToQq.length, 1);
      assert.match(sentToQq[0].text, /黑神话/);
      assert.equal(wakeCount, 0, '0-Token 拦截绝不能唤醒大模型');
      assert.equal(st.unread.length, 0, '0-Token 拦截绝不能污染 unread 未读队列');
      assert.equal(st.recentMessages.length, 2, '用户提问与插件摘要应一并写入已读 recentMessages');
      assert.equal(st.recentMessages[0].isSelf, false);
      assert.equal(st.recentMessages[0].sender, '阿良');
      assert.equal(st.recentMessages[0].plain, '看看小黑盒热榜');
      assert.equal(st.recentMessages[1].isSelf, true);
      assert.match(st.recentMessages[1].plain, /\[小黑盒热榜\]/);
      assert.equal(st.lastReadSeq, st.lastUnreadSeq);

      // 2) 斜杠命令 /查战绩 + recordToHistory: true
      await handler.handleIncoming('group', '12345', {
        post_type: 'message',
        message_type: 'group',
        group_id: 12345,
        user_id: 22222,
        self_id: 88888,
        message_id: 702,
        raw_message: '/查战绩 Cookie#001',
        message: [{ type: 'text', data: { text: '/查战绩 Cookie#001' } }],
        sender: { card: '阿良', nickname: '阿良' },
      }, testCfg);

      assert.equal(sentToQq.length, 2);
      assert.equal(wakeCount, 0);
      assert.equal(st.unread.length, 0);
      assert.equal(st.recentMessages.length, 4);
      assert.equal(st.recentMessages[2].plain, '/查战绩 Cookie#001');
      assert.match(st.recentMessages[3].plain, /无畏战神/);

      // 3) 未开启 recordToHistory 的默认命令保持零上下文写入
      await handler.handleIncoming('group', '12345', {
        post_type: 'message',
        message_type: 'group',
        group_id: 12345,
        user_id: 22222,
        self_id: 88888,
        message_id: 703,
        raw_message: '/静默指令',
        message: [{ type: 'text', data: { text: '/静默指令' } }],
        sender: { card: '阿良', nickname: '阿良' },
      }, testCfg);

      assert.equal(sentToQq.length, 3);
      assert.equal(st.recentMessages.length, 4, '未声明 recordToHistory 时保持零历史写入');
    } finally {
      await mgr.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #155: cleanupArchivedCatConversations strictly cleans only registered archived idle cat sessions', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue155-'));
  try {
    const activeId = '11111111-1111-4111-8111-111111111111';
    const standbyId = '22222222-2222-4222-8222-222222222222';
    const unarchivedCatId = '33333333-3333-4333-8333-333333333333';
    const personalChatId = '44444444-4444-4444-8444-444444444444';
    const recentArchivedId = '55555555-5555-4555-8555-555555555555';
    const expiredArchivedId = '66666666-6666-4666-8666-666666666666';
    const staleMissingId = '77777777-7777-4777-8777-777777777777';

    fs.writeFileSync(
      path.join(tmpState, 'client-ls-registry.json'),
      JSON.stringify({
        updatedAt: Date.now(),
        conversationIds: [
          activeId,
          standbyId,
          unarchivedCatId,
          personalChatId,
          recentArchivedId,
          expiredArchivedId,
          staleMissingId,
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpState, 'agy-sessions.json'),
      JSON.stringify({
        sessions: { 'qq:group:100': { convId: activeId } },
        standbyPool: [{ cascadeId: standbyId }],
      }),
      'utf8',
    );

    const fakeNow = Date.UTC(2026, 11, 21, 16, 0, 0);
    const deletedInLs = [];
    const mockConvs = new Map([
      [unarchivedCatId, {
        conversation: {
          conversationId: unarchivedCatId,
          updateTime: new Date(fakeNow - 48 * 3600_000).toISOString(),
          annotations: { archived: false, title: '[QQ猫猫] group:100', tags: ['qq-cat'] },
        },
        state: { runState: 'RUN_STATE_IDLE' },
      }],
      [personalChatId, {
        conversation: {
          conversationId: personalChatId,
          updateTime: new Date(fakeNow - 72 * 3600_000).toISOString(),
          annotations: { archived: true, title: 'My Personal Project Refactor', tags: ['personal'] },
        },
        state: { runState: 'RUN_STATE_IDLE' },
      }],
      [recentArchivedId, {
        conversation: {
          conversationId: recentArchivedId,
          updateTime: new Date(fakeNow - 2 * 3600_000).toISOString(),
          annotations: { archived: true, title: '[QQ猫猫] group:200', tags: ['qq-cat'] },
        },
        state: { runState: 'RUN_STATE_IDLE' },
      }],
      [expiredArchivedId, {
        conversation: {
          conversationId: expiredArchivedId,
          updateTime: new Date(fakeNow - 30 * 3600_000).toISOString(),
          annotations: { archived: true, title: '[QQ猫猫] semantic-aux', tags: ['qq-cat', 'semantic-aux'] },
        },
        state: { runState: 'RUN_STATE_IDLE' },
      }],
    ]);

    const mockRpc = async (_ep, method, body) => {
      if (method === 'product.v1.ConversationService/GetConversation') {
        if (body.conversationId === staleMissingId) {
          throw new Error('404 conversation not_found');
        }
        return mockConvs.get(body.conversationId) || null;
      }
      if (method === 'exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory') {
        deletedInLs.push(body.cascadeId);
        return {};
      }
      throw new Error(`unexpected rpc ${method}`);
    };

    // 1) 带保留时长 24h 的定时清理：仅清理 30h 前的 expiredArchivedId 并顺手移除 404 的 staleMissingId，保留 2h 前的 recentArchivedId
    const resTimed = await cleanupArchivedCatConversations({
      stateDir: tmpState,
      maxAgeMs: 24 * 3600_000,
      endpoint: { address: 'local-ls:9000', csrfToken: 'tok' },
      callClientLsRpc: mockRpc,
      nowFn: () => fakeNow,
    });
    assert.equal(resTimed.ok, true);
    assert.equal(resTimed.deleted, 1);
    assert.deepEqual(resTimed.deletedIds, [expiredArchivedId]);
    assert.equal(resTimed.prunedStale, 1);
    assert.equal(resTimed.skippedActive, 2);
    assert.equal(resTimed.skippedUnarchived, 2, '未归档猫猫会话与无猫猫标签的个人归档对话均严禁删除');
    assert.equal(resTimed.skippedTooRecent, 1);

    // 2) 控制台手动一键全清（maxAgeMs = 0）：立即清理剩余的 recentArchivedId，仍严格保护活跃会话与个人对话
    const resManual = await cleanupArchivedCatConversations({
      stateDir: tmpState,
      maxAgeMs: 0,
      endpoint: { address: 'local-ls:9000', csrfToken: 'tok' },
      callClientLsRpc: mockRpc,
      nowFn: () => fakeNow,
    });
    assert.equal(resManual.ok, true);
    assert.equal(resManual.deleted, 1);
    assert.deepEqual(resManual.deletedIds, [recentArchivedId]);
    assert.deepEqual(deletedInLs, [expiredArchivedId, recentArchivedId]);

    const regAfter = JSON.parse(fs.readFileSync(path.join(tmpState, 'client-ls-registry.json'), 'utf8'));
    assert.equal(regAfter.conversationIds.includes(expiredArchivedId), false);
    assert.equal(regAfter.conversationIds.includes(recentArchivedId), false);
    assert.equal(regAfter.conversationIds.includes(staleMissingId), false);
    assert.equal(regAfter.conversationIds.includes(activeId), true);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #175: host syncQuotaSenseSnapshots bridges RetrieveUserQuotaSummary into sandbox & host for quota-sense', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue175-'));
  try {
    const extDir = path.join(tmpDir, 'extensions', 'quota-sense');
    const stateDir = path.join(tmpDir, 'state');
    const sandboxHomeDir = path.join(stateDir, 'plugin-sandbox-home');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // 写入与商店 quota-sense@1.0.0 完全同构的沙箱插件（从 os.homedir()/.gemini/agy-hakimipara/state/quota-sense/snapshot.json 读取）
    fs.writeFileSync(
      path.join(extDir, 'extension.json'),
      JSON.stringify({ id: 'quota-sense', name: '基米 · 额度自知', version: '1.0.0', entry: 'index.mjs' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(extDir, 'index.mjs'),
      [
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        'const SNAP = path.join(os.homedir(), ".gemini", "agy-hakimipara", "state", "quota-sense", "snapshot.json");',
        'function readSnap() { try { return JSON.parse(fs.readFileSync(SNAP, "utf8")); } catch { return null; } }',
        'export default {',
        '  id: "quota-sense",',
        '  name: "基米 · 额度自知",',
        '  version: "1.0.0",',
        '  setupGuide() {',
        '    const s = readSnap();',
        '    return {',
        '      title: "基米 · 额度自知",',
        '      summary: "自然对话版",',
        '      checks: [{ id: "quota-live", label: s ? `5小时剩余 ${s.fiveHourText}% · 本周剩余 ${s.weeklyText}%` : "等待同步", status: s ? "ok" : "warn" }],',
        '    };',
        '  },',
        '  hooks: {',
        '    onBeforeWake() {',
        '      const s = readSnap();',
        '      if (!s) return;',
        '      return { extraPrompt: `5小时剩${s.fiveHourText}%(北京${s.fiveHourCn}/英国${s.fiveHourUk})，本周剩${s.weeklyText}%` };',
        '    },',
        '  },',
        '  actions: {',
        '    refreshNow: {',
        '      label: "立即刷新实时额度",',
        '      run: () => {',
        '        const s = readSnap();',
        '        return s ? `已刷新：5小时剩 ${s.fiveHourText}% · 本周剩 ${s.weeklyText}%` : "未同步";',
        '      },',
        '    },',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    );

    let mockFiveHourFrac = 0.845;
    let rpcCalls = 0;
    const quotaSyncFn = (opts) => syncQuotaSenseSnapshots({
      ...opts,
      endpoint: { address: 'local-ls:9000', csrfToken: 'tok' },
      callClientLsRpc: async (_ep, method) => {
        assert.equal(method, 'exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary');
        rpcCalls += 1;
        return {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', remainingFraction: mockFiveHourFrac, resetTime: '2026-12-22T02:30:00Z' },
                { bucketId: 'gemini-weekly', remainingFraction: 0.62, resetTime: '2026-12-27T00:00:00Z' },
              ],
            },
          ],
        };
      },
    });

    const mgr = createExtensionManager({
      extensionsDir: path.join(tmpDir, 'extensions'),
      stateDir,
      sandboxHomeDir,
      sandbox: true,
      quotaSyncFn,
    });
    await mgr.init();
    try {
      const guideRes = await mgr.getSetupGuide('quota-sense');
      assert.equal(guideRes.ok, true);
      assert.equal(guideRes.guide.checks[0].status, 'ok');
      assert.match(guideRes.guide.checks[0].label, /84\.50%.*62\.00%/);
      assert.equal(rpcCalls, 1);

      // 宿主目录与沙箱目录双份快照均已同步生成
      assert.equal(fs.existsSync(path.join(stateDir, 'quota-sense', 'snapshot.json')), true);
      assert.equal(fs.existsSync(path.join(sandboxHomeDir, '.gemini', 'agy-hakimipara', 'state', 'quota-sense', 'snapshot.json')), true);

      // 点击 refreshNow 强制拉取最新额度
      mockFiveHourFrac = 0.5125;
      const actRes = await mgr.runAction('quota-sense', 'refreshNow');
      assert.equal(actRes.ok, true);
      assert.match(String(actRes.result), /51\.25%.*62\.00%/);
      assert.equal(rpcCalls, 2);

      // 唤醒前钩子直接读到含北京时间与英国时间的最新快照
      const wakeRes = await mgr.runHook('onBeforeWake', { sessionKey: 'qq:private:1', isOwnerSession: true, recentUserText: '还剩多少额度' });
      assert.equal(wakeRes.extraPrompts.length, 1);
      assert.match(wakeRes.extraPrompts[0].text, /51\.25%.*北京12\/22 10:30\/英国12\/22 02:30/);
    } finally {
      await mgr.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #178: group quote-to-recall exposes quotedMessageId in model view and unlocks qq_recall_message', async () => {
  const parsed = await parseIncomingMessageSegments(
    [
      { type: 'reply', data: { id: '99887766' } },
      { type: 'at', data: { qq: '222333' } },
      { type: 'text', data: { text: ' 撤回这条' } },
    ],
    {
      selfId: '222333',
      resolveReply: async (id) => ({ userId: id === '99887766' ? '222333' : '111', sender: 'Bot', text: '错发的内容' }),
    },
  );
  assert.equal(parsed.quotedMessageId, '99887766');
  assert.equal(parsed.quoteTargetIsSelf, true);

  const compacted = compactModelMessage({
    messageId: '99887799',
    quotedMessageId: '99887766',
    senderName: '群友A',
    senderId: '10001',
    text: '[引用消息 Bot(222333): 错发的内容] @Bot 撤回这条',
  });
  assert.equal(compacted.messageId, '99887799');
  assert.equal(compacted.quotedMessageId, '99887766');

  const sniff = sniffWakePromptIntents({
    unreadMessages: [{ plain: '撤回这条', isSelf: false }],
    wakeReason: 'at',
  });
  assert.equal(sniff.needsReactionOrRecall, true);
  const wakeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/wake-prompt-and-scheduler.js'), 'utf8');
  assert.match(wakeSrc, /qq_recall_message\(/);
  assert.match(wakeSrc, /quotedMessageId/);
});

test('Issues #182 & #183: secondary adminQQs permissions + primary owner isolation + blacklist/whitelist accessMode', () => {
  assert.deepEqual(normalizeAdminQQs(['10001', ' 20002 ', '20002', 'abc', '30003'], '10001'), [20002, 30003]);
  assert.equal(normalizeAccessMode('blacklist'), 'blacklist');
  assert.equal(normalizeAccessMode('WHITELIST'), 'whitelist');
  assert.equal(normalizeAccessMode('unknown'), 'whitelist');

  const cfg = {
    ownerQQ: '10001',
    adminQQs: ['20002', '30003'],
    accessMode: 'whitelist',
    allowAllWhenEmpty: false,
    allow: { groups: ['7001'], private: ['40004'] },
    deny: { groups: ['7999'], private: ['30003'] },
  };
  assert.equal(isQqAdminOrOwner('10001', cfg), true);
  assert.equal(isQqAdminOrOwner('20002', cfg), true);
  assert.equal(isQqAdminOrOwner('40004', cfg), false);

  const resolver = createIdentityResolver({ getCfg: () => cfg });
  assert.equal(resolver.isOwnerUser('10001', 'qq'), true);
  assert.equal(resolver.isOwnerUser('20002', 'qq'), true);
  assert.equal(resolver.isOwnerUser('40004', 'qq'), false);
  // 跨平台主人私聊记忆/主动关怀仅绑定主管理员 ownerQQ，不混入副管理员私聊
  assert.equal(resolver.isOwnerChatSessionKey('qq:private:10001'), true);
  assert.equal(resolver.isOwnerChatSessionKey('qq:private:20002'), false);

  const guard = createConfigAndTokenGuard({
    ROOT: REPO_ROOT,
    safeResolveAgyBinary: () => 'agy',
    setRoleInjectMaxChars: () => {},
    log: () => {},
  });
  // 白名单模式：主/副管理员默认放行私聊，但显式列入 deny.private 的仍可被拦截
  assert.equal(guard.allowed('private', '10001', cfg, 'qq'), true);
  assert.equal(guard.allowed('private', '20002', cfg, 'qq'), true);
  assert.equal(guard.allowed('private', '30003', cfg, 'qq'), false);
  assert.equal(guard.allowed('private', '50005', cfg, 'qq'), false);
  assert.equal(guard.allowed('group', '7001', cfg, 'qq'), true);
  assert.equal(guard.allowed('group', '8008', cfg, 'qq'), false);

  // 黑名单模式：未列入 deny 的群与私聊全部放行，列入 deny 的精准拦截
  const blackCfg = { ...cfg, accessMode: 'blacklist' };
  assert.equal(guard.allowed('group', '8008', blackCfg, 'qq'), true);
  assert.equal(guard.allowed('group', '7999', blackCfg, 'qq'), false);
  assert.equal(guard.allowed('private', '50005', blackCfg, 'qq'), true);
  assert.equal(guard.allowed('private', '30003', blackCfg, 'qq'), false);
});

test('Issue #184: repeatChain maxChars supports up to 400 chars while keeping default 40', () => {
  assert.equal(normalizeRepeatChainConfig({}).maxChars, 40);
  const custom = normalizeRepeatChainConfig({ threshold: 4, maxChars: 360 });
  assert.equal(custom.threshold, 4);
  assert.equal(custom.maxChars, 360);
  assert.equal(normalizeRepeatChainConfig({ maxChars: 999 }).maxChars, 400);
});

test('Issue #186: disabling companion schedule injection blocks hardcoded SCHEDULE_SLOTS leak + customSlotPools & dayTypes work', () => {
  const afternoonTs = Date.UTC(2026, 11, 22, 7, 30, 0); // 15:30 北京时间
  const leakedSlotText = '趴在电脑前刷 B 站视频，顺手记了个好玩的热梗';

  const evDisabledInject = classifyOwnerProactiveEvent({
    nowTs: afternoonTs,
    lastChatTime: afternoonTs - 120 * 60_000,
    companionSnapshot: {
      config: { enabled: true, scheduleEnabled: true, injectPrompt: false },
      schedule: { currentSlot: { activity: leakedSlotText } },
    },
  });
  assert.equal(evDisabledInject.summary.includes(leakedSlotText), false, 'injectPrompt=false must NOT leak companionSnapshot.schedule');
  assert.equal(evDisabledInject.angleGuide.includes(leakedSlotText), false);

  const evDisabledSchedule = classifyOwnerProactiveEvent({
    nowTs: afternoonTs,
    lastChatTime: afternoonTs - 120 * 60_000,
    companionSnapshot: {
      config: { enabled: true, scheduleEnabled: false, injectPrompt: true },
      schedule: { currentSlot: { activity: leakedSlotText } },
    },
  });
  assert.equal(evDisabledSchedule.summary.includes(leakedSlotText), false, 'scheduleEnabled=false must NOT leak companionSnapshot.schedule');

  // circadian_care 不再硬编码猫娘撒娇动作词
  const wakingTs = Date.UTC(2026, 11, 22, 0, 15, 0); // 08:15 北京时间
  const evWaking = classifyOwnerProactiveEvent({
    nowTs: wakingTs,
    lastChatTime: wakingTs - 480 * 60_000,
    circadian: { phase: 'waking', label: '刚醒迷糊' },
  });
  assert.equal(evWaking.category, 'circadian_care');
  assert.doesNotMatch(evWaking.angleGuide, /软糯|揉眼睛|缩被窝/);

  // customSlotPools 自定义日程池覆盖内置猫娘词池并自动重建当日日程
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-comp-custom-'));
  try {
    let compCfg = { scheduleEnabled: true, injectPrompt: true, customSlotPools: {} };
    const mgr = createCompanionStateManager({ stateDir: tmpDir, getConfig: () => compCfg, now: () => afternoonTs });
    compCfg = {
      scheduleEnabled: true,
      injectPrompt: true,
      customSlotPools: {
        afternoon: ['在律所整理庭审卷宗，刚核对完证据目录'],
      },
    };
    const snap = mgr.getSnapshot(afternoonTs);
    assert.equal(snap.schedule.currentSlot.activity, '在律所整理庭审卷宗，刚核对完证据目录');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }

  // AGY 每日日程 dayTypes 自定义编辑与空数组重置默认
  const customAgy = normalizeAgyScheduleConfig({
    dayTypes: [{ id: 'workday', enabled: false, name: '出庭工作日', weight: 6, appliesTo: 'weekday', outline: '上午出庭，下午整理案卷' }],
  });
  const wd = customAgy.dayTypes.find((d) => d.id === 'workday');
  assert.equal(wd.enabled, false);
  assert.equal(wd.name, '出庭工作日');
  assert.equal(wd.outline, '上午出庭，下午整理案卷');
  const resetAgy = normalizeAgyScheduleConfig({ dayTypes: [] });
  assert.equal(resetAgy.dayTypes.length, DEFAULT_DAY_TYPES.length);
  assert.equal(resetAgy.dayTypes[0].enabled, true);
});

test('v4.5.1 hotfix: dispatchIncoming 解构 quotedMessageId 并在 reserved2 群消息链路正常透传', async () => {
  const handlerSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/bridge/incoming-command-and-chat-handler.js'), 'utf8');
  const dispatchMatch = /async function dispatchIncoming\([\s\S]*?\}\s*=\s*prep;/m.exec(handlerSrc);
  assert.ok(dispatchMatch, 'dispatchIncoming 应存在 prep 解构');
  assert.match(dispatchMatch[0], /\bquotedMessageId\b/, 'dispatchIncoming 必须从 prep 解构 quotedMessageId');

  const appended = [];
  const activities = [];
  const st = { recentMessages: [], unread: [], lastUnreadSeq: 0, lastReadSeq: 0 };
  const testCfg = { ownerQQ: '10001', socialV2: { enabled: true, wake: { prob: 0 }, context: { recentLimit: 50 } } };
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
    getSocialV2: () => ({ paused: false, conversations: new Map([['qq:group:999001', st]]) }),
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    getSelfUserId: () => '888888',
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
    resolveGroupMemberName: async (_gid, qq) => String(qq),
    resolveReplyInfo: async () => null,
    extractMediaFromSegments: () => [],
    readRoleState: () => ({}),
    sendToQQ: async () => true,
    lastSendSucceeded: () => true,
    appendSocialV2Message: (...args) => {
      appended.push(args);
      return { seq: 1, quotedMessageId: args[12] ?? null };
    },
    evaluateWakeTriggerV2: () => null,
    scheduleWakeV2: () => {},
    extendPendingMessageMergeV2: () => {},
    resolveSessionWakeOverrideV2: () => null,
    feedSlangWindow: () => {},
    isGroupMutedNow: () => false,
    factCheckAutoCooldown: new Map(),
    hasAtAllWithoutExplicitSelf: () => false,
    repeatChain: { observe: () => ({ shouldRepeat: false }) },
    sanitizeDisplayName: (s) => String(s || '').trim(),
    sanitizeUntrustedText: (s) => String(s || ''),
    extractForwardIds: () => [],
    appendActivity: (s) => activities.push(s),
    log: () => {},
  });

  await handler.handleIncoming('group', '999001', {
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    group_id: 999001,
    user_id: 20002,
    self_id: 888888,
    message_id: 55501,
    time: Math.floor(Date.now() / 1000),
    sender: { card: '群友A', nickname: '群友A' },
    message: [
      { type: 'reply', data: { id: '44401' } },
      { type: 'text', data: { text: '撤回一下' } },
    ],
  }, testCfg);

  assert.equal(appended.length, 1, '应成功入队 1 条 reserved2 消息而不抛出 ReferenceError');
  assert.equal(appended[0][12], '44401', '应将 quotedMessageId 透传给 appendSocialV2Message');
  assert.ok(activities.some((line) => line.includes('消息已入未读')), '应正常记录未读活动日志');
});
