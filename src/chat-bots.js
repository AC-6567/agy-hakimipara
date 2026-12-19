import { setTimeout as delay } from 'node:timers/promises';
import { proxyAwareFetch } from './system-proxy.js';

export const platforms = ['discord', 'telegram'];

export function botRates(input = {}) {
  const rates = {};
  for (const [id, value] of Object.entries(input)) {
    if (!/^ext:bot~(telegram|discord):\d+:(dm|group):-?\d+(:\d+)?(\/\d+)?$/.test(id)
      || !Number.isInteger(value?.daily) || value.daily < 0 || value.daily > 24
      || !Number.isInteger(value.passive) || value.passive < 0 || value.passive > 100) throw Error('频率参数无效');
    rates[id] = { daily: value.daily, passive: value.passive };
  }
  return rates;
}

export function settings(platform, input, previous = {}) {
  if (!platforms.includes(platform)) throw Error('未知平台');
  const token = input.clearToken ? '' : String(input.token || '').trim() || previous.token || '';
  const enabled = input.enabled === true;
  const valid = platform === 'telegram' ? /^\d+:[\w-]{20,}$/ : /^[\w.-]{24,}$/;
  if ((enabled || token) && !valid.test(token)) throw Error('请检查 Bot Token 格式');
  const ids = key => {
    const list = String(input[key] || '').split(/[\s,，]+/).filter(Boolean);
    if (list.some(id => !(platform === 'telegram' && key === 'groups' ? /^-\d{1,20}$/ : /^\d{1,20}$/).test(id)))
      throw Error('请检查白名单数字 ID，Telegram 群 ID 应包含负号');
    return [...new Set(list)];
  };
  const users = ids('users'), groups = ids('groups'), guilds = platform === 'discord' ? ids('guilds') : [];
  const dm = input.dm === true;
  if (enabled && !(dm && users.length) && !groups.length) throw Error('请允许至少一个私聊用户或群组频道');
  const proxy = platform === 'telegram' ? String(input.proxy || '').trim() : '';
  if (proxy && !/^http:\/\/[\w.-]+:\d{1,5}$/.test(proxy)) throw Error('请输入 HTTP 代理地址，例如 http://127.0.0.1:7890');
  if (proxy && !(Number(proxy.split(':').pop()) > 0 && Number(proxy.split(':').pop()) <= 65535)) throw Error('代理端口无效');
  const rates = token === previous.token ? previous.rates : input.rates;
  return { enabled, token, users, groups, guilds, dm, proxy, rates: botRates(rates), mention: input.mention !== false, preview: input.preview === true };
}

async function telegramApi(config) {
  const { Api } = await import('grammy');
  return new Api(config.token, { fetch: (url, init) => proxyAwareFetch(url, init, {
    proxyUrl: config.proxy, fallbackDirect: !config.proxy,
  }) });
}

export async function probe(platform, config) {
  if (!config.token) throw Error('请填写 Token');
  const signal = AbortSignal.timeout(12000);
  if (platform === 'telegram') return (await (await telegramApi(config)).getMe(signal)).username;
  const r = await fetch('https://discord.com/api/v10/users/@me', {
    headers: { Authorization: 'Bot ' + config.token }, signal,
  });
  if (!r.ok) throw Error('认证失败');
  return (await r.json()).username;
}

export function telegramMessage(m, bot) {
  if (!m?.text || !m.from || m.from.is_bot || m.sender_chat || !['private','group','supergroup'].includes(m.chat.type)) return;
  const at = '@' + bot.username.toLowerCase();
  const mentioned = m.entities?.some(e => {
    const value = m.text.slice(e.offset, e.offset + e.length).toLowerCase();
    return (e.type === 'mention' && value === at) || (e.type === 'bot_command' && value.endsWith(at));
  });
  return { bot: bot.id, id: m.message_id, group: m.chat.type !== 'private', chat: m.chat.id,
    thread: m.is_topic_message ? m.message_thread_id : undefined, user: m.from.id,
    title: m.chat.title, name: m.from.first_name, text: m.text, addressed: mentioned || m.reply_to_message?.from?.id === bot.id };
}

