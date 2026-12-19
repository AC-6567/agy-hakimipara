import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { fresh, advance, observe, beforeWake, revoke, view, date } from './heart.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.basename(path.dirname(here)) === '.hakimi-cache' ? path.resolve(here, '../..') : here;
const folder = path.join(root, '.hakimi-cache');
const file = path.join(folder, 'heart-v1.json');
const hash = (key) => createHash('sha256').update(key).digest('hex').slice(0, 24);
const privateKey = (key) =>
  typeof key === 'string' && /^(?:(?:qq|wechat):)?private:[^:\s]{1,100}$/.test(key);
const owner = (ctx) =>
  ctx.isOwner === true && privateKey(ctx.sessionKey) && (!ctx.kind || ctx.kind === 'private');
const format = (v) =>
  [
    v.sleeping ? '正在休息' : '心情 · ' + v.mood.name,
    v.thought,
    '兴趣 · ' + (v.interests.join('、') || '还在探索'),
    '习惯 · ' + (v.habits.join('、') || '还在熟悉'),
    '心愿 · ' + (v.wishes.join('、') || '暂无'),
    v.dream ? '梦境 · ' + v.dream : '',
  ]
    .filter(Boolean)
    .join('\n');

// Synchronous transactions in the plugin worker. Never fall back to an empty
// profile on parse errors; leave the original available for recovery.
function transact(fn) {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const db = JSON.parse(raw);
  if (!db || typeof db !== 'object' || Array.isArray(db)) throw new Error('心情记录格式异常');
  const result = fn(db, Date.now());
  const next = JSON.stringify(db);
  if (next !== raw) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.tmp', next, { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  return result;
}
function change(s, action, k, t) {
  if (action === '停用') return revoke(s, k, t);
  if (action === '恢复' && s.blocked.includes(k)) s.blocked = s.blocked.filter((x) => x !== k);
  else if (action === '完成' && s.wishes.includes(k)) s.wishes = s.wishes.filter((x) => x !== k);
  else if (action === '平复') {
    s.mood = { v: 0, b: 0, at: t };
    s.lastMood = 0;
    k = '心情';
  } else if (action === '暂停') {
    s.enabled = false;
    s.pending = null;
    k = '';
  } else if (action === '开启') {
    s.enabled = true;
    k = '';
  } else return false;
  s.events.unshift({ at: t, why: action + ' · ' + (k || '记录') });
  s.events = s.events.slice(0, 40);
  return true;
}
const help =
  '/心 开启 ｜ 状态 ｜ 日记 ｜ 梦境 ｜ 成长 ｜ 平复 ｜ 完成 摄影 ｜ 停用 摄影 ｜ 恢复 摄影 ｜ 暂停 ｜ 清空 确认';
