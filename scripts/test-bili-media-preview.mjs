import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { cachePictures, selectComments } from '../src/bili-media.js';
import { createBiliClient, normalizeBiliConfig } from '../src/bili-client.js';
import { createBilibiliRoutes } from '../src/routes/bilibili.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { generatedPreview, recordGenerated } from '../src/generated-preview.js';

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bili-preview-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  return dir;
}
const image = fs.readFileSync('assets/author-avatar.jpg');
const imageUrl = 'https://i0.hdslb.com/demo.jpg';

test('Bili cache deduplicates, limits to three, and ignores malformed images and hosts', async t => {
  const dir = setup(t);
  let calls = 0;
  const items = ['https://hdslb.com.invalid/p', imageUrl, imageUrl, imageUrl+'?1', imageUrl+'?2', imageUrl+'?3'].map(imageUrl => ({ imageUrl }));
  await cachePictures(dir, items, async (url, max, opts) => {
    calls++;
    assert.equal(max, 4194304);
    assert.equal(opts.allowHostname('localhost'), false);
    return { buffer: url === imageUrl ? image : Buffer.from('bad') };
  });
  assert.equal(calls, 3);
  assert.equal(items.filter(x => x.localImagePath).length, 2);
  assert.match(path.basename(items[1].localImagePath), /^img_[a-f0-9]{32}\.jpeg$/);
  assert.deepEqual(fs.readFileSync(items[2].localImagePath), image);
});

test('read-only timeline and filtered child comments preserve exact identifiers', async t => {
  const id = '9007199254740993';
  const item = { id_str: id, modules: { module_dynamic: { desc: { text: '【测试】\n内容' } } } };
  const data = { replies: [{ rpid: 1, replies: [{ rpid: 2, member: { uname: 'Alice' },
    content: { message: '楼中楼', pictures: [{ img_src: imageUrl }] } }] }] };
  const dataDir = setup(t);
  fs.mkdirSync(path.join(dataDir, 'state'));
  fs.writeFileSync(path.join(dataDir, 'state', 'bili-credentials.json'), JSON.stringify({
    sessdata: 'sess_demo_cookie_token_00001', bili_jct: '0123456789abcdef'.repeat(2), dedeUserId: '456',
  }));
  let feed;
  const client = createBiliClient({ dataDir, throttleGapMs: 0, fetchImpl: async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/nav')) return Response.json({ code: 0, data: { wbi_img: {
      img_url: 'https://i0.hdslb.com/' + 'a'.repeat(32) + '.png',
      sub_url: 'https://i0.hdslb.com/' + 'b'.repeat(32) + '.png',
    } } });
    if (u.pathname.endsWith('/feed/space')) {
      feed = { params: u.searchParams, cookie: new Headers(init.headers).get('cookie') };
      return Response.json({ code: 0, data: { items: [item] } });
    }
    return Response.json({ code: 0, data });
  } });
  const [d] = (await client.getUserDynamics('123')).dynamics;
  assert.equal(feed.params.get('host_mid'), '123');
  assert.equal(feed.params.get('features'), 'itemOpusStyle');
  assert.match(feed.params.get('w_rid'), /^[a-f0-9]{32}$/);
  assert.ok(Number(feed.params.get('wts')) > 0);
  assert.match(feed.cookie, /DedeUserID=456(?:;|$)/);
  assert.equal(d.commentOid, id);
  assert.equal(d.summary, '[测试] 内容');
  const { comments } = await client.readComments(d.commentType, d.commentOid, { query: 'alice', picturesOnly: true });
  assert.equal(comments.length, 1);
  assert.equal(comments[0].parent, '1');
  assert.equal(comments[0].pictures[0].imageUrl, imageUrl);
  assert.equal(selectComments(data, { query: '不存在' }).length, 0);
  await assert.rejects(client.readComments(17, '1&pn=2'));
  await assert.rejects(client.getUserDynamics('../'));
});

test('dynamic tools enforce session, Bili switch and read permission', async () => {
  const cfg = { bilibili: { enabled: false }, socialV2: { tools: {} } };
  const handler = createBilibiliRoutes({ getCfg: () => cfg, normalizeBiliConfig,
    resolveAgentTokenIdentity: tok => ({ valid: tok === 'ok', kind: 'qq-owner' }),
    biliClient: { getUserDynamics: async () => ({ dynamics: [] }) } });
  async function run(token) {
    let status;
    await handler({ method: 'GET', headers: { 'x-agent-token': token } }, null,
      new URL('http://localhost/api/bili/agent/dynamics?mid=1'), { sendJson: (_, code) => { status = code || 200; } });
    return status;
  }
  assert.equal(await run('ok'), 403);
  cfg.bilibili.enabled = true;
  assert.equal(await run('bad'), 403);
  cfg.socialV2.tools.biliReadVideo = false;
  assert.equal(await run('ok'), 403);
  cfg.socialV2.tools.biliReadVideo = true;
  assert.equal(await run('ok'), 200);
});

