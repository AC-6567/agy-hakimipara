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
import { stripHiddenProactiveTags } from '../src/owner-proactive.js';

test('idiom dictionary loads 30,895 entries and strips leading @ mentions safely', () => {
  assert.equal(IDIOM_COUNT, 30895);
  assert.ok(lookupIdiomLocal('画蛇添足')?.pinyin);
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
  assert.ok(buildIdiomLlmDirective({ word: '一毛不拔' }).includes('各自单独成行'));
});
