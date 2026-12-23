import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateScopedMcpAccess,
  resolveTurnReadOnlyPolicy,
  sniffWakePromptIntents,
} from '../src/v2-hybrid-speedup.js';

test('Issue #207 & PR #213: VOICE_INTENT_RE covers common spoken voice requests without unlocking on config/feature mentions', () => {
  const positives = [
    '发句语音听听',
    '发一句语音',
    '发一条语音',
    '发段语音',
    '来段语音',
    '录条语音',
    '整段语音',
    '整一个语音',
    '整个语音听听',
    '搞个语音吧',
    '用语音说',
    '用语音回我',
    '用语音聊',
    '用语音聊天',
    '语音聊两句',
    '语音说一下',
    '语音回复',
    '语音回我',
    '念给我听',
    '念出来',
    '读出来',
    '读给我听',
    '朗读一下',
    '听听你的声音',
    '听你说话',
    '说一句话',
    '讲一句',
    '开口说',
  ];
  for (const text of positives) {
    const intentSniff = sniffWakePromptIntents({ unreadMessages: [{ text, isSelf: false }], wakeReason: 'atMention' });
    assert.equal(intentSniff.needsVoice, true, `expected needsVoice=true for "${text}"`);
    const turnPolicy = resolveTurnReadOnlyPolicy({ isGroup: true, intentSniff });
    const access = evaluateScopedMcpAccess({
      boundKey: 'qq:group:12345',
      requestedKey: 'qq:group:12345',
      toolName: 'qq_speak',
      scopedReadOnlyMcp: 'auto',
      turnPolicy,
    });
    assert.equal(access.allowed, true, `expected qq_speak allowed for "${text}"`);
  }

  const negatives = [
    '刚才那条语音听不清',
    '那条语音消息太长了',
    '整个语音模块怎么配置',
    '整个语音功能默认关掉的',
    '语音聊天功能怎么设置',
    '微信语音聊天记录',
    '语音条合成开关怎么开',
    '读一下这个文档',
    '今天天气不错',
  ];
  for (const text of negatives) {
    const intentSniff = sniffWakePromptIntents({ unreadMessages: [{ text, isSelf: false }], wakeReason: 'atMention' });
    assert.equal(intentSniff.needsVoice, false, `expected needsVoice=false for "${text}"`);
    const turnPolicy = resolveTurnReadOnlyPolicy({ isGroup: true, intentSniff });
    const access = evaluateScopedMcpAccess({
      boundKey: 'qq:group:12345',
      requestedKey: 'qq:group:12345',
      toolName: 'qq_speak',
      scopedReadOnlyMcp: 'auto',
      turnPolicy,
    });
    assert.equal(access.allowed, false, `expected qq_speak locked for "${text}"`);
    assert.equal(access.code, 'scoped_mcp_intent_locked');
  }
});