test('workspace preview requires recent matching receipt, session and image bytes', t => {
  const root = setup(t);
  const file = path.join(root, 'cat-workspace', 'demo.jpg');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, image);
  const now = Date.now() + 1000;
  const read = (key, at = now) => generatedPreview(file, key, [], '', at);
  assert.throws(() => read('a'));
  recordGenerated(root, 'a', file, now);
  assert.equal(read('a').mimeType, 'image/jpeg');
  assert.throws(() => read('b'));
  assert.throws(() => read('a', now + 601000));
  fs.writeFileSync(file, 'invalid');
  recordGenerated(root, 'a', file, now);
  assert.throws(() => read('a'));
});

test('preview requires a valid session token and avoids outbound quota and send handling', async () => {
  let calls = 0;
  const handler = createSocialV2MediaRoutes({
    currentMode: 'reserved2', agentTokenOk: (_, token) => token === 'ok',
    v2SessionAllowed: () => true, v2ToolEnabled: () => true, modeAllowed: () => true,
    shouldBlockSilentReply: () => false, cfg: {},
    sendGeneratedImageV2: async (_, file, options) => {
      calls++;
      assert.equal(file, 'demo.jpg');
      assert.equal(options.previewOnly, true);
      return { previewOnly: true };
    },
  });
  async function run(token) {
    let response;
    await handler({ method: 'POST', headers: { 'x-agent-token': token } }, null,
      new URL('http://localhost/api/socialV2/send-generated-image'), {
        readBody: async () => ({ key: 'qq:private:123', previewOnly: true, previewPath: 'demo.jpg' }),
        sendJson: data => { response = data; },
      });
    return response;
  }
  assert.equal((await run('bad')).ok, false);
  assert.equal(calls, 0);
  assert.equal((await run('ok')).previewOnly, true);
  assert.equal(calls, 1);
});

test('video and dynamic comments enforce ps <= 20 and deduplicate across pages', async t => {
  const pages = [];
  const client = createBiliClient({ dataDir: setup(t), throttleGapMs: 0, fetchImpl: async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname !== '/x/v2/reply') return Response.json({ code: 0, data: {} });
    const ps = Number(searchParams.get('ps'));
    const pn = Number(searchParams.get('pn'));
    pages.push([ps, pn]);
    if (ps > 20) return Response.json({ code: -400, message: 'ps out of bounds' });
    const replies = Array.from({ length: ps }, (_, i) => ({
      rpid: (pn - 1) * 19 + i + 1,
      content: pn === 2 ? { message: 'match', pictures: [{ img_src: imageUrl }] } : {},
    }));
    return Response.json({ code: 0, data: { replies } });
  } });
  const video = await client.readComments(1, '123', { limit: 30 });
  assert.deepEqual(video.comments.map(c => c.rpid), Array.from({ length: 30 }, (_, i) => String(i + 1)));
  for (const filter of [{ query: 'match' }, { picturesOnly: true }]) {
    const result = await client.readComments(17, '456', { ...filter, limit: 1 });
    assert.equal(result.comments[0].rpid, '21');
  }
  await client.readComments(1, '123', { limit: 5 });
  assert.deepEqual(pages, [...Array(3).fill([[20, 1], [20, 2]]).flat(), [5, 1]]);
});

test('second page errors retain first page and missing WBI keys stop unsigned requests', async t => {
  let feedCalls = 0;
  const client = createBiliClient({ dataDir: setup(t), throttleGapMs: 0, fetchImpl: async url => {
    const u = new URL(url);
    if (u.pathname.endsWith('/feed/space')) feedCalls++;
    if (u.searchParams.get('pn') === '2') return Response.json({ code: -400 });
    const replies = Array.from({ length: 20 }, (_, i) => ({ rpid: i + 1 }));
    return Response.json({ code: 0, data: { replies } });
  } });
  const result = await client.readComments(17, '456', { limit: 30 });
  assert.equal(result.comments.length, 20);
  assert.equal(result.commentsPartial, true);
  await assert.rejects(client.getUserDynamics('123'), /WBI/);
  assert.equal(feedCalls, 0);
});
