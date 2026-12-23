/**
 * 控制台 UI 外观偏好、光学参数、侧边栏布局与自定义背景图持久化辅助模块 (src/routes/console-admin-ui-prefs.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_UI_CUSTOM_BG_BYTES = 8 * 1024 * 1024;
export const UI_CUSTOM_BG_TYPES = Object.freeze([
  { ext: 'png', mime: 'image/png' },
  { ext: 'jpg', mime: 'image/jpeg' },
  { ext: 'webp', mime: 'image/webp' },
  { ext: 'gif', mime: 'image/gif' },
]);
export const DEFAULT_UI_PREFS = Object.freeze({
  styleMode: 'liquid',
  theme: 'light',
  blur: 0,
  scrim: 28,
  cardOpacity: 62,
  frostedBlur: 20,
  simpleCardOpacity: 92,
  fit: 'cover',
  fileName: '',
});
export const DEFAULT_UI_OPTICS = Object.freeze({
  refract: 1.20,
  disp: 0.32,
  rim: 0.82,
  svgScale: 22,
  curvature: 1.00,
  vibrancy: 1.35,
  frost: 8,
  cardOpacity: 64,
});

function clampRoundedNumber(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampFloatNumber(raw, min, max, digits, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = Math.pow(10, digits);
  return Math.round(clamped * factor) / factor;
}

export function normalizeUiOptics(input = {}, base = DEFAULT_UI_OPTICS) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fb = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_OPTICS;
  const refract = clampFloatNumber(src.refract, 0, 2.2, 2, clampFloatNumber(fb.refract, 0, 2.2, 2, DEFAULT_UI_OPTICS.refract));
  const inferredFrost = refract < 1.33 ? 8 : (refract < 1.58 ? 5 : 3);
  const inferredOpacity = refract < 1.33 ? 64 : (refract < 1.58 ? 38 : 22);
  return {
    refract,
    disp: clampFloatNumber(src.disp, 0, 1.0, 2, clampFloatNumber(fb.disp, 0, 1.0, 2, DEFAULT_UI_OPTICS.disp)),
    rim: clampFloatNumber(src.rim, 0.0, 1.5, 2, clampFloatNumber(fb.rim, 0.0, 1.5, 2, DEFAULT_UI_OPTICS.rim)),
    svgScale: clampRoundedNumber(src.svgScale, 0, 48, clampRoundedNumber(fb.svgScale, 0, 48, DEFAULT_UI_OPTICS.svgScale)),
    curvature: clampFloatNumber(src.curvature, 0.4, 1.8, 2, clampFloatNumber(fb.curvature, 0.4, 1.8, 2, DEFAULT_UI_OPTICS.curvature)),
    vibrancy: clampFloatNumber(src.vibrancy, 0.8, 2.2, 2, clampFloatNumber(fb.vibrancy, 0.8, 2.2, 2, DEFAULT_UI_OPTICS.vibrancy)),
    frost: clampFloatNumber(src.frost, 0, 16, 1, clampFloatNumber(fb.frost, 0, 16, 1, inferredFrost)),
    cardOpacity: clampRoundedNumber(src.cardOpacity, 10, 92, clampRoundedNumber(fb.cardOpacity, 10, 92, inferredOpacity)),
  };
}

const VALID_UI_SIDEBAR_MODULES = Object.freeze(['daily', 'behavior', 'channels', 'ops', 'installed']);
export const DEFAULT_UI_SIDEBAR = Object.freeze({
  mode: 'list',
  activeDrawerModule: 'daily',
  hiddenPluginsCollapsed: true,
  orderByModule: Object.freeze({}),
  expandedByModule: Object.freeze({}),
  hiddenPlugins: Object.freeze([]),
  hiddenViews: Object.freeze([]),
  disabledFeatures: Object.freeze([]),
});

function sanitizeUiSidebarOrderMap(rawMap, fallbackMap) {
  const out = {};
  const seed = (fallbackMap && typeof fallbackMap === 'object' && !Array.isArray(fallbackMap)) ? fallbackMap : {};
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Array.isArray(seed[mod])) continue;
    const cleanSeed = [];
    const seenSeed = new Set();
    for (const item of seed[mod]) {
      const s = typeof item === 'string' ? item.trim() : '';
      if (!s || !/^[a-zA-Z0-9:_-]{1,64}$/.test(s) || seenSeed.has(s)) continue;
      seenSeed.add(s);
      cleanSeed.push(s);
      if (cleanSeed.length >= 48) break;
    }
    if (cleanSeed.length) out[mod] = cleanSeed;
  }
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Object.hasOwn(rawMap, mod)) continue;
    const arr = rawMap[mod];
    if (!Array.isArray(arr)) {
      delete out[mod];
      continue;
    }
    const clean = [];
    const seen = new Set();
    for (const item of arr) {
      const s = typeof item === 'string' ? item.trim() : '';
      if (!s || !/^[a-zA-Z0-9:_-]{1,64}$/.test(s) || seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 48) break;
    }
    if (clean.length) out[mod] = clean;
    else delete out[mod];
  }
  return out;
}

function sanitizeUiSidebarExpandedMap(rawMap, fallbackMap) {
  const out = {};
  const seed = (fallbackMap && typeof fallbackMap === 'object' && !Array.isArray(fallbackMap)) ? fallbackMap : {};
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (typeof seed[mod] === 'boolean') out[mod] = seed[mod];
  }
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const mod of VALID_UI_SIDEBAR_MODULES) {
    if (!Object.hasOwn(rawMap, mod)) continue;
    if (typeof rawMap[mod] === 'boolean') out[mod] = rawMap[mod];
    else if (rawMap[mod] === null) delete out[mod];
  }
  return out;
}

function sanitizeUiHiddenPlugins(rawArr, fallbackArr) {
  const source = Array.isArray(rawArr) ? rawArr : (Array.isArray(fallbackArr) ? fallbackArr : []);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 64) break;
  }
  return out;
}

function sanitizeUiIdList(rawArr, fallbackArr, maxItems = 64) {
  const source = Array.isArray(rawArr) ? rawArr : (Array.isArray(fallbackArr) ? fallbackArr : []);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s || !/^[a-z0-9][a-z0-9:_-]{0,63}$/i.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeUiSidebar(input = {}, base = DEFAULT_UI_SIDEBAR) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fb = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_SIDEBAR;
  const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
  const fbMode = fb.mode === 'drawer' ? 'drawer' : 'list';
  const mode = rawMode === 'drawer' ? 'drawer' : (rawMode === 'list' ? 'list' : fbMode);
  const rawMod = typeof src.activeDrawerModule === 'string' ? src.activeDrawerModule.trim().toLowerCase() : '';
  const fbMod = VALID_UI_SIDEBAR_MODULES.includes(fb.activeDrawerModule) ? fb.activeDrawerModule : 'daily';
  const activeDrawerModule = VALID_UI_SIDEBAR_MODULES.includes(rawMod) ? rawMod : fbMod;
  const hiddenPluginsCollapsed = typeof src.hiddenPluginsCollapsed === 'boolean'
    ? src.hiddenPluginsCollapsed
    : (typeof fb.hiddenPluginsCollapsed === 'boolean' ? fb.hiddenPluginsCollapsed : true);
  return {
    mode,
    activeDrawerModule,
    hiddenPluginsCollapsed,
    orderByModule: sanitizeUiSidebarOrderMap(src.orderByModule, fb.orderByModule),
    expandedByModule: sanitizeUiSidebarExpandedMap(src.expandedByModule, fb.expandedByModule),
    hiddenPlugins: sanitizeUiHiddenPlugins(src.hiddenPlugins, fb.hiddenPlugins),
    hiddenViews: sanitizeUiIdList(src.hiddenViews, fb.hiddenViews),
    disabledFeatures: sanitizeUiIdList(src.disabledFeatures, fb.disabledFeatures),
  };
}

export function normalizeUiPrefs(input = {}, base = DEFAULT_UI_PREFS) {
  const src = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  const fallback = (base && typeof base === 'object' && !Array.isArray(base)) ? base : DEFAULT_UI_PREFS;

  let styleMode = fallback.styleMode || 'liquid';
  const rawStyle = typeof src.styleMode === 'string' ? src.styleMode.trim().toLowerCase() : '';
  if (rawStyle === 'liquid' || rawStyle === 'frosted' || rawStyle === 'simple') {
    styleMode = rawStyle;
  } else if (typeof src.themeVariant === 'string') {
    const tv = src.themeVariant.trim().toLowerCase();
    if (tv === 'google-frosted-dark' || tv === 'google-frosted-light') styleMode = 'frosted';
    else if (tv === 'google-dark' || tv === 'google-light') styleMode = 'simple';
  }

  let theme = fallback.theme === 'dark' ? 'dark' : 'light';
  const rawTheme = typeof src.theme === 'string' ? src.theme.trim().toLowerCase() : '';
  if (rawTheme === 'light' || rawTheme === 'google-light' || rawTheme === 'google-frosted-light') {
    theme = 'light';
  } else if (rawTheme === 'dark' || rawTheme === 'google-dark' || rawTheme === 'google-frosted-dark') {
    theme = 'dark';
  }

  const fit = src.fit === 'contain'
    ? 'contain'
    : (src.fit === 'cover' ? 'cover' : (fallback.fit === 'contain' ? 'contain' : 'cover'));
  const fileName = typeof src.fileName === 'string'
    ? src.fileName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
    : (typeof fallback.fileName === 'string' ? fallback.fileName.slice(0, 120) : '');

  return {
    styleMode,
    theme,
    blur: clampRoundedNumber(src.blur, 0, 24, clampRoundedNumber(fallback.blur, 0, 24, DEFAULT_UI_PREFS.blur)),
    scrim: clampRoundedNumber(src.scrim, 0, 85, clampRoundedNumber(fallback.scrim, 0, 85, DEFAULT_UI_PREFS.scrim)),
    cardOpacity: clampRoundedNumber(src.cardOpacity, 36, 90, clampRoundedNumber(fallback.cardOpacity, 36, 90, DEFAULT_UI_PREFS.cardOpacity)),
    frostedBlur: clampRoundedNumber(src.frostedBlur, 0, 40, clampRoundedNumber(fallback.frostedBlur, 0, 40, DEFAULT_UI_PREFS.frostedBlur)),
    simpleCardOpacity: clampRoundedNumber(src.simpleCardOpacity, 20, 100, clampRoundedNumber(fallback.simpleCardOpacity, 20, 100, DEFAULT_UI_PREFS.simpleCardOpacity)),
    fit,
    fileName,
  };
}

export function sniffUiBgMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buf.length >= 6) {
    const gifHdr = buf.subarray(0, 6).toString('ascii');
    if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
      return { ext: 'gif', mime: 'image/gif' };
    }
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export function findPersistedUiBgFile(stateDir) {
  if (!stateDir) return null;
  for (const item of UI_CUSTOM_BG_TYPES) {
    const fp = path.join(stateDir, `ui-custom-bg.${item.ext}`);
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size > 0 && st.size <= MAX_UI_CUSTOM_BG_BYTES) {
        return {
          filePath: fp,
          ext: item.ext,
          mime: item.mime,
          bytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
      }
    } catch {}
  }
  return null;
}

export function atomicWriteBinaryFile(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(filePath, { force: true }); } catch {}
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw renameErr || err;
    }
  }
}