async function telegram(config, signal, receive, status, cursor) {
  const api = await telegramApi(config);
  const bot = await api.getMe(signal);
  if ((await api.getWebhookInfo(signal)).url) {
    status('已有 Webhook，请使用独立 Bot');
    return;
  }
  status('已认证 · 等待首轮轮询');
  while (!signal.aborted) {
    const updates = await api.getUpdates({ offset: cursor.offset, timeout: 20, allowed_updates: ['message'] }, signal);
    status('在线 · @' + bot.username);
    for (const update of updates) {
      const m = telegramMessage(update.message, bot);
      if (m) receive(m, text => api.sendMessage(m.chat, text, { message_thread_id: m.thread }, signal));
      cursor.offset = update.update_id + 1;
    }
  }
}

export function discordMessage(m, bot) {
  if (!m.content || m.author.bot || m.webhookId || m.system) return;
  const tag = new RegExp('<@!?' + bot.id + '>', 'g');
  return { bot: bot.id, id: m.id, group: !!m.guildId, chat: m.channelId, guild: m.guildId,
    title: m.channel?.name, user: m.author.id, name: m.author.username, addressed: tag.test(m.content) || m.mentions.repliedUser?.id === bot.id,
    text: m.content.replace(tag, '').trim() };
}

async function discord(config, signal, receive, status) {
  const { Client, Events, GatewayIntentBits: I, Partials } = await import('discord.js');
  signal.throwIfAborted();
  const intents = [I.Guilds, I.GuildMessages, I.DirectMessages];
  if (!config.mention && config.groups.length) intents.push(I.MessageContent);
  const client = new Client({ intents, partials: [Partials.Channel], allowedMentions: { parse: [], repliedUser: false } });
  try {
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', resolve, { once: true });
      const online = () => status('在线 · ' + client.user.username);
      client.on(Events.ClientReady, online);
      client.on(Events.ShardResume, online);
      client.on(Events.ShardReconnecting, () => status('重连中'));
      client.on(Events.Error, () => status('连接异常'));
      client.on(Events.ShardDisconnect, e => {
        if ([4004, 4013, 4014].includes(e.code)) reject(Error('Gateway'));
      });
      client.on(Events.MessageCreate, m => {
        const event = discordMessage(m, client.user);
        if (event) receive(event, content => m.channel.send({ content }));
      });
      client.login(config.token).catch(reject);
    });
  } finally { await client.destroy(); }
}

export function watchBotTurn(api, sessionId, row) {
  let turn;
  return api.subscribeLive?.(event => {
    if (event.sessionId !== sessionId) return;
    if (event.type === 'turn_start' || event.type === 'init') turn ??= event.turnId;
    if (!turn || event.turnId !== turn) return;
    if (event.model) row.model = event.model;
    if (event.type === 'thinking_delta') {
      row.thinking = (row.thinking + String(event.delta || '')).slice(0, 12000);
    }
  });
}

