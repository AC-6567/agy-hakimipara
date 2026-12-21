import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IDIOM_COUNT,
  buildIdiomLlmDirective,
  clearCustomIdiomDict,
  clearIdiomOnlineCache,
  createIdiomHistoryStore,
  detectIdiomTrigger,
  formatLocalIdiomReply,
  getIdiomDictMeta,
  initCustomIdiomDict,
  lookupIdiomLocal,
  lookupIdiomOnline,
  normalizeIdiomAnalyzerConfig,
  parseCustomIdiomDataset,
  parseIdiomAdminCommand,
  saveCustomIdiomDict,
  stripLeadingAtMentions,
} from '../src/idiom-analyzer.js';
import { createIdiomAnalyzerRoutes } from '../src/routes/idiom-analyzer.js';
import { isIdiomMapLoaded } from '../src/idiom-data.mjs';
import { stripHiddenProactiveTags } from '../src/owner-proactive.js';

test('idiom dictionary lazy-loads 30,895 entries from brotli and strips leading @ mentions safely', () => {
  assert.equal(IDIOM_COUNT, 30895);
  assert.equal(isIdiomMapLoaded(), false, 'dictionary must stay unloaded before first lookup');
  assert.ok(lookupIdiomLocal('画蛇添足')?.pinyin);
  assert.equal(isIdiomMapLoaded(), true, 'dictionary should load on first lookup');
  assert.equal(stripLeadingAtMentions('@哈基米 /成语加白 @张三'), '/成语加白 @张三');
  assert.equal(stripLeadingAtMentions('@哈基米/成语 自作多情'), '/成语 自作多情');
  assert.equal(stripLeadingAtMentions('@A @B 画蛇添足是什么意思'), '画蛇添足是什么意思');
});

test('idiom trigger matrix, leading @, no-space slash, false-positive guard & group scoping', () => {
  const cfg = normalizeIdiomAnalyzerConfig({
    llmWhitelist: ['111222333'],
    allowGroups: ['100001'],
  });

  // 斜杠命令（带空格 / 无空格 / 前导 @ 无空格）
  const s1 = detectIdiomTrigger({ plainContent: '/成语 自作多情', config: cfg, isOwner: true, userId: '999' });
  assert.deepEqual(
    { triggered: s1.triggered, mode: s1.mode, word: s1.word, useLlm: s1.useLlm },
    { triggered: true, mode: 'slash', word: '自作多情', useLlm: true },
  );

  const s2 = detectIdiomTrigger({ plainContent: '/成语画蛇添足', config: cfg, isOwner: false, userId: '888' });
  assert.equal(s2.triggered, true);
  assert.equal(s2.mode, 'slash');
  assert.equal(s2.word, '画蛇添足');
  assert.equal(s2.useLlm, false);

  const s3 = detectIdiomTrigger({ plainContent: '@哈基米/成语 自作多情', config: cfg, isOwner: false, userId: '111222333' });
  assert.equal(s3.triggered, true);
  assert.equal(s3.word, '自作多情');
  assert.equal(s3.useLlm, true);

  // 触发词误触发过滤：日常短语不应被当作未收录成语
  assert.equal(detectIdiomTrigger({ plainContent: '查成语 今天天气真好', config: cfg, isOwner: false }).triggered, false);
  assert.equal(detectIdiomTrigger({ plainContent: '查成语 帮我看看这个', config: cfg, isOwner: false }).triggered, false);
  // 合法词典词条与严格四字候选仍正常触发
  assert.equal(detectIdiomTrigger({ plainContent: '查成语 画蛇添足', config: cfg, isOwner: false }).word, '画蛇添足');
  assert.equal(detectIdiomTrigger({ plainContent: '查成语 自作多情', config: cfg, isOwner: false }).word, '自作多情');

  // 引用消息 + 触发词
  const q1 = detectIdiomTrigger({
    plainContent: '这个成语是什么意思',
    quotedText: '别再画蛇添足了',
    config: cfg,
    isOwner: false,
    userId: '111222333',
  });
  assert.equal(q1.triggered, true);
  assert.equal(q1.word, '画蛇添足');

  // 自然问句与 at_only 门控
  assert.equal(detectIdiomTrigger({ plainContent: '画蛇添足是什么意思', config: cfg, atOnly: true, explicitAtBot: false }).triggered, false);
  assert.equal(detectIdiomTrigger({ plainContent: '画蛇添足是什么意思', config: cfg, atOnly: true, explicitAtBot: true }).word, '画蛇添足');

  // allowGroups 同时限制 QQ 群与微信群
  assert.equal(detectIdiomTrigger({ plainContent: '/成语 画蛇添足', config: cfg, sessionKey: 'qq:group:100001' }).triggered, true);
  assert.equal(detectIdiomTrigger({ plainContent: '/成语 画蛇添足', config: cfg, sessionKey: 'qq:group:123456' }).reason, 'group_not_allowed');
  assert.equal(detectIdiomTrigger({ plainContent: '/成语 画蛇添足', config: cfg, sessionKey: 'wechat:group:999999' }).reason, 'group_not_allowed');
  assert.equal(detectIdiomTrigger({ plainContent: '/成语 画蛇添足', config: cfg, sessionKey: 'wechat:group:100001' }).triggered, true);

  // 管理命令支持前导 @机器人 + @目标群友 + 纯数字（排除 selfId 与 all）
  const admin = parseIdiomAdminCommand({
    plainContent: '@哈基米 /成语加白 @小明 @全体成员 555666777',
    rawMessage: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' /成语加白 ' } },
      { type: 'at', data: { qq: '222333444' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: ' 555666777' } },
    ],
    selfId: '10000',
  });
  assert.equal(admin?.action, 'add');
  assert.deepEqual(admin?.qqIds, ['222333444', '555666777']);
});

