import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExtensionManager } from '../src/extensions-loader.js';
import { sanitizeTickDeliveries, sanitizeTickWakes } from '../src/extensions/loader-helpers.js';
import { createExtensionScheduler, validateExtensionImagePath } from '../src/extensions/scheduler.js';
import { isTimerWakeReason, wakePriorityV2 } from '../src/bridge/wake-scheduler-runtime.js';

const PNG_1X1_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('sanitizeTickDeliveries enforces owner_private isolation, control-char stripping, image extensions, and cap', () => {
  const res = sanitizeTickDeliveries([
    null,
    'invalid',
    { target: 'qq:group:12345', text: 'must drop group' },
    { target: 'qq:private:999999', text: 'must drop arbitrary private' },
    { target: 'owner_private', text: '  hello\u0007\nworld  ', imagePath: '/tmp/a.png' },
    { text: 'only image check', imagePath: '/tmp/bad.exe' },
    { imagePath: '/tmp/only.webp' },
    { text: '   ', imagePath: '' },
    { text: 'item 3', imagePath: '/tmp/c.jpg' },
    { text: 'item 4 (over cap)' },
  ]);

  assert.equal(res.length, 3);
  assert.deepEqual(res[0], { target: 'owner_private', text: 'hello\nworld', imagePath: '/tmp/a.png' });
  assert.deepEqual(res[1], { target: 'owner_private', text: 'only image check' });
  assert.deepEqual(res[2], { target: 'owner_private', text: '', imagePath: '/tmp/only.webp' });

  const longText = sanitizeTickDeliveries([{ text: 'a'.repeat(2500) }]);
  assert.equal(longText[0].text.length, 2000);
});

test('sanitizeTickWakes normalizes reason prefix, strips unsafe chars, enforces owner_private and cap', () => {
  const res = sanitizeTickWakes('demo-ext', [
    { target: 'qq:group:123', reason: 'alert', extraPrompt: 'drop me' },
    { reason: 'ext:demo-ext:daily_brief!', extraPrompt: 'x'.repeat(650) },
    { target: 'owner_private', reason: 'demo-ext:morning', extraPrompt: 'hello' },
    { reason: 'third-over-cap', extraPrompt: 'dropped' },
  ]);

  assert.equal(res.length, 2);
  assert.equal(res[0].target, 'owner_private');
  assert.equal(res[0].reason, 'ext:demo-ext:daily_brief');
  assert.equal(res[0].extraPrompt.length, 500);
  assert.equal(res[1].reason, 'ext:demo-ext:morning');
  assert.equal(res[1].extraPrompt, 'hello');
});

test('wake-scheduler-runtime recognizes ext: timer wake reasons and assigns priority', () => {
  assert.equal(isTimerWakeReason('ext:demo-ext:patrol'), true);
  assert.equal(isTimerWakeReason('ext:another:daily'), true);
  assert.equal(wakePriorityV2('ext:demo-ext:patrol'), 26);
});

