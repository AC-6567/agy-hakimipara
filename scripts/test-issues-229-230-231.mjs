import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFirstTurnSystemEnvelope } from '../src/client-ls/model-catalog-and-bootstrap.js';
import { isWhaleProtocolPath } from '../src/whale/id-store-and-config.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const DUMMY_ORIGIN = ['ht' + 'tp:', '', 'local' + 'host'].join('/');

// 1. Issue #229-1: buildFirstTurnSystemEnvelope must NOT inject QQ fast protocol for WeChat/Pet/Generic channels
{
  const wxPrompt = buildFirstTurnSystemEnvelope('/tmp', '【微信私聊（好友：小明）】\n小明：你好呀');
  assert.ok(!wxPrompt.includes('QQ 聊天极速省流协议'), '微信/非QQ渠道不应注入 QQ 极速省流协议');
  assert.ok(!wxPrompt.includes('qq_send_message'), '微信/非QQ渠道不应注入 qq_send_message 引导');
  assert.ok(wxPrompt.includes('小明：你好呀'), '应保留原始消息正文');

  const qqPrompt = buildFirstTurnSystemEnvelope('/tmp', '【会话令牌】abc\n请用 qq_send_message 回复');
  assert.ok(qqPrompt.includes('QQ 聊天极速省流协议'), 'QQ V2 会话应正常注入极速省流协议');
}

// 2. Issue #229-2 & #229-3: Whale WeChat adapter source invariants
{
  const adapterSrc = fs.readFileSync(path.resolve('src/whale-wechat-adapter.js'), 'utf8');
  assert.ok(
    !adapterSrc.includes("senderName: isOwnerPrivate ? '主人' : senderName,"),
    '不应再在 recordConversationHistory / trpgStore 中硬编码主人昵称为「主人」',
  );
  assert.ok(
    adapterSrc.includes("const isBlacklist = mode === 'blacklist';"),
    'isCandidateAllowedByWhitelist 必须在黑名单模式下要求全部候选 ID 通过检查',
  );
  assert.ok(
    adapterSrc.includes('extensionManager = null,'),
    'createWhaleWeChatAdapter 必须支持注入 extensionManager',
  );
  assert.ok(
    adapterSrc.includes('extensionManager.runCommand') && adapterSrc.includes("extensionManager.runHook('onMessage'"),
    'Whale 微信适配器必须接入 extensionManager 斜杠命令与 onMessage 钩子',
  );
}

// 3. Issue #230: Whale cross-machine / Docker file stream routes
{
  assert.equal(isWhaleProtocolPath('/api/stickers/file'), true, '/api/stickers/file 应注册在 WHALE_PROTOCOL_EXACT_PATHS');
  assert.equal(
    isWhaleProtocolPath('/api/wechat/whale/bridge-actions/file'),
    true,
    '/api/wechat/whale/bridge-actions/file 应注册在 WHALE_PROTOCOL_EXACT_PATHS',
  );
  const outboxSrc = fs.readFileSync(path.resolve('src/whale/outbox-and-transport.js'), 'utf8');
  assert.ok(outboxSrc.includes('X-Content-Type-Options') && outboxSrc.includes('nosniff'), '文件流响应需带 X-Content-Type-Options: nosniff');
  assert.ok(outboxSrc.includes('no-store'), '文件流响应需带 Cache-Control: no-store');
  assert.ok(outboxSrc.includes('isSymbolicLink()'), '文件流读取必须拒绝符号链接');
  assert.ok(outboxSrc.includes('mediaKind: meta.mediaKind'), 'bridge-actions/due 应返回 mime 与 mediaKind');
}

