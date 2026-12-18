/**
 * 扩展插件通用定时调度器 (src/extensions/scheduler.js)
 *
 * 为所有声明了 `hooks.onTick` 的扩展提供统一、低开销的宿主分钟级心跳驱动：
 * - 没有任何扩展注册 `onTick` 时零唤醒、零 IPC 开销；
 * - 严格收口主动投递（`deliveries`）与角色卡唤醒（`wakes`）的主人私聊边界与频控配额；
 * - 对插件返回的本地图片路径执行 `realpath` 沙箱根目录边界与文件魔数校验，防止任意文件读取外泄。
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_INITIAL_DELAY_MS = 15_000;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ONE_HOUR_MS = 3600_000;
const ONE_DAY_MS = 86_400_000;

const DEFAULT_LIMITS = Object.freeze({
  maxDeliveriesPerHour: 6,
  maxDeliveriesPerDay: 24,
  maxWakesPerHour: 2,
  maxWakesPerDay: 6,
});

function formatLocalMinuteKey(nowMs) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isSupportedImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return true;
  // WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

function isPathInsideRoot(targetRealPath, rootRealPath) {
  const rel = path.relative(rootRealPath, targetRealPath);
  if (!rel || rel === '.') return false;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 校验扩展返回的图片路径是否位于允许的沙箱/扩展根目录内且为合法图片文件。
 * @param {string} rawPath
 * @param {string[]} allowedRoots
 * @param {number} [maxBytes]
 * @returns {{ ok: boolean, realPath?: string, buffer?: Buffer, reason?: string }}
 */
export function validateExtensionImagePath(rawPath, allowedRoots = [], maxBytes = DEFAULT_MAX_IMAGE_BYTES) {
  const raw = String(rawPath || '').trim();
  if (!raw || raw.length > 500 || /[\r\n\0]/.test(raw)) {
    return { ok: false, reason: 'invalid_path' };
  }
  if (!/\.(png|jpe?g|webp|gif)$/i.test(raw)) {
    return { ok: false, reason: 'unsupported_extension' };
  }
  const normalizedRoots = [];
  for (const r of Array.isArray(allowedRoots) ? allowedRoots : []) {
    const clean = String(r || '').trim();
    if (!clean) continue;
    try {
      if (fs.existsSync(clean)) normalizedRoots.push(fs.realpathSync(clean));
    } catch {}
  }
  if (normalizedRoots.length === 0) {
    return { ok: false, reason: 'no_allowed_roots' };
  }
  try {
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) {
      return { ok: false, reason: 'file_not_found' };
    }
    const realPath = fs.realpathSync(resolved);
    if (!normalizedRoots.some((root) => isPathInsideRoot(realPath, root))) {
      return { ok: false, reason: 'outside_allowed_roots' };
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return { ok: false, reason: 'not_a_file' };
    }
    if (stat.size <= 0 || stat.size > maxBytes) {
      return { ok: false, reason: 'invalid_size' };
    }
    const buffer = fs.readFileSync(realPath);
    if (!isSupportedImageBuffer(buffer)) {
      return { ok: false, reason: 'invalid_image_magic' };
    }
    return { ok: true, realPath, buffer };
  } catch {
    return { ok: false, reason: 'read_error' };
  }
}

/**
 * 创建通用扩展定时调度器。
 * @param {object} deps
 */
