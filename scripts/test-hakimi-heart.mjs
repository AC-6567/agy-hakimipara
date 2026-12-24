import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtensionManager } from '../src/extensions-loader.js';
import { createExtensionMarket, createZipBuffer } from '../src/extension-market.js';
import { fresh, observe, advance, view, beforeWake, revoke, mood } from '../mods/hakimi-heart/heart.mjs';

const start = Date.UTC(2026, 4, 1, 8),
  day = 86400000,
  hour = 3600000;
test('关联兴趣不会回写成用户证据，停用后不再联想', () => {
  const s = fresh(start);
  observe(s, '夜景', start);
  observe(s, '今天拍照', start + day);
  const days = [1, 2, 3].map((i) => start + day * i);
  assert.ok(days.some((t) => view(s, t).thought.includes('星空')));
  assert.deepEqual(Object.keys(s.topics), ['摄影']);
  revoke(s, '星空', start + day);
  assert.ok(days.every((t) => !view(s, t).thought.includes('星空')));
  assert.deepEqual(view(s, start + 35 * day).interests, []);
});
test('短期拒绝不删除兴趣，关闭提示不注入', () => {
  const s = fresh(start);
  observe(s, '夜景', start);
  observe(s, '今天拍照', start + day);
  observe(s, '今天不想聊摄影', start + day + 1);
  const ctx = { unreadCount: 1, recentUserText: '拍照' };
  assert.deepEqual(beforeWake(s, ctx, start + day + hour), {});
  assert.deepEqual(beforeWake(s, { ...ctx, config: { hints: false } }, start + day + 3 * hour), {});
  assert.match(beforeWake(s, ctx, start + day + 3 * hour).extraPrompt, /摄影/);
});
test('跨天去重、习惯与纠正', () => {
  const s = fresh(start);
  for (let i = 0; i < 5; i++) observe(s, '收工咯', start + i);
  assert.deepEqual(view(s, start).habits, []);
  observe(s, '「到家咯」', start + day);
  observe(s, '开饭咯', start + 2 * day);
  assert.deepEqual(view(s, start + 2 * day).habits, []);
  observe(s, '到家咯', start + 3 * day);
  const t = start + 3 * day;
  assert.match(beforeWake(s, { unreadCount: 1, recentUserText: '放假咯' }, t).extraPrompt, /接梗/);
  assert.deepEqual(beforeWake(s, { unreadCount: 1, recentUserText: '明天出门' }, t + hour), {});
  revoke(s, '俏皮句尾', t + hour);
  assert.equal(view(s, t + hour).habits.length, 0);
});
test('情绪衰减和失效', () => {
  const s = fresh(start);
  observe(s, '好可爱', start);
  assert.equal(mood(s, start).name, '害羞');
  assert.equal(mood(s, start + 2 * hour).b, 21);
  assert.equal(mood(s, start + 12 * hour).name, '平静');
  observe(s, '讨厌你', start + 13 * hour);
  assert.equal(mood(s, start + 13 * hour).name, '委屈');
});
test('兴趣、生活灵感、心愿与主动门控', () => {
  const s = fresh(start);
  observe(s, '想学摄影', start);
  observe(s, '下次一起拍照', start + day);
  const t = start + day;
  assert.deepEqual(view(s, t).wishes, ['摄影']);
  assert.deepEqual(view(s, t).interests, ['摄影']);
  const c = { reason: 'proactiveCheck', unreadCount: 0 };
  assert.deepEqual(beforeWake(s, c, t), {});
  c.config = { share: true };
  assert.deepEqual(beforeWake(s, { ...c, unreadCount: 1 }, t), {});
  assert.match(beforeWake(s, c, t).extraPrompt, /生活灵感/);
  assert.deepEqual(beforeWake(s, c, t + hour), {});
  observe(s, '别再提摄影', t + hour);
  assert.deepEqual(view(s, t + hour).wishes, []);
  assert.deepEqual(beforeWake(s, c, t + day), {});
});
test('晚安、跨日、梦境只出现一次、禁用和过期', () => {
  for (const dreams of [true, false]) {
    const s = fresh(start);
    observe(s, '听歌', start);
    observe(s, '晚安', start + 7 * hour);
    advance(s, start + 9 * hour, { dreams });
    assert.equal(s.sleep > 0, true);
    const t = start + 16 * hour;
    advance(s, t, { dreams });
    assert.equal(s.diary.length, 1);
    assert.equal(!!view(s, t).dream, dreams);
    const ctx = { unreadCount: 1, recentUserText: '早上好', config: { dreams } };
    assert.equal(!!beforeWake(s, ctx, t).extraPrompt, dreams);
    assert.deepEqual(beforeWake(s, ctx, t + hour), {});
    assert.equal(view(s, t + day).dream, '');
  }
});
for (const sandbox of [true, false])
  test('宿主加载、面板、会话隔离、重启、停用、清空 sandbox=' + sandbox, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-test-'));
    const dir = path.join(tmp, 'extensions');
    const id = 'hakimi-heart';
    const src =
      process.env.HEART_TEST_DIR || fileURLToPath(new URL('../mods/hakimi-heart/', import.meta.url));
    const files = ['extension.json', 'index.mjs', 'heart.mjs', 'panel.html', 'README.md', 'LICENSE'];
    const zip = process.env.HEART_TEST_ZIP
      ? fs.readFileSync(process.env.HEART_TEST_ZIP)
      : createZipBuffer(files.map((f) => [f, fs.readFileSync(path.join(src, f))]));
    const make = () => createExtensionManager({ extensionsDir: dir, stateDir: tmp, sandbox });
    let mgr = make();
    const ctx = { sessionKey: 'qq:private:123', kind: 'private', isOwner: true };
    const action = async (name, payload = {}) => {
      const res = await mgr.runAction(id, name, payload);
      assert.ok(res.ok, JSON.stringify(res));
      return res.result;
    };
    const msg = (text, c = ctx) => mgr.runHook('onMessage', { ...c, text, rawText: text });
    const status = () => action('read');
    try {
      await mgr.init();
      const market = createExtensionMarket({ extensionManager: mgr, pluginVersion: '4.2.0' });
      const ask = await market.installLocal({ zipBase64: zip.toString('base64') });
      assert.equal(ask.needConfirm, true, JSON.stringify(ask));
      assert.deepEqual(ask.capabilities, ['filesystem']);
      const installed = await market.installLocal(
        {},
        { approvalId: ask.approvalId, confirmCapabilities: true },
      );
      assert.ok(installed.ok, JSON.stringify(installed));
      assert.match((await action('panel')).html, /心情手记/);
      assert.ok((await action('example')).state.dream);
      await msg('晚安');
      await mgr.runCommand('/心 开启', { ...ctx, isOwner: false });
      await mgr.runCommand('/心 开启', { ...ctx, sessionKey: 'qq:group:123' });
      assert.equal((await status()).state, null);
      assert.match((await mgr.runCommand('/心 开启', ctx)).reply, /已开启/);
      await msg('下次一起拍照，你好可爱 隐私样本xyz');
      await msg('听歌', { ...ctx, isOwner: false });
      await msg('读书', { ...ctx, sessionKey: 'wechat:private:123' });
      assert.equal((await status()).state.count, 0);
      const wake = {
        ...ctx,
        reason: 'unread',
        isOwnerSession: true,
        recentUserText: '你好',
        unreadCount: 1,
      };
      assert.equal(
        (await mgr.runHook('onBeforeWake', { ...wake, isOwnerSession: false })).extraPrompts.length,
        0,
      );
      assert.equal((await mgr.runHook('onBeforeWake', wake)).extraPrompts.length, 0);
      const profile = {
        enabled: true,
        linked: true,
        mood: { name: '愉快', v: 40, energy: 50 },
        sleeping: false,
        interests: ['摄影'],
        habits: [],
        events: [],
        blocked: [],
        evidence: { 摄影: ['2026-01-01', '2026-01-02'] },
        interaction: { topics: ['摄影'], wish: true, at: Date.now() },
      };
      for (let i = 0; i < 2; i++)
        assert.equal(
          (await mgr.runHook('onBeforeWake', wake, { heartSnapshot: profile })).extraPrompts.length,
          0,
        );
      const state = await status();
      assert.equal(state.state.mood.name, '愉快');
      assert.deepEqual(state.state.wishes, ['摄影']);
      assert.deepEqual(state.state.interests, ['摄影']);
      assert.equal(state.state.count, 1);
      await mgr.runHook('onBeforeWake', wake);
      assert.equal((await status()).state.linked, false);
      const oldFile = path.join(dir, id, '.hakimi-cache', 'heart-v1.json');
      const old = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
      delete old[state.id].hybrid;
      old[state.id].diary = [{ day: '2026-01-01', line: '旧手记' }];
      old[state.id].topics = { 绘画: ['2025-12-01', '2025-12-02'] };
      fs.writeFileSync(oldFile, JSON.stringify(old));
      const upgrade = await market.installLocal({ zipBase64: zip.toString('base64') }, { overwrite: true });
      const updated = await market.installLocal(
        {},
        { approvalId: upgrade.approvalId, overwrite: true, confirmCapabilities: true },
      );
      assert.ok(updated.ok, JSON.stringify(updated));
      assert.equal((await status()).state.diary[0].line, '旧手记');
      assert.deepEqual((await status()).state.interests, []);
      await mgr.close();
      mgr = make();
      await mgr.init();
      assert.equal((await status()).state.count, 1);
      const saved = fs.readFileSync(path.join(dir, id, '.hakimi-cache', 'heart-v1.json'), 'utf8');
      assert.doesNotMatch(saved, /隐私样本xyz|qq:private:123|2025-12-02|愉快/);
      assert.ok((await action('change', { id: state.id, action: '完成', k: '摄影' })).changed);
      assert.deepEqual((await status()).state.wishes, []);
      await mgr.runCommand('/心 暂停', ctx);
      await msg('听歌');
      assert.equal((await status()).state.count, 1);
      await mgr.runCommand('/心 清空 确认', ctx);
      assert.equal((await status()).state, null);
    } finally {
      await mgr.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

test('商店正式安装检查最低版本，在线升级保留旧手记和心愿', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-market-'));
  const dir = path.join(tmp, 'extensions');
  const src = fileURLToPath(new URL('../mods/hakimi-heart/', import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(src, 'extension.json')));
  const id = manifest.id;
  const files = fs.readdirSync(src).sort().map(f => [f, fs.readFileSync(path.join(src, f))]);
  const targetZip = process.env.HEART_TEST_ZIP ? fs.readFileSync(process.env.HEART_TEST_ZIP) : createZipBuffer(files);
  const oldVersion = '1.9.0';
  const oldZip = createZipBuffer(files.map(([name, value]) => [name, name === 'extension.json'
    ? JSON.stringify({ ...manifest, version: oldVersion })
    : value]));
  let version = manifest.version;
  let zip = targetZip;
  const indexUrl = 'https://example.invalid/market/index.json';
  const getConfig = () => ({ extensions: { market: { sourceMode: 'custom', registryUrl: indexUrl } } });
  const fetcher = async url => String(url).endsWith('/index.json')
    ? { ok: true, status: 200, json: async () => ({ schema: 1, modules: [{
      ...manifest, version, path: 'heart.zip', sha256: crypto.createHash('sha256').update(zip).digest('hex'),
    }] }) }
    : { ok: true, status: 200, arrayBuffer: async () => zip };
  const mgr = createExtensionManager({ extensionsDir: dir, stateDir: tmp, sandbox: true });
  const marketFor = pluginVersion => createExtensionMarket({ extensionManager: mgr, getConfig, pluginVersion, fetcher, retryMs: 10 });
  const ctx = { sessionKey: 'qq:private:123', kind: 'private', isOwner: true };
  try {
    await mgr.init();
    const oldHost = await marketFor('4.1.14').list({ force: true });
    assert.match(oldHost.list.find(x => x.id === id).blocked, /4\.2\.0/);
    const market = marketFor('4.2.0');
    version = oldVersion;
    zip = oldZip;
    const offer = await market.install(id);
    assert.equal(offer.needConfirm, true, JSON.stringify(offer));
    assert.ok((await market.install(id, { confirmCapabilities: true, approvalId: offer.approvalId })).ok);
    assert.match((await mgr.runCommand('/心 开启', ctx)).reply, /已开启/);
    const state = (await mgr.runAction(id, 'read', {})).result;
    const persisted = path.join(dir, id, '.hakimi-cache', 'heart-v1.json');
    const record = JSON.parse(fs.readFileSync(persisted, 'utf8'));
    assert.ok(record[state.id]);
    record[state.id].diary = [{ day: '2026-01-01', line: '商店升级前的手记' }];
    record[state.id].wishes = ['摄影'];
    fs.writeFileSync(persisted, JSON.stringify(record));
    const other = path.join(path.dirname(persisted), 'discard.txt');
    fs.writeFileSync(other, 'not migrated');
    version = manifest.version;
    zip = targetZip;
    const updateOffer = await market.install(id);
    assert.equal(updateOffer.needConfirm, true, JSON.stringify(updateOffer));
    const upgrade = await market.install(id, { confirmCapabilities: true, approvalId: updateOffer.approvalId });
    assert.ok(upgrade.ok, JSON.stringify(upgrade));
    assert.equal(upgrade.version, manifest.version);
    const view = (await mgr.runAction(id, 'read', {})).result.state;
    assert.equal(view.diary[0].line, '商店升级前的手记');
    assert.deepEqual(view.wishes, ['摄影']);
    assert.equal(fs.existsSync(other), false);
    assert.ok((await mgr.runAction(id, 'example', {})).result.state.dream);
  } finally {
    await mgr.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
