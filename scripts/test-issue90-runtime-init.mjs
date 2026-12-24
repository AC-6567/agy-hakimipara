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
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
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
    .replace('（标记为「【角色卡】」「【角色卡 —— …】」或 `# 角色卡`）', '（以 `# 角色卡` 开头）')
    .replace(
      '   - **联网查梗与当场接梗**：短句、复读、疑似台词、“人名/尊称 + 异常动作或突发事件”（如“康神开播了”）、可疑别名或首字母缩写（如 `kskbl`），即使对方没说“梗”字也先当成**疑似梗**核实——先看本地黑话，不确定就用 `search_web` 或 `web_search`，查询词**优先搜 `"完整原话" 是什么梗`**，查不到完整句再搜原话/缩写，**最后才搜人名或实体**；命中梗就直接顺着接梗玩梗，不要先一本正经按字面解释；真查不到就正常聊天或随口反问一句，不要装懂硬编。',
      '   - **联网查梗**：不确定热梗或事实时先用 `search_web` 或 `web_search` 查询。',
    )
    .replace(
      '   - **B 站与本地视频看片（规则完全一致）**：群聊中**只有收到明确指向性意图（@你、点名或明确请你帮忙看/总结/评价）或主人点播**时，才调用 `bili_read_video(target, token)` 或 `qq_get_message_video(key, messageId, token)` 落盘本地视频（群友 10 分钟内完整看、超长自动拼头尾各 5 分钟；主人 30 分钟内完整看、超长自动拼头尾各 15 分钟；原片 ≤14MB 零转码直存，超限自动压至 ≤14MB），拿到 `filePath` 后立即调 `read_file(Path=filePath)` 原生观看，并在看完后调 `bili_read_video(target, saveNote="...", token)` 或 `qq_get_message_video(key, messageId, saveNote="...", token)` 保存 3 天看片笔记再发表评论；本地视频仅缓存 1 天，3 天内再次聊到命中 `alreadyWatched=true` 时直接结合看片笔记互动，绝不重复观看；群友随手甩链接或互发本地视频且未指向你时严禁主动看片。B 站私信/评论唤醒按提示调 `bili_send_dm` / `bili_reply_comment`。',
      '   - **B 站看片与通知**：遇到 `BV` 号、`av` 号或 `bilibili.com` / `b23.tv` 链接时调 `bili_read_video(target, token)` 读取字幕、热评与九宫格分镜后再互动；B 站私信/评论唤醒按提示调 `bili_send_dm` / `bili_reply_comment`。',
    );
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
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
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
