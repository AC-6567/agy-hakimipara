import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExtensionManager } from '../src/extensions-loader.js';
import { scheduledTextAllowlist, sanitizeTickDeliveries } from '../src/extensions/scheduled-text-policy.js';
import { createExtensionScheduler } from '../src/extensions/scheduler.js';

test('tick authorizations are strict, bounded and text-only', () => {
  const cfg = (enabled, allowedExtensions) => ({ extensions: { scheduler: { enabled, allowedExtensions } } });
  assert.deepEqual(scheduledTextAllowlist(cfg('true', ['safe-plugin'])), []);
  assert.deepEqual(scheduledTextAllowlist(cfg(true, 'safe-plugin')), []);
  assert.deepEqual(scheduledTextAllowlist(cfg(true, ['safe-plugin', 'safe-plugin', '*'])), ['safe-plugin']);
  for (const item of [{ target: 'qq:group:123', text: 'drop' }, { text: 'drop', imagePath: '/demo.png' }, { extraPrompt: 'drop' }]) {
    assert.deepEqual(sanitizeTickDeliveries([item]), []);
  }
  assert.deepEqual(sanitizeTickDeliveries([{ text: ' hello\nworld\u202E ' }, { text: 'drop' }]), [
    { target: 'owner_private', text: 'hello world' },
  ]);
  assert.equal(sanitizeTickDeliveries([{ text: 'a'.repeat(600) }])[0].text.length, 500);
});

test('both real extension-loader modes honor per-extension opt-in and drop wakes before delivery', async () => {
  for (const sandbox of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tick-text-'));
    const extensionsDir = path.join(dir, 'extensions');
    fs.mkdirSync(extensionsDir);
    for (const id of ['allow-tick', 'deny-tick']) {
      fs.writeFileSync(path.join(extensionsDir, id + '.mjs'), `
        export default { id: '${id}', name: '${id}', hooks: { onTick: ctx => ({
          wakes: [{ extraPrompt: 'not forwarded' }],
          deliveries: [{ text: ctx.ownerQQ ? 'unexpected owner ID' : '${id}' }, { text: 'not forwarded' }],
        }) }};
      `);
    }
    const manager = createExtensionManager({ extensionsDir, stateDir: dir, sandbox });
    try {
      await manager.init();
      assert.equal(await manager.hasHook('onTick'), false);
      assert.deepEqual(await manager.runHook('onTick', {}), { deliveries: [] });
      const checked = await manager.runHook('onTick', {}, { tickAllowlist: ['allow-tick'] });
      assert.deepEqual(checked, { deliveries: [{ extensionId: 'allow-tick', target: 'owner_private', text: 'allow-tick' }] });
      assert.equal(manager.list().find(item => item.id === 'deny-tick').hitCount || 0, 0);
    } finally {
      await manager.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('scheduler validates a fresh recipient at queued dispatch and bounds attempts globally', async () => {
  const cfg = { ownerQQ: '10001', extensions: { scheduler: { enabled: false, allowedExtensions: ['allow-a', 'allow-b'] } } };
  const social = { paused: false };
  let enabled = true;
  let sent = 0;
  let invoked = 0;
  let nowMs = Date.now();
  let mutation = null;
  const delivered = [];
  const candidates = [{ extensionId: 'allow-a', text: 'safe-a [CQ:face,id=7]' }, { extensionId: 'allow-b', text: 'safe-b' }];
  const scheduler = createExtensionScheduler({
    extensionManager: {
      hasHook: async () => true,
      canRunTick: () => enabled,
      runHook: async (_name, ctx, grant) => {
        invoked++;
        assert.deepEqual(Object.keys(ctx).sort(), ['minuteKey', 'nowMs']);
        assert.deepEqual(grant.tickAllowlist, ['allow-a', 'allow-b']);
        return { deliveries: candidates, wakes: [{ extraPrompt: 'ignore' }] };
      },
    },
    getCfg: () => cfg,
    getSocialV2: () => social,
    isOwnerQqSessionKey: key => key === 'qq:private:' + cfg.ownerQQ,
    allowed: () => !cfg.denied,
    isSessionAllowedInCurrentMode: () => true,
    hasKnownTokenFragment: text => text === 'private-token',
    nowFn: () => nowMs,
    sendToQQ: async (key, raw, opts) => {
      assert.equal(raw, '');
      assert.equal(opts.segments.length, 1);
      assert.equal(opts.segments[0].type, 'text');
      const text = opts.segments[0].data.text;
      if (mutation) mutation();
      if (!opts.checkCurrentTarget()) return false;
      sent++;
      delivered.push({ key, text });
      return true;
    },
  });
  assert.equal(await scheduler.runTick(), 0);
  assert.equal(invoked, 0);
  cfg.extensions.scheduler.enabled = true;
  cfg.denied = true;
  assert.equal(await scheduler.runTick(), 0);
  assert.equal(invoked, 0);
  cfg.denied = false;

  mutation = () => { cfg.ownerQQ = '20002'; };
  assert.equal(await scheduler.runTick(), 0, 'a recipient change before actual transport drops output');
  assert.equal(sent, 0);
  mutation = null;
  nowMs += 3600_001;
  assert.equal(await scheduler.runTick(), 2);
  assert.equal(await scheduler.runTick(), 0, 'global hourly limit across two extensions');
  assert.deepEqual(delivered, [{ key: 'qq:private:20002', text: 'safe-a [CQ:face,id=7]' }, { key: 'qq:private:20002', text: 'safe-b' }]);
  nowMs += 3600_001;
  assert.equal(await scheduler.runTick(), 2);
  nowMs += 3600_001;
  assert.equal(await scheduler.runTick(), 1, 'global daily cap counts failed attempts too');
  nowMs += 24 * 3600_000;
  mutation = () => { enabled = false; };
  assert.equal(await scheduler.runTick(), 0, 'disabled extension cannot flush a queued notification');
  social.paused = true;
  const previous = invoked;
  assert.equal(await scheduler.runTick(), 0);
  assert.equal(invoked, previous);
});
