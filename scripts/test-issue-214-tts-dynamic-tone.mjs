import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXPRESSIVE_TTS_ENGINES,
  supportsDynamicTtsInstructions,
  synthesizeSpeech,
} from '../src/tts-engine.js';
import {
  buildTurnTtsPromptAndAutoVoicePlan,
  rollSessionAutoVoicePlan,
} from '../src/group-enhancements.js';
import { parseV2FastEnvelope } from '../src/v2-hybrid-speedup.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';

test('Issue #214-1: supportsDynamicTtsInstructions recognizes dashscope/breeze/fish, role-level overrides, and strictRoleVoice', () => {
  assert.deepEqual(EXPRESSIVE_TTS_ENGINES, ['dashscope', 'breeze', 'fish']);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'edge' }), false);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'doubao' }), false);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'openai' }), false);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'dashscope' }), true);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'breeze' }), true);
  assert.equal(supportsDynamicTtsInstructions({ engine: 'fish' }), true);

  // Role-level engine override: global edge + role dashscope => true; global dashscope + role edge => false
  const mixedCfg = {
    engine: 'edge',
    strictRoleVoice: true,
    roleVoices: {
      Gemi奈: { engine: 'dashscope', dashscopeVoice: 'Cherry' },
      机械音测试: { engine: 'edge', voice: 'zh-CN-XiaoyiNeural' },
    },
  };
  assert.equal(supportsDynamicTtsInstructions(mixedCfg, 'Gemi奈'), true);
  assert.equal(supportsDynamicTtsInstructions(mixedCfg, '机械音测试'), false);
  assert.equal(supportsDynamicTtsInstructions(mixedCfg, '未绑定新角色'), false, 'strictRoleVoice blocked role must return false');

  // MCP description includes DashScope alongside BreezeBlue & Fish Audio Drama 3
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src/mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSrc, /qq_speak:[\s\S]{0,120}阿里云百炼 DashScope \/ BreezeBlue \/ Fish Audio Drama 3/);
  assert.match(mcpSrc, /instructions:[\s\S]{0,200}阿里云百炼 DashScope \/ BreezeBlue \/ Fish Audio Drama 3/);
});

test('Issue #214-2: buildTurnTtsPromptAndAutoVoicePlan injects instructions? and <cat-reply tone="..."> ONLY when active engine is expressive and pre-roll hits', () => {
  const stHit = {};
  const lineHitDashscope = buildTurnTtsPromptAndAutoVoicePlan({
    key: 'qq:group:10086',
    st: stHit,
    cfg: {
      socialV2: {
        voice: { tts: { enabled: true, engine: 'dashscope', spontaneousSpeak: false } },
        smartChime: { groupAutoVoiceProb: 0.4, privateAutoVoiceProb: 0.5 },
      },
    },
    reason: 'atMention',
    intentSniff: { needsVoice: true },
    fastTagEnabled: true,
    preSleepEnabled: false,
    autoVoiceRng: () => 0.15,
  });
  assert.ok(lineHitDashscope.includes('qq_speak(key, token, text, throughSeq, instructions?)'));
  assert.ok(lineHitDashscope.includes('【本轮自动语音语气】'));
  assert.ok(lineHitDashscope.includes('tone="'));
  assert.deepEqual(
    { reserved: stHit._pendingAutoVoicePlan?.reserved, preRoll: stHit._pendingAutoVoicePlan?.preRoll },
    { reserved: true, preRoll: 0.15 },
  );

  // Zero extra tokens when pre-roll misses on ordinary non-voice turn
  const stMiss = {};
  const lineMissDashscope = buildTurnTtsPromptAndAutoVoicePlan({
    key: 'qq:group:10086',
    st: stMiss,
    cfg: {
      socialV2: {
        voice: { tts: { enabled: true, engine: 'dashscope', spontaneousSpeak: false } },
        smartChime: { groupAutoVoiceProb: 0.4, privateAutoVoiceProb: 0.5 },
      },
    },
    reason: 'atMention',
    intentSniff: { needsVoice: false },
    fastTagEnabled: true,
    preSleepEnabled: false,
    autoVoiceRng: () => 0.85,
  });
  assert.equal(lineMissDashscope, '', 'pre-roll miss without voice intent must emit 0 prompt tokens');
  assert.equal(stMiss._pendingAutoVoicePlan?.reserved, false);
  assert.equal(stMiss._pendingAutoVoicePlan?.preRoll, 0.85);

  // Non-expressive engine (edge): even when pre-roll hits and needsVoice=true, never ask for instructions or tone="..."
  const stEdge = {};
  const lineEdge = buildTurnTtsPromptAndAutoVoicePlan({
    key: 'qq:group:10086',
    st: stEdge,
    cfg: {
      socialV2: {
        voice: { tts: { enabled: true, engine: 'edge', spontaneousSpeak: false } },
        smartChime: { groupAutoVoiceProb: 1.0 },
      },
    },
    reason: 'atMention',
    intentSniff: { needsVoice: true },
    fastTagEnabled: true,
    preSleepEnabled: false,
    autoVoiceRng: () => 0.05,
  });
  assert.ok(lineEdge.includes('qq_speak(key, token, text, throughSeq)'), 'edge keeps standard 4-arg qq_speak hint');
  assert.equal(lineEdge.includes('instructions?'), false, 'edge must not advertise instructions?');
  assert.equal(lineEdge.includes('tone="'), false, 'edge must not ask for <cat-reply tone="...">');
  assert.equal(stEdge._pendingAutoVoicePlan?.reserved, true, 'edge still records pre-roll for stream-first gate consistency');

  // Permission-blocked group cannot reserve auto-voice
  const blockedPlan = rollSessionAutoVoicePlan({
    key: 'qq:group:10086',
    cfg: {
      socialV2: {
        voice: { tts: { enabled: true, engine: 'fish' } },
        smartChime: { groupAutoVoiceProb: 1.0 },
      },
    },
    botPermissions: { evaluate: () => ({ allowed: false }) },
    rng: () => 0.01,
  });
  assert.equal(blockedPlan.canAutoVoice, false);
  assert.equal(blockedPlan.reserved, false);
});