export function createExtensionScheduler(deps = {}) {
  const {
    extensionManager,
    getCfg = () => ({}),
    getCurrentMode = () => 'chat',
    getSocialV2 = () => ({ paused: false }),
    isSessionAllowedInCurrentMode = () => true,
    hasKnownTokenFragment = () => false,
    sendToQQ = async () => {},
    sendPrivateImage = async () => {},
    setPendingScheduledWakePrompt = () => {},
    scheduleWakeV2 = () => {},
    allowedImageRoots = [],
    appendActivity = () => {},
    log = () => {},
    intervalMs = DEFAULT_INTERVAL_MS,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    nowFn = () => Date.now(),
    limits = {},
  } = deps;

  let busy = false;
  let started = false;
  let initialTimer = null;
  let pollTimer = null;
  const deliveryTimesByExt = new Map();
  const wakeTimesByExt = new Map();

  function resolveLimits(cfg) {
    const sc = cfg?.extensions?.scheduler && typeof cfg.extensions.scheduler === 'object'
      ? cfg.extensions.scheduler
      : {};
    const clampPos = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
    };
    return {
      maxDeliveriesPerHour: clampPos(sc.maxDeliveriesPerHour ?? limits.maxDeliveriesPerHour, DEFAULT_LIMITS.maxDeliveriesPerHour),
      maxDeliveriesPerDay: clampPos(sc.maxDeliveriesPerDay ?? limits.maxDeliveriesPerDay, DEFAULT_LIMITS.maxDeliveriesPerDay),
      maxWakesPerHour: clampPos(sc.maxWakesPerHour ?? limits.maxWakesPerHour, DEFAULT_LIMITS.maxWakesPerHour),
      maxWakesPerDay: clampPos(sc.maxWakesPerDay ?? limits.maxWakesPerDay, DEFAULT_LIMITS.maxWakesPerDay),
    };
  }

  function consumeQuota(store, extId, nowMs, perHour, perDay) {
    const prev = (store.get(extId) || []).filter((ts) => nowMs - ts < ONE_DAY_MS);
    const inHour = prev.filter((ts) => nowMs - ts < ONE_HOUR_MS).length;
    if ((perHour >= 0 && inHour >= perHour) || (perDay >= 0 && prev.length >= perDay)) {
      store.set(extId, prev);
      return false;
    }
    prev.push(nowMs);
    store.set(extId, prev);
    return true;
  }

  async function runTick() {
    if (busy) return { ran: false, skipped: 'busy', delivered: 0, woken: 0, blocked: 0 };
    busy = true;
    try {
      const cfg = getCfg() || {};
      if (cfg.extensions?.scheduler?.enabled === false) {
        return { ran: false, skipped: 'disabled', delivered: 0, woken: 0, blocked: 0 };
      }
      if (!extensionManager || typeof extensionManager.hasHook !== 'function' || typeof extensionManager.runHook !== 'function') {
        return { ran: false, skipped: 'no_extension_manager', delivered: 0, woken: 0, blocked: 0 };
      }
      if (!(await extensionManager.hasHook('onTick'))) {
        return { ran: false, skipped: 'no_tick_hooks', delivered: 0, woken: 0, blocked: 0 };
      }

      const nowMs = nowFn();
      const rawOwner = cfg.ownerQQ != null ? String(cfg.ownerQQ).trim() : '';
      const ownerQQ = /^\d+$/.test(rawOwner) ? rawOwner : '';
      const tickRes = await extensionManager.runHook('onTick', {
        nowMs,
        minuteKey: formatLocalMinuteKey(nowMs),
        ownerQQ,
      });

      const deliveries = Array.isArray(tickRes?.deliveries) ? tickRes.deliveries : [];
      const wakes = Array.isArray(tickRes?.wakes) ? tickRes.wakes : [];
      if (deliveries.length === 0 && wakes.length === 0) {
        return { ran: true, delivered: 0, woken: 0, blocked: 0 };
      }

      const ownerKey = ownerQQ ? `qq:private:${ownerQQ}` : '';
      const socialV2 = getSocialV2() || {};
      if (!ownerKey || socialV2.paused === true || (typeof isSessionAllowedInCurrentMode === 'function' && !isSessionAllowedInCurrentMode(ownerKey))) {
        log('[extensions:scheduler] 当前缺少有效 ownerQQ 或私聊通道处于暂停/拦截态，跳过本次定时投递与唤醒');
        return { ran: true, delivered: 0, woken: 0, blocked: deliveries.length + wakes.length };
      }

      const effLimits = resolveLimits(cfg);
      let delivered = 0;
      let woken = 0;
      let blocked = 0;

      for (const item of deliveries) {
        const extId = String(item?.extensionId || 'unknown');
        if (item.text && hasKnownTokenFragment(item.text)) {
          blocked += 1;
          log(`[extensions:scheduler] 拦截包含敏感令牌片段的定时投递 (${extId})`);
          continue;
        }
        if (!consumeQuota(deliveryTimesByExt, extId, nowMs, effLimits.maxDeliveriesPerHour, effLimits.maxDeliveriesPerDay)) {
          blocked += 1;
          log(`[extensions:scheduler] 定时投递超过限频配额 (${extId})`);
          continue;
        }

        try {
          if (item.imagePath) {
            const imgCheck = validateExtensionImagePath(item.imagePath, allowedImageRoots);
            if (imgCheck.ok) {
              await sendPrivateImage(ownerKey, {
                buffer: imgCheck.buffer,
                text: item.text || '',
                extensionId: extId,
              });
              delivered += 1;
              appendActivity(`${ownerKey} [扩展定时:${extId}] 已投递图文消息`);
              continue;
            }
            log(`[extensions:scheduler] 图片校验未通过 (${extId}: ${imgCheck.reason})，降级处理`);
          }
          if (item.text) {
            await sendToQQ(ownerKey, item.text, { ai: false });
            delivered += 1;
            appendActivity(`${ownerKey} [扩展定时:${extId}] ${item.text.slice(0, 60)}`);
          } else {
            blocked += 1;
          }
        } catch (err) {
          blocked += 1;
          log(`[extensions:scheduler] 定时投递失败 (${extId}): ${err?.message ?? err}`);
        }
      }

      const curMode = getCurrentMode();
      const canWakeV2 = curMode === 'reserved2' && cfg.socialV2?.enabled !== false;
      for (const item of wakes) {
        const extId = String(item?.extensionId || 'unknown');
        if (!canWakeV2) {
          blocked += 1;
          continue;
        }
        if (item.extraPrompt && hasKnownTokenFragment(item.extraPrompt)) {
          blocked += 1;
          log(`[extensions:scheduler] 拦截包含敏感令牌片段的定时唤醒上下文 (${extId})`);
          continue;
        }
        if (!consumeQuota(wakeTimesByExt, extId, nowMs, effLimits.maxWakesPerHour, effLimits.maxWakesPerDay)) {
          blocked += 1;
          log(`[extensions:scheduler] 定时唤醒超过限频配额 (${extId})`);
          continue;
        }
        try {
          if (item.extraPrompt) {
            setPendingScheduledWakePrompt(ownerKey, item.reason, item.extraPrompt);
          }
          scheduleWakeV2(ownerKey, item.reason, 0);
          woken += 1;
          log(`[extensions:scheduler] 已触发扩展定时唤醒 ${ownerKey} (${item.reason})`);
        } catch (err) {
          blocked += 1;
          log(`[extensions:scheduler] 定时唤醒异常 (${extId}): ${err?.message ?? err}`);
        }
      }

      return { ran: true, delivered, woken, blocked };
    } catch (err) {
      log(`[extensions:scheduler] 心跳周期执行异常: ${err?.message ?? err}`);
      return { ran: false, error: String(err?.message ?? err), delivered: 0, woken: 0, blocked: 0 };
    } finally {
      busy = false;
    }
  }

  function stop() {
    started = false;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function start() {
    if (started) return;
    started = true;
    const delay = Math.max(100, Number(initialDelayMs) || DEFAULT_INITIAL_DELAY_MS);
    const interval = Math.max(1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (started) void runTick();
    }, delay);
    initialTimer.unref?.();
    pollTimer = setInterval(() => {
      if (started) void runTick();
    }, interval);
    pollTimer.unref?.();
  }

  return {
    runTick,
    start,
    stop,
  };
}

