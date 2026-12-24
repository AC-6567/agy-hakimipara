import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildExternalSystemInstruction } from '../src/external-chat-backend.js';
import { CODE_ROOT, ensureRuntimeInitialized } from '../src/runtime-paths.js';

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
const prev28MbStock = stock.replace(
  '原片 ≤14MB 零转码直存，超限自动压至 ≤14MB',
  '原片 ≤28MB 零转码直存',
);

function seed(t, legacy = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-neutral-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const workspaceDir = path.join(root, 'cat-workspace');
  const prompt = path.join(workspaceDir, 'AGENTS.md');
  fs.mkdirSync(workspaceDir);
  if (legacy !== null) fs.writeFileSync(prompt, legacy);
  return { root, workspaceDir, prompt };
}

test('fresh runtime and external API fallback do not force a Gemini cat persona', (t) => {
  const { root, workspaceDir, prompt } = seed(t);
  ensureRuntimeInitialized(root);
  const current = fs.readFileSync(prompt, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(current, stock);
  for (const text of [current, buildExternalSystemInstruction({ workspaceDir }), buildExternalSystemInstruction()]) {
    assert.doesNotMatch(text, /Gemini (?:小猫|猫系)|猫系聊天伙伴/);
    assert.match(text, /不另设固定身份/);
    assert.match(text, /安全红线/);
    assert.match(text, /角色卡/);
  }
});

test('startup replaces the exact old stock prompt and preserves custom role and selection', (t) => {
  assert.equal(createHash('sha256').update(legacyStock).digest('hex'), 'cd3ac4a9039b4b08c296ef3d3560fbc956acd5b9c63d31a22b1d03eea0ac02a6');
  const { root, prompt, workspaceDir } = seed(t, '\uFEFF' + legacyStock.replace(/\n/g, '\r\n'));
  const customCard = path.join(root, 'roles', '我的角色.md');
  const selection = path.join(root, 'state', 'current-role.json');
  fs.mkdirSync(path.dirname(customCard));
  fs.mkdirSync(path.dirname(selection));
  fs.writeFileSync(customCard, '# 我的角色\n保持这份人物设定');
  fs.writeFileSync(selection, '{"role":"我的角色","mode":"active"}');
  ensureRuntimeInitialized(root);
  ensureRuntimeInitialized(root);
  assert.equal(fs.readFileSync(prompt, 'utf8').replace(/\r\n/g, '\n'), stock);
  assert.equal(fs.readFileSync(customCard, 'utf8'), '# 我的角色\n保持这份人物设定');
  assert.equal(fs.readFileSync(selection, 'utf8'), '{"role":"我的角色","mode":"active"}');
  assert.doesNotMatch(buildExternalSystemInstruction({ workspaceDir }), /Gemini (?:小猫|猫系)/);

  assert.equal(createHash('sha256').update(prev28MbStock).digest('hex'), '497d25f60be9e1de22882ac57c641c58ba30f4cd36ba13905a345229a65bee73');
  const upgraded28 = seed(t, prev28MbStock);
  ensureRuntimeInitialized(upgraded28.root);
  assert.equal(fs.readFileSync(upgraded28.prompt, 'utf8').replace(/\r\n/g, '\n'), stock);
});

test('a manually edited prompt or an explicitly saved preset is not overwritten', (t) => {
  const custom = legacyStock + '\n管理员自定义人设。\n';
  const manual = seed(t, custom);
  ensureRuntimeInitialized(manual.root);
  assert.equal(fs.readFileSync(manual.prompt, 'utf8'), custom);
  const saved = seed(t, legacyStock);
  const backups = path.join(saved.root, 'state', 'preset-backups');
  fs.mkdirSync(backups, { recursive: true });
  fs.writeFileSync(path.join(backups, 'qq-chat-v2.AGENTS.md.20261217'), '原始设置');
  ensureRuntimeInitialized(saved.root);
  assert.equal(fs.readFileSync(saved.prompt, 'utf8'), legacyStock);
});
