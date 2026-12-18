import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CODE_ROOT, ensureRuntimeInitialized } from '../src/runtime-paths.js';

const execFileAsync = promisify(execFile);
const pluginPath = path.join('cat-workspace', '.agents', 'plugins', 'qq-cat-runtime');
const lockError = (code = 'EBUSY') => Object.assign(new Error(code), { code });

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-init-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  ensureRuntimeInitialized(dataDir);
  return { dataDir, pluginDir: path.join(dataDir, pluginPath) };
}

test('unchanged guard and MCP files do not need a writable destination', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const copy = fs.copyFileSync;
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const failIfPluginWrite = (fn, index) => (...args) => {
    if (typeof args[index] === 'string' && path.dirname(args[index]) === pluginDir) throw lockError();
    return fn(...args);
  };
  t.mock.method(fs, 'copyFileSync', failIfPluginWrite(copy, 1));
  t.mock.method(fs, 'writeFileSync', failIfPluginWrite(write, 0));
  t.mock.method(fs, 'renameSync', failIfPluginWrite(rename, 1));
  assert.doesNotThrow(() => ensureRuntimeInitialized(dataDir));
});

test('temporary Windows sharing errors retry without partially replacing guard or MCP files', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const hooks = path.join(pluginDir, 'hooks.json');
  const mcp = path.join(pluginDir, 'mcp_config.json');
  const originalMcp = fs.readFileSync(mcp);
  const previous = '{"old":true}\n';
  fs.writeFileSync(hooks, previous);
  fs.writeFileSync(mcp, previous);
  const rename = fs.renameSync;
  const counts = new Map([[hooks, 0], [mcp, 0]]);
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (counts.has(dst)) {
      const n = counts.get(dst);
      counts.set(dst, n + 1);
      assert.equal(fs.readFileSync(dst, 'utf8'), previous);
      if (n < 2) throw lockError(n === 0 ? 'EBUSY' : 'EPERM');
    }
    return rename(src, dst);
  });
  ensureRuntimeInitialized(dataDir);
  assert.deepEqual([...counts.values()], [3, 3]);
  assert.deepEqual(fs.readFileSync(hooks), fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json')));
  assert.deepEqual(fs.readFileSync(mcp), originalMcp);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
});

test('an already-completed concurrent write is accepted, but a stale locked guard is not', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const hooks = path.join(pluginDir, 'hooks.json');
  const expected = fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json'));
  const stale = '{"stale":true}\n';
  fs.writeFileSync(hooks, stale);
  const rename = fs.renameSync;
  let competingWriterFinished = false;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst !== hooks) return rename(src, dst);
    calls++;
    if (competingWriterFinished) fs.writeFileSync(dst, expected);
    throw lockError('EACCES');
  });
  assert.throws(() => ensureRuntimeInitialized(dataDir), { code: 'EACCES' });
  assert.ok(calls > 1 && calls <= 5);
  assert.equal(fs.readFileSync(hooks, 'utf8'), stale);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));

  competingWriterFinished = true;
  calls = 0;
  ensureRuntimeInitialized(dataDir);
  assert.equal(calls, 1);
  assert.deepEqual(fs.readFileSync(hooks), expected);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
});

test('parallel process startup converges on complete runtime files and preserves user role cards', async (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const customRole = path.join(dataDir, 'roles', 'custom-role.md');
  fs.writeFileSync(customRole, 'Keep this role card\n');
  fs.rmSync(path.join(pluginDir, 'hooks.json'));
  fs.rmSync(path.join(pluginDir, 'mcp_config.json'));
  const moduleUrl = new URL('../src/runtime-paths.js', import.meta.url).href;
  const code = `import { ensureRuntimeInitialized } from ${JSON.stringify(moduleUrl)}; ensureRuntimeInitialized(process.argv[1]);`;
  await Promise.all(Array.from({ length: 6 }, () => execFileAsync(process.execPath, ['--input-type=module', '-e', code, dataDir], { timeout: 10_000 })));
  for (const name of ['plugin.json', 'hooks.json', 'guard-hook.mjs']) {
    assert.deepEqual(fs.readFileSync(path.join(pluginDir, name)), fs.readFileSync(path.join(CODE_ROOT, pluginPath, name)));
  }
  const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers.onebot.env.QQ_CAT_DATA_DIR, dataDir);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
  assert.equal(fs.readFileSync(customRole, 'utf8'), 'Keep this role card\n');
});

