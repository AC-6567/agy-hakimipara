import { setTimeout as delay } from 'node:timers/promises';
import { proxyAwareFetch } from './system-proxy.js';
import { botImage, telegramImage } from './bot-images.js';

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
  return { enabled, token, users, groups, guilds, dm, proxy, rates: botRates(rates),
    images: input.images === true, quote: input.quote === true, mention: input.mention !== false, preview: input.preview === true };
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

export function telegramMessage(m, bot, images = false) {
  const photo = images && m?.photo?.filter(p => !p.file_size || p.file_size <= 4194304).at(-1);
  if (photo) m = { ...m, text:m.caption || '', entities:m.caption_entities };
  if ((!m?.text && !photo) || !m.from || m.from.is_bot || m.sender_chat || !['private','group','supergroup'].includes(m.chat.type)) return;
  const at = '@' + bot.username.toLowerCase();
  const mentioned = m.entities?.some(e => {
    const value = m.text.slice(e.offset, e.offset + e.length).toLowerCase();
    return (e.type === 'mention' && value === at) || (e.type === 'bot_command' && value.endsWith(at));
  });
  return { bot: bot.id, id: m.message_id, group: m.chat.type !== 'private', chat: m.chat.id,
    thread: m.is_topic_message ? m.message_thread_id : undefined, user: m.from.id,
    title: m.chat.title, name: m.from.first_name, photo:photo?.file_id, text: photo ? '[图片] ' + m.text : m.text,
    addressed: mentioned || m.reply_to_message?.from?.id === bot.id };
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
      const m = telegramMessage(update.message, bot, config.images);
      if (m?.photo) m.loadImage = abort => telegramImage(api, config, abort, m.photo);
      if (m) m.avatar = async (id, abort) => {
        const photos = await api.getUserProfilePhotos(Number(id), { limit:1 }, abort);
        const file = photos.photos[0]?.[0];
        return file ? telegramImage(api, config, abort, file.file_id, true) : '';
      };
      if (m) receive(m, (text, quote) => api.sendMessage(m.chat, text, {
        message_thread_id: m.thread,
        ...(quote ? { reply_parameters: { message_id: m.id, allow_sending_without_reply: true } } : {}),
      }, signal));
      cursor.offset = update.update_id + 1;
    }
  }
}