function command(ctx) {
  const reply = (text) => ({ handled: true, reply: text });
  if (!owner(ctx)) return { handled: true };
  const [action = '状态', k = ''] = String(ctx.args || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return transact((db, t) => {
    const id = hash(ctx.sessionKey);
    if (action === '清空' && k === '确认') {
      delete db[id];
      return reply('本会话记录已清空，已停止学习。');
    }
    if (action === '开启' && !db[id]) {
      db[id] = fresh(t);
      return reply(
        '已开启本私聊的哈基米之心 · ' + id.slice(-6) + '。只记主题、日期和状态，不存聊天全文。\n' + help,
      );
    }
    const s = db[id];
    if (!s) return reply('尚未开启。输入 /心 开启 后才会记录本私聊。\n' + help);
    advance(s, t, ctx.config);
    if (change(s, action, k, t)) return reply('已' + action + (k ? ' · ' + k : ''));
    const v = view(s, t);
    if (action === '状态')
      return reply(
        '私聊 · ' + id.slice(-6) + '\n' + (s.enabled ? '' : '已暂停\n') + format(v) + '\n' + help,
      );
    if (action === '日记')
      return reply(
        v.diary
          .slice(0, 3)
          .map((x) => x.day + ' ' + x.line)
          .join('\n') || '跨日后整理第一篇手记。',
      );
    if (action === '梦境') return reply(v.dream || '今天还没有记住梦。');
    if (action === '成长')
      return reply(
        v.events
          .slice(0, 8)
          .map((e) => date(e.at) + ' ' + e.why)
          .join('\n') || '还没有成长记录。',
      );
    return reply(help);
  });
}
function demo() {
  const at = Date.UTC(2026, 4, 1, 9);
  const s = fresh(at);
  for (let i = 0; i < 3; i++) {
    const t = at + i * 86400000;
    observe(s, ['收工咯', '到家咯', '开饭咯'][i], t);
    observe(s, ['去拍夜景', '喜欢摄影', '下次一起拍照'][i], t + 60000);
  }
  observe(s, '晚安', at + 2 * 86400000 + 6 * 3600000);
  const now = at + 3 * 86400000 - 9 * 3600000;
  observe(s, '早上好，你好可爱', now);
  return view(s, now);
}
const hidden = (label, run) => ({ label, hidden: true, run });
export default {
  id: 'hakimi-heart',
  name: '哈基米之心',
  version: '1.0.0',
  module: 'daily',
  capabilities: ['filesystem'],
  settings: [
    { key: 'hints', label: '在原会话回复时提供心情和习惯提示', type: 'boolean', default: true },
    { key: 'dreams', label: '晚安后从近期主题组合梦境', type: 'boolean', default: true },
    { key: 'share', label: '允许在宿主已有的主动搭话机会中分享生活灵感', type: 'boolean', default: false },
  ],
  commands: { '/心': command, '/heart': command },
  hooks: {
    onMessage(ctx) {
      if (
        !owner(ctx) ||
        !ctx.text ||
        ctx.text.startsWith('/') ||
        (ctx.rawText && ctx.rawText.trim() !== ctx.text.trim())
      )
        return {};
      return transact((db, t) => {
        const s = db[hash(ctx.sessionKey)];
        if (s?.enabled) observe(s, ctx.text.trim(), t, ctx.config);
        return {};
      });
    },
    onBeforeWake(ctx) {
      if (!ctx.isOwnerSession || !privateKey(ctx.sessionKey)) return {};
      return transact((db, t) => {
        const s = db[hash(ctx.sessionKey)];
        return s?.enabled ? beforeWake(s, ctx, t) : {};
      });
    },
    onAfterReply(ctx) {
      if (!privateKey(ctx.sessionKey)) return {};
      return transact((db, t) => {
        const s = db[hash(ctx.sessionKey)];
        if (!s?.enabled || !s.pending) return {};
        const p = s.pending;
        s.pending = null;
        if (t - p.at < 600000 && ctx.messages?.some((x) => String(x).includes(p.k))) s.last = p;
        return {};
      });
    },
    onTick({ config }) {
      return transact((db, t) => {
        for (const s of Object.values(db)) advance(s, t, config);
        return { deliveries: [] };
      });
    },
  },
  setupGuide: () => ({
    title: '哈基米之心',
    summary: '主人私聊发送 /心 开启。每个会话单独授权，体验示例不写入记忆。',
    panelAction: 'panel',
    panelTitle: '心情手记',
    panelHeight: 680,
    checks: [{ id: 'local', label: '本地记录 · 无需密钥', status: 'ok' }],
  }),
  actions: {
    panel: hidden('打开手记', () => ({
      ok: true,
      html: fs.readFileSync(path.join(here, 'panel.html'), 'utf8'),
    })),
    read: hidden('读取状态', ({ payload, config }) =>
      transact((db, t) => {
        const keys = Object.keys(db);
        const id = keys.includes(payload?.id) ? payload.id : keys[0];
        const s = db[id];
        if (s) advance(s, t, config);
        return { keys, id, state: s ? view(s, t) : null };
      }),
    ),
    example: hidden('合成示例', () => ({ keys: [], state: demo() })),
    change: hidden('调整单项', ({ payload }) =>
      transact((db, t) => {
        const { id, action, k } = payload || {};
        if (!Object.hasOwn(db, id)) return { changed: false };
        return { changed: change(db[id], action, k, t) };
      }),
    ),
  },
};