export function createChatBots({ reply, predict, redact = s => s, connect = { telegram, discord } }) {
  const running = new Map();
  function stop(key) {
    running.get(key)?.controller.abort();
    running.delete(key);
  }
  function apply(key, config) {
    stop(key);
    if (!config.enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const state = { controller, status: '连接中', error: '', rows: [], token: config.token };
    running.set(key, state);
    const status = s => { state.status = s; };
    const seen = new Set(), cursor = {};
    let requests = [], pending = 0;
    const timers = new Map(), counts = new Map();
    signal.addEventListener('abort', () => timers.forEach(clearTimeout), { once: true });
    state.setRates = rates => { config.rates = rates; };
    function receive(m, send, proactive = false) {
      if (signal.aborted || !m.text.trim()) return;
      if (m.group) {
        if (!config.groups.includes(String(m.chat)) || (config.mention && !m.addressed)) return;
        if (config.guilds.length && !config.guilds.includes(m.guild)) return;
      } else if (!config.dm || !config.users.includes(String(m.user))) return;
      const channelId = [key, m.bot, m.group ? 'group' : 'dm', m.chat].join(':');
      const sessionKey = 'ext:bot~' + channelId + (m.thread ? ':' + m.thread : '');
      const member = sessionKey + '/' + m.user;
      const scope = config.rates[member] ? member : sessionKey;
      const rate = config.rates[scope] || { daily: 0, passive: 100 };
      const id = channelId + ':' + m.id + ':' + proactive;
      if (seen.has(id)) return;
      seen.add(id);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      requests = requests.filter(t => Date.now() - t < 60000);
      if (requests.length >= 20 || pending >= 8) { state.error = '消息过多，已限流'; return; }
      requests.push(Date.now());
      if (!proactive) {
        clearTimeout(timers.get(sessionKey));
        timers.delete(sessionKey);
        if (rate.daily) {
          const timer = setTimeout(() => {
            timers.delete(sessionKey);
            receive(m, send, true);
          }, 3600000);
          timer.unref?.();
          timers.set(sessionKey, timer);
        }
      } else {
        const now = new Date();
        const day = now.toDateString();
        if (now.getHours() < 9 || now.getHours() >= 22 || !rate.daily) return;
        const count = counts.get(scope);
        const used = count?.day === day ? count.used : 0;
        if (used >= rate.daily || state.rows.some(r => r.sessionKey === sessionKey && r.status === '等待回复')) return;
        counts.set(scope, { day, used: used + 1 });
      }
      const clean = value => redact(value.replaceAll(config.token, '[已隐藏]'));
      const row = { sessionKey, title: clean(m.title || ''), user: String(m.user), proactive, time: Date.now(), sender: clean(m.name || String(m.user)),
        text: clean(m.text.slice(0, 8000)), thinking: '', model: '', answer: '', status: '等待回复',
        prediction: config.preview ? '预判中…' : '未开启小模型预判' };
      const recentMessages = state.rows.filter(r => r.sessionKey === sessionKey && !r.proactive).slice(-5)
        .flatMap(r => [{ sender: r.sender, plain: r.text }, ...(r.answer ? [{ isSelf: true, plain: clean(r.answer) }] : [])]);
      state.rows.push(row);
      if (state.rows.length > 100) state.rows.shift();
      if (proactive) {
        row.text = '';
        row.prediction = '主动发言';
      } else if (!m.addressed && Math.random() * 100 >= rate.passive) {
        row.status = '频率设置跳过';
        row.prediction = '被动回复概率 ' + rate.passive + '%，本轮未触发';
        return;
      } else if (config.preview) {
        Promise.resolve().then(() => predict({ key: sessionKey, text: row.text, recentMessages }))
          .then(p => {
            row.prediction = p ? [p.speak ? '建议回复' : '建议静默', '置信度 ' + Math.round(p.confidence * 100) + '%', p.reason].join(' · ')
              : '请先在小模型中枢启用语义辅助';
          }).catch(() => { row.prediction = '预判失败，未影响正常回复'; });
      }
      pending++;
      void (async () => {
        const result = await reply({ channelId, threadId: m.thread, isGroup: m.group,
          sessionKey, row, proactive, senderId: String(m.user), senderName: m.name, text: proactive ? '' : m.text.slice(0, 8000) },
          { token: config.token, injectSharedMemoryPublic: false });
        if (!result.ok) { row.status = state.error = 'AI 未就绪或回复被拦截'; return; }
        row.status = '未发言';
        if (!result.replyText || result.silent || result.replyText.includes(config.token)) return;
        if (proactive && (!config.rates[scope]?.daily || state.rows.findLast(r => r.sessionKey === sessionKey) !== row)) return;
        const chars = Array.from(result.replyText);
        for (let i = 0; i < chars.length && !signal.aborted; i += 1000) {
          const part = chars.slice(i, i + 1000).join('');
          if (part.trim()) {
            await send(part);
            row.answer += part;
            row.status = '已发送';
          }
        }
        state.error = '';
      })().catch(() => { row.status = state.error = '回复失败，请检查发送权限'; }).finally(() => { pending--; });
    }
    void (async () => {
      let backoff = 3000;
      while (!signal.aborted) {
        try {
          await connect[key](config, signal, receive, status, cursor);
          return;
        } catch {
          if (signal.aborted) return;
          status('连接失败，自动重试中 · 请检查网络、Token 和权限');
          await delay(backoff, undefined, { signal, ref: false }).catch(() => {});
          backoff = Math.min(60000, backoff * 2);
        }
      }
    })();
  }
  function history(key) {
    const state = running.get(key);
    if (!state) return [];
    return state.rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) =>
      [k, typeof v === 'string' ? redact(v.replaceAll(state.token, '[已隐藏]')) : v])));
  }
  return { apply, history, setRates: (key, rates) => running.get(key)?.setRates(rates), close: () => platforms.forEach(stop), status(key) {
    const s = running.get(key);
    return s ? [s.status, s.error].filter(Boolean).join(' · ') : '未启用';
  } };
}
