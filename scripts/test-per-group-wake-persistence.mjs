import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';

const SESSION_WAKE_PRESETS = Object.freeze({
  at_only: Object.freeze({
    label: '仅 @ 唤醒',
    mode: 'diving',
    atMention: true,
    nameMention: false,
    keywordsFromGlobal: false,
    question: false,
    poke: false,
    anyMessage: false,
    probability: 0,
    proactiveDisabled: true,
  }),
  eco: Object.freeze({
    label: '省流潜水',
    mode: 'diving',
    atMention: true,
    nameMention: true,
    keywordsFromGlobal: true,
    question: false,
    poke: true,
    anyMessage: false,
    probability: 0.03,
    proactiveDisabled: true,
  }),
  balanced: Object.freeze({
    label: '日常均衡',
    mode: 'diving',
    atMention: true,
    nameMention: true,
    keywordsFromGlobal: true,
    question: false,
    poke: true,
    anyMessage: false,
    probability: 0.05,
    proactiveDisabled: false,
  }),
  lively: Object.freeze({
    label: '活跃群聊',
    mode: 'diving',
    atMention: true,
    nameMention: true,
    keywordsFromGlobal: true,
    question: true,
    poke: true,
    anyMessage: false,
    probability: 0.3,
    proactiveDisabled: false,
  }),
});

function createHarness() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-group-wake-persist-'));
  const cfgFile = path.join(tmpRoot, 'config.json');
  const cfg = {
    allow: { groups: ['qq:group:888001', 'qq:group:888002', 'qq:group:888003'] },
    socialV2: {
      enabled: true,
      wake: {
        defaultMode: 'diving',
        recommendedProbability: 0.05,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: false,
        recommendedPoke: true,
        recommendedKeywords: ['猫猫', '基米'],
        batchWindowMs: 8000,
        directBatchWindowMs: 500,
        maxWakePerHour: 15,
        lockAgentWakeOverride: true,
        sessionWakeOverrides: {},
      },
      proactive: { enabled: false, ownerPrivateEnabled: false, probability: 0.2 },
    },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');

  const convs = new Map();
  const ensureState = (key) => {
    if (!convs.has(key)) {
      convs.set(key, {
        wakeConfig: wakeHelpers.defaultWakeConfigV2(key),
        unread: [],
        recentMessages: [],
        wakeTimes: [],
        lastActionAt: 0,
        lastWakeReason: '',
        lastAiReplyAt: 0,
      });
    }
    return convs.get(key);
  };

  const wakeHelpers = createWakeAndRoleHelpers({
    ROLES_DIR: tmpRoot,
    ROLE_STATE_FILE: path.join(tmpRoot, 'role-state.json'),
    ROLE_INJECT_FILE: path.join(tmpRoot, 'role-inject.json'),
    SESSION_WAKE_PRESETS,
    getCfg: () => cfg,
    getSocialV2: () => ({ conversations: convs }),
    seenForwardIds: new Map(),
    forwardMediaRefs: new Map(),
    getRoleInjectMaxChars: () => 2000,
    sanitizeForwardId: (x) => String(x || ''),
    canonicalV2Key: (k) => String(k || '').trim(),
    parsePlatformKey: () => null,
    resolveSessionPlatform: () => null,
    normalizeOwnerProactiveState: () => ({}),
    rememberAgentToken: () => {},
    saveSocialV2State: () => {},
    cancelReplyCheckV2: () => {},
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    setupSleepTimerV2: () => {},
    selectHybridMemories: (xs) => xs,
    sanitizeUntrustedText: (s) => String(s || ''),
    readRoleState: () => ({ role: '' }),
    resolveSessionRole: () => '',
    sanitizeRoleName: (s) => String(s || ''),
    selectRoleText: (s) => String(s || ''),
    truncateText: (s) => String(s || ''),
    atomicWriteJson: () => {},
  });

  const handle = createSocialV2CoreRoutes({
    ROOT: tmpRoot,
    cfg,
    api: { setMaxConcurrentTurns: (v) => v },
    currentMode: 'reserved2',
    WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability'],
    readConfigObject: (fp) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {}),
    atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8'),
    canonicalV2Key: (k) => String(k || '').trim(),
    defaultWakeConfigV2: (k) => wakeHelpers.defaultWakeConfigV2(k),
    resolveSessionWakeOverrideV2: (k) => wakeHelpers.resolveSessionWakeOverrideV2(k),
    resolveSessionWakeCustomV2: (k) => wakeHelpers.resolveSessionWakeCustomV2(k),
    applySessionWakeOverrideNowV2: (k) => wakeHelpers.applySessionWakeOverrideNowV2(k),
    refreshAllDefaultWakeConfigsV2: () => wakeHelpers.refreshAllDefaultWakeConfigsV2(),
    pickWakeTriggersV2: (src, fb) => wakeHelpers.pickWakeTriggersV2(src, fb),
    normalizeSpeakerIdsV2: (v) => wakeHelpers.normalizeSpeakerIdsV2(v),
    agentTokenOk: (_key, token) => token === 'agent-tok',
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    getSocialV2State: (k) => ensureState(k),
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    requestedReadThroughSeqV2: (_st, body) => body?.throughSeq ?? null,
    readThroughSeqV2: () => 0,
    computeWakeSafetyV2: (wc) => wakeHelpers.computeWakeSafetyV2(wc),
    acknowledgeMessagesV2: (_st, seq) => (seq ? 1 : 0),
    saveSocialV2State: () => {},
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    silenceJudge: { updateConfig: (c) => c },
    socialV2: { conversations: convs },
    initialPrompts: new Map(),
    initialPromptMaxChars: () => 2000,
    initialPromptsWritable: true,
    cancelReplyCheckV2: () => {},
    setupSleepTimerV2: () => {},
    cancelProactiveCheckV2: () => {},
    scheduleProactiveCheckV2: () => {},
    log: () => {},
  });

  const invoke = async (endpoint, method, body = {}, headers = {}) => {
    let status = 200;
    let resp = null;
    await handle(
      { method, headers },
      {},
      new URL(`http://127.0.0.1:3120${endpoint}`),
      {
        readBody: async () => body,
        sendJson: (o, code = 200) => {
          status = code;
          resp = o;
        },
      },
    );
    return { status, resp };
  };

  const readDiskCfg = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

  return {
    tmpRoot,
    cfgFile,
    cfg,
    convs,
    ensureState,
    wakeHelpers,
    invoke,
    readDiskCfg,
    cleanup: () => {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    },
  };
}