test('lookupIdiomOnline caches results with TTL and avoids duplicate fetches', async () => {
  clearIdiomOnlineCache();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      text: async () => `
        <div class="dict-section__char">词</div>
        <span class="meta-pinyin">zì zuò duō qíng</span>
        <section id="xxjs"><div class="xxjs-item__def">单方面付出感情。</div><div class="xxjs-also__text">别自作多情了。</div></section>
      `,
    };
  };
  const first = await lookupIdiomOnline('自作多情', { fetchImpl: mockFetch, useCache: true });
  const second = await lookupIdiomOnline('自作多情', { fetchImpl: mockFetch, useCache: true });
  assert.equal(calls, 1);
  assert.equal(first?.pinyin, 'zì zuò duō qíng');
  assert.equal(second?.example, '别自作多情了。');
  clearIdiomOnlineCache();
});

test('custom idiom dictionary upload, merge/replace, persistence, reset & admin routes', async () => {
  assert.equal(parseCustomIdiomDataset([{ word: '测试词', pinyin: 'cè', explanation: '释义' }]).ok, true);
  assert.equal(parseCustomIdiomDataset({ '测试词': ['cè', '释义', '', '例句'] }).ok, true);
  assert.equal(parseCustomIdiomDataset({ items: [{ idiom: '测试词', meaning: '释义' }] }).ok, true);
  assert.equal(parseCustomIdiomDataset('invalid').ok, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-idiom-test-'));
  try {
    const dictFile = path.join(tmpDir, 'idiom-custom-dict.json');
    const cfgFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ socialV2: {} }), 'utf8');
    initCustomIdiomDict(dictFile);
    assert.equal(getIdiomDictMeta().customEnabled, false);

    const saved = saveCustomIdiomDict({
      filePath: dictFile,
      fileName: 'custom.json',
      mode: 'merge',
      rawData: [{ word: '测试成语', pinyin: 'cè shì', explanation: '合并释义', example: '例句' }],
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.meta.totalCount, IDIOM_COUNT + 1);
    assert.equal(lookupIdiomLocal('测试成语')?.source, 'custom');

    initCustomIdiomDict(dictFile);
    assert.equal(getIdiomDictMeta().customFileName, 'custom.json');

    const replaced = saveCustomIdiomDict({
      filePath: dictFile,
      fileName: 'replace.json',
      mode: 'replace',
      rawData: { '独一无二': ['dú yī', '唯一', '', '独一无二'] },
    });
    assert.equal(replaced.meta.totalCount, 1);
    assert.equal(lookupIdiomLocal('画蛇添足'), null);

    const historyStore = createIdiomHistoryStore(path.join(tmpDir, 'idiom-analyzer.json'));
    const ctx = {
      ROOT: tmpDir,
      STATE_DIR: tmpDir,
      cfg: { socialV2: {} },
      idiomHistoryStore: historyStore,
      readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj), 'utf8'),
      log: () => {},
    };
    const handler = createIdiomAnalyzerRoutes(ctx);
    const call = async (method, pathname, body) => {
      let out = null;
      const handled = await handler(
        { method, headers: {} },
        {},
        new URL(`http://127.0.0.1${pathname}`),
        { readBody: async () => body || {}, sendJson: (obj, status = 200) => { out = { status, obj }; } },
      );
      return { handled, out };
    };

    const up = await call('POST', '/api/idiom-analyzer/dict/upload', {
      fileName: 'api.json',
      mode: 'merge',
      data: [{ word: '测试上传', pinyin: 'cè shì', explanation: '路由导入成功', example: '例句' }],
    });
    assert.equal(up.handled, true);
    assert.equal(up.out.obj.ok, true);
    const tst = await call('POST', '/api/idiom-analyzer/test', { text: '/成语 测试上传', isOwner: false });
    assert.equal(tst.out.obj.source, 'custom');
    assert.ok(tst.out.obj.preview.includes('路由导入成功'));
    const rst = await call('POST', '/api/idiom-analyzer/dict/reset', {});
    assert.equal(rst.out.obj.dictMeta.customEnabled, false);
    clearCustomIdiomDict(dictFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('idiom formatting and stripHiddenProactiveTags preserve paragraph newlines', () => {
  const expected = [
    '📖 一毛不拔（yī máo bù bá）',
    '',
    '【释义】',
    '连一根汗毛都不舍得拔下来。',
    '【出处】',
    '《孟子·尽心上》',
    '【样句】',
    '他真是一毛不拔。',
  ].join('\n');

  assert.equal(formatLocalIdiomReply({
    word: '一毛不拔',
    pinyin: 'yī máo bù bá',
    explanation: '连一根汗毛都不舍得拔下来。',
    derivation: '《孟子·尽心上》',
    example: '他真是一毛不拔。',
  }), expected);
  assert.equal(stripHiddenProactiveTags(expected), expected);
  assert.equal(stripHiddenProactiveTags('第一行  \r\n\r\n第二行 [SLEEP] \n【手账：开心】\n\n\n第三行 [SKIP]'), '第一行\n\n第二行\n\n第三行');
  // 独占整行的隐藏标签应整行剥离，不在普通主动消息中间留下多余空行
  assert.equal(stripHiddenProactiveTags('早安呀\n[SLEEP]\n明天见'), '早安呀\n明天见');
  assert.equal(stripHiddenProactiveTags('晚安啦\n【手账：今天聊得很开心】\n好梦'), '晚安啦\n好梦');
  const directive = buildIdiomLlmDirective({ word: '一毛不拔' });
  assert.ok(directive.includes('各自单独成行'));
  assert.ok(directive.includes('严禁使用 ||'));
});

test('prototype pollution guard, zdic strict CJK validation & 500-entry LRU cache eviction', async () => {
  // 原型链危险键查词必须返回 null，绝不返回 Object.prototype 方法
  for (const key of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.equal(lookupIdiomLocal(key), null, `lookupIdiomLocal(${key}) must return null`);
  }
  const badDict = parseCustomIdiomDataset({ __proto__: ['x', 'bad'], constructor: ['x', 'bad'], 正常词条: ['zhèng cháng', '释义'] });
  assert.equal(badDict.ok, true);
  assert.equal(badDict.count, 1);

  // 非纯汉字/疑似路径注入词条严禁发起 zdic 请求
  let fetchCalled = 0;
  const mockFetch = async () => {
    fetchCalled += 1;
    return { ok: true, text: async () => '<div class="content definitions jnr"><p>解释</p></div>' };
  };
  for (const badWord of ['../etc', '画蛇?a=1', 'abc', '一', '一二三四五六七八九十十一十二']) {
    const r = await lookupIdiomOnline(badWord, { fetchImpl: mockFetch, useCache: true });
    assert.equal(r, null);
  }
  assert.equal(fetchCalled, 0, 'non-CJK or path-injection inputs must never hit zdic fetch');

  // 超过 500 条缓存上限后应正常淘汰旧项并继续缓存新词，不卡死
  clearIdiomOnlineCache();
  let calls = 0;
  const cacheFetch = async () => {
    calls += 1;
    return {
      ok: true,
      text: async () => '<div class="z_it2_jbs"><span class="dicpy">cè shì</span></div><div class="content definitions jnr"><p>测试释义内容</p></div>',
    };
  };
  for (let i = 0; i < 505; i += 1) {
    const a = String.fromCharCode(0x4e00 + Math.floor(i / 30));
    const b = String.fromCharCode(0x4e20 + (i % 30));
    await lookupIdiomOnline(`${a}${b}`, { fetchImpl: cacheFetch, useCache: true });
  }
  const callsAfterFill = calls;
  // 最新写入的词条仍应命中缓存
  const lastA = String.fromCharCode(0x4e00 + Math.floor(504 / 30));
  const lastB = String.fromCharCode(0x4e20 + (504 % 30));
  await lookupIdiomOnline(`${lastA}${lastB}`, { fetchImpl: cacheFetch, useCache: true });
  assert.equal(calls, callsAfterFill, 'most recent entry after eviction must hit cache');
  clearIdiomOnlineCache();
});

test('packAsForward config normalization and forwardMode force/never & cross-channel safety', async () => {
  assert.equal(normalizeIdiomAnalyzerConfig({}).packAsForward, false);
  assert.equal(normalizeIdiomAnalyzerConfig({ packAsForward: true }).packAsForward, true);
  assert.equal(normalizeIdiomAnalyzerConfig({ packAsForward: false }, { packAsForward: true }).packAsForward, false);

  const { createBurstAndV2Sender } = await import('../src/bridge/burst-and-v2-sender.js');
  const calls = [];
  const sender = createBurstAndV2Sender({
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({
      sendDelayMs: 0,
      socialV2: { longForward: { enabled: true, minChars: 280, minLines: 8 } },
    }),
    getSocialV2: () => ({ conversations: new Map() }),
    hasKnownTokenFragment: () => false,
    redactKnownTokensOnly: (s) => s,
    escapeCqText: (s) => s,
    sendChainFor: () => Promise.resolve(),
    rememberSendChain: (_k, c) => c,
    captureSendGuard: () => () => {},
    sendChainKey: (k) => k,
    runInActiveSendChain: (_k, fn) => fn(),
    log: () => {},
    getBotForKey: () => ({
      call: async (action, params) => { calls.push({ type: 'normal', action, params }); return { message_id: '1' }; },
      sendGroupMessage: async (_id, segs) => { calls.push({ type: 'normal', segs }); return { message_id: '1' }; },
      sendPrivateMessage: async (_id, segs) => { calls.push({ type: 'normal', segs }); return { message_id: '2' }; },
    }),
    withTimeout: (p) => p,
    lastSendFailed: new Map(),
    trySendGroupForward: async (_id, text) => { calls.push({ type: 'forward', text }); return true; },
    rememberSelfSentMessageId: () => {},
    cancelProactiveCheckV2: () => {},
    markGroupMuted: () => {},
    sleep: async () => {},
    randInt: () => 0,
  });

  const tenLineMsg = Array.from({ length: 10 }, (_, i) => `第${i + 1}行`).join('\n');
  await sender.sendMessagesV2('qq:group:100001', [tenLineMsg], [], null, null, { forwardMode: 'never' });
  assert.equal(calls.at(-1).type, 'normal', 'forwardMode=never must bypass 8-line auto-forward');

  await sender.sendMessagesV2('qq:group:100001', ['短成语'], [], null, null, { forwardMode: 'force' });
  assert.equal(calls.at(-1).type, 'forward', 'forwardMode=force on QQ group must pack into forward card');

  // 微信群、私聊以及 QQ 群带引用或 @ 时，即使 forwardMode=force 也必须安全走普通气泡
  await sender.sendMessagesV2('wechat:group:200001', ['短成语'], [], null, null, { forwardMode: 'force' });
  assert.equal(calls.at(-1).type, 'normal', 'wechat group must never call QQ forward card');

  await sender.sendMessagesV2('qq:private:100001', ['短成语'], [], null, null, { forwardMode: 'force' });
  assert.equal(calls.at(-1).type, 'normal', 'private chat must never call group forward card');

  await sender.sendMessagesV2('qq:group:100001', ['短成语'], [], '999', null, { forwardMode: 'force' });
  assert.equal(calls.at(-1).type, 'normal', 'reply message must not conflict with forward node');

  await sender.sendMessagesV2('qq:group:100001', ['短成语'], [], null, '100002', { forwardMode: 'force' });
  assert.equal(calls.at(-1).type, 'normal', 'at-mention message must not conflict with forward node');

  await sender.sendMessagesV2('qq:group:100001', [tenLineMsg], [], null, null, {});
  assert.equal(calls.at(-1).type, 'forward', 'default forwardMode=auto preserves existing 8-line auto-forward');
});
