import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  authorizeGeneratedImageTask,
  clearGeneratedImageTasksForTest,
  recordGenerated,
  rememberGeneratedCallTask,
  takeGeneratedCallTask,
  verifyGeneratedImageResend,
} from '../src/generated-preview.js';
import { syncWakeImageTaskLease } from '../src/v2-hybrid-speedup.js';

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x50,
  0x0f, 0x00, 0x04, 0x85, 0x01, 0x80, 0x84, 0xa9,
  0x8c, 0x21, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writePng(filePath, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, TINY_PNG);
  if (Number.isFinite(mtimeMs)) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return fs.realpathSync(filePath);
}

test('Issue #165: same-group multi-user image tasks and artifacts stay strictly isolated across cat-workspace and shared brain conv dir', () => {
  clearGeneratedImageTasksForTest();
  const tmpRoot = makeTempDir('hakimi-165-multi-');
  const brainRoot = path.join(tmpRoot, '.gemini', 'antigravity', 'brain');
  const convId = 'shared-group-conv-1';
  const baseNow = Date.now();
  const key = 'qq:group:900100';

  try {
    const wsA = writePng(path.join(tmpRoot, 'cat-workspace', 'user_a_panel.png'), baseNow);
    const wsB = writePng(path.join(tmpRoot, 'cat-workspace', 'user_b_panel.png'), baseNow + 100);
    const brainA = writePng(path.join(brainRoot, convId, 'brain_a.png'), baseNow + 200);
    const brainB = writePng(path.join(brainRoot, convId, 'brain_b.png'), baseNow + 300);
    const brainUnrecorded = writePng(path.join(brainRoot, convId, 'brain_unrecorded.png'), baseNow + 400);

    // 1) cat-workspace isolation with explicit taskId + requesterUserIds
    const taskA = authorizeGeneratedImageTask({
      key,
      requesterUserIds: ['10001'],
      conversationId: convId,
      now: baseNow,
    });
    const taskB = authorizeGeneratedImageTask({
      key,
      requesterUserIds: ['10002'],
      conversationId: convId,
      now: baseNow + 50,
    });
    assert.ok(taskA?.id && taskB?.id && taskA.id !== taskB.id, 'each authorized image task must have a unique taskId');

    recordGenerated(tmpRoot, key, `saved ${wsA}`, baseNow + 100, {
      taskId: taskA.id,
      requesterUserIds: ['10001'],
    });
    recordGenerated(tmpRoot, key, `saved ${wsB}`, baseNow + 150, {
      taskId: taskB.id,
      requesterUserIds: ['10002'],
    });

    assert.equal(verifyGeneratedImageResend({ file: wsA, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 200 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: wsB, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 200 }).allowed, true);

    const aResendB = verifyGeneratedImageResend({ file: wsB, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 200 });
    assert.equal(aResendB.allowed, false);
    assert.equal(aResendB.code, 'resend_unbound_artifact');

    const bResendA = verifyGeneratedImageResend({ file: wsA, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 200 });
    assert.equal(bResendA.allowed, false);
    assert.equal(bResendA.code, 'resend_unbound_artifact');

    // 2) Shared brain/<convId> directory isolation: receipt mismatch must NOT fall through to directory+mtime fallback
    recordGenerated(tmpRoot, key, `saved ${brainA}`, baseNow + 220, {
      taskId: taskA.id,
      requesterUserIds: ['10001'],
    });
    recordGenerated(tmpRoot, key, `saved ${brainB}`, baseNow + 320, {
      taskId: taskB.id,
      requesterUserIds: ['10002'],
    });

    assert.equal(verifyGeneratedImageResend({ file: brainA, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: brainB, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 }).allowed, true);

    const aResendBrainB = verifyGeneratedImageResend({ file: brainB, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 });
    assert.equal(aResendBrainB.allowed, false);
    assert.equal(aResendBrainB.code, 'resend_unbound_artifact');

    const bResendBrainA = verifyGeneratedImageResend({ file: brainA, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 });
    assert.equal(bResendBrainA.allowed, false);
    assert.equal(bResendBrainA.code, 'resend_unbound_artifact');

    // 3) Competing active tasks from different requesters must disable loose brain/<convId> mtime fallback for unrecorded files
    const aResendUnrecorded = verifyGeneratedImageResend({ file: brainUnrecorded, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 });
    assert.equal(aResendUnrecorded.allowed, false);
    assert.equal(aResendUnrecorded.code, 'resend_unbound_artifact');

    // 4) Owner override still works across tasks
    assert.equal(verifyGeneratedImageResend({ file: brainB, key, requesterUserIds: ['99999'], isOwner: true, brainRoots: [brainRoot], conversationId: convId, now: baseNow + 500 }).allowed, true);

    // 5) Legacy recordGenerated without meta binds ONLY to the single latest active task (never broadcasts to older task)
    const wsLegacy = writePng(path.join(tmpRoot, 'cat-workspace', 'legacy_latest.png'), baseNow + 550);
    recordGenerated(tmpRoot, key, `saved ${wsLegacy}`, baseNow + 560);
    assert.equal(verifyGeneratedImageResend({ file: wsLegacy, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 600 }).allowed, true);
    const aResendLegacy = verifyGeneratedImageResend({ file: wsLegacy, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 600 });
    assert.equal(aResendLegacy.allowed, false);
    assert.equal(aResendLegacy.code, 'resend_unbound_artifact');

    // 6) recordGenerated with requesterUserIds (no taskId) binds to matching requester's task, not newer unrelated task
    const wsForA = writePng(path.join(tmpRoot, 'cat-workspace', 'match_by_uid_a.png'), baseNow + 610);
    recordGenerated(tmpRoot, key, `saved ${wsForA}`, baseNow + 620, { requesterUserIds: ['10001'] });
    assert.equal(verifyGeneratedImageResend({ file: wsForA, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 650 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: wsForA, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 650 }).allowed, false);

    // 7) Empty string meta.taskId falls back cleanly to activeTask.taskId / lease.imageTaskId
    const wsEmptyTaskId = writePng(path.join(tmpRoot, 'cat-workspace', 'empty_task_id_fallback.png'), baseNow + 660);
    recordGenerated(tmpRoot, key, `saved ${wsEmptyTaskId}`, baseNow + 670, {
      taskId: '',
      activeTask: { taskId: taskA.id, requesterUserIds: ['10001'], expiresAt: taskA.expiresAt },
      lease: { imageTaskId: taskB.id, imageGenUserIds: ['10002'], expiresAt: taskB.expiresAt },
    });
    assert.equal(verifyGeneratedImageResend({ file: wsEmptyTaskId, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 700 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: wsEmptyTaskId, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 700 }).allowed, false);

    // 8) Expired task A + active task B: user A cannot resend B's artifact nor A's expired task
    const expiredCheck = verifyGeneratedImageResend({
      file: wsB,
      key,
      requesterUserIds: ['10001'],
      brainRoots: [brainRoot],
      conversationId: convId,
      now: baseNow + 600_001,
    });
    assert.equal(expiredCheck.allowed, false);
    assert.equal(expiredCheck.code, 'resend_requester_mismatch');
    assert.equal(
      verifyGeneratedImageResend({
        file: wsB,
        key,
        requesterUserIds: ['10002'],
        brainRoots: [brainRoot],
        conversationId: convId,
        now: baseNow + 600_001,
      }).allowed,
      true,
    );

    // 9) callId snapshot preserves User A attribution even if User B overwrites activeTask before tool/result arrives
    const snapImgA = writePng(path.join(tmpRoot, 'cat-workspace', 'snapshot_a.png'), baseNow + 710);
    const snapTaskA = authorizeGeneratedImageTask({ key, requesterUserIds: ['10001'], conversationId: convId, now: baseNow + 700 });
    const snapTaskB = authorizeGeneratedImageTask({ key, requesterUserIds: ['10002'], conversationId: convId, now: baseNow + 705 });
    rememberGeneratedCallTask('sess-1:call-a', {
      activeTask: { taskId: snapTaskA.id, requesterUserIds: ['10001'], expiresAt: snapTaskA.expiresAt },
      lease: { imageTaskId: snapTaskB.id, imageGenUserIds: ['10002'], expiresAt: snapTaskB.expiresAt },
    }, baseNow + 706);
    const consumedMeta = takeGeneratedCallTask('sess-1:call-a');
    assert.equal(consumedMeta?.taskId, snapTaskA.id);
    assert.equal(takeGeneratedCallTask('sess-1:call-a'), null, 'takeGeneratedCallTask must consume snapshot entry once');
    recordGenerated(tmpRoot, key, `saved ${snapImgA}`, baseNow + 720, consumedMeta);
    assert.equal(verifyGeneratedImageResend({ file: snapImgA, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 730 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: snapImgA, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 730 }).allowed, false);

    // 10) strictBinding with empty task metadata must NOT hijack User A's earlier active task
    const strictEmptyImg = writePng(path.join(tmpRoot, 'cat-workspace', 'strict_empty.png'), baseNow + 740);
    recordGenerated(tmpRoot, key, `saved ${strictEmptyImg}`, baseNow + 745, { activeTask: null, lease: null, strictBinding: true });
    assert.equal(verifyGeneratedImageResend({ file: strictEmptyImg, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 750 }).allowed, false);
    assert.equal(verifyGeneratedImageResend({ file: strictEmptyImg, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 750 }).allowed, false);

    // 11) bootstrap turn with explicit imageGenUserIds creates a fresh distinct task bound to User B
    const bootTaskB = syncWakeImageTaskLease({
      key,
      intentSniff: { needsImageGen: true, imageGenUserIds: ['10002'] },
      imagegenAllowed: true,
      conversationId: convId,
      triggerUserId: '10002',
      now: baseNow + 760,
    });
    assert.ok(bootTaskB?.id && bootTaskB.id !== snapTaskA.id);
    const bootImgB = writePng(path.join(tmpRoot, 'cat-workspace', 'boot_b.png'), baseNow + 765);
    recordGenerated(tmpRoot, key, `saved ${bootImgB}`, baseNow + 770, {
      activeTask: { taskId: bootTaskB.id, requesterUserIds: [...bootTaskB.requesterSet], expiresAt: bootTaskB.expiresAt },
      strictBinding: true,
    });
    assert.equal(verifyGeneratedImageResend({ file: bootImgB, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 780 }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: bootImgB, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 780 }).allowed, false);

    // 12) Evicted callId snapshot (>256 entries) + strictBinding fallback must NOT bind to newer User B task
    rememberGeneratedCallTask('sess-evict:call-old', {
      activeTask: { taskId: snapTaskA.id, requesterUserIds: ['10001'], expiresAt: snapTaskA.expiresAt },
    }, baseNow + 785);
    for (let i = 0; i < 257; i += 1) {
      rememberGeneratedCallTask(`sess-evict:fill-${i}`, {
        activeTask: { taskId: snapTaskB.id, requesterUserIds: ['10002'], expiresAt: snapTaskB.expiresAt },
      }, baseNow + 786);
    }
    const evictedMeta = takeGeneratedCallTask('sess-evict:call-old');
    assert.equal(evictedMeta, null, 'oldest callId snapshot must be evicted past 256 entries');
    const evictedImg = writePng(path.join(tmpRoot, 'cat-workspace', 'evicted_old.png'), baseNow + 790);
    recordGenerated(tmpRoot, key, `saved ${evictedImg}`, baseNow + 795, evictedMeta || { strictBinding: true });
    const evA = verifyGeneratedImageResend({ file: evictedImg, key, requesterUserIds: ['10001'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 800 });
    const evB = verifyGeneratedImageResend({ file: evictedImg, key, requesterUserIds: ['10002'], brainRoots: [brainRoot], conversationId: convId, now: baseNow + 800 });
    assert.equal(evA.allowed, false);
    assert.equal(evA.code, 'resend_unbound_artifact');
    assert.equal(evB.allowed, false);
    assert.equal(evB.code, 'resend_unbound_artifact');
  } finally {
    clearGeneratedImageTasksForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});
