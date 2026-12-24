import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createExtensionManager } from '../src/extensions-loader.js';
const day = 86400000,
  at = Date.UTC(2026, 1, 1, 8);
const scope = 'private:10001';
test('主体单独运行、同人隔离、原话校验、停用恢复、持久化', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-'));
  const open = () =>
    createSqliteMemoryEngine({
      stateDir: tmp,
      getGrowthMood: () => ({ valence: 24 }),
      getOwnerQq: () => 10001,
      getOwnerWechatId: () => 10001,
    });
  let m = open();
  try {
    const add = (text, ts, fields = {}) =>
      m.recordEvent({ scope, userId: '10001', text, ts, habitEvidence: true, ...fields });
    add('拍照', at);
    assert.equal(m.growth.snapshot(scope), null);
    assert.match(m.growth.command('group:10001', '开启'), /仅支持/);
    m.growth.command(scope, '开启', '', at);
    assert.equal(m.growth.snapshot(scope).linked, false);
    m.growth.command(scope, '联动', '', at);
    add('去拍照', at);
    add('去拍照', at + 5);
    add('拍照', at + day, { isSelf: true });
    add('拍照', at + day, { habitEvidence: false });
    add('她说拍照', at + day);
    add('拍照', at + day, { userId: '20002' });
    add('拍照', at + day, { scope: 'wechat:private:10001' });
    assert.deepEqual(m.growth.snapshot(scope, at + day).interests, []);
    assert.equal(m.growth.snapshot('wechat:private:10001'), null);
    add('收工咯', at + 6);
    add('开饭咯', at + day);
    add('到家咯', at + 2 * day);
    const t = at + 2 * day + 1;
    add('下次一起拍照，隐私样本', t);
    const v = m.growth.snapshot(scope, t, t);
    assert.deepEqual(v.interests, ['摄影']);
    assert.deepEqual(v.habits, ['俏皮句尾']);
    assert.equal(v.interaction.wish, true);
    assert.deepEqual(
      v.samples.map((p) => p.v),
      [24, 24, 24],
    );
    assert.deepEqual(m.growth.snapshot(scope, t + 8 * day).samples, []);
    assert.doesNotMatch(JSON.stringify(v), /隐私样本|10001/);
    assert.match(m.growth.hint(scope, '拍照', t, t), /摄影/);
    assert.equal(m.growth.hint(scope, '拍照', t, t - 1), '');
    assert.equal(m.growth.hint(scope, '做饭', t, t), '');
    m.close();
    m = open();
    assert.deepEqual(m.growth.snapshot(scope, t).interests, ['摄影']);
    assert.equal(m.growth.preview(scope, t).selected, '摄影');
    assert.equal(m.growth.preview('group:10001', t), null);
    assert.match(m.growth.preview(scope, t + day).reason, /没有可用/);
    add('今天不想聊摄影', t + 1);
    assert.equal(m.growth.snapshot(scope, t + 1).quiet, true);
    assert.match(m.growth.preview(scope, t + 1).reason, /安静/);
    assert.equal(m.growth.hint(scope, '摄影', t + 1, t + 1), '');
    assert.equal(m.growth.snapshot(scope, t + day).quiet, false);
    add('别再提摄影', t + 2);
    assert.deepEqual(m.growth.snapshot(scope, t + 2).interests, []);
    m.growth.command(scope, '恢复', '摄影', t + 3);
    assert.equal(m.growth.snapshot(scope, t + 3).evidence.摄影, undefined);
    add('放假咯', t + day + 4);
    assert.equal(m.growth.preview(scope, t + day + 4).selected, '俏皮句尾');
    add('别再这么叫我', t + day + 5);
    add('放假咯', t + day + 6);
    assert.match(m.growth.preview(scope, t + day + 6).reason, /停用/);
    assert.equal(m.growth.hint(scope, '放假咯', t + day + 6, t + day + 6), '');
    m.growth.command(scope, '暂停', '', t + day + 7);
    add('拍照', t + day + 8);
    assert.equal(m.growth.snapshot(scope, t + day + 8).linked, false);
    assert.equal(m.growth.snapshot(scope, t + day + 8).evidence.摄影, undefined);
    m.growth.command(scope, '清空', '确认', t + day + 9);
    assert.equal(m.growth.snapshot(scope), null);
  } finally {
    m.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
for (const sandbox of [true, false])
  test('只有指定 MOD 可见授权摘要，sandbox=' + sandbox, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-hook-'));
    const dir = path.join(tmp, 'extensions');
    fs.mkdirSync(dir);
    for (const id of ['hakimi-heart', 'other-plugin'])
      fs.writeFileSync(
        path.join(dir, id + '.mjs'),
        "export default {id:'" +
          id +
          "',hooks:{onBeforeWake:ctx=>({extraPrompt:ctx.heartSnapshot?.probe||'none'})}}",
      );
    const mgr = createExtensionManager({ stateDir: tmp, extensionsDir: dir, sandbox });
    try {
      await mgr.init();
      const run = async (owner) =>
        (
          await mgr.runHook(
            'onBeforeWake',
            { sessionKey: scope, isOwnerSession: owner },
            { heartSnapshot: { probe: 'only-heart' } },
          )
        ).extraPrompts;
      const r = await run(true);
      assert.equal(r.find((x) => x.extensionId === 'hakimi-heart').text, 'only-heart');
      assert.equal(r.find((x) => x.extensionId === 'other-plugin').text, 'none');
      const linked = await mgr.runHook('onBeforeWake', { sessionKey:scope, isOwnerSession:true },
        { heartOnly:true, heartSnapshot:{ probe:'linked-owner' } });
      assert.deepEqual(linked.extraPrompts.map(p => [p.extensionId,p.text]), [['hakimi-heart','linked-owner']]);
      assert.ok((await run(false)).every((x) => x.text === 'none'));
    } finally {
      await mgr.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
test('本群单独开启，按会话汇总，跨平台同号、私聊、引用和自己回复隔离', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-group-'));
  const mem = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => 10001, getGrowthMood: () => ({ valence: 90 }) });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const g = mem.growth;
  const key = 'qq:group:10001';
  const send = (text, ts, fields = {}) => mem.recordEvent({
    scope: key, userId: '30003', text, ts, habitEvidence: true, ...fields,
  });
  send('摄影', at);
  assert.equal(g.snapshot(key), null);
  g.command(key, '本群开启', '', at);
  g.command(scope, '开启', '', at);
  g.command('wechat:group:10001', '本群开启', '', at);
  assert.match(g.command(key, '联动'), /不与私聊/);
  send('摄影', at, { isSelf: true });
  send('摄影', at, { habitEvidence: false });
  send('她说摄影', at);
  send('下次一起去拍夜景，专属群原文', at + day);
  assert.deepEqual(g.snapshot(key, at + day).interests, []);
  const now = at + 2 * day;
  send('哈哈哈，月亮拍得真好', now, { userId: '40004' });
  const v = g.snapshot(key, now);
  assert.deepEqual(v.interests, ['摄影']);
  assert.equal(v.linked, false);
  assert.equal(v.pendingTopic, '');
  assert.deepEqual(v.samples, []);
  assert.equal(v.tone, '轻快');
  assert.equal(g.snapshot(key, now + 3600000).tone, '平常');
  assert.doesNotMatch(JSON.stringify(v), /专属群原文|30003|40004/);
  assert.match(g.hint(key, '月亮', now, now), /本群氛围/);
  for (const other of [scope, 'wechat:group:10001', 'qq:group:10002']) {
    assert.equal(g.hint(other, '月亮', now, now), '');
    assert.deepEqual(g.snapshot(other, now)?.interests || [], []);
  }
  send('有点冷场', now + 1);
  send('摄影', now + 2);
  assert.equal(g.hint(key, '摄影', now + 2, now + 2), '');
  send('摄影', now + 7200001);
  assert.match(g.hint(key, '摄影', now + 7200001, now + 7200001), /摄影/);
  g.command(key, '撤销', '摄影', now + 7200002);
  assert.deepEqual(g.snapshot(key, now + 7200002).interests, []);
  send('夜景', now + 7200003);
  assert.equal(g.snapshot(key, now + 7200003).evidence.摄影.length, 1);
  send('别再聊摄影', now + 7200004);
  send('摄影', now + day);
  assert.deepEqual(g.snapshot(key, now + day).blocked, ['摄影']);
  assert.deepEqual(g.snapshot(scope, now + day).blocked, []);
  g.command(key, '清空', '确认', now + day);
  assert.equal(g.snapshot(key), null);
});

test('未完话题只对已批准的私聊候选排序，发送、过期与纠正后失效', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-topic-'));
  const mem = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => 10001 });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const g = mem.growth;
  const topics = ['古建筑', '吉他', '夜景摄影'];
  g.command(scope, '开启', '', at);
  const add = (text, ts) => g.observe(scope, '10001', text, ts);
  add('吉他和摄影', at);
  const now = at + day;
  add('下次一起拍夜景', now);
  add('吉他', now + 1);
  assert.equal(g.rankTopics(scope, topics, now + 1)[0], '夜景摄影');
  assert.deepEqual(g.rankTopics(scope, ['古建筑'], now + 1), ['古建筑']);
  assert.equal(g.rankTopics(scope, topics, now + 7 * day)[0], '吉他');
  g.consumeTopic(scope, '夜景摄影');
  assert.equal(g.rankTopics(scope, topics, now + 2)[0], '吉他');
  add('先忙一会', now + 3);
  assert.deepEqual(g.rankTopics(scope, topics, now + 4), []);
  add('别再聊吉他', now + 5);
  assert.deepEqual(g.rankTopics(scope, topics, now + day), ['夜景摄影', '古建筑']);
  assert.deepEqual(g.rankTopics('group:10001', topics, now + day), []);
});
