import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { settings, createChatBots, telegramMessage, discordMessage } from '../src/chat-bots.js';
import { createSharedMemoryAndGenericRoutes } from '../src/routes/shared-memory.js';
import { atomicWriteJson, readConfigObject } from '../src/bridge/bootstrap-fs-and-lock.js';

const token = '9:' + 'x'.repeat(30);
const tg = { enabled: true, token, groups: '-1', dm: true, users: '3' };
const dc = { ...tg, token: token.slice(2), groups: '1', guilds: '8' };

test('default off, deny empty allowlists, retain credentials only when requested', () => {
  assert.equal(settings('discord', {}).enabled, false);
  assert.throws(() => settings('telegram', { enabled: true, token }));
  assert.throws(() => settings('telegram', { ...tg, groups: '1' }));
  assert.equal(settings('telegram', { token: '' }, tg).token, token);
  assert.equal(settings('telegram', { clearToken: true }, tg).token, '');
});

test('platform events ignore bots, recognize direct mentions and preserve topics', () => {
  const m = { text: '/ask@cat hello', entities: [{ type: 'bot_command', offset: 0, length: 8 }],
    is_topic_message: true, message_thread_id: 42, chat: { type: 'supergroup', id: -1 }, from: { id: 3 } };
  const msg = telegramMessage(m, { id: 9, username: 'Cat' });
  assert.equal(msg.addressed, true);
  assert.equal(msg.thread, 42);
  assert.equal(telegramMessage({ ...m, from: { is_bot: true } }, {}), undefined);
  const d = { content: '<@!9> hello', author: { id: '3' }, guildId: '8', channelId: '1', mentions: {} };
  assert.equal(discordMessage(d, { id: '9' }).text, 'hello');
  assert.equal(discordMessage(d, { id: '9' }).addressed, true);
  assert.equal(discordMessage({ ...d, webhookId: '1' }, {}), undefined);
});

test('independent sessions, scoped access, deduplication and cancellation', async () => {
  const events = {}, sessions = [], sent = [];
  const listen = k => async (_, signal, receive) => { events[k] = receive; };
  const bots = createChatBots({ connect: { telegram: listen('t'), discord: listen('d') },
    reply: async m => { sessions.push(m.sessionKey); return { ok: true, replyText: m.text }; } });
  bots.apply('discord', settings('discord', dc));
  bots.apply('telegram', settings('telegram', tg));
  const m = { text: 'hi', id: 1, bot: 9, chat: '3', user: '3' };
  const send = s => sent.push(s);
  events.d({ ...m, user: '7' }, send);
  events.d({ ...m, group: true, addressed: true, chat: '1', guild: '7' }, send);
  events.t({ ...m, group: true, chat: -1 }, send);
  events.t(m, send);
  events.t(m, send);
  events.d(m, send);
  events.t({ ...m, group: true, chat: -1, thread: 42, addressed: true }, send);
  events.t({ ...m, id: 2, text: token }, send);
  await tick();
  assert.equal(sent.length, 3);
  assert.equal(new Set(sessions).size, 3);
  assert.match(sessions[2], /:42$/);
  events.d({ ...m, id: 3 }, send);
  bots.close();
  await tick();
  assert.equal(sent.length, 3);
});

test('admin API persists settings without returning tokens and rejects agent access', async t => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-bots-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const bots = { apply() {}, status: () => 'test' };
  const route = createSharedMemoryAndGenericRoutes({ ROOT, getCfg: () => ({}), atomicWriteJson,
    readConfigObject, genericAdapter: { bots } });
  async function request(method, headers = {}, body = tg) {
    let result;
    await route({ method, headers }, null, new URL('http://localhost/api/generic/admin/telegram'),
      { readBody: async () => body, sendJson: r => { result = r; } });
    assert.ok(!JSON.stringify(result).includes(token));
    return result;
  }
  assert.equal((await request('POST', { 'x-agent-token': 'x' })).ok, false);
  assert.equal((await request('POST')).config.hasToken, true);
  assert.equal((await request('GET')).config.enabled, true);
  assert.equal((await request('POST', {}, { clearToken: true })).config.hasToken, false);
});

test('Discord client forwards text only to the original channel', async t => {
  const { Client, Events } = await import('discord.js');
  const sent = Promise.withResolvers();
  t.mock.method(Client.prototype, 'login', async function () {
    this.user = { id: '9', username: 'cat' };
    this.emit(Events.ClientReady);
    this.emit(Events.MessageCreate, {
      author: { id: '3', username: 'user' }, content: '<@9> hello', mentions: {}, id: '77',
      channelId: '1', guildId: '8', channel: { send: sent.resolve },
    });
  });
  const bots = createChatBots({ reply: async m => ({ ok: true, replyText: m.text }) });
  t.after(() => bots.close());
  bots.apply('discord', settings('discord', dc));
  await tick();
  assert.match(bots.status('discord'), /cat/);
  assert.deepEqual(await sent.promise, { content: 'hello' });
});

