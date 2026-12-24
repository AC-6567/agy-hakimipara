import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SELF_UPDATE_LOCK_FILE,
  acquireSelfUpdateLock,
  performOnlineUpdate,
  releaseSelfUpdateLock,
} from '../src/self-updater.js';
import { createConsoleDriftWatchdog } from '../src/mcp-console-app.js';
import { isCodeDirMutating } from '../src/bridge-lifecycle.js';
import { isLiveSelfUpdateLock } from '../sidecars/cat_studio/main.mjs';

test('Issue #85: ITEMS_TO_SYNC writes package.json and plugin.json after code directories', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'self-updater.js'), 'utf8');
  const m = src.match(/const ITEMS_TO_SYNC = \[([\s\S]*?)\];/);
  assert.ok(m, 'ITEMS_TO_SYNC must exist');
  const items = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  const pkgIdx = items.indexOf('package.json');
  const pluginIdx = items.indexOf('plugin.json');
  assert.ok(pkgIdx >= 0 && pluginIdx >= 0, 'ITEMS_TO_SYNC must include package.json and plugin.json');
  for (const dir of ['src', 'public', 'scripts', 'sidecars']) {
    const dirIdx = items.indexOf(dir);
    assert.ok(dirIdx >= 0, `ITEMS_TO_SYNC must include ${dir}`);
    assert.ok(pkgIdx > dirIdx, `package.json (${pkgIdx}) must be synced after ${dir} (${dirIdx})`);
    assert.ok(pluginIdx > dirIdx, `plugin.json (${pluginIdx}) must be synced after ${dir} (${dirIdx})`);
  }
});

test('Issue #85: acquireSelfUpdateLock / releaseSelfUpdateLock & isLiveSelfUpdateLock lifecycle', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue85-'));
  try {
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);

    const lockPath = acquireSelfUpdateLock(tmpDir, { version: '4.1.8', commitSha: 'abc1234' });
    assert.equal(lockPath, path.join(tmpDir, SELF_UPDATE_LOCK_FILE));
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(isLiveSelfUpdateLock(tmpDir), true);

    const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(payload.pid, process.pid);
    assert.equal(payload.version, '4.1.8');

    // stale lock should not be treated as live
    assert.equal(isLiveSelfUpdateLock(tmpDir, payload.startedAt + 10 * 60_000), false);

    // dead PID lock should not be treated as live
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: Date.now() }), 'utf8');
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);

    // releaseSelfUpdateLock should NOT delete another PID's lock
    releaseSelfUpdateLock(tmpDir);
    assert.equal(fs.existsSync(lockPath), true);

    // acquiring over dead PID succeeds and records current PID
    acquireSelfUpdateLock(tmpDir, { version: '4.1.8' });
    assert.equal(isLiveSelfUpdateLock(tmpDir), true);

    releaseSelfUpdateLock(tmpDir);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #85: cat_studio drift check skips recycle when self-update lock is live', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
  assert.match(src, /const selfUpdating = isLiveSelfUpdateLock\(CODE_ROOT\);/);
  assert.match(src, /if \(!installingDeps && !selfUpdating && managedChild/);
});

test('Issue #85: fresh sidecar defers bridge restart while update lock is live', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
  const start = src.indexOf('  const ensureBackendAlive = async');
  const end = src.indexOf('\n  for (const stream', start);
  assert.ok(start >= 0 && end > start);
  const init = new Function('mocks', `
    const { path, isCodeDirMutating, isLiveSelfUpdateLock, isTcpPortOpen, probeBridgeVersionInfo, recycleRunningBridge } = mocks;
    const CODE_ROOT = 'code';
    const sidecarPort = 3130;
    const readBridgePort = () => 3120;
    const resolveDataDir = () => 'data';
    const computeBridgeCodeFingerprint = () => 'disk';
    const readConsoleToken = () => '';
    const isVerifiedBridgeLockPid = () => ({ verified: true });
    const writeSidecarGuardianStamp = () => {};
    let initialBootPending = true;
    let shuttingDown = false;
    let bootPromise = null;
    ${src.slice(start, end)}
    return ensureBackendAlive;
  `);

  let locked = true;
  let lockDuringProbe = true;
  let probes = 0;
  let restarts = 0;
  const ensureBackendAlive = init({
    path,
    isCodeDirMutating: () => locked,
    isLiveSelfUpdateLock: () => locked,
    isTcpPortOpen: async () => true,
    probeBridgeVersionInfo: async () => {
      probes++;
      locked = lockDuringProbe;
      return null;
    },
    recycleRunningBridge: async () => { restarts++; },
  });

  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 0);
  assert.equal(restarts, 0);
  locked = false;
  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 1);
  assert.equal(restarts, 0);
  locked = false;
  lockDuringProbe = false;
  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 2);
  assert.equal(restarts, 1);
});

function seedMinimalUpdateDir(dir, version = '4.1.12') {
  fs.mkdirSync(path.join(dir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'agy-hakimipara', version, dependencies: { zod: '^4.6.7' } }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'agy-hakimipara', version }), 'utf8');
  for (const rel of [
    ['src', 'bridge.js'],
    ['src', 'codex-imagegen.js'],
    ['src', 'mcp-onebot-safe.js'],
    ['src', 'mcp-console-app.js'],
    ['sidecars', 'cat_studio', 'main.mjs'],
    ['public', 'console.html'],
  ]) {
    const p = path.join(dir, ...rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `// ${version}\n`, 'utf8');
  }
}