export function discordMessage(m, bot, images = false) {
  const image = images && m.attachments?.find(a => /^image\/(jpeg|png|webp)$/.test(a.contentType) && a.size <= 4194304);
  if ((!m.content && !image) || m.author.bot || m.webhookId || m.system) return;
  const tag = new RegExp('<@!?' + bot.id + '>', 'g');
  const opts = { size:64, extension:'png', forceStatic:true };
  const urls = new Map([m.author, bot].map(u => [u.id, u.displayAvatarURL?.(opts)]));
  return { bot: bot.id, id: m.id, group: !!m.guildId, chat: m.channelId, guild: m.guildId,
    title: m.channel?.name, user: m.author.id, name: m.author.username, addressed: tag.test(m.content) || m.mentions.repliedUser?.id === bot.id,
    text: (image ? '[图片] ' : '') + (m.content || '').replace(tag, '').trim(),
    loadImage: image ? abort => botImage(image.url, {}, abort) : undefined,
    avatar: (id, abort) => botImage(urls.get(id), {}, abort, true) };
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
        const event = discordMessage(m, client.user, config.images);
        if (event) receive(event, (content, quote) => m.channel.send({
          content, ...(quote ? { reply: { messageReference: m.id, failIfNotExists:false } } : {}),
        }));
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

export function createChatBots({ reply, predict, redact = s => s, connect = { telegram, discord },
  loadQuota = () => ({}), saveQuota = () => {} }) {
  const running = new Map();
  let quota;
  function reserve(scope, limit, now) {
    const day = now.toDateString();
    quota ??= loadQuota();
    if (quota.day !== day) quota = { day, counts: {} };
    const used = quota.counts[scope] || 0;
    if (used >= limit) return false;
    quota.counts[scope] = used + 1;
    saveQuota(quota);
    return true;
  }
  function stop(key) {
    running.get(key)?.controller.abort();
    running.delete(key);
  }
  function apply(key, config) {
    const current = running.get(key);
    if (current && !current.finished) {
      const { images, quote, preview } = config;
      if (JSON.stringify({ ...current.config, images, quote, preview }) === JSON.stringify(config)) {
        Object.assign(current.config, { images, quote, preview });
        return;
      }
    }
    stop(key);
    if (!config.enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const state = { controller, config, status: '连接中', error: '', rows: [], token: config.token };
    running.set(key, state);
    const status = s => { state.status = s; };
    const seen = new Set(), cursor = {};
    let requests = [], pending = 0;
    const timers = new Map(), active = new Map();
    const avatars = new Map();
    const avatarSlots = Array.from({ length: 4 }, () => Promise.resolve());
    state.avatar = id => {
      const entry = avatars.get(id);
      if (!entry) return '';
      if (!entry.pending || Date.now() > entry.expires) {
        entry.expires = Date.now() + 600000;
        const slot = avatarSlots.shift();
        entry.pending = slot.then(() => {
          if (signal.aborted || avatars.get(id) !== entry) return '';
          return entry.load(id, AbortSignal.any([signal, AbortSignal.timeout(9000)]));
        }).catch(() => '');
        avatarSlots.push(entry.pending.then(() => {}));
      }
      return entry.pending;
    };
    signal.addEventListener('abort', () => timers.forEach(clearTimeout), { once: true });
    state.setRates = rates => {
      for (const id of new Set([...Object.keys(config.rates), ...Object.keys(rates)])) {
        if (JSON.stringify(config.rates[id]) === JSON.stringify(rates[id])) continue;
        const session = id.split('/')[0];
        clearTimeout(timers.get(session));
        timers.delete(session);
        active.delete(session);
      }
      config.rates = rates;
    };
    function receive(m, send, proactive = false) {
      if (signal.aborted || !m.text.trim()) return;
      if (m.group) {
        if (!config.groups.includes(String(m.chat))) return;
        if (config.guilds.length && !config.guilds.includes(m.guild)) return;
      } else if (!config.dm || !config.users.includes(String(m.user))) return;
      const channelId = [key, m.bot, m.group ? 'group' : 'dm', m.chat].join(':');
      const sessionKey = 'ext:bot~' + channelId + (m.thread ? ':' + m.thread : '');
      if (!proactive && m.group && config.mention && !m.addressed) {
        clearTimeout(timers.get(sessionKey));
        timers.delete(sessionKey);
        active.delete(sessionKey);
        return;
      }
      const member = sessionKey + '/' + m.user;
      const scope = config.rates[member] ? member : sessionKey;
      const rate = config.rates[scope] || { daily: 0, passive: 100 };
      const id = channelId + ':' + m.id + ':' + proactive;
      if (seen.has(id)) return;
      seen.add(id);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      if (!proactive) {
        clearTimeout(timers.get(sessionKey));
        timers.delete(sessionKey);
        active.delete(sessionKey);
      }
      requests = requests.filter(t => Date.now() - t < 60000);
      if (requests.length >= 20 || pending >= 8) { state.error = '消息过多，已限流'; return; }
      requests.push(Date.now());
      if (!proactive) {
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
        if (now.getHours() < 9 || now.getHours() >= 22 || !rate.daily) return;
        if (state.rows.some(r => r.sessionKey === sessionKey && r.status === '等待回复')) return;
        try { if (!reserve(scope, rate.daily, now)) return; }
        catch { state.error = '主动发言计数不可用，已跳过'; return; }
        active.set(sessionKey, id);
      }
      const clean = value => redact(value.replaceAll(config.token, '[已隐藏]'));
      if (m.avatar) for (const id of [String(m.user), String(m.bot)]) {
        const entry = avatars.get(id) || {};
        avatars.delete(id);
        entry.load = m.avatar;
        avatars.set(id, entry);
        if (avatars.size > 101) avatars.delete(avatars.keys().next().value);
      }
      const row = { sessionKey, bot:String(m.bot), title: clean(m.title || ''), user: String(m.user), proactive, time: Date.now(), sender: clean(m.name || String(m.user)),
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
          loadImage: !proactive && config.images && m.loadImage
            ? () => m.loadImage(AbortSignal.any([signal, AbortSignal.timeout(15000)])) : null,
          sessionKey, row, proactive, senderId: String(m.user), senderName: m.name, text: proactive ? '' : m.text.slice(0, 8000) },
          { token: config.token, injectSharedMemoryPublic: false });
        if (!result.ok) { row.status = state.error = 'AI 未就绪或回复被拦截'; return; }
        row.status = '未发言';
        if (!result.replyText || result.silent || result.replyText.includes(config.token)) return;
        const chars = Array.from(result.replyText);
        for (let i = 0; i < chars.length && !signal.aborted; i += 1000) {
          if (proactive) {
            const hour = new Date().getHours();
            if (active.get(sessionKey) !== id || hour < 9 || hour >= 22) return;
          }
          const part = chars.slice(i, i + 1000).join('');
          if (part.trim()) {
            await send(part, config.quote && m.group && !proactive && !row.answer);
            row.answer += part;
            row.status = '已发送';
          }
        }
        state.error = '';
      })().catch(() => { row.status = state.error = '回复失败，请检查发送权限'; }).finally(() => {
        if (active.get(sessionKey) === id) active.delete(sessionKey);
        pending--;
      });
    }
    void (async () => {
      let backoff = 3000;
      while (!signal.aborted) {
        try {
          await connect[key](config, signal, receive, status, cursor);
          state.finished = true;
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
  return { apply, history, avatar: (key, id) => running.get(key)?.avatar(id) || '',
    setRates: (key, rates) => running.get(key)?.setRates(rates), close: () => platforms.forEach(stop), status(key) {
    const s = running.get(key);
    return s ? [s.status, s.error].filter(Boolean).join(' · ') : '未启用';
  } };
}