test('Telegram leaves existing Webhooks alone and sends replies in the original topic', async t => {
  const { Api } = await import('grammy');
  const sent = Promise.withResolvers();
  let count = 0, webhook = true;
  t.mock.method(Api.prototype, 'getMe', async () => ({ id: 9, username: 'cat' }));
  t.mock.method(Api.prototype, 'getWebhookInfo', async () => ({ url: webhook ? 'existing' : '' }));
  t.mock.method(Api.prototype, 'getUpdates', async (opts, signal) => {
    if (count++) return new Promise(resolve => signal.addEventListener('abort', () => resolve([])));
    return [{ update_id: 1, message: { message_id: 5, chat: { id: -1, type: 'supergroup' },
      text: 'hi', is_topic_message: true, message_thread_id: 22, from: { id: 3 },
      reply_to_message: { from: { id: 9 } } } }];
  });
  t.mock.method(Api.prototype, 'sendMessage', async (chat, text, opts) => sent.resolve([chat, text, opts]));
  const bots = createChatBots({ reply: async m => ({ ok: true, replyText: m.text }) });
  t.after(() => bots.close());
  bots.apply('telegram', settings('telegram', tg));
  await tick();
  assert.match(bots.status('telegram'), /Webhook/);
  assert.equal(count, 0);
  webhook = false;
  bots.apply('telegram', settings('telegram', tg));
  assert.deepEqual(await sent.promise, [-1, 'hi', { message_thread_id: 22 }]);
});

test('assembled console exposes both standard tabs with disabled initial controls', async () => {
  const { assembleConsoleTemplate } = await import('../src/console-template-assembler.js');
  const html = assembleConsoleTemplate(new URL('../public/console.html', import.meta.url));
  for (const key of ['discord', 'telegram']) {
    const id = 'section-' + key + '-bot';
    assert.ok(html.includes('data-jump-target="' + id + '"'));
    const panel = html.split('<section id="' + id + '"')[1].split('</section>')[0];
    assert.match(panel, /<fieldset disabled/);
    assert.match(panel, /type="password"/);
    assert.ok(!panel.includes('data-dev-only'));
  }
});

test('bot thought events stay with the same session and turn', async () => {
  const { watchBotTurn } = await import('../src/chat-bots.js');
  const row = { thinking: '' };
  let receive;
  const close = watchBotTurn({ subscribeLive(fn) { receive = fn; return () => { receive = null; }; } }, 'a', row);
  receive({ type: 'turn_start', sessionId: 'a', turnId: 'one', model: 'test' });
  for (const [sessionId, turnId, delta] of [['a','one','A'], ['b','one','B'], ['a','two','C'], ['a','one','D']])
    receive({ type: 'thinking_delta', sessionId, turnId, delta });
  assert.deepEqual(row, { thinking: 'AD', model: 'test' });
  close();
  assert.equal(receive, null);
});

test('async previews match their own bubbles, do not gate replies, and reset on stop', async () => {
  let receive;
  const predictions = [], sent = [];
  const bots = createChatBots({
    connect: { telegram: async (_, signal, fn) => { receive = fn; } },
    predict: ({ recentMessages }) => {
      const p = Promise.withResolvers();
      predictions.push({ ...p, recentMessages });
      return p.promise;
    },
    reply: async ({ row }) => {
      row.thinking = 'test ' + token;
      return { ok: true, replyText: 'reply' };
    },
  });
  bots.apply('telegram', settings('telegram', { ...tg, preview: true }));
  for (const id of [1, 2]) receive({ text: 'msg' + id, user: '3', bot: 9, chat: id, id }, text => sent.push(text));
  await tick();
  assert.deepEqual(sent, ['reply', 'reply']);
  assert.deepEqual(predictions[1].recentMessages, []);
  predictions[1].resolve({ speak: false, confidence: 0.8, reason: 'second' });
  predictions[0].resolve({ speak: true, confidence: 0.9, reason: 'first' });
  await tick();
  const rows = bots.history('telegram');
  assert.match(rows[0].prediction, /90%.*first/);
  assert.match(rows[1].prediction, /80%.*second/);
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.deepEqual(bots.history('discord'), []);
  bots.close();
  assert.deepEqual(bots.history('telegram'), []);
});

test('console shows the matching preview on the left and reply trace on the right', async () => {
  const vm = await import('node:vm');
  const source = fs.readFileSync(new URL('../public/views/onboarding.js', import.meta.url), 'utf8');
  const rows = [1, 2].map(n => ({ sessionKey: 'ext:bot~discord:1:dm:' + n, sender: 'user' + n,
    time: 0, text: '<img>', prediction: 'preview' + n, answer: 'answer' + n, thinking: 'think' + n }));
  const select = { replaceChildren() {}, add(o) { this.value ||= o.value; } };
  const log = { items: [], set textContent(_) { this.items = []; }, append(d) { this.items.push(d); } };
  const panel = { querySelector: k => k === 'select' ? select : log };
  const document = { createTextNode: text => text, createElement: () => ({
    style: {}, append(summary, detail) { Object.assign(this, { summary, detail }); },
  }) };
  const context = { panel, document, Option: function (_, value) { this.value = value; }, api: async () => ({ rows }) };
  await vm.runInNewContext(source.slice(source.indexOf('async function renderBotHistory')) + '\nrenderBotHistory(panel,"")', context);
  assert.equal(log.items.length, 2);
  assert.match(log.items[0].detail, /preview2/);
  assert.match(log.items[1].detail, /think2/);
  assert.match(log.items[1].style.cssText, /margin-left:auto/);
  select.value = rows[0].sessionKey;
  select.onchange();
  assert.match(log.items[0].detail, /preview1/);
  assert.match(log.items[1].summary.textContent, /answer1/);
});
