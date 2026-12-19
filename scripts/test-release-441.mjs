import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { limitMcpWait } from '../src/routes/social-v2-wait-and-inspect.js';
import { sessionSendConfig, normalizeOwnerSendLimits } from '../src/send-limits.js';
import { createBiliPollRuntime } from '../src/bridge/bili-poll-runtime.js';
import { validateFetchUrl } from '../src/safe-fetch.js';

test('MCP limits long waits on both Antigravity backends', () => {
  for (const backend of ['client-ls', 'agy-cli']) {
    assert.equal(limitMcpWait(backend, 300000), 150000);
    assert.equal(limitMcpWait(backend, 3000), 3000);
  }
  assert.equal(limitMcpWait('dsh', 300000), 300000);
});

test('owner limits require verified private sessions and inherit omitted values', () => {
  const send = { maxSendPerMinute: 3, maxSendPerHour: 15, ownerPrivateOverride: { maxSendPerMinute: 0, maxSendPerHour: '', burstMaxMessages: '4', maxMessageChars: 800 } };
  const cfg = { socialV2: { send } };
  for (const key of ['qq:private:123', 'wechat:private:123']) {
    assert.equal(sessionSendConfig(cfg, key), send);
    assert.equal(sessionSendConfig(cfg, key, () => false), send);
    assert.deepEqual(sessionSendConfig(cfg, key, () => true), { ...send, maxSendPerMinute: 0, burstMaxMessages: 4, maxMessageChars: 800 });
  }
  assert.equal(sessionSendConfig(cfg, 'qq:group:123', () => true), send);
  assert.deepEqual(normalizeOwnerSendLimits({ maxMessageChars: -1, burstMaxMessages: 0, maxSendPerHour: null }), {});
});

test('Bili resolves visible stickers only, preferring local files and restricting remote downloads', async () => {
  const filePath = 'assets/author-avatar.jpg';
  const entry = { id: 'demo', filePath, url: 'https://gchat.qpic.cn/demo' };
  let buffer = fs.readFileSync(filePath);
  let calls = 0;
  const { resolveBiliStickerFilePath: resolve } = createBiliPollRuntime({
    getStickerEntries: () => [entry], mergeLocalStickersIntoLibrary: x => x, getVisibleStickerEntries: x => x,
    fetchSticker: async (url, max, opts) => {
      calls++;
      assert.equal(max, 8 * 1024 * 1024);
      assert.ok(opts.allowHostname(new URL(url).hostname));
      await assert.rejects(validateFetchUrl('https://qpic.cn.invalid/demo', opts), /域名/);
      await assert.rejects(validateFetchUrl('https://gchat.qpic.cn:8080/demo', opts), /端口/);
      return { buffer };
    },
  });
  assert.equal(await resolve('demo'), filePath);
  assert.equal(await resolve('unknown'), '');
  assert.equal(calls, 0);
  delete entry.filePath;
  assert.equal(await resolve('demo'), buffer);
  buffer = Buffer.from('invalid');
  assert.equal(await resolve('demo'), '');
  assert.equal(calls, 2);
});