test('Issue #85: performOnlineUpdate acquires and always releases .self-update.lock on success and rollback', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue85-e2e-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

  const dstDir = path.join(tmpRoot, 'installed');
  const stageSrc = path.join(tmpRoot, 'upstream');
  seedMinimalUpdateDir(dstDir, '4.1.11');
  seedMinimalUpdateDir(stageSrc, '4.1.12');

  let lockSeenDuringSync = false;
  let liveSeenDuringSync = false;
  const res = await performOnlineUpdate({
    codeRoot: dstDir,
    targetPluginDir: dstDir,
    sourceTarballDir: stageSrc,
    _beforeFinalizeTestHook: async ({ dstDir: target }) => {
      lockSeenDuringSync = fs.existsSync(path.join(target, SELF_UPDATE_LOCK_FILE));
      liveSeenDuringSync = isLiveSelfUpdateLock(target);
    },
  });
  assert.equal(res.ok, true);
  assert.equal(lockSeenDuringSync, true);
  assert.equal(liveSeenDuringSync, true);
  assert.equal(fs.existsSync(path.join(dstDir, SELF_UPDATE_LOCK_FILE)), false);
  assert.equal(isLiveSelfUpdateLock(dstDir), false);
  assert.equal(isCodeDirMutating(dstDir), false);

  const stageNext = path.join(tmpRoot, 'upstream-fail');
  seedMinimalUpdateDir(stageNext, '4.1.13');
  let lockSeenBeforeRollback = false;
  await assert.rejects(
    () => performOnlineUpdate({
      codeRoot: dstDir,
      targetPluginDir: dstDir,
      sourceTarballDir: stageNext,
      _beforeFinalizeTestHook: async ({ dstDir: target }) => {
        lockSeenBeforeRollback = isLiveSelfUpdateLock(target);
        throw new Error('simulated failure before finalize');
      },
    }),
    /simulated failure before finalize/,
  );
  assert.equal(lockSeenBeforeRollback, true);
  assert.equal(fs.existsSync(path.join(dstDir, SELF_UPDATE_LOCK_FILE)), false);
  assert.equal(isLiveSelfUpdateLock(dstDir), false);
});

test('Issue #85: createConsoleDriftWatchdog defers during active update and recycles after lock clears', async () => {
  let updating = true;
  let recycledCount = 0;
  const wd = createConsoleDriftWatchdog({
    bootFingerprint: { version: '4.1.11', selfSha: 'oldsha' },
    readFingerprint: () => ({ version: '4.1.12', selfSha: 'newsha' }),
    getActiveCount: () => 0,
    getLastActivityAt: () => 0,
    isUpdateInProgress: () => updating,
    nowFn: () => 60_000,
    idleGraceMs: 12_000,
    minSettleTicks: 2,
    onRecycle: async () => { recycledCount += 1; },
  });

  assert.deepEqual(await wd.check(), { action: 'deferred_updating' });
  assert.deepEqual(await wd.check(), { action: 'deferred_updating' });
  assert.equal(recycledCount, 0);

  updating = false;
  const s1 = await wd.check();
  assert.equal(s1.action, 'settling');
  assert.equal(s1.ticks, 1);
  const s2 = await wd.check();
  assert.equal(s2.action, 'recycled');
  assert.equal(recycledCount, 1);
});

test('Issue #85: mcp-console-app guards hot-load and bridge lifecycle checks with isCodeDirMutating', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-console-app.js'), 'utf8');
  assert.match(src, /async function loadHotDiskSelfModule\(\)\s*\{\s*if \(IS_HOT_IMPORT \|\| isCodeDirMutating\(CODE_ROOT\)\) return null;/);
  const guardHits = src.match(/if \(isCodeDirMutating\(CODE_ROOT\)\) return port;/g) || [];
  assert.ok(guardHits.length >= 6, `expected >= 6 ensureBridgeRunning mutation guards, got ${guardHits.length}`);
});

test('Issue #85+: install-manifest parity across install-local.mjs and self-updater.js', async () => {
  const { ITEMS_TO_SYNC: manifestItems, PRE_MANIFEST_SYNC_ITEMS, REQUIRED_RUNTIME_FILES } = await import('../src/install-manifest.js');
  const { MANIFEST_ITEMS_TO_SYNC, REQUIRED_VERIFY_FILES } = await import('../src/self-updater.js');
  assert.deepEqual(MANIFEST_ITEMS_TO_SYNC, manifestItems);
  assert.deepEqual(REQUIRED_VERIFY_FILES, REQUIRED_RUNTIME_FILES);
  assert.equal(PRE_MANIFEST_SYNC_ITEMS.includes('package.json'), false);
  assert.equal(PRE_MANIFEST_SYNC_ITEMS.includes('plugin.json'), false);
  assert.equal(manifestItems.at(-2), 'package.json');
  assert.equal(manifestItems.at(-1), 'plugin.json');
});