test('admin wake-config persists maxWakePerHour & probability in config.json and survives all runtime resets', async () => {
  const h = createHarness();
  try {
    const key = 'qq:group:888001';
    const st = h.ensureState(key);

    // 1. 管理员设置单群小时上限 100 与独立概率 0.08
    const setRes = await h.invoke('/api/socialV2/wake-config', 'POST', {
      key,
      config: {
        mode: 'diving',
        maxWakePerHour: 100,
        triggers: { anyMessage: false, probability: 0.08, atMention: true, nameMention: true, poke: true, question: false },
      },
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.resp?.ok, true);
    assert.equal(st.wakeConfig.maxWakePerHour, 100);
    assert.equal(st.wakeConfig.triggers.probability, 0.08);
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[key], {
      maxWakePerHour: 100,
      probability: 0.08,
    });

    // 2. AI 通过 x-agent-token 调用 wake-config：无权清空或改写 config.json 里的单群上限
    delete st.wakeConfig.maxWakePerHour;
    const agentRes = await h.invoke(
      '/api/socialV2/wake-config',
      'POST',
      {
        key,
        config: {
          mode: 'diving',
          maxWakePerHour: 0,
          triggers: { atMention: true, probability: 0.02 },
        },
      },
      { 'x-agent-token': 'agent-tok' },
    );
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.resp?.wakeConfig?.maxWakePerHour, 100);
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[key], {
      maxWakePerHour: 100,
      probability: 0.08,
    });

    // 3. 模拟各类运行时兜底重置（未显式收尾 / 连续无行动 / 防长思考熔断 / ensureWakeableV2）
    st.wakeConfig = h.wakeHelpers.defaultWakeConfigV2(key);
    assert.equal(st.wakeConfig.maxWakePerHour, 100);
    assert.equal(st.wakeConfig.triggers.probability, 0.08);
    assert.equal(st.wakeConfig.confirmedBy, 'set_wake_config_admin');

    // 4. 待机未入内存会话在 GET /api/socialV2/states 中同样返回持久化后的单群上限与概率
    h.convs.delete(key);
    const statesRes = await h.invoke('/api/socialV2/states', 'GET');
    assert.equal(statesRes.status, 200);
    const item = (statesRes.resp?.conversations || []).find((c) => c.key === key);
    assert.ok(item);
    assert.equal(item.idle, true);
    assert.equal(item.wakeConfig?.maxWakePerHour, 100);
    assert.equal(item.wakeConfig?.triggers?.probability, 0.08);

    // 5. 管理员显式传 maxWakePerHour: 0 时从 config.json 移除上限（保留 probability）
    const clearHrRes = await h.invoke('/api/socialV2/wake-config', 'POST', {
      key,
      config: { mode: 'diving', maxWakePerHour: 0 },
    });
    assert.equal(clearHrRes.status, 200);
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[key], {
      probability: 0.08,
    });
  } finally {
    h.cleanup();
  }
});