test('createExtensionManager runHook("onTick") works in both sandbox and in-process modes', async () => {
  for (const sandbox of [true, false]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hakimi-ext-tick-${sandbox ? 'sb' : 'in'}-`));
    const extDir = path.join(tmpDir, 'extensions');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    try {
      // Zero-cost check when no extension registers onTick
      fs.writeFileSync(path.join(extDir, 'no-tick.mjs'), `
        export default {
          id: 'no-tick',
          name: 'No Tick',
          commands: { '/ping': () => ({ handled: true, reply: 'pong' }) },
        };
      `);
      const mgrEmpty = createExtensionManager({ extensionsDir: extDir, stateDir, sandbox });
      try {
        await mgrEmpty.init();
        assert.equal(await mgrEmpty.hasHook('onTick'), false);
        const emptyRes = await mgrEmpty.runHook('onTick', { nowMs: 1000, minuteKey: '2026-12-18 09:00', ownerQQ: '10001' });
        assert.deepEqual(emptyRes, { blocked: false, skip: false, replies: [], deliveries: [], wakes: [] });
      } finally {
        await mgrEmpty.close?.();
      }

      // Register two tick plugins + one failing tick plugin
      fs.writeFileSync(path.join(extDir, 'tick-a.mjs'), `
        export default {
          id: 'tick-a',
          name: 'Tick A',
          hooks: {
            onTick: ({ minuteKey, ownerQQ }) => ({
              deliveries: [
                { target: 'owner_private', text: 'Report A ' + minuteKey + ' for ' + ownerQQ },
                { target: 'qq:group:999', text: 'Must be stripped' },
              ],
              wakes: [
                { reason: 'report', extraPrompt: 'Context from A' },
              ],
            }),
          },
        };
      `);
      fs.writeFileSync(path.join(extDir, 'tick-bad.mjs'), `
        export default {
          id: 'tick-bad',
          name: 'Tick Bad',
          hooks: {
            onTick: () => { throw new Error('boom'); },
          },
        };
      `);
      fs.writeFileSync(path.join(extDir, 'tick-b.mjs'), `
        export default {
          id: 'tick-b',
          name: 'Tick B',
          onTick: () => ({
            deliveries: [{ text: 'B1' }, { text: 'B2' }, { text: 'B3' }],
            wakes: [{ reason: 'b1' }, { reason: 'b2' }],
          }),
        };
      `);

      const mgr = createExtensionManager({ extensionsDir: extDir, stateDir, sandbox });
      try {
        await mgr.init();
        assert.equal(await mgr.hasHook('onTick'), true);
        const res = await mgr.runHook('onTick', {
          nowMs: 1797555600000,
          minuteKey: '2026-12-18 09:00',
          ownerQQ: '10001',
        });
        assert.equal(res.deliveries.length, 4);
        assert.equal(res.deliveries[0].extensionId, 'tick-a');
        assert.equal(res.deliveries[0].text, 'Report A 2026-12-18 09:00 for 10001');
        assert.equal(res.wakes.length, 3);
        assert.equal(res.wakes[0].reason, 'ext:tick-a:report');
        assert.equal(res.wakes[0].extraPrompt, 'Context from A');
        const badRec = mgr.list().find((e) => e.id === 'tick-bad');
        assert.equal(badRec.errorCount, 1);
      } finally {
        await mgr.close?.();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('validateExtensionImagePath enforces root boundary, traversal guard, and image magic bytes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-img-guard-'));
  const sandboxRoot = path.join(tmpDir, 'sandbox');
  const outsideRoot = path.join(tmpDir, 'outside');
  fs.mkdirSync(path.join(sandboxRoot, 'demo'), { recursive: true });
  fs.mkdirSync(outsideRoot, { recursive: true });

  try {
    const validPng = path.join(sandboxRoot, 'demo', 'poster.png');
    fs.writeFileSync(validPng, PNG_1X1_BUFFER);

    const fakePng = path.join(sandboxRoot, 'demo', 'fake.png');
    fs.writeFileSync(fakePng, Buffer.from('not-actually-a-png-file'));

    const outsidePng = path.join(outsideRoot, 'secret.png');
    fs.writeFileSync(outsidePng, PNG_1X1_BUFFER);

    const ok = validateExtensionImagePath(validPng, [sandboxRoot]);
    assert.equal(ok.ok, true);
    assert.ok(Buffer.isBuffer(ok.buffer));

    const trav = validateExtensionImagePath(path.join(sandboxRoot, 'demo', '..', '..', 'outside', 'secret.png'), [sandboxRoot]);
    assert.equal(trav.ok, false);
    assert.equal(trav.reason, 'outside_allowed_roots');

    const badMagic = validateExtensionImagePath(fakePng, [sandboxRoot]);
    assert.equal(badMagic.ok, false);
    assert.equal(badMagic.reason, 'invalid_image_magic');

    const wrongExt = validateExtensionImagePath(path.join(sandboxRoot, 'demo', 'file.txt'), [sandboxRoot]);
    assert.equal(wrongExt.ok, false);
    assert.equal(wrongExt.reason, 'unsupported_extension');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createExtensionScheduler dispatches deliveries, images, wakes, rate limits, and guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sched-e2e-'));
  const sandboxRoot = path.join(tmpDir, 'sandbox');
  fs.mkdirSync(sandboxRoot, { recursive: true });
  const goodImg = path.join(sandboxRoot, 'ok.png');
  fs.writeFileSync(goodImg, PNG_1X1_BUFFER);

  try {
    let nowMs = 1_797_555_600_000;
    let mode = 'reserved2';
    let paused = false;
    let ownerQQ = '20002';
    let nextTickOutput = { blocked: false, skip: false, replies: [], deliveries: [], wakes: [] };

    const sentTexts = [];
    const sentImages = [];
    const wakePrompts = [];
    const scheduledWakes = [];

    const scheduler = createExtensionScheduler({
      extensionManager: {
        hasHook: async () => true,
        runHook: async () => nextTickOutput,
      },
      getCfg: () => ({ ownerQQ, socialV2: { enabled: true } }),
      getCurrentMode: () => mode,
      getSocialV2: () => ({ paused }),
      isSessionAllowedInCurrentMode: () => true,
      hasKnownTokenFragment: (txt) => String(txt || '').includes('SECRET_TOKEN'),
      sendToQQ: async (key, text, opts) => sentTexts.push({ key, text, opts }),
      sendPrivateImage: async (key, payload) => sentImages.push({ key, ...payload }),
      setPendingScheduledWakePrompt: (key, reason, text) => wakePrompts.push({ key, reason, text }),
      scheduleWakeV2: (key, reason, delay) => scheduledWakes.push({ key, reason, delay }),
      allowedImageRoots: [sandboxRoot],
      nowFn: () => nowMs,
      limits: {
        maxDeliveriesPerHour: 2,
        maxDeliveriesPerDay: 3,
        maxWakesPerHour: 1,
        maxWakesPerDay: 2,
      },
    });

    // 1. Valid image + text delivery, invalid image fallback to text, token leak blocked, wake queued
    nextTickOutput = {
      deliveries: [
        { extensionId: 'ext-a', target: 'owner_private', text: 'poster caption', imagePath: goodImg },
        { extensionId: 'ext-b', target: 'owner_private', text: 'fallback text', imagePath: '/nonexistent/bad.png' },
        { extensionId: 'ext-c', target: 'owner_private', text: 'leak SECRET_TOKEN' },
      ],
      wakes: [
        { extensionId: 'ext-a', target: 'owner_private', reason: 'ext:ext-a:patrol', extraPrompt: 'Need care' },
        { extensionId: 'ext-b', target: 'owner_private', reason: 'ext:ext-b:bad', extraPrompt: 'SECRET_TOKEN' },
      ],
    };
    const r1 = await scheduler.runTick();
    assert.equal(r1.ran, true);
    assert.equal(r1.delivered, 2);
    assert.equal(r1.woken, 1);
    assert.equal(r1.blocked, 2);
    assert.equal(sentImages.length, 1);
    assert.equal(sentImages[0].key, 'qq:private:20002');
    assert.equal(sentImages[0].text, 'poster caption');
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0].text, 'fallback text');
    assert.deepEqual(wakePrompts, [{ key: 'qq:private:20002', reason: 'ext:ext-a:patrol', text: 'Need care' }]);
    assert.deepEqual(scheduledWakes, [{ key: 'qq:private:20002', reason: 'ext:ext-a:patrol', delay: 0 }]);

    // 2. Per-extension hourly quota enforcement (ext-a maxDeliveriesPerHour=2, maxWakesPerHour=1)
    nextTickOutput = {
      deliveries: [
        { extensionId: 'ext-a', target: 'owner_private', text: 'second ok' },
        { extensionId: 'ext-a', target: 'owner_private', text: 'third blocked by hourly cap' },
      ],
      wakes: [
        { extensionId: 'ext-a', target: 'owner_private', reason: 'ext:ext-a:second-wake', extraPrompt: 'blocked' },
      ],
    };
    const r2 = await scheduler.runTick();
    assert.equal(r2.delivered, 1);
    assert.equal(r2.woken, 0);
    assert.equal(r2.blocked, 2);

    // 3. Paused socialV2 blocks all deliveries and wakes
    paused = true;
    const r3 = await scheduler.runTick();
    assert.equal(r3.delivered, 0);
    assert.equal(r3.woken, 0);
    assert.equal(r3.blocked, 3);
    paused = false;

    // 4. Non-reserved2 mode allows deliveries (within quota) but blocks wakes
    nowMs += 3_700_000;
    mode = 'chat';
    nextTickOutput = {
      deliveries: [{ extensionId: 'ext-a', target: 'owner_private', text: 'chat mode ok' }],
      wakes: [{ extensionId: 'ext-a', target: 'owner_private', reason: 'ext:ext-a:w' }],
    };
    const r4 = await scheduler.runTick();
    assert.equal(r4.delivered, 1);
    assert.equal(r4.woken, 0);
    assert.equal(r4.blocked, 1);

    // 5. Daily cap kicks in after 3 deliveries for ext-a
    nowMs += 3_700_000;
    nextTickOutput = {
      deliveries: [{ extensionId: 'ext-a', target: 'owner_private', text: 'fourth blocked by daily cap' }],
      wakes: [],
    };
    const r5 = await scheduler.runTick();
    assert.equal(r5.delivered, 0);
    assert.equal(r5.blocked, 1);

    // 6. Start/stop timer lifecycle & re-entrancy guard
    let releaseSlowTick;
    const slowScheduler = createExtensionScheduler({
      extensionManager: {
        hasHook: async () => true,
        runHook: () => new Promise((resolve) => {
          releaseSlowTick = () => resolve({ deliveries: [], wakes: [] });
        }),
      },
      intervalMs: 10_000,
      initialDelayMs: 5000,
    });
    const pSlow = slowScheduler.runTick();
    await new Promise((r) => setTimeout(r, 10));
    const reentrant = await slowScheduler.runTick();
    assert.equal(reentrant.skipped, 'busy');
    releaseSlowTick();
    await pSlow;
    slowScheduler.start();
    slowScheduler.start();
    slowScheduler.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