/**
 * bridge.js 组装快捷入口：创建并启动通用扩展定时调度器。
 * @param {object} opts
 */
export function startBridgeExtensionScheduler({
  extensionManager,
  rootDir,
  stateDir,
  getCfg,
  getCurrentMode,
  getSocialV2,
  getSocialV2State,
  getBot,
  isSessionAllowedInCurrentMode,
  hasKnownTokenFragment,
  escapeCqText = (s) => String(s ?? ''),
  sendToQQ,
  scheduleWakeV2,
  appendActivity,
  log,
}) {
  const scheduler = createExtensionScheduler({
    extensionManager,
    getCfg,
    getCurrentMode,
    getSocialV2,
    isSessionAllowedInCurrentMode,
    hasKnownTokenFragment,
    sendToQQ,
    sendPrivateImage: async (targetKey, { buffer, text = '' } = {}) => {
      const targetId = String(targetKey || '').replace(/^qq:private:/i, '').trim();
      if (!/^\d+$/.test(targetId)) throw new Error(`无效私聊目标: ${targetKey}`);
      const segments = [{ type: 'image', data: { file: `base64://${buffer.toString('base64')}` } }];
      if (text) segments.push({ type: 'text', data: { text: escapeCqText(text) } });
      return getBot().call('send_private_msg', { user_id: Number(targetId), message: segments }, { timeoutMs: 20_000 });
    },
    setPendingScheduledWakePrompt: (targetKey, reason, text) => {
      const st = getSocialV2State(targetKey);
      st.pendingExtScheduledPrompt = { reason, text, at: Date.now() };
    },
    scheduleWakeV2,
    allowedImageRoots: [
      path.join(rootDir, 'extensions'),
      path.join(stateDir, 'plugin-sandbox-home'),
    ],
    appendActivity,
    log,
  });
  scheduler.start();
  return scheduler;
}