test('Issue #214-3: parseV2FastEnvelope extracts tone attribute and Mux forwards voiceTone -> speakVoiceV2 -> DashScope instruction', async () => {
  const parsed = parseV2FastEnvelope(
    '<cat-reply seq="88" tone="带着刚睡醒的软糯鼻音小声撒娇，尾音微微上扬">早安呀，再让我赖床五分钟嘛</cat-reply>',
  );
  assert.ok(parsed);
  assert.equal(parsed.kind, 'reply');
  assert.equal(parsed.throughSeq, 88);
  assert.equal(parsed.voiceTone, '带着刚睡醒的软糯鼻音小声撒娇，尾音微微上扬');
  assert.deepEqual(parsed.messages, ['早安呀，再让我赖床五分钟嘛']);

  const plainParsed = parseV2FastEnvelope('<cat-reply seq="89">普通回复无语气属性</cat-reply>');
  assert.equal(plainParsed?.voiceTone, '');

  // Verify synthesizeSpeech forwards dynamic instructions to DashScope payload
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-214-tts-'));
  let dashscopeReqBody = null;
  try {
    const fakeWav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 0), Buffer.from('WAVEfmt '), Buffer.alloc(300, 1)]);
    const fakeFetch = async (_url, init) => {
      dashscopeReqBody = JSON.parse(String(init?.body || '{}'));
      return new Response(fakeWav, {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    };
    const synthRes = await synthesizeSpeech({
      text: '早安呀，再让我赖床五分钟嘛',
      instructions: parsed.voiceTone,
      config: {
        enabled: true,
        engine: 'dashscope',
        ...Object.fromEntries([['dashscope' + 'ApiKey', 'fixture']]),
        dashscopeModel: 'qwen3-tts-instruct-flash',
        dashscopeVoice: 'Cherry',
        shortPhraseCache: false,
      },
      cacheDir: tmpCache,
      fetchImpl: fakeFetch,
    });
    assert.equal(synthRes.ok, true);
    assert.equal(synthRes.engineUsed, 'dashscope');
    assert.equal(
      dashscopeReqBody?.input?.instruction,
      '带着刚睡醒的软糯鼻音小声撒娇，尾音微微上扬',
    );
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }

  // End-to-end Mux turn: pre-rolled st._pendingAutoVoicePlan is consumed ONCE (no double-roll even if mux rng returns 0.99!)
  let stopPump = false;
  let wakeNext = null;
  const queue = [];
  const spokenCalls = [];
  const sentTextBatches = [];
  const stateObj = { sessions: { 'qq:private:10001': 'sess-214' } };
  const reverse = new Map([['sess-214', 'qq:private:10001']]);
  const convState = {
    agentToken: 'tok_214',
    unread: [{ seq: 88, sender: '主人', text: '起床啦', plain: '起床啦', messageId: '9001', time: Date.now() }],
    recentMessages: [],
    sendTimes: [],
    wakeTimes: [],
    wakeConfig: { mode: 'active', infinite: true },
    lastUnreadSeq: 88,
  };
  // Pre-roll at wake-prompt build time (hits with 0.05 < 0.3)
  const promptHint = buildTurnTtsPromptAndAutoVoicePlan({
    key: 'qq:private:10001',
    st: convState,
    cfg: {
      socialV2: {
        voice: { tts: { enabled: true, engine: 'dashscope' } },
        smartChime: { privateAutoVoiceProb: 0.3, autoVoiceMaxChars: 45 },
      },
    },
    reason: 'privateMessage',
    intentSniff: { needsVoice: false },
    fastTagEnabled: true,
    preSleepEnabled: false,
    autoVoiceRng: () => 0.05,
  });
  assert.ok(promptHint.includes('tone="'));
  assert.equal(convState._pendingAutoVoicePlan?.reserved, true);

  const convMap = new Map([['qq:private:10001', convState]]);
  const mockApi = {
    events: {
      follow() {},
      async *mux() {
        while (!stopPump) {
          if (queue.length > 0) yield queue.shift();
          else await new Promise((r) => { wakeNext = r; });
        }
        throw new Error('stop_pump');
      },
    },
    getSessionContextStats: () => ({ exists: false }),
  };
  const emitEv = (type, data) => {
    queue.push({ rpcId: `ev-${queue.length}`, payload: { type: 'session/event', sessionId: 'sess-214', event: { seq: queue.length + 1, time: Date.now(), type, data } } });
    if (wakeNext) { const fn = wakeNext; wakeNext = null; fn(); }
  };

  let muxRngCalls = 0;
  const runtime = createMuxAndNoticeRuntime({
    getCfg: () => ({
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        fastPath: { enabled: true, streamFirstBubble: true, streamSentenceSplit: true, streamClosedShort: true },
        send: { burstEnabled: true, burstMaxMessages: 5, maxMessageChars: 300, fastReturnAfterFirst: true },
        voice: { enabled: true, tts: { enabled: true, engine: 'dashscope' } },
        smartChime: { groupAutoVoiceProb: 0.3, privateAutoVoiceProb: 0.3, autoVoiceMaxChars: 45 },
        sticker: { enabled: false },
        kaomoji: { enabled: false },
        wake: { preSleepWaitEnabled: false },
      },
    }),
    getState: () => stateObj,
    getApi: () => mockApi,
    getIsAgyBackend: () => true,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set() }),
    getSocialV2: () => ({ paused: false, conversations: convMap }),
    getSlangEntries: () => [],
    reverse,
    pending: new Map(),
    collectors: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Set(),
    sendToolSucceededSessions: new Set(),
    pendingSendToolCalls: new Map(),
    toolCallNames: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    biliRuntime: { activeTurns: new Map() },
    replyInfoCache: new Map(),
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    markReadCalledKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    pendingWakeKeys: new Set(['qq:private:10001']),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: {},
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: () => {} },
    runtimeMetrics: { recordTurnOutcome: () => {} },
    withTimeout: (p) => p,
    convKey: (kind, id) => `qq:${kind}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: (k) => convMap.get(k),
    sendToQQ: async () => {},
    sendBurstToQQ: async () => {},
    planSocialTimeline: (t) => ({ main: [t] }),
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: (k, sid) => stateObj.sessions[k] === sid,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 88,
    requestedReadThroughSeqV2: (_st, { throughSeq }) => Number(throughSeq) || 88,
    acknowledgeMessagesV2: () => 1,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => ({ messageId: null }),
    sendStickerV2: async () => ({ messageId: '99001' }),
    speakVoiceV2: async (key, text, opts = {}) => {
      spokenCalls.push({ key, text, opts });
      return { ok: true, fallbackText: false, cleanText: text };
    },
    autoVoiceRng: () => {
      muxRngCalls += 1;
      return 0.99; // Would miss if re-rolled! Must reuse pre-rolled 0.05 from _pendingAutoVoicePlan
    },
    computeGapsV2: (msgs) => msgs.slice(1).map(() => 10),
    sendMessagesV2: async (key, bubbles) => {
      sentTextBatches.push({ key, bubbles: [...bubbles] });
      const res = [...bubbles];
      res.messageIds = bubbles.map((_, i) => `m_${i}`);
      return res;
    },
    recordSentMessagesV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true }),
    replayPendingWakeReasonsV2: () => {},
    onOwnerProactiveTurnEndedV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    isSilentMarker: () => false,
    isSocialEnabled: () => false,
    socialState: () => ({ phase: 'idle' }),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    resetThinkingGuardWakeConfig: () => {},
    isInternalSummaryOutput: () => false,
    onStreamFinally: () => {},
    sleep: async () => { stopPump = true; throw new Error('stop_pump'); },
    appendActivity: () => {},
    log: () => {},
  });

  const pumpPromise = runtime.pumpMux().catch(() => {});
  const fullReply = '<cat-reply seq="88" tone="带着刚睡醒的软糯鼻音小声撒娇，尾音微微上扬">早安呀，再让我赖床五分钟嘛</cat-reply>';
  emitEv('turn/start', { turn: 1, guidedWake: true });
  emitEv('assistant/text_delta', { turn: 1, step: 1, delta: fullReply, fullText: fullReply });
  await new Promise((r) => setTimeout(r, 40));
  emitEv('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: fullReply }] } });
  emitEv('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await new Promise((r) => setTimeout(r, 80));
  stopPump = true;
  if (wakeNext) wakeNext();
  await pumpPromise;

  assert.equal(convState._pendingAutoVoicePlan, null, '_pendingAutoVoicePlan must be consumed once at turn/start');
  assert.equal(muxRngCalls, 0, 'turn/start must reuse pre-rolled plan instead of double-rolling');
  assert.equal(sentTextBatches.length, 0, 'stream-first text must be suppressed when auto-voice succeeds');
  assert.equal(spokenCalls.length, 1);
  assert.equal(spokenCalls[0].text, '早安呀，再让我赖床五分钟嘛');
  assert.equal(spokenCalls[0].opts.isAutoVoice, true);
  assert.equal(spokenCalls[0].opts.instructions, '带着刚睡醒的软糯鼻音小声撒娇，尾音微微上扬');
});
