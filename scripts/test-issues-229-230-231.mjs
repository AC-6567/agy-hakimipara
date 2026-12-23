import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFirstTurnSystemEnvelope } from '../src/client-ls/model-catalog-and-bootstrap.js';
import { isWhaleProtocolPath } from '../src/whale/id-store-and-config.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

// 1. Issue #229-1: buildFirstTurnSystemEnvelope must NOT inject QQ fast protocol for non-QQ channels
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

// 4. Issue #231: Cross-platform linkedGroups memory sharing
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-231-'));
  const engine = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
  try {
    const now = Date.now();
    // Seed a fact in QQ group 1001
    engine.addFact({
      scope: 'qq:group:1001',
      content: '阿明周末要去露营吃火锅',
      ownerUid: '90001',
      importance: 0.9,
      nowMs: now - 60_000,
    });

    const rulesBoth = [{
      id: 'link-1',
      enabled: true,
      label: '主群',
      sourceScope: 'qq:group:1001',
      targetScope: 'wechat:group:2002',
      direction: 'both',
      maxPeerFacts: 3,
      maxPeerChars: 240,
      peerRepeatCooldownMin: 30,
      shareSlang: true,
      memberAliases: [{ qqUserId: '90001', wxUserId: 'wx_ming', note: 'QQ群阿明' }],
    }];

    const injected = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 500,
      linkedGroups: rulesBoth,
      nowMs: now,
    });
    assert.ok(injected.includes('[联动群记忆·主群]'), `联动群记忆应带 [联动群记忆·主群] 前缀，实际: ${injected}`);
    assert.ok(injected.includes('露营') || injected.includes('火锅'), '应召回源群关联事实');

    // Cooldown suppression: second call right away should skip recently injected peer fact
    const injectedAgain = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 500,
      linkedGroups: rulesBoth,
      nowMs: now + 5_000,
    });
    assert.ok(!injectedAgain.includes('[联动群记忆·主群]'), '冷却期内不应重复注入同一条联动群记忆');

    // Direction control: source_to_target should NOT flow back from target -> source
    const rulesOneWay = [{
      ...rulesBoth[0],
      id: 'link-oneway',
      direction: 'source_to_target',
      sourceScope: 'wechat:group:2002',
      targetScope: 'qq:group:1001',
    }];
    const blocked = engine.buildPromptInjection({
      scope: 'wechat:group:2002',
      query: '露营 火锅',
      maxChars: 500,
      linkedGroups: rulesOneWay,
      nowMs: now + 60 * 60_000,
    });
    assert.ok(!blocked.includes('[联动群记忆·主群]'), '单向 source_to_target 不得反向泄漏记忆');
  } finally {
    try { engine.close?.(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('ALL ISSUES #229/#230/#231 TESTS PASSED!');