test('auto-close confirmedBy overwrite and restart loadConfig still preserve per-group tuning while syncing global triggers', async () => {
  const h = createHarness();
  try {
    const key = 'qq:group:888001';
    const st = h.ensureState(key);

    await h.invoke('/api/socialV2/wake-config', 'POST', {
      key,
      config: {
        mode: 'diving',
        maxWakePerHour: 100,
        triggers: { anyMessage: false, probability: 0.08, atMention: true, nameMention: true, poke: true, question: false },
      },
    });

    // 模拟自动收尾覆盖 confirmedBy
    st.wakeConfig.confirmedBy = 'mark_read';
    h.cfg.socialV2.wake.recommendedKeywords = ['新词A', '新词B'];
    h.cfg.socialV2.wake.batchWindowMs = 6000;
    h.cfg.socialV2.wake.recommendedProbability = 0.03;
    h.wakeHelpers.refreshDefaultWakeConfigV2(st, key);

    assert.equal(st.wakeConfig.maxWakePerHour, 100);
    assert.equal(st.wakeConfig.triggers.probability, 0.08);
    assert.deepEqual(st.wakeConfig.triggers.keywords, ['新词A', '新词B']);
    assert.equal(st.wakeConfig.batchWindowMs, 6000);
    assert.equal(st.wakeConfig.confirmedBy, 'set_wake_config_admin');

    // 模拟另一个自动收尾标记 send_message_through_seq + loadConfig() 重启
    st.wakeConfig.confirmedBy = 'send_message_through_seq';
    const guard = createConfigAndTokenGuard({
      ROOT: h.tmpRoot,
      CONFIG_PATH: h.cfgFile,
      DEFAULT_INITIAL_PROMPT_MAX_CHARS: 2000,
      WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability'],
      getCfg: () => ({}),
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ conversations: new Map() }),
      getBiliClient: () => null,
      getGenericAdapter: () => null,
      safeResolveAgyBinary: () => '',
      applyRoleInjectLimit: (n) => Number(n) || 4000,
      setRoleInjectMaxChars: () => {},
      log: () => {},
    });
    const reloaded = guard.loadConfig();
    assert.deepEqual(reloaded.socialV2?.wake?.sessionWakeOverrides?.[key], {
      maxWakePerHour: 100,
      probability: 0.08,
    });
    h.cfg.socialV2.wake = reloaded.socialV2.wake;
    h.wakeHelpers.refreshDefaultWakeConfigV2(st, key);
    assert.equal(st.wakeConfig.maxWakePerHour, 100);
    assert.equal(st.wakeConfig.triggers.probability, 0.08);

    // 默认 config.json 无 sessionWakeOverrides 字段时 loadConfig 仍初始化为空对象
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bare-wake-'));
    try {
      const bareCfgPath = path.join(bareRoot, 'config.json');
      fs.writeFileSync(bareCfgPath, '{}', 'utf8');
      const bareGuard = createConfigAndTokenGuard({
        ROOT: bareRoot,
        CONFIG_PATH: bareCfgPath,
        DEFAULT_INITIAL_PROMPT_MAX_CHARS: 2000,
        WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability'],
        getCfg: () => ({}),
        getCurrentMode: () => 'reserved2',
        getSocialV2: () => ({ conversations: new Map() }),
        getBiliClient: () => null,
        getGenericAdapter: () => null,
        safeResolveAgyBinary: () => '',
        applyRoleInjectLimit: (n) => Number(n) || 4000,
        setRoleInjectMaxChars: () => {},
        log: () => {},
      });
      const bareCfg = bareGuard.loadConfig();
      assert.deepEqual(bareCfg.socialV2?.wake?.sessionWakeOverrides, {});
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  } finally {
    h.cleanup();
  }
});