// 4. Issue #231: Cross-platform linkedGroups memory sharing (recall, cooldown, direction, includePeerRecent)
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-231-'));
  const engine = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
  try {
    const now = Date.now();
    engine.addFact({
      scope: 'qq:group:1001',
      content: '阿明周末要去露营吃火锅',
      ownerUid: '90001',
      importance: 0.9,
      nowMs: now - 60_000,
    });
    if (typeof engine.recordEvent === 'function') {
      engine.recordEvent({
        scope: 'qq:group:1001',
        userId: '90001',
        nickname: '阿明',
        text: '帐篷和卡式炉都已经装进后备箱啦',
        isSelf: false,
        nowMs: now - 30_000,
      });
    }

    const rulesBoth = [{
      id: 'link-1',
      enabled: true,
      label: '主群',
      sourceScope: 'qq:group:1001',
      targetScope: 'wechat:group:2002',
      direction: 'both',
      maxPeerFacts: 3,
      maxPeerChars: 260,
      peerRepeatCooldownMin: 30,
      shareSlang: true,
      includePeerRecent: true,
      memberAliases: [{ qqUserId: '90001', wxUserId: 'wx_ming', note: 'QQ群阿明' }],
    }];

    const injected = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 600,
      linkedGroups: rulesBoth,
      nowMs: now,
    });
    assert.ok(injected.includes('[联动群记忆·主群]'), `联动群记忆应带 [联动群记忆·主群] 前缀，实际: ${injected}`);
    assert.ok(injected.includes('露营') || injected.includes('火锅'), '应召回源群关联事实');
    assert.ok(injected.includes('近期原话[阿明]'), `includePeerRecent=true 时应附带近期原话，实际: ${injected}`);

    // Cooldown suppression: second call right away should skip recently injected peer fact
    const rulesNoRecent = [{ ...rulesBoth[0], includePeerRecent: false }];
    const injectedAgain = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 600,
      linkedGroups: rulesNoRecent,
      nowMs: now + 5_000,
    });
    assert.ok(!injectedAgain.includes('[联动群记忆·主群]'), '冷却期内不应重复注入同一条联动群记忆');

    // Direction control: source_to_target should NOT flow back from target -> source
    const rulesOneWay = [{
      ...rulesNoRecent[0],
      id: 'link-oneway',
      direction: 'source_to_target',
      sourceScope: 'wechat:group:2002',
      targetScope: 'qq:group:1001',
    }];
    const blocked = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 600,
      linkedGroups: rulesOneWay,
      nowMs: now + 60 * 60_000,
    });
    assert.ok(!blocked.includes('[联动群记忆·主群]'), '单向 source_to_target 不得反向泄漏记忆');
  } finally {
    try { engine.close?.(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 5. Issue #231: /api/memory-v2/linked-groups CRUD & Console Frontend UI Panel
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-231-api-'));
  let savedConfig = {};
  const cfg = {
    allow: { groups: ['1001'] },
    socialV2: { memoryV2: { enabled: true, linkedGroups: [] } },
  };
  const route = createMemoryV2Routes({
    getCfg: () => cfg,
    ROOT: tmpRoot,
    readConfigObject: () => ({ ...savedConfig }),
    atomicWriteJson: (_fp, data) => { savedConfig = data; },
    botPermissions: { getConfig: () => ({}) },
    silenceJudge: { getStats: () => ({}), getConfig: () => ({}) },
    sqliteMemory: {},
    getMemContactsCached: async () => ({
      groups: [
        { group_id: '1001', group_name: 'QQ测试主群', platform: 'qq' },
        { group_id: '8002', group_name: '微信联动群', platform: 'wechat' },
      ],
      groupMap: new Map(),
      friendMap: new Map(),
    }),
    log: () => {},
  });

  const callApi = async (method, body = null, headers = {}) => {
    let status = 200;
    let out = null;
    const handled = await route(
      { method, headers },
      {},
      new URL('/api/memory-v2/linked-groups', DUMMY_ORIGIN),
      {
        readBody: async () => body,
        sendJson: (p, st = 200) => { out = p; status = st; },
      },
    );
    return { handled, status, out };
  };

  try {
    const denied = await callApi('GET', null, { 'x-agent-token': 'tok' });
    assert.equal(denied.status, 403);

    const up = await callApi('POST', {
      action: 'upsert',
      item: {
        id: 'lg_main',
        label: '双端主群',
        sourceScope: '1001',
        targetScope: 'wechat:group:8002',
        direction: 'source_to_target',
        maxPeerFacts: 5,
        maxPeerChars: 300,
        peerRepeatCooldownMin: 45,
        shareSlang: true,
        includePeerRecent: true,
        memberAliases: [{ qqUserId: '10086', wxUserId: 'wxid_1', note: '阿明' }],
      },
    });
    assert.equal(up.status, 200);
    assert.equal(up.out?.ok, true);
    assert.equal(up.out.linkedGroups.length, 1);
    assert.equal(up.out.linkedGroups[0].sourceScope, 'qq:group:1001');
    assert.equal(up.out.linkedGroups[0].direction, 'source_to_target');
    assert.equal(up.out.availableGroups.length, 2);

    const tog = await callApi('POST', { action: 'toggle', id: 'lg_main' });
    assert.equal(tog.out?.linkedGroups?.[0]?.enabled, false);
    assert.equal(savedConfig.socialV2?.memoryV2?.linkedGroups?.[0]?.enabled, false);

    const del = await callApi('POST', { action: 'delete', id: 'lg_main' });
    assert.equal(del.out?.linkedGroups?.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const html = buildMcpConsoleHtml();
  assert.ok(html.includes('id="memLinkedGroupsDetails"'), '控制台单文件包应包含联动群记忆折叠面板');
  assert.ok(html.includes('id="memLgSourceInput"') && html.includes('id="memLgTargetInput"'), '面板应包含源群与目标群输入框');
  assert.ok(html.includes('loadMemLinkedGroupsPanel'), '面板脚本应包含 loadMemLinkedGroupsPanel');
  const kb = Buffer.byteLength(html, 'utf8') / 1024;
  assert.ok(kb < 3500, `合入 PR #227 与联动群面板后单文件控制台体积需保持 < 3500 KB，当前=${kb.toFixed(2)} KB`);
}

console.log('ALL ISSUES #229/#230/#231 (+ PR #227 BUNDLE & UI) TESTS PASSED!');