test('final-retry convergence succeeds when competing writer completes during last EBUSY attempt', (t) => {
  const { dataDir, pluginDir } = fixture(t);
  const hooks = path.join(pluginDir, 'hooks.json');
  const expected = fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json'));
  fs.writeFileSync(hooks, '{"stale":true}\n');
  const rename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst !== hooks) return rename(src, dst);
    calls += 1;
    if (calls === 5) fs.writeFileSync(dst, expected);
    throw lockError('EBUSY');
  });
  assert.doesNotThrow(() => ensureRuntimeInitialized(dataDir));
  assert.equal(calls, 5);
  assert.deepEqual(fs.readFileSync(hooks), expected);
  assert.ok(!fs.readdirSync(pluginDir).some(name => name.endsWith('.tmp')));
});

test('AGENTS.md legacy stock upgrade retries on transient EBUSY and leaves no temp files', (t) => {
  const { dataDir } = fixture(t);
  const catWs = path.join(dataDir, 'cat-workspace');
  const dstAgents = path.join(catWs, 'AGENTS.md');
  const stock = fs.readFileSync(path.join(CODE_ROOT, 'cat-workspace', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n');
  const legacyStock = stock
    .replace('# QQ 聊天助手', '# QQ 猫猫聊天助手')
    .replace('当前工作区仅用于 QQ 群与私聊中的聊天互动。', '你是运行在 QQ 群与私聊里的 **Gemini 猫系伙伴**。当前工作区是专用的 QQ 聊天隔离沙箱。')
    .replace('1. **未配置角色卡**：自然参与聊天，不另设固定身份、称呼或性格。', '1. **默认身份**：一只住在 QQ 群里的 Gemini 小猫（聪明、懒散、有点傲娇、懂梗、像真人群友一样自然聊天，不要每句硬加“喵～”装客服）。')
    .replace('（标记为「【角色卡】」「【角色卡 —— …】」或 `# 角色卡`）', '（以 `# 角色卡` 开头）');
  fs.writeFileSync(dstAgents, legacyStock, 'utf8');

  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === dstAgents) {
      attempts += 1;
      if (attempts <= 2) throw lockError('EBUSY');
    }
    return rename(src, dst);
  });

  ensureRuntimeInitialized(dataDir);
  assert.equal(attempts, 3);
  assert.equal(fs.readFileSync(dstAgents, 'utf8').replace(/\r\n/g, '\n'), stock);
  assert.ok(!fs.readdirSync(catWs).some(name => name.endsWith('.tmp')));
});

test('parallel cold-start initialization on empty dataDir converges cleanly without temp leaks', async (t) => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-cold-init-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const moduleUrl = new URL('../src/runtime-paths.js', import.meta.url).href;
  const code = `import { ensureRuntimeInitialized } from ${JSON.stringify(moduleUrl)}; ensureRuntimeInitialized(process.argv[1]);`;
  await Promise.all(
    Array.from({ length: 6 }, () => execFileAsync(process.execPath, ['--input-type=module', '-e', code, emptyDir], { timeout: 10_000 })),
  );

  const cfg = JSON.parse(fs.readFileSync(path.join(emptyDir, 'config.json'), 'utf8'));
  assert.ok(Number.isInteger(cfg.consolePort));
  const roleState = JSON.parse(fs.readFileSync(path.join(emptyDir, 'state', 'current-role.json'), 'utf8'));
  assert.ok(typeof roleState.role === 'string' && roleState.role.length > 0);
  const modeState = JSON.parse(fs.readFileSync(path.join(emptyDir, 'state', 'mode.json'), 'utf8'));
  assert.equal(modeState.mode, 'reserved2');
  const pluginDir = path.join(emptyDir, pluginPath);
  const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers.onebot.env.QQ_CAT_DATA_DIR, emptyDir);
  assert.equal(
    fs.readFileSync(path.join(emptyDir, 'cat-workspace', 'AGENTS.md'), 'utf8'),
    fs.readFileSync(path.join(CODE_ROOT, 'cat-workspace', 'AGENTS.md'), 'utf8'),
  );
  assert.deepEqual(
    fs.readFileSync(path.join(pluginDir, 'hooks.json')),
    fs.readFileSync(path.join(CODE_ROOT, pluginPath, 'hooks.json')),
  );
  for (const dir of [
    emptyDir,
    path.join(emptyDir, 'state'),
    path.join(emptyDir, 'roles'),
    path.join(emptyDir, 'assets'),
    path.join(emptyDir, 'cat-workspace'),
    pluginDir,
  ]) {
    assert.ok(!fs.readdirSync(dir).some(name => name.endsWith('.tmp')), `unexpected .tmp file in ${dir}`);
  }
});