test('preset switching, at_only guardrail, and forceSyncSessions=all interactions', async () => {
  const h = createHarness();
  try {
    const k1 = 'qq:group:888001';
    const k2 = 'qq:group:888002';
    const st1 = h.ensureState(k1);
    const st2 = h.ensureState(k2);

    // k1: 先设 balanced，再微调 maxWakePerHour=100 与 probability=0.12
    await h.invoke('/api/socialV2/session-wake', 'POST', { key: k1, preset: 'balanced' });
    await h.invoke('/api/socialV2/wake-config', 'POST', {
      key: k1,
      config: { mode: 'diving', maxWakePerHour: 100, triggers: { probability: 0.12 } },
    });
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k1], {
      preset: 'balanced',
      maxWakePerHour: 100,
      probability: 0.12,
    });

    // k1: 切回 inherit -> 保留 maxWakePerHour，清除 preset 与 probability
    await h.invoke('/api/socialV2/session-wake', 'POST', { key: k1, preset: 'inherit' });
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k1], {
      maxWakePerHour: 100,
    });
    assert.equal(st1.wakeConfig.maxWakePerHour, 100);
    assert.equal(st1.wakeConfig.triggers.probability, 0.05);

    // k2: 仅设置 at_only（无自定义上限）-> 即使历史脏数据带 probability，defaultWakeConfigV2 也强制 probability=0
    await h.invoke('/api/socialV2/session-wake', 'POST', { key: k2, preset: 'at_only' });
    h.cfg.socialV2.wake.sessionWakeOverrides[k2] = { preset: 'at_only', maxWakePerHour: 60, probability: 0.25 };
    const atOnlyCfg = h.wakeHelpers.defaultWakeConfigV2(k2);
    assert.equal(atOnlyCfg.triggers.probability, 0);
    assert.equal(atOnlyCfg.maxWakePerHour, 60);

    // 切回纯 at_only 预设后再切 inherit -> 条目完全删除
    h.cfg.socialV2.wake.sessionWakeOverrides[k2] = { preset: 'at_only' };
    const diskForK2 = h.readDiskCfg();
    diskForK2.socialV2.wake.sessionWakeOverrides[k2] = { preset: 'at_only' };
    fs.writeFileSync(h.cfgFile, JSON.stringify(diskForK2, null, 2), 'utf8');
    await h.invoke('/api/socialV2/session-wake', 'POST', { key: k2, preset: 'inherit' });
    assert.equal(k2 in (h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides || {}), false);

    // 重新配置 k1 maxWakePerHour=100, probability=0.11；k2 preset=at_only, maxWakePerHour=60
    await h.invoke('/api/socialV2/wake-config', 'POST', {
      key: k1,
      config: { mode: 'diving', maxWakePerHour: 100, triggers: { probability: 0.11 } },
    });
    await h.invoke('/api/socialV2/session-wake', 'POST', { key: k2, preset: 'at_only' });
    await h.invoke('/api/socialV2/wake-config', 'POST', {
      key: k2,
      config: { mode: 'diving', maxWakePerHour: 60 },
    });

    // 保存并应用自定义预设 + forceSyncSessions: true -> 不得清除任何单群微调或 preset
    const cpSave = await h.invoke('/api/socialV2/custom-preset', 'POST', {
      action: 'save',
      name: '保留测试',
      createNew: true,
    });
    assert.equal(cpSave.status, 200);
    await h.invoke('/api/socialV2/config', 'POST', {
      forceSyncSessions: true,
      wake: { recommendedProbability: 0.04, maxWakePerHour: 20 },
    });
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k1], {
      maxWakePerHour: 100,
      probability: 0.11,
    });
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k2], {
      preset: 'at_only',
      maxWakePerHour: 60,
    });
    await h.invoke('/api/socialV2/custom-preset', 'POST', {
      action: 'apply',
      id: cpSave.resp.preset.id,
      forceSyncSessions: true,
    });
    assert.equal(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k1]?.maxWakePerHour, 100);
    assert.equal(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k2]?.preset, 'at_only');

    // forceSyncSessions: 'all' -> 清除 maxWakePerHour 与 probability，但保留 preset: 'at_only'
    const resetAllRes = await h.invoke('/api/socialV2/config', 'POST', {
      forceSyncSessions: 'all',
      wake: { recommendedProbability: 0.03, maxWakePerHour: 15 },
    });
    assert.equal(resetAllRes.status, 200);
    assert.equal(k1 in (h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides || {}), false);
    assert.deepEqual(h.readDiskCfg().socialV2?.wake?.sessionWakeOverrides?.[k2], { preset: 'at_only' });
    assert.equal(st1.wakeConfig.maxWakePerHour, undefined);
    assert.equal(st1.wakeConfig.triggers.probability, 0.03);
    assert.equal(st2.wakeConfig.maxWakePerHour, undefined);
    assert.equal(st2.wakeConfig.presetLocked, 'at_only');
  } finally {
    h.cleanup();
  }
});

test('runtime reset paths preserve legacy in-memory maxWakePerHour as defense-in-depth', () => {
  const repoRoot = process.cwd();
  const muxNotices = fs.readFileSync(path.join(repoRoot, 'src/bridge/mux-pending-and-notices.js'), 'utf8');
  const muxRuntime = fs.readFileSync(path.join(repoRoot, 'src/bridge/mux-and-notice-runtime.js'), 'utf8');
  const bridgeJs = fs.readFileSync(path.join(repoRoot, 'src/bridge/lifecycle-and-whale-wiring.js'), 'utf8') + '\n' + fs.readFileSync(path.join(repoRoot, 'src/bridge.js'), 'utf8');

  assert.match(muxNotices, /prevMaxWakePerHour[\s\S]{0,180}st\.wakeConfig = defaultWakeConfigV2\(key\);\s*if \(!st\.wakeConfig\.maxWakePerHour && prevMaxWakePerHour > 0\) st\.wakeConfig\.maxWakePerHour = prevMaxWakePerHour;/);
  assert.match(muxRuntime, /prevMaxWakePerHour[\s\S]{0,180}st\.wakeConfig = defaultWakeConfigV2\(key\);\s*if \(!st\.wakeConfig\.maxWakePerHour && prevMaxWakePerHour > 0\) st\.wakeConfig\.maxWakePerHour = prevMaxWakePerHour;/);
  assert.match(bridgeJs, /ensureWakeableV2[\s\S]*?prevMaxWakePerHour[\s\S]{0,180}st\.wakeConfig = defaultWakeConfigV2\(key\);\s*if \(!st\.wakeConfig\.maxWakePerHour && prevMaxWakePerHour > 0\) st\.wakeConfig\.maxWakePerHour = prevMaxWakePerHour;/);
  assert.match(bridgeJs, /resetThinkingGuardWakeConfig[\s\S]*?prevMaxWakePerHour[\s\S]{0,200}guardSt\.wakeConfig = defaultWakeConfigV2\(key\);\s*if \(!guardSt\.wakeConfig\.maxWakePerHour && prevMaxWakePerHour > 0\) guardSt\.wakeConfig\.maxWakePerHour = prevMaxWakePerHour;/);
});
