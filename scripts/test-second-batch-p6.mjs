import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { readBridgeSourceTree } from './helpers/read-bridge-source.mjs';
import { normalizeBodyWithContentType, proxyAwareFetch } from '../src/system-proxy.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { AgyApiClient, buildAgyCliEnv } from '../src/agy-client.js';
import { sniffImage } from '../src/media-normalize.js';

// 第二批核心能力并发分片套件 (6/6，共 17 组测试)
test('console-admin 外观偏好与自定义背景持久化：/api/ui-prefs 范围裁剪、魔数校验、旧扩展名清理、流式读取与前端同步接线', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ui-prefs-'));
  try {
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const atomicWriteJson = (p, obj) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, p);
    };
    const readJsonSafe = (p, fb) => {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; }
    };
    const route = createConsoleAdminRoutes({
      cfg: {},
      ROOT: tmpDir,
      STATE_DIR: stateDir,
      readJsonSafe,
      atomicWriteJson,
      atomicWriteText: (p, txt) => fs.writeFileSync(p, txt, 'utf8'),
      log: () => {},
    });

    const callApi = async (method, urlStr, bodyObj = {}, headers = {}, rawRes = null) => {
      let status = 200;
      let payload = null;
      const handled = await route(
        { method, headers },
        rawRes || {},
        new URL(urlStr, 'http://127.0.0.1:3120'),
        {
          readBody: async () => bodyObj,
          sendJson: (obj, code = 200) => { payload = obj; status = code; },
        },
      );
      return { handled, status, payload };
    };

    // 1) Agent 沙箱令牌拦截（403）
    const denied = await callApi('GET', '/api/ui-prefs', {}, { 'x-agent-token': 'tok-123' });
    assert.equal(denied.handled, true);
    assert.equal(denied.status, 403);
    assert.equal(denied.payload?.ok, false);

    // 2) 初始未持久化状态
    const initRes = await callApi('GET', '/api/ui-prefs');
    assert.equal(initRes.status, 200);
    assert.equal(initRes.payload?.ok, true);
    assert.equal(initRes.payload?.persisted, false);
    assert.equal(initRes.payload?.hasCustomBg, false);
    assert.equal(initRes.payload?.prefs?.styleMode, 'liquid');
    assert.equal(initRes.payload?.prefs?.theme, 'light');

    // 3) 保存并校验滑块参数裁剪与主题归一化
    const saveRes = await callApi('POST', '/api/ui-prefs', {
      prefs: {
        styleMode: 'frosted',
        theme: 'light',
        blur: 99,
        scrim: -10,
        cardOpacity: 12,
        frostedBlur: 95,
        simpleCardOpacity: 150,
        fit: 'contain',
        fileName: 'wallpaper.png',
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.payload?.persisted, true);
    assert.deepEqual(saveRes.payload?.prefs, {
      styleMode: 'frosted',
      theme: 'light',
      blur: 24,
      scrim: 0,
      cardOpacity: 36,
      frostedBlur: 40,
      simpleCardOpacity: 100,
      fit: 'contain',
      fileName: 'wallpaper.png',
    });
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-prefs.json')), true);

    const reloadRes = await callApi('GET', '/api/ui-prefs');
    assert.equal(reloadRes.payload?.persisted, true);
    assert.equal(reloadRes.payload?.prefs?.styleMode, 'frosted');
    assert.equal(reloadRes.payload?.prefs?.theme, 'light');
    assert.equal(reloadRes.payload?.prefs?.blur, 24);

    // 4) 上传 PNG 背景图 -> 落盘 ui-custom-bg.png
    const pngBuf = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const pngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
    const upPng = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: pngDataUrl,
      fileName: 'cat-bg.png',
    });
    assert.equal(upPng.status, 200);
    assert.equal(upPng.payload?.ok, true);
    assert.equal(upPng.payload?.ext, 'png');
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.png')), true);

    // 5) 切换上传 WebP 背景图 -> 落盘 ui-custom-bg.webp 并自动清理旧 .png 残留
    const webpBuf = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
    ]);
    const webpDataUrl = `data:image/webp;base64,${webpBuf.toString('base64')}`;
    const upWebp = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: webpDataUrl,
      fileName: 'cat-bg.webp',
    });
    assert.equal(upWebp.status, 200);
    assert.equal(upWebp.payload?.ext, 'webp');
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.png')), false);

    // 6) DataURL 声明 MIME 与实际魔数不一致 -> 400 拒绝且不破坏已有背景
    const fakePngWithJpgMagic = `data:image/png;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')}`;
    const badMagic = await callApi('POST', '/api/ui-prefs/bg', { dataUrl: fakePngWithJpgMagic });
    assert.equal(badMagic.status, 400);
    assert.equal(badMagic.payload?.ok, false);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), true);

    // 7) 超过 8MB 限制 -> 413 拒绝
    const oversizeBuf = Buffer.alloc(8 * 1024 * 1024 + 16, 0x41);
    pngBuf.copy(oversizeBuf, 0);
    const oversizeRes = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: `data:image/png;base64,${oversizeBuf.toString('base64')}`,
    });
    assert.equal(oversizeRes.status, 413);
    assert.equal(oversizeRes.payload?.ok, false);

    // 8) GET /api/ui-prefs/bg JSON 往返（兼容 MCP App qq_cat_api_proxy）与 ?raw=1 二进制读取
    const getBgJson = await callApi('GET', '/api/ui-prefs/bg');
    assert.equal(getBgJson.status, 200);
    assert.equal(getBgJson.payload?.hasBg, true);
    assert.equal(getBgJson.payload?.mimeType, 'image/webp');
    assert.equal(getBgJson.payload?.dataUrl, webpDataUrl);
    const bgChunk = await callApi('GET', '/api/ui-prefs/bg?chunk=0');
    assert.equal(bgChunk.payload?.data, webpBuf.toString('base64'));
    assert.equal((await callApi('GET', '/api/ui-prefs/bg?chunk=1')).status, 400);

    let rawCode = 0;
    let rawHeaders = {};
    let rawBody = null;
    await callApi('GET', '/api/ui-prefs/bg?raw=1', {}, {}, {
      writeHead: (c, h) => { rawCode = c; rawHeaders = h; },
      end: (b) => { rawBody = b; },
    });
    assert.equal(rawCode, 200);
    assert.equal(rawHeaders['content-type'], 'image/webp');
    assert.equal(Buffer.compare(rawBody, webpBuf), 0);

    // 9) POST /api/ui-prefs/bg/clear 与 DELETE /api/ui-prefs/bg 清理验证
    const clearRes = await callApi('POST', '/api/ui-prefs/bg/clear');
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.payload?.cleared, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), false);

    const delEmptyRes = await callApi('DELETE', '/api/ui-prefs/bg');
    assert.equal(delEmptyRes.status, 200);
    assert.equal(delEmptyRes.payload?.cleared, false);
    assert.equal(delEmptyRes.payload?.hasCustomBg, false);

    // 10) 前端同步与旧缓存迁移代码接线校验
    const biliJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'bilibili.js'), 'utf8');
    assert.match(biliJs, /\/api\/ui-prefs/);
    assert.match(biliJs, /\/api\/ui-prefs\/bg\/clear/);
    assert.match(biliJs, /scheduleSyncUiPrefsToBackend\(250\)/);
    assert.match(biliJs, /hadInitialLocalAppearanceCache/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  }
});

test('群聊画像卡片圆角矩形与长文本防溢出 CSS 回归校验（google-* 主题防 999px 椭圆覆盖 + 花括号配平）', () => {
  const googleCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'google-dark.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'liquid-glass.css'), 'utf8');

  assert.match(
    googleCss,
    /button\.mem-member-item[\s\S]*?\{[^}]*border-radius:\s*14px;[^}]*overflow:\s*hidden;/,
    'google-dark.css 必须为 button.mem-member-item 显式指定 border-radius: 14px 与 overflow: hidden',
  );
  assert.match(
    googleCss,
    /button\.role-filter-item[\s\S]*?\{[^}]*border-radius:\s*10px;/,
    'google-dark.css 必须为 button.role-filter-item 显式保留 border-radius: 10px',
  );
  assert.match(liquidCss, /\.mem-member-item\s*\{[^}]*overflow:\s*hidden;/);
  assert.match(liquidCss, /\.mem-member-top\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
  assert.match(liquidCss, /\.mem-member-snippet\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/);

  const checkCssBraces = (cssText, label) => {
    const stripped = cssText
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
    let depth = 0;
    for (const ch of stripped) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, `${label} 出现多余右花括号`);
    }
    assert.equal(depth, 0, `${label} 花括号未配平 (depth=${depth})`);
  };
  checkCssBraces(googleCss, 'google-dark.css');
  checkCssBraces(liquidCss, 'liquid-glass.css');
});

test('无损升级自定义配置保护：AGENTS.md 用户备份保留、custom-preset 旧快照参数继承与 loadConfig 自定义档位防覆盖', async () => {
  const { ensureRuntimeInitialized } = await import('../src/runtime-paths.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-upgrade-safe-'));
  try {
    // 1) 首次初始化生成默认 cat-workspace/AGENTS.md，若用户未修改（无 preset-backups），可正常同步
    ensureRuntimeInitialized(tmpDir);
    const dstAgents = path.join(tmpDir, 'cat-workspace', 'AGENTS.md');
    assert.equal(fs.existsSync(dstAgents), true);
    const initRoleState = JSON.parse(fs.readFileSync(path.join(tmpDir, 'state', 'current-role.json'), 'utf8'));
    assert.equal(initRoleState.role, '双子星猫', '首次初始化默认角色卡必须为双子星猫');
    for (const builtinCard of ['双子星猫.md', '极其星芒猫.md', 'AI娘篝火双子.md']) {
      assert.equal(fs.existsSync(path.join(tmpDir, 'roles', builtinCard)), true, `内置角色卡 ${builtinCard} 应随初始化同步`);
    }

    // 模拟用户在控制台编辑并保存过 AGENTS.md（留下了 state/preset-backups/*.AGENTS.md.* 备份）
    const customAgentsText = '# 用户自定义沙箱提示词\n请保持我的专属猫娘规则不被更新覆盖。\n';
    fs.writeFileSync(dstAgents, customAgentsText, 'utf8');
    const backupDir = path.join(tmpDir, 'state', 'preset-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'qq-chat-v2.AGENTS.md.20261210T000000'), 'old-backup', 'utf8');

    // 再次执行启动初始化（模拟插件热更新后重启），绝不覆盖用户改好的 AGENTS.md
    ensureRuntimeInitialized(tmpDir);
    assert.equal(fs.readFileSync(dstAgents, 'utf8'), customAgentsText);

    // 2) social-v2-core 还原旧版 customPreset 快照时，自动继承旧的 messageMergeWaitMs 与 900ms 表情停顿
    const cfgFile = path.join(tmpDir, 'config.json');
    const legacySnap = {
      savedAt: '2026-11-01T00:00:00.000Z',
      socialV2: {
        wake: {
          messageMergeEnabled: true,
          messageMergeWaitMs: 1800,
          recommendedProbability: 0.08,
        },
        send: {
          burstEnabled: true,
          burstIntervalMinMs: 1000,
          burstIntervalMaxMs: 2500,
          gapBaseMs: 800,
        },
      },
    };
    const diskConfig = {
      socialV2: {
        activePreset: 'balanced',
        customPreset: legacySnap,
        wake: { messageMergeWaitMs: 2000, privateMessageMergeWaitMs: 600, recommendedProbability: 0.03 },
        send: { burstIntervalMinMs: 350, stickerGapMs: 240 },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(diskConfig, null, 2), 'utf8');

    const v2Route = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: structuredClone(diskConfig),
      socialV2: { conversations: new Map() },
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      saveSocialV2State: () => {},
      syncProactiveTimersV2: () => {},
      log: () => {},
    });

    let applyRes = null;
    await v2Route(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      {
        readBody: async () => ({ action: 'apply' }),
        sendJson: (o) => { applyRes = o; },
      },
    );
    assert.equal(applyRes?.ok, true);
    const savedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(savedCfg.socialV2.activePreset, 'custom');
    assert.equal(savedCfg.socialV2.wake.privateMessageMergeWaitMs, 1800);
    assert.equal(savedCfg.socialV2.wake.recommendedProbability, 0.08);
    assert.equal(savedCfg.socialV2.send.stickerGapMs, 900);

    // 3) bridge.js loadConfig 自定义配置防覆盖守卫接线检查
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /rawFileWake\.privateMessageMergeWaitMs === undefined && rawFileWake\.messageMergeWaitMs !== undefined/);
    assert.match(bridgeSrc, /rawFileSend\.stickerGapMs === undefined && \(rawFileSend\.burstIntervalMinMs !== undefined \|\| rawFileSend\.gapBaseMs !== undefined\)/);
    assert.match(bridgeSrc, /preserveCustomWakeProb/);
    assert.match(bridgeSrc, /rawFileV2\?\.activePreset !== 'custom' && Number\(cfg\.role\.injectEveryNWakes\) === 4/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  }
});

test('custom-preset 颜文字 (kaomoji) 快照保存与恢复：开启切省流再恢复、关闭切活跃再恢复、发送频率还原及旧快照缺字段保留当前值', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-kaomoji-preset-'));
  try {
    const cfgFile = path.join(tmpDir, 'config.json');
    const initialCfg = {
      socialV2: {
        enabled: true,
        activePreset: 'balanced',
        kaomoji: { enabled: false, sendProbability: 0.3 },
        wake: { recommendedProbability: 0.03 },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(initialCfg, null, 2), 'utf8');

    const runtimeCfg = structuredClone(initialCfg);
    const route = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: runtimeCfg,
      socialV2: { conversations: new Map(), paused: false },
      silenceJudge: { updateConfig: (c) => c, getConfig: () => ({ mode: 'shadow', threshold: 0.45 }) },
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, `${JSON.stringify(o, null, 2)}\n`, 'utf8'),
      saveSocialV2State: () => {},
      syncProactiveTimersV2: () => {},
      log: () => {},
    });

    const postJson = async (pathname, bodyObj) => {
      let status = 200;
      let payload = null;
      const handled = await route(
        { method: 'POST', headers: {} },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => bodyObj,
          sendJson: (o, code = 200) => { payload = o; status = code; },
        },
      );
      assert.equal(handled, true);
      assert.equal(status, 200);
      return payload;
    };

    // 场景 1：开启颜文字 + 65% 发送频率 -> 保存自定义 -> 切到极简省流（关闭颜文字）且中途改频率为 20% -> 恢复自定义配置
    await postJson('/api/socialV2/config', { kaomoji: { enabled: true, sendProbability: 0.65 } });
    const saveOpen = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(saveOpen?.customPreset?.socialV2?.kaomoji, { enabled: true, sendProbability: 0.65 });

    // 模拟切换到「极简省流」（关闭 kaomoji，保留当时频率），随后又把频率调成 0.2
    await postJson('/api/socialV2/config', { activePreset: 'eco', kaomoji: { enabled: false } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.65 });
    await postJson('/api/socialV2/config', { kaomoji: { enabled: false, sendProbability: 0.2 } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.2 });

    // 切回「自定义配置」：应恢复 enabled=true 且 sendProbability=0.65
    const applyOpen = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyOpen?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.65 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: true, sendProbability: 0.65 });

    // 场景 2：关闭颜文字 + 45% 发送频率 -> 保存自定义 -> 切到活跃群聊（开启颜文字）并改频率为 80% -> 恢复自定义配置
    await postJson('/api/socialV2/config', { kaomoji: { enabled: false, sendProbability: 0.45 } });
    const saveClosed = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(saveClosed?.customPreset?.socialV2?.kaomoji, { enabled: false, sendProbability: 0.45 });

    await postJson('/api/socialV2/config', { activePreset: 'lively', kaomoji: { enabled: true } });
    await postJson('/api/socialV2/config', { kaomoji: { enabled: true, sendProbability: 0.8 } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.8 });

    const applyClosed = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyClosed?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.45 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: false, sendProbability: 0.45 });

    // 场景 3：旧版快照缺少 kaomoji 字段时，恢复自定义配置应保留当前 kaomoji 值不重置；重新保存即可写入快照
    const diskWithoutKaomojiSnap = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    delete diskWithoutKaomojiSnap.socialV2.customPreset.socialV2.kaomoji;
    diskWithoutKaomojiSnap.socialV2.kaomoji = { enabled: true, sendProbability: 0.75 };
    runtimeCfg.socialV2.customPreset = structuredClone(diskWithoutKaomojiSnap.socialV2.customPreset);
    runtimeCfg.socialV2.kaomoji = { enabled: true, sendProbability: 0.75 };
    fs.writeFileSync(cfgFile, JSON.stringify(diskWithoutKaomojiSnap, null, 2), 'utf8');

    const applyLegacy = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyLegacy?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.75 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: true, sendProbability: 0.75 });

    const resaveLegacy = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(resaveLegacy?.customPreset?.socialV2?.kaomoji, { enabled: true, sendProbability: 0.75 });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  }
});

test('kaomoji bank (src/kaomoji.js): 48 分类同义词与模糊解析、牌堆不放回抽样、占位符展开/剥离与 TTS 过滤', async () => {
  const {
    KAOMOJI_BANK,
    KAOMOJI_SYNONYMS,
    resolveCategory,
    drawFromCategory,
    replaceKaomojiPlaceholders,
    stripKaomojiPlaceholders,
    pickKaomojiSample,
    buildKaomojiPromptLine,
    stripKaomojiFromText,
  } = await import('../src/kaomoji-lib.js');
  const { cleanTextForTts } = await import('../src/tts-engine.js');

  const kTag = (word) => ['{', '{', 'k:', word, '}', '}'].join('');

  // 1. 48 个分类库完整性与同义词/模糊匹配
  const bankKeys = Object.keys(KAOMOJI_BANK);
  assert.equal(bankKeys.length, 48);
  assert.ok(Object.keys(KAOMOJI_SYNONYMS).length > 100);
  assert.equal(resolveCategory('开心'), '开心');
  assert.equal(resolveCategory('笑死'), '大笑');
  assert.equal(resolveCategory('修bug'), '敲代码');
  assert.equal(resolveCategory('吸奶茶'), '喝奶茶');
  assert.equal(resolveCategory('哈基米'), '猫猫');
  assert.equal(resolveCategory('好开心呀'), '开心');

  // 2. Fisher-Yates 不放回抽样：同一轮牌堆内不重复，跨轮边界不连发同一个
  const xmasPool = new Set(KAOMOJI_BANK['圣诞快乐']);
  assert.equal(xmasPool.size, 5);
  const seenInRound = new Set();
  let prevSample = '';
  for (let i = 0; i < 12; i += 1) {
    const sample = drawFromCategory('圣诞快乐');
    assert.ok(xmasPool.has(sample));
    if (i < 5) seenInRound.add(sample);
    if (prevSample) assert.notEqual(sample, prevSample, '跨轮洗牌交界处不应连出完全相同的颜文字');
    prevSample = sample;
  }
  assert.equal(seenInRound.size, 5, '5 次不放回抽取应遍历完整牌堆');

  // 3. 正文占位符展开、关闭态剥离与 TTS 播报清理
  const rawInput = `好耶${kTag('庆祝')}今晚继续${kTag('修bug')}`;
  const expanded = replaceKaomojiPlaceholders(rawInput);
  assert.equal(expanded.includes('k:'), false);
  assert.ok(KAOMOJI_BANK['庆祝'].some((item) => expanded.includes(item)));
  assert.ok(KAOMOJI_BANK['敲代码'].some((item) => expanded.includes(item)));

  assert.equal(stripKaomojiPlaceholders(rawInput), '好耶今晚继续');
  assert.equal(stripKaomojiFromText(`收到啦 ${kTag('猫猫')} (123)`), '收到啦 (123)');
  assert.equal(cleanTextForTts(`早上好呀${kTag('早安')}记得吃早饭`), '早上好呀 记得吃早饭');

  // 4. pickKaomojiSample 与提示词引导支持 48 分类及占位符语法
  assert.ok(KAOMOJI_BANK['喝奶茶'].includes(pickKaomojiSample('奶茶')));
  assert.ok(KAOMOJI_BANK['傲娇'].includes(pickKaomojiSample(kTag('傲娇'))));
  assert.match(buildKaomojiPromptLine({ enabled: true, allowed: true, probability: 0.65 }), /情绪或场景词/);
  assert.match(buildKaomojiPromptLine({ enabled: false, allowed: false, probability: 0.65 }), /严禁在回复中输出任何颜文字/);
});

test('runtime-paths Electron/Antigravity.exe MCP 防抢焦点：优先选择独立 Node，无独立 Node 时自动注入 ELECTRON_RUN_AS_NODE=1', async () => {
  const { CODE_ROOT, ensureRuntimeInitialized, resolveNodeRuntimeExecutable } = await import('../src/runtime-paths.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-mcp-focus-'));
  try {
    const mcpCfgPath = path.join(tmpDir, 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', 'mcp_config.json');
    const agyExe = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe';
    const standaloneNode = 'C:\\Program Files\\nodejs\\node.exe';

    // 1. Electron / Antigravity 宿主 + 本机装有独立 node.exe（含引号 PATH、忽略相对目录）：3 个 MCP 均指向独立 node.exe，逐项核对脚本参数
    ensureRuntimeInitialized(tmpDir, {
      platform: 'win32',
      execPath: agyExe,
      versions: { node: '22.14.0', electron: '35.1.2' },
      env: {
        Path: '.;.\\bin;"C:\\Windows\\System32";"D:\\EmptyDir"',
        ProgramFiles: 'C:\\Program Files',
      },
      statSyncFn: (fp) => {
        if (fp === standaloneNode) return { isFile: () => true, size: 70_000_000 };
        if (fp === '.\\node.exe' || fp === '.\\bin\\node.exe') return { isFile: () => true, size: 100 };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    const mcpWithNode = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    assert.deepEqual(Object.keys(mcpWithNode.mcpServers), ['onebot', 'onebot-host', 'web-search-safe']);
    assert.deepEqual(mcpWithNode.mcpServers.onebot.args, [path.join(CODE_ROOT, 'src', 'mcp-onebot-safe.js')]);
    assert.deepEqual(mcpWithNode.mcpServers['onebot-host'].args, [path.join(CODE_ROOT, 'src', 'mcp-host-server.js')]);
    assert.deepEqual(mcpWithNode.mcpServers['web-search-safe'].args, [path.join(CODE_ROOT, 'src', 'mcp-web-search-safe.js')]);
    for (const srv of Object.values(mcpWithNode.mcpServers)) {
      assert.equal(srv.command, standaloneNode);
      assert.deepEqual(srv.env, { QQ_CAT_DATA_DIR: tmpDir });
    }

    // 2. 免装独立 Node 的纯桌面端用户（即使 ELECTRON_RUN_AS_NODE 模式下 versions.electron 未暴露，仅凭 Antigravity.exe 文件名识别）：
    //    回退 Antigravity.exe 时必须在 3 个 MCP 的 env 中强制写入 ELECTRON_RUN_AS_NODE: "1"，杜绝拉起 GUI 抢占前台焦点
    ensureRuntimeInitialized(tmpDir, {
      platform: 'win32',
      execPath: agyExe,
      versions: { node: '22.14.0' },
      env: { PATH: 'C:\\Windows\\System32' },
      statSyncFn: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    const mcpElectronFallback = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    for (const srv of Object.values(mcpElectronFallback.mcpServers)) {
      assert.equal(srv.command, agyExe);
      assert.deepEqual(srv.env, {
        QQ_CAT_DATA_DIR: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      });
    }

    // 3. 普通独立 Node 进程（无 versions.electron 且可执行文件为 node / node.exe）：原样保留自身 execPath 且不附加多余环境变量
    const directNode = resolveNodeRuntimeExecutable({
      platform: 'win32',
      execPath: 'D:\\nvm\\v22.14.0\\node.exe',
      versions: { node: '22.14.0' },
      env: { PATH: 'C:\\Program Files\\nodejs' },
      statSyncFn: () => ({ isFile: () => true, size: 70_000_000 }),
    });
    assert.equal(directNode.command, 'D:\\nvm\\v22.14.0\\node.exe');
    assert.equal(directNode.needsElectronRunAsNode, false);
    assert.deepEqual(directNode.env, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('system-proxy & safe-fetch (PR #31): 代理隧道纯 IP HTTPS 传递 host 校验证书且 DoH 包含域名备用端点', () => {
  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  const safeFetchSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'safe-fetch.js'), 'utf8');

  assert.match(
    sysProxySrc,
    /tls\.connect\(\{\s*socket:\s*tunnelSocket,\s*host:\s*cleanHost,\s*servername:\s*!net\.isIP\(cleanHost\)\s*\?\s*cleanHost\s*:\s*undefined,\s*rejectUnauthorized:\s*true,?\s*\}\)/s,
  );
  assert.match(
    safeFetchSrc,
    /tls\.connect\(\{\s*socket:\s*tunnelSocket,\s*host:\s*hostname,\s*servername:\s*!net\.isIP\(hostname\)\s*\?\s*hostname\s*:\s*undefined,\s*rejectUnauthorized:\s*true,?\s*\}\)/s,
  );
  assert.ok(safeFetchSrc.includes('dns.alidns.com/resolve'), 'DOH_ENDPOINTS 应包含域名形式备用 DoH 端点');
});

test('Issue #25: B 站逛片分享 QQ/微信前缀兼容、无 ffmpeg 时动静 GIF 首帧转 PNG 兜底及控制台 FFmpeg 状态直观提示', async () => {
  const { parseRoamShareTargets } = await import('../src/bili-client.js');
  const { normalizeImageForModel, sniffImage } = await import('../src/media-normalize.js');

  // 1. B 站自主逛片分享目标：兼容带平台前缀与无前缀
  const parsed = parseRoamShareTargets('qq:group:123456, qq:private:88888, wechat:group:999, group:654321, bili-dm');
  assert.equal(parsed.invalid.length, 0);
  assert.deepEqual(parsed.targets, [
    'qq:group:123456',
    'qq:private:88888',
    'wechat:group:999',
    'group:654321',
    'bili-dm',
  ]);

  // 2. 构造最小合法 2×2 单帧与双帧 GIF89a，模拟本机无 ffmpeg 时绝不拒发也绝不原样透传 image/gif
  const makeTestGif = (twoFrames = false, padBytes = 0) => {
    const header = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x02, 0x00,             // 2x2
      0x80, 0x00, 0x00,                   // GCT flag (2 colors)
      0xff, 0x44, 0x44,                   // color 0
      0x22, 0x88, 0xff,                   // color 1
    ]);
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]);
    // 2x2 all index 0 with minCodeSize=2: clear=4(100), 0(000), 0(000), 0(000), 0(000), eoi=5(101)
    // bits LSB-first: 100 -> 0x04; + 000<<3 -> 0x04; + 000<<6 -> 0x04,0x00; next 000,000,101 -> byte0=0x04, byte1=(0b101 << 7)&0xff ...
    // Standard 2x2 GIF LZW stream (minCodeSize=2): bytes [0x02, 0x03, 0x44, 0x01, 0x05, 0x00] -> wait:
    // code 4 (clear, 3b): 100
    // code 0 (3b): 000 -> 6b: 000100
    // code 0 (3b): 000 -> 9b: 000000100 -> byte0 = 0x04 (8b used, 1b '0' left)
    // code 0 (3b): 000 -> 4b: 0000
    // code 0 (3b): 000 -> 7b: 0000000
    // code 5 (eoi, 3b): 101 -> 10b: 1010000000 -> byte1 = 0x80 (8b used, 2b '10' -> 0x02 left) -> byte2 = 0x02
    const imgFrame = Buffer.from([
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
      0x02, 0x03, 0x04, 0x80, 0x02, 0x00,
    ]);
    const commentBlocks = [];
    if (padBytes > 0) {
      commentBlocks.push(Buffer.from([0x21, 0xfe]));
      let rem = padBytes;
      const chunk255 = Buffer.alloc(256, 0x41);
      chunk255[0] = 255;
      while (rem > 255) {
        commentBlocks.push(chunk255);
        rem -= 255;
      }
      if (rem > 0) {
        const tail = Buffer.alloc(rem + 1, 0x41);
        tail[0] = rem;
        commentBlocks.push(tail);
      }
      commentBlocks.push(Buffer.from([0x00]));
    }
    const parts = [header, ...commentBlocks, gce, imgFrame];
    if (twoFrames) parts.push(gce, imgFrame);
    parts.push(Buffer.from([0x3b]));
    return Buffer.concat(parts);
  };

  const missingFfmpeg = path.join(os.tmpdir(), 'definitely-missing-ffmpeg-binary-25');
  const prevPath = process.env.PATH;
  const prevFfEnv = process.env.FFMPEG_PATH;
  try {
    process.env.PATH = '';
    delete process.env.FFMPEG_PATH;

    const staticGif = makeTestGif(false, 0);
    const resStatic = await normalizeImageForModel(staticGif, 'image/gif', { ffmpegPath: missingFfmpeg });
    assert.equal(resStatic.ok, true);
    assert.equal(resStatic.mimeType, 'image/png');
    assert.equal(sniffImage(resStatic.buffer)?.format, 'png');

    const bigAnimGif = makeTestGif(true, 1_200_000); // > 1 MiB 动态 GIF 且本机无 ffmpeg
    const resBigAnim = await normalizeImageForModel(bigAnimGif, 'image/gif', { ffmpegPath: missingFfmpeg });
    assert.equal(resBigAnim.ok, true);
    assert.equal(resBigAnim.mimeType, 'image/png');
    assert.equal(sniffImage(resBigAnim.buffer)?.format, 'png');
    assert.match(resBigAnim.note, /首帧 PNG/);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevFfEnv === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prevFfEnv;
  }

  // 3. 控制台总览与表情包面板均已接线 FFmpeg 状态直观提示
  const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const routerSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  assert.ok(html.includes('id="ovStatFfmpeg"') && html.includes('id="ovFfmpegNotice"') && html.includes('id="stickerFfmpegNotice"'));
  assert.match(routerSrc, /function renderFfmpegCapabilityStatus\(/);
});

test('Issue #32: 实时围观「消息触发」卡片直接展示触发的具体 QQ 消息与事件，剥离固定角色卡与身份前缀', async () => {
  const vm = await import('node:vm');
  const {
    AgyApiClient,
    summarizePromptForLivePreview,
  } = await import('../src/agy-client.js');

  const fakeTok = ['agtok', 'sample', '9876543210'].join('_');
  const fullV2WakePrompt = [
    '【群聊黑话参考（理解群友用语，自然使用不硬套）】\n- 哈基米：可爱小猫',
    '【当前角色】哈基米\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n你是一只慵懒傲娇的橘猫，喜欢吃冻干，讨厌写长篇大论。\n【角色卡结束】',
    '【你的身份】你在 QQ 上的昵称是「猫猫」（QQ 10001）。消息里出现「@猫猫」指的就是你。',
    `【会话令牌】${fakeTok}（调用二代状态工具时请在参数中带上此令牌）`,
    '【此刻状态】未读 2 条；最近一条来自 群友A（2秒 前）：@猫猫 晚上吃什么呀',
    '【唤醒】qq:group:888888\n原因：atMention@seq18（触发这条是 2秒 前发的，来自「群友A」，不是刚刚）',
    `【本次消息快照】\n${JSON.stringify({
      messages: [
        { seq: 17, sender: '路人甲', text: '今天下班好饿' },
        { seq: 18, sender: '群友A', text: '@猫猫 晚上吃什么呀' },
      ],
      recent: [],
      readThroughSeq: 18,
    })}\n以上消息已提供，无需重复查询。`,
  ].join('\n\n');

  const previewAt = summarizePromptForLivePreview(fullV2WakePrompt);
  assert.equal(previewAt, '[atMention] 路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');
  assert.ok(!previewAt.includes('【角色卡'));
  assert.ok(!previewAt.includes('【你的身份】'));
  assert.ok(!previewAt.includes(fakeTok));

  // 拍一拍与主动冒泡快照提取
  const pokePrompt = [
    '【当前角色】哈基米\n（继续保持角色「哈基米」的设定说话）',
    '【唤醒】qq:group:888888\n原因：poke',
    `【本次消息快照】\n${JSON.stringify({
      messages: [{ seq: 22, sender: '系统', text: '[拍一拍] 群友B 拍了拍你的脑袋' }],
      recent: [],
      readThroughSeq: 22,
    })}`,
  ].join('\n\n');
  assert.equal(summarizePromptForLivePreview(pokePrompt), '[poke] [拍一拍] 群友B 拍了拍你的脑袋');

  const proactivePrompt = [
    '【当前角色】哈基米',
    '【主动机会】qq:group:888888\n原因：群里已经安静了一段时间',
    `【本次消息快照】\n${JSON.stringify({ messages: [], recent: [], readThroughSeq: 22 })}`,
  ].join('\n\n');
  assert.equal(summarizePromptForLivePreview(proactivePrompt), '[proactive] 会话安静了一段时间，触发主动冒泡检查');

  // 管理员插话、闹钟与普通聊天模式
  const injectPrompt = `【当前角色】哈基米\n【目标会话】qq:group:888888\n【会话令牌】${fakeTok}\n\n【管理员控制台指令】\n跟大家打个招呼发个颜文字\n\n（以上为管理员从网页控制台下发的实时指令）`;
  assert.equal(summarizePromptForLivePreview(injectPrompt), '[管理员插话] 跟大家打个招呼发个颜文字');

  const alarmPrompt = '【当前角色】哈基米\n【目标会话】qq:private:12345\n\n【持久化闹钟到点触发】\n类型：每日闹钟 (08:00)\n预定内容：叫老大起床吃早饭\n\n请用自然语气提醒对方。';
  assert.equal(summarizePromptForLivePreview(alarmPrompt), '[定时提醒] 每日闹钟 (08:00)：叫老大起床吃早饭');

  const normalChatPrompt = '【当前时间】2026-12-10 21:30 周四 晚上\n【当前角色】哈基米\n【角色卡 —— 以下是你的设定】\n傲娇猫猫\n【角色卡结束】\n\n群友C：猫猫帮我掷个骰子';
  assert.equal(summarizePromptForLivePreview(normalChatPrompt), '群友C：猫猫帮我掷个骰子');

  // 前端 live.js formatLivePromptPreview 解析校验（含防英文词误判与旧历史降级剥离）
  const liveSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  const startIdx = liveSrc.indexOf('const LIVE_TRIGGER_TAG_LABELS');
  const endIdx = liveSrc.indexOf('function shouldHideLiveNode');
  assert.ok(startIdx > 0 && endIdx > startIdx, 'live.js 应包含触发标签解析实现');
  const sandbox = {};
  vm.runInNewContext(`${liveSrc.slice(startIdx, endIdx)}\nthis.formatLivePromptPreview = formatLivePromptPreview;`, sandbox);

  const parsedAt = sandbox.formatLivePromptPreview(previewAt);
  assert.equal(parsedAt.badge, '被 @');
  assert.equal(parsedAt.text, '路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');

  const parsedFalsePrivate = sandbox.formatLivePromptPreview('[anyMessage] 群友D：这个类方法是 private 还是 public？');
  assert.equal(parsedFalsePrivate.badge, '消息触发');
  assert.equal(parsedFalsePrivate.text, '群友D：这个类方法是 private 还是 public？');

  const parsedLegacy = sandbox.formatLivePromptPreview(
    '【当前角色】哈基米\n【角色卡 —— 以下是你的设定】\n超长人设……\n【角色卡结束】\n【你的身份】你在 QQ 上的昵称是「猫猫」\n【此刻状态】未读 1 条；最近一条来自 群友E（3秒 前）：有人打游戏吗…'
  );
  assert.equal(parsedLegacy.badge, '消息触发');
  assert.equal(parsedLegacy.text, '群友E：有人打游戏吗…');

  // AgyApiClient turn_start 事件应携带提炼后的触发预览而非前 240 字角色卡前缀
  const { EventEmitter } = await import('node:events');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue32-'));
  try {
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');
    const liveEvents = [];
    const client = new AgyApiClient({
      backendMode: 'agy-cli',
      binaryPath: fakeBin,
      dataDir: tmpDir,
      workspaceDir: tmpDir,
      warmPoolEnabled: false,
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.stdin = { on: () => {}, end: () => {}, write: () => true };
        proc.kill = () => {};
        setImmediate(() => {
          proc.stdout.emit('data', `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '。' } })}\n`);
          proc.emit('close', 0);
        });
        return proc;
      },
    });
    client.subscribeLive((ev) => liveEvents.push(ev));
    await client.sessions.create({ sessionId: 'qq:group:888888' });
    await client.sessions.prompt({
      sessionId: 'qq:group:888888',
      content: [{ type: 'text', text: fullV2WakePrompt }],
    });
    await new Promise((r) => setTimeout(r, 60));
    const startEv = liveEvents.find((e) => e.type === 'turn_start');
    assert.ok(startEv, '应发出 turn_start 实时事件');
    assert.equal(startEv.promptPreview, '[atMention] 路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #33: botAgyHome 独立运行环境隔离、桌面端凭据白名单同步与控制台路由集成', async () => {
  const {
    buildAgyCliEnv,
    buildIsolatedAgyLoginCommand,
    inspectBotAgyHomeCredentials,
    resolveDefaultBotAgyHome,
    resolveEffectiveBotAgyHome,
    syncBotAgyHomeCredentials,
    validateSafeBotAgyHomePath,
  } = await import('../src/agy-client.js');
  const { createConsoleAdminRoutes } = await import('../src/routes/console-admin.js');
  const { decide } = await import('../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue33-'));
  try {
    const fakeDesktopHome = path.join(tmpRoot, 'desktop-home');
    const dataDir = path.join(tmpRoot, 'data-dir');
    const workspaceDir = path.join(dataDir, 'cat-workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'state', 'ref-images'), { recursive: true });

    // 1. 路径安全边界校验：拦截真实主目录、根目录、UNC、数据根目录本身与 cat-workspace 沙箱内路径
    assert.equal(validateSafeBotAgyHomePath(fakeDesktopHome, { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath(dataDir, { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath(path.join(workspaceDir, 'sub-home'), { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath('\\\\evil-server\\share', { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);

    const defaultIsoHome = resolveDefaultBotAgyHome(dataDir);
    assert.equal(defaultIsoHome, path.join(dataDir, 'bot-agy-home'));
    const effOn = resolveEffectiveBotAgyHome({ botAgyHomeEnabled: true }, { dataDir, env: {} });
    assert.equal(effOn.enabled, true);
    assert.equal(effOn.effectiveHome, defaultIsoHome);
    const effOff = resolveEffectiveBotAgyHome({ botAgyHomeEnabled: false, botAgyHomePath: 'custom-bot-home' }, { dataDir, env: {} });
    assert.equal(effOff.enabled, false);
    assert.equal(effOff.effectiveHome, '');
    assert.equal(effOff.customPath, 'custom-bot-home');

    // 2. 构造模拟桌面端主目录（包含凭据文件 + 第三方 MCP/hooks/plugins/brain/daemon 噪声）
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'brain', 'conv-desktop-1'), { recursive: true });
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'config', 'plugins', 'heavy-third-party'), { recursive: true });
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ scope: 'openid' }), 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'account.json'), JSON.stringify({ email: 'cat@example.com' }), 'utf8');
    fs.writeFileSync(
      path.join(fakeDesktopHome, '.gemini', 'settings.json'),
      JSON.stringify({
        selectedAuthType: 'oauth-personal',
        mcpServers: { heavyMcp: { command: 'node', args: ['heavy.js'] } },
        hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] },
        plugins: ['heavy-third-party'],
        extensions: ['ext-a'],
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'hooks.json'), '{"hooks":{}}', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'config', 'plugins', 'heavy-third-party', 'plugin.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'brain', 'conv-desktop-1', 'transcript.jsonl'), '{"step":1}\n', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'daemon', 'hub_1.json'), '{"httpPort":51234}', 'utf8');

    const syncRes = syncBotAgyHomeCredentials({
      sourceHomeDir: fakeDesktopHome,
      targetHomeDir: defaultIsoHome,
      dataDir,
      workspaceDir,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.hasCredentials, true);
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'oauth_creds.json')));
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity-cli', 'oauth_creds.json')), '应自动镜像凭据至 antigravity-cli 子目录供独立 CLI 识别');
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity-cli', 'account.json')));

    // 验证 settings.json 已剔除第三方 mcpServers / hooks / plugins / extensions，且源目录未受改动
    const syncedSettings = JSON.parse(fs.readFileSync(path.join(defaultIsoHome, '.gemini', 'settings.json'), 'utf8'));
    assert.equal(syncedSettings.selectedAuthType, 'oauth-personal');
    assert.equal(syncedSettings.mcpServers, undefined);
    assert.equal(syncedSettings.hooks, undefined);
    assert.equal(syncedSettings.plugins, undefined);
    assert.equal(syncedSettings.extensions, undefined);
    const origSettings = JSON.parse(fs.readFileSync(path.join(fakeDesktopHome, '.gemini', 'settings.json'), 'utf8'));
    assert.ok(origSettings.mcpServers?.heavyMcp, '不得修改用户真实桌面端 settings.json');

    // 验证第三方 hooks.json、plugins、daemon、brain 均未被复制进隔离目录
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'config', 'plugins')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity', 'brain')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity', 'daemon')), false);
    const inspected = inspectBotAgyHomeCredentials(defaultIsoHome);
    assert.equal(inspected.hasCredentials, true);
    assert.equal(inspected.hasThirdPartyPluginsOrHooks, false);

    // 3. buildAgyCliEnv 在重定向 HOME 的同时自动注入 QQ_CAT_DATA_DIR，保障 guard-hook 在隔离模式下继续放行参考图
    const cliEnv = buildAgyCliEnv({ botAgyHome: defaultIsoHome, dataDir, baseEnv: {}, injectSystemProxy: false });
    assert.equal(cliEnv.HOME, defaultIsoHome);
    assert.equal(cliEnv.USERPROFILE, defaultIsoHome);
    assert.equal(cliEnv.AGY_HOME, defaultIsoHome);
    assert.equal(cliEnv.QQ_CAT_DATA_DIR, dataDir);

    const refImg = path.join(dataDir, 'state', 'ref-images', 'ref_avatar.png');
    fs.writeFileSync(refImg, 'png', 'utf8');
    const prevEnvDataDir = process.env.QQ_CAT_DATA_DIR;
    try {
      process.env.QQ_CAT_DATA_DIR = cliEnv.QQ_CAT_DATA_DIR;
      const hookDecision = decide({
        conversationId: 'conv_iso_1',
        toolCall: { name: 'generate_image', args: { ImagePaths: [refImg] } },
      });
      assert.equal(hookDecision.decision, 'allow');
    } finally {
      if (prevEnvDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
      else process.env.QQ_CAT_DATA_DIR = prevEnvDataDir;
    }

    // 4. 跨平台隔离登录命令生成与 console-admin 路由保存/鉴权校验
    const winLoginCmd = buildIsolatedAgyLoginCommand({ binaryPath: 'C:\\Tools\\agy.exe', botAgyHome: 'D:\\bot-home', platform: 'win32' });
    assert.match(winLoginCmd, /USERPROFILE="D:\\bot-home".*& "C:\\Tools\\agy\.exe" login/);
    const posixLoginCmd = buildIsolatedAgyLoginCommand({ binaryPath: '/usr/local/bin/agy', botAgyHome: '/tmp/bot-home', platform: 'darwin' });
    assert.match(posixLoginCmd, /HOME='\/tmp\/bot-home'.*'\/usr\/local\/bin\/agy' login/);

    const cfgFile = path.join(dataDir, 'config.json');
    fs.writeFileSync(cfgFile, '{}\n', 'utf8');
    let appliedBotHome = '';
    const mockCtx = {
      cfg: { onebot: {}, agy: { backendMode: 'agy-cli', binaryPath: '', workspaceDir } },
      ROOT: dataDir,
      STATE_DIR: path.join(dataDir, 'state'),
      boundBridgePort: 3120,
      api: {
        backendMode: 'agy-cli',
        binaryPath: '/usr/local/bin/agy',
        botAgyHome: '',
        setBackendMode(m) { this.backendMode = m; },
        setBotAgyHome(h) { this.botAgyHome = h; appliedBotHome = h; },
        refreshClientLsStatus: async () => ({ connected: false, address: '' }),
        getLiveStatus: () => ({ backend: 'agy-cli', binaryPath: '/usr/local/bin/agy', binaryExists: false }),
      },
      bot: { selfInfo: null, peerImplementation: null },
      isAgyBackend: true,
      onebotHealthSnapshot: () => ({ connected: false }),
      safeResolveAgyBinary: (p) => p || '/usr/local/bin/agy',
      checkDsh: async () => {},
      readConfigObject: (fp) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {}),
      readJsonSafe: (fp, fb) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : fb),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      atomicWriteText: (fp, txt) => fs.writeFileSync(fp, txt, 'utf8'),
      log: () => {},
    };
    const handler = createConsoleAdminRoutes(mockCtx);
    const callRoute = async (method, pathname, body = {}, headers = {}) => {
      let status = 200;
      let payload = null;
      const handled = await handler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => body,
          sendJson: (obj, code = 200) => { status = code; payload = obj; },
        },
      );
      return { handled, status, payload };
    };

    // 聊天沙箱 agent token 严禁调用隔离配置与凭据同步接口
    const blockedSync = await callRoute('POST', '/api/agy/bot-home/sync', {}, { 'x-agent-token': 'tok' });
    assert.equal(blockedSync.status, 403);
    const blockedCfg = await callRoute('POST', '/api/agy/config', { botAgyHomeEnabled: true }, { 'x-agent-token': 'tok' });
    assert.equal(blockedCfg.status, 403);

    // 管理员开启隔离模式 -> 自动落盘默认隔离路径并热更新 api.botAgyHome
    const saveRes = await callRoute('POST', '/api/agy/config', {
      backendMode: 'agy-cli',
      binaryPath: '',
      botAgyHomeEnabled: true,
      botAgyHomePath: '',
      autoSyncCredentials: false,
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.payload.ok, true);
    assert.equal(saveRes.payload.botAgyHomeEnabled, true);
    assert.equal(saveRes.payload.botAgyHome, defaultIsoHome);
    assert.equal(appliedBotHome, defaultIsoHome);
    const diskCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(diskCfg.agy.botAgyHomeEnabled, true);
    assert.equal(diskCfg.agy.botAgyHome, defaultIsoHome);

    // GET /api/onebot/config 完整返回隔离状态与凭据就绪信息
    const getRes = await callRoute('GET', '/api/onebot/config');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.payload.agy.botAgyHomeEnabled, true);
    assert.equal(getRes.payload.agy.botAgyHomeStatus.hasCredentials, true);

    // 控制台 HTML 已包含隔离模式与一键同步/引导登录控件
    const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    assert.ok(html.includes('id="obBotAgyHomeEnabled"'));
    assert.ok(html.includes('id="obBotAgyHomeInput"'));
    assert.ok(html.includes('id="obSyncBotHomeCredsBtn"'));
    assert.ok(html.includes('id="obLaunchBotHomeLoginBtn"'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('system-proxy FormData: normalizeBodyWithContentType 正确序列化 FormData/URLSearchParams/Blob 并补齐 multipart boundary 请求头', async () => {
  const png1x1 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const fd = new FormData();
  fd.append('model', 'gpt-image-1');
  fd.append('prompt', '画一只星奈猫猫');
  fd.append('image', new Blob([png1x1], { type: 'image/png' }), 'ref_1.png');

  const encodedFd = await normalizeBodyWithContentType(fd);
  assert.match(encodedFd.contentType, /^multipart\/form-data;\s*boundary=/i);
  assert.ok(Buffer.isBuffer(encodedFd.buffer));
  assert.ok(!encodedFd.buffer.includes(Buffer.from('[object FormData]', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('name="prompt"', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('画一只星奈猫猫', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('filename="ref_1.png"', 'utf8')));
  assert.ok(encodedFd.buffer.includes(png1x1));

  // 用标准 Response 反向解析还原 FormData，确认多部分边界与二进制图片字节 100% 无损
  const roundTrip = await new Response(encodedFd.buffer, {
    headers: { 'content-type': encodedFd.contentType },
  }).formData();
  assert.equal(roundTrip.get('model'), 'gpt-image-1');
  assert.equal(roundTrip.get('prompt'), '画一只星奈猫猫');
  const imgPart = roundTrip.get('image');
  assert.ok(imgPart && typeof imgPart.arrayBuffer === 'function');
  assert.deepEqual(Buffer.from(await imgPart.arrayBuffer()), png1x1);

  const usp = new URLSearchParams({ a: '1', b: '哈基米' });
  const encodedUsp = await normalizeBodyWithContentType(usp);
  assert.match(encodedUsp.contentType, /^application\/x-www-form-urlencoded/i);
  assert.equal(encodedUsp.buffer.toString('utf8'), usp.toString());

  const blobPart = new Blob([png1x1], { type: 'image/png' });
  const encodedBlob = await normalizeBodyWithContentType(blobPart);
  assert.equal(encodedBlob.contentType, 'image/png');
  assert.deepEqual(encodedBlob.buffer, png1x1);

  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  assert.match(sysProxySrc, /reqHeaders\['content-type'\]\s*=\s*autoContentType/);
});

test('v3.2 SenseVoice QQ 语音自动转文字、智能插话概率、自动发语音/表情包与 9 项节奏护栏全链路校验', async () => {
  const ge = await import('../src/group-enhancements.js');
  const {
    DEFAULT_SMART_CHIME_CONFIG,
    normalizeSmartChimeConfig,
    cleanSenseVoiceTranscript,
    callSenseVoiceAsr,
    transcribeIncomingVoiceSegments,
    isInNightQuietHours,
    computeTopicRelevanceScore,
    observeSmartChimeIncoming,
    recordSmartChimeReply,
    evaluateGroupRhythmGuardrails,
    evaluateGroupSmartChime,
    shouldConvertReplyToAutoVoice,
    pickContextualAutoSticker,
  } = ge;

  // 1. 默认值与边界归一化校验
  const defCfg = normalizeSmartChimeConfig({});
  assert.equal(defCfg.autoAsrEnabled, true);
  assert.equal(defCfg.chimeProbability, 0.20);
  assert.equal(defCfg.topicRelevanceThreshold, 0.25);
  assert.equal(defCfg.privateAutoVoiceProb, 0);
  assert.equal(defCfg.groupAutoVoiceProb, 0);
  assert.equal(defCfg.privateAutoStickerProb, 0.25);
  assert.equal(defCfg.groupAutoStickerProb, 0.20);
  assert.equal(defCfg.chimeCooldownSec, 30);
  assert.equal(defCfg.nonOwnerHourlyCap, 15);
  assert.equal(defCfg.streakMaxReplies, 6);
  assert.equal(defCfg.streakWindowSec, 180);
  assert.equal(defCfg.burstMaxReplies, 10);
  assert.equal(defCfg.burstWindowSec, 120);
  assert.equal(defCfg.noOwnerStreakBrake, 6);
  assert.equal(defCfg.autoVoiceMaxChars, 60);
  assert.equal(defCfg.nightQuietStartHour, 1);
  assert.equal(defCfg.nightQuietEndHour, 8);

  const clamped = normalizeSmartChimeConfig({
    chimeProbability: 2.5,
    topicRelevanceThreshold: -0.3,
    autoVoiceMaxChars: 9999,
    nightQuietStartHour: -2,
    nightQuietEndHour: 30,
  });
  assert.equal(clamped.chimeProbability, 1);
  assert.equal(clamped.topicRelevanceThreshold, 0);
  assert.equal(clamped.autoVoiceMaxChars, 300);
  assert.equal(clamped.nightQuietStartHour, 0);
  assert.equal(clamped.nightQuietEndHour, 24);

  // 2. SenseVoice 标签清洗与 QQ 原生转写 / SenseVoice 本地接口回退校验
  assert.equal(
    cleanSenseVoiceTranscript('<|zh|><|NEUTRAL|><|Speech|><|withitn|>哈基米今天晚上吃什么呀'),
    '哈基米今天晚上吃什么呀',
  );

  // 2a. QQ OneBot voice_msg_to_text 原生转写优先命中
  const qqPttOut = await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'abc.amr' } }],
    mediaList: [{ kind: 'audio', file: 'abc.amr' }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: 88991,
    sessionKey: 'group:123456',
    channel: 'qq',
    bot: {
      async call(action, params) {
        if (action === 'voice_msg_to_text') {
          assert.equal(params.message_id, 88991);
          return { text: '猫猫出来玩呀' };
        }
        throw new Error('unexpected');
      },
    },
    config: defCfg,
  });
  assert.equal(qqPttOut.transcribed, true);
  assert.equal(qqPttOut.plainContent, '[语音转写: 猫猫出来玩呀]');
  assert.equal(qqPttOut.transcripts[0].source, 'qq-ptt');

  // 2b. QQ 原生转写不可用时，自动回退本地 SenseVoice HTTP 接口
  let capturedFormFields = null;
  const mockSenseOut = await callSenseVoiceAsr({
    audioBuffer: Buffer.from('RIFF_MOCK_WAV_DATA'),
    fileName: 'qq_voice_0.wav',
    mimeType: 'audio/wav',
    config: defCfg,
    fetchFn: async (_url, init) => {
      const parsedFd = await new Response(init.body).formData();
      capturedFormFields = {
        hasFiles: Boolean(parsedFd.get('files')),
        lang: parsedFd.get('lang'),
      };
      return new Response(
        JSON.stringify({ result: [{ text: '<|zh|><|HAPPY|>早上好呀小猫咪' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(capturedFormFields, { hasFiles: true, lang: 'auto' });
  assert.equal(mockSenseOut.text, '早上好呀小猫咪');

  // 3. 北京时间夜间静默时段（默认 1 ~ 8 点，仅回 @）
  // UTC 18:30 = 北京时间次日 02:30（静默中）；UTC 02:00 = 北京时间 10:00（非静默）
  const bj0230 = Date.UTC(2026, 5, 10, 18, 30, 0);
  const bj1000 = Date.UTC(2026, 5, 10, 2, 0, 0);
  assert.equal(isInNightQuietHours(bj0230, defCfg), true);
  assert.equal(isInNightQuietHours(bj1000, defCfg), false);
  assert.equal(isInNightQuietHours(bj0230, { ...defCfg, nightQuietStartHour: 4, nightQuietEndHour: 4 }), false);

  // 4. 话题相关度与群聊节奏护栏（冷却、非主人每小时上限、话题连聊、短时爆发、连续无主人刹车与主人发言解锁）
  const lowRel = computeTopicRelevanceScore({ plainContent: '1', recentMessages: [] });
  const highRel = computeTopicRelevanceScore({
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    recentMessages: [
      { sender: '群友A', userId: '101', plain: '今晚想找个联机游戏一起玩' },
      { sender: '群友B', userId: '102', plain: '联机游戏有啥好玩的推荐' },
    ],
    keywords: ['联机'],
  });
  assert.ok(lowRel < 0.1, `极短语气词相关度应低于 0.1 (实际=${lowRel})`);
  assert.ok(highRel >= 0.35, `多人共聊话题相关度应 >= 0.35 (实际=${highRel})`);

  const st = {};
  const t0 = bj1000;
  // 首次相关话题主动插话放行
  const c1 = evaluateGroupSmartChime({
    st,
    config: { ...defCfg, chimeProbability: 0.5, topicRelevanceThreshold: 0.25 },
    isOwner: false,
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    recentMessages: [{ sender: '群友A', userId: '101', plain: '今晚想找个联机游戏' }],
    now: t0,
    rng: () => 0.1,
  });
  assert.equal(c1.allowed, true);

  // 30 秒冷却期内再次插话被拦截
  const cCooldown = evaluateGroupSmartChime({
    st,
    config: defCfg,
    isOwner: false,
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    now: t0 + 10_000,
    rng: () => 0.01,
  });
  assert.equal(cCooldown.allowed, false);
  assert.equal(cCooldown.blockedReason, 'chime_cooldown');

  // 连续无主人消息刹车：连续回复满 6 条后对非主人刹车，主人一发言立即归零解锁
  const stBrake = {};
  for (let i = 0; i < 6; i++) {
    recordSmartChimeReply(stBrake, { count: 1, now: t0 + i * 1000 });
  }
  const blockedNoOwner = evaluateGroupRhythmGuardrails({
    st: stBrake,
    config: { ...defCfg, streakMaxReplies: 20, burstMaxReplies: 20, noOwnerStreakBrake: 6 },
    isOwner: false,
    now: t0 + 40_000,
  });
  assert.equal(blockedNoOwner.allowed, false);
  assert.equal(blockedNoOwner.blockedReason, 'no_owner_brake');

  observeSmartChimeIncoming(stBrake, { isOwner: true, now: t0 + 41_000 });
  const unblockedByOwner = evaluateGroupRhythmGuardrails({
    st: stBrake,
    config: { ...defCfg, streakMaxReplies: 20, burstMaxReplies: 20, noOwnerStreakBrake: 6 },
    isOwner: false,
    now: t0 + 42_000,
  });
  assert.equal(unblockedByOwner.allowed, true);

  // 5. 自动发语音与主动发表情包判定（默认概率为 0 不自动转语音，显式调高后按概率与字数判定）
  const voiceDefaultOff = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['好呀好呀，那我们一会儿见~'],
    config: defCfg,
    ttsEnabled: true,
    rng: () => 0.01,
  });
  assert.equal(voiceDefaultOff.convert, false);
  assert.equal(voiceDefaultOff.reason, 'zero_probability');

  const voiceEnabledCfg = { ...defCfg, privateAutoVoiceProb: 0.50, groupAutoVoiceProb: 0.50 };
  const voiceYes = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['好呀好呀，那我们一会儿见~'],
    config: voiceEnabledCfg,
    ttsEnabled: true,
    rng: () => 0.2,
  });
  assert.equal(voiceYes.convert, true);

  const voiceTooLong = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['这'.repeat(65)],
    config: voiceEnabledCfg,
    ttsEnabled: true,
    rng: () => 0.01,
  });
  assert.equal(voiceTooLong.convert, false);
  assert.equal(voiceTooLong.reason, 'exceeds_max_chars');

  const pickedSticker = pickContextualAutoSticker({
    kind: 'private',
    config: { ...defCfg, privateAutoStickerProb: 0.8 },
    stickerEntries: [
      { id: 'stk_sleep', remark: '困困晚安睡觉' },
      { id: 'stk_happy', remark: '开心大笑好耶' },
    ],
    replyText: '哈哈太开心啦好耶！',
    recentMessages: [],
    rng: () => 0.1,
  });
  assert.equal(pickedSticker?.id, 'stk_happy');

  // 6. 控制台唤醒与频率面板三卡 16 项控件 DOM 完整性校验
  const consoleHtml = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  for (const id of [
    'v2AutoAsrEnabled',
    'v2ScChimeProb',
    'v2ScTopicThreshold',
    'v2ScPrivVoiceProb',
    'v2ScGroupVoiceProb',
    'v2ScPrivStickerProb',
    'v2ScGroupStickerProb',
    'v2ScCooldownSec',
    'v2ScNonOwnerHourlyCap',
    'v2ScStreakMax',
    'v2ScStreakWindowSec',
    'v2ScBurstMax',
    'v2ScBurstWindowSec',
    'v2ScNoOwnerBrake',
    'v2ScAutoVoiceMaxChars',
    'v2ScNightStart',
    'v2ScNightEnd',
  ]) {
    assert.ok(consoleHtml.includes(`id="${id}"`), `console.html 缺少控件 #${id}`);
  }
  assert.ok(consoleHtml.includes('语音自动转文字'));
  assert.ok(consoleHtml.includes('夜间静默时段 (点，仅回@)'));
});

test('v3.2 修复 v3.1.6 fastReturnAfterFirst + afterTail(sendStickerV2) 同链重入自锁导致后续消息永久阻塞', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const { createSocialV2CoreRoutes } = await import('../src/routes/social-v2-core.js');

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /activeSendChainStore\s*=[\s\S]{0,120}?new\s+AsyncLocalStorage\(\)/);
  assert.match(bridgeSrc, /activeSendChainStore\.run\(activeKey/);

  // 真实复刻 bridge.js 的 sendChains + AsyncLocalStorage + sendMessagesV2(returnAfterFirst) + sendStickerV2 链路
  const sendChains = new Map();
  const activeSendChainStore = new AsyncLocalStorage();
  const sendChainKey = (k) => String(k);
  const sendChainFor = (k) => {
    const c = sendChainKey(k);
    if (activeSendChainStore.getStore() === c) return Promise.resolve();
    return sendChains.get(c) ?? Promise.resolve();
  };
  const rememberSendChain = (k, chain) => {
    const c = sendChainKey(k);
    if (activeSendChainStore.getStore() === c) return chain;
    sendChains.set(c, chain);
    const cleanup = () => { if (sendChains.get(c) === chain) sendChains.delete(c); };
    chain.then(cleanup, cleanup);
    return chain;
  };

  const deliveredOrder = [];
  const sessionKey = 'qq:group:778899';
  const st = {
    agentToken: 'tok_deadlock_test_123456',
    wakeConfig: { infinite: true, triggers: { atMention: true } },
    recentMessages: [],
    unread: [{ seq: 1, sender: '群友A', text: '发个表情看看', plain: '发个表情看看' }],
    modelSeenSeqs: [1],
    lastUnreadSeq: 1,
    lastReadThroughSeq: 0,
    sendTimes: [],
  };

  const mockCtx = {
    ROOT: process.cwd(),
    currentMode: 'reserved2',
    cfg: {
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        send: {
          burstEnabled: true,
          burstMaxMessages: 8,
          maxMessageChars: 500,
          fastReturnAfterFirst: true,
          stickerGapMs: 5,
        },
        sticker: { enabled: true, sendProbability: 1 },
        kaomoji: { enabled: false },
      },
    },
    stickerEntries: [{ id: 'stk_test_1', desc: '开心猫猫', url: 'local://stk1.png' }],
    canonicalV2Key: (k) => k,
    agentTokenOk: (_k, tk) => tk === st.agentToken,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    modeAllowed: () => true,
    shouldBlockSilentReply: () => false,
    botPermissions: { evaluate: () => ({ allowed: true }) },
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    computeGapsV2: () => [5],
    recordSentMessagesV2: () => {},
    requestedReadThroughSeqV2: () => 1,
    readThroughSeqV2: () => 1,
    acknowledgeMessagesV2: (_s, seq) => { st.lastReadThroughSeq = seq; st.unread = []; return 1; },
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    markReadCalledKeys: new Set(),
    findCjkSpaceWarning: () => '',
    findSplitBoundaryWarning: () => '',
    log: () => {},
    appendActivity: () => {},
    async sendStickerV2(k, stickerId, options = {}) {
      const isInline = options?.inlineOnCurrentChain === true || activeSendChainStore.getStore() === sendChainKey(k);
      if (isInline) {
        deliveredOrder.push(`sticker:${stickerId}`);
        return { entry: { id: stickerId, desc: '开心猫猫' }, messageId: 'm_stk_1' };
      }
      let resFn;
      const p = new Promise((r) => { resFn = r; });
      const ch = sendChainFor(k).then(async () => {
        deliveredOrder.push(`sticker:${stickerId}`);
        resFn({ entry: { id: stickerId, desc: '开心猫猫' }, messageId: 'm_stk_1' });
      });
      rememberSendChain(k, ch);
      return await p;
    },
    sendMessagesV2(k, messages, delays, _replyId, _atId, opts = null) {
      let sendChain = sendChainFor(k);
      if (opts?.returnAfterFirst === true && messages.length >= 1 && (messages.length > 1 || typeof opts?.afterTail === 'function')) {
        const firstSent = [];
        const firstStep = sendChain.then(async () => {
          deliveredOrder.push(`msg:${messages[0]}`);
          firstSent.push(messages[0]);
        });
        const activeKey = sendChainKey(k);
        const tailStep = firstStep.then(() => activeSendChainStore.run(activeKey, async () => {
          for (let i = 1; i < messages.length; i++) {
            const gap = delays[i - 1] || 0;
            if (gap > 0) await new Promise((r) => setTimeout(r, gap));
            deliveredOrder.push(`msg:${messages[i]}`);
            await opts?.onTailBubbleSent?.(messages[i], `m_${i}`, i);
          }
          if (typeof opts?.afterTail === 'function') {
            await opts.afterTail();
          }
        }));
        rememberSendChain(k, tailStep);
        return firstStep.then(() => {
          firstSent.tailScheduled = true;
          firstSent.queuedTailCount = Math.max(0, messages.length - 1);
          return firstSent;
        });
      }
      for (const m of messages) {
        sendChain = sendChain.then(async () => {
          deliveredOrder.push(`msg:${m}`);
        });
      }
      return rememberSendChain(k, sendChain).then(() => messages);
    },
  };

  const handler = createSocialV2CoreRoutes(mockCtx);
  const callSend = async (payload) => {
    let out = null;
    const req = { method: 'POST', headers: { 'x-agent-token': st.agentToken } };
    const url = new URL('http://localhost/api/socialV2/send-message');
    await handler(req, {}, url, {
      readBody: async () => payload,
      sendJson: (obj) => { out = obj; },
    });
    return out;
  };

  // 第一轮：带 stickerId 触发 fastReturnAfterFirst + afterTail（v3.1.6 原版在此处永久死锁 sendChains）
  const r1 = await Promise.race([
    callSend({ key: sessionKey, messages: ['第一句', '第二句'], stickerId: 'stk_test_1', throughSeq: 1 }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('r1_deadlock')), 800)),
  ]);
  assert.equal(r1?.ok, true);

  // 等待后台 tail + 表情包发完
  await new Promise((r) => setTimeout(r, 40));

  // 第二轮：同一会话再次发消息，验证绝不被上一轮死锁阻塞且严格保序
  const r2 = await Promise.race([
    callSend({ key: sessionKey, messages: ['下一轮消息正常发出'] }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('r2 timeout')), 800)),
  ]);
  assert.equal(r2?.ok, true);
  assert.deepEqual(deliveredOrder, [
    'msg:第一句',
    'msg:第二句',
    'sticker:stk_test_1',
    'msg:下一轮消息正常发出',
  ]);
  assert.equal(sendChains.size, 0, '发送完毕后 sendChains 必须清空无残留锁');
});

test('v3.2 anti-hang suite: Node <22.5 sqlite 过滤、Client LS 负缓存分批早退、ASR 离线快速熔断与 abort 解锁', async () => {
  const os = await import('node:os');
  const { resolveNodeRuntimeExecutable } = await import('../src/runtime-paths.js');
  const { discoverClientLanguageServer } = await import('../src/client-ls-runner.js');
  const {
    callSenseVoiceAsr,
    resetAsrEndpointCooldown,
    transcribeIncomingVoiceSegments,
  } = await import('../src/group-enhancements.js');
  const { createSessionsAndLiveRoutes } = await import('../src/routes/sessions-and-live.js');

  // 1. 系统装有旧版 Node 18/20（不支持 node:sqlite）时自动跳过并挑选合格 Node 或回退宿主无头模式
  const agyHost = 'C:\\Users\\cat\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe';
  const oldNodeDir = 'C:\\Program Files\\nodejs';
  const newNodeDir = 'D:\\nvm\\v22.14.0';
  const oldNodeBin = `${oldNodeDir}\\node.exe`;
  const newNodeBin = `${newNodeDir}\\node.exe`;

  const pickedNew = resolveNodeRuntimeExecutable({
    platform: 'win32',
    execPath: agyHost,
    versions: { electron: '35.1.0', node: '22.14.0' },
    env: { PATH: `${oldNodeDir};${newNodeDir}` },
    statSyncFn: (p) => ((p === oldNodeBin || p === newNodeBin) ? { isFile: () => true, size: 64_000_000 } : null),
    probeNodeFn: (p) => p === newNodeBin,
  });
  assert.equal(pickedNew.command, newNodeBin);
  assert.equal(pickedNew.needsElectronRunAsNode, false);

  const fallbackHost = resolveNodeRuntimeExecutable({
    platform: 'win32',
    execPath: agyHost,
    versions: { electron: '35.1.0', node: '22.14.0' },
    env: { PATH: oldNodeDir },
    statSyncFn: (p) => (p === oldNodeBin ? { isFile: () => true, size: 50_000_000 } : null),
    probeNodeFn: () => false,
  });
  assert.equal(fallbackHost.command, agyHost);
  assert.equal(fallbackHost.needsElectronRunAsNode, true);
  assert.deepEqual(fallbackHost.env, { ELECTRON_RUN_AS_NODE: '1' });

  // 2. Client LS 发现：第一批命中有效 Hub 后立即早退不扫死端口，且无存活 LS 时命中负缓存不重复阻塞
  const tmpDir = fs.mkdtempSync(path.join(os.default.tmpdir(), 'cat-ls-hang-'));
  try {
    const emptyHome = path.join(tmpDir, 'empty-home');
    const emptyDaemon = path.join(emptyHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(emptyDaemon, { recursive: true });
    fs.writeFileSync(
      path.join(emptyDaemon, 'hub_51111.json'),
      JSON.stringify({ pid: process.pid, httpPort: 51111, csrfToken: 'tok-dead' }),
      'utf8',
    );
    let deadProbeCount = 0;
    const deadFetch = async () => {
      deadProbeCount += 1;
      throw new Error('conn_refused');
    };
    const miss1 = await discoverClientLanguageServer({ force: true, fetchImpl: deadFetch, homeDir: emptyHome });
    assert.equal(miss1, null);
    assert.equal(deadProbeCount, 1);
    const miss2 = await discoverClientLanguageServer({ force: false, fetchImpl: deadFetch, homeDir: emptyHome });
    assert.equal(miss2, null);
    assert.equal(deadProbeCount, 1, '负缓存期内 /api/status 轮询不应重复探测失效端口');

    const batchHome = path.join(tmpDir, 'batch-home');
    const batchDaemon = path.join(batchHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(batchDaemon, { recursive: true });
    const now = Date.now();
    for (let idx = 0; idx < 8; idx += 1) {
      const port = 52000 + idx;
      const fp = path.join(batchDaemon, `hub_${port}.json`);
      fs.writeFileSync(fp, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: `tok-${idx}` }), 'utf8');
      const mt = new Date(now - idx * 5000);
      fs.utimesSync(fp, mt, mt);
    }
    const probedUrls = [];
    const batchFetch = async (url) => {
      probedUrls.push(String(url));
      if (String(url).includes(':52000/')) {
        return new Response(JSON.stringify({ workspaceInfos: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('dead_port');
    };
    const hit = await discoverClientLanguageServer({ force: true, fetchImpl: batchFetch, homeDir: batchHome });
    assert.ok(String(hit?.address || '').endsWith(':52000'));
    assert.ok(probedUrls.length <= 4, '第一批命中最新 Hub 后应立即返回，不应继续串行探测旧守护文件');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }

  // 3. SenseVoice 离线熔断与不支持 voice_msg_to_text 动作的冷却跳过
  resetAsrEndpointCooldown();
  let asrNetHits = 0;
  const offlineFetch = async () => {
    asrNetHits += 1;
    throw new Error('ECONNREFUSED');
  };
  const testAsrUrl = ['http:', '', 'localhost:50099', 'api', 'v1', 'asr'].join('/');
  await assert.rejects(
    () => callSenseVoiceAsr({
      audioBuffer: Buffer.from('RIFFtest'),
      config: { asrEndpoint: testAsrUrl, asrTimeoutMs: 500 },
      fetchFn: offlineFetch,
      enableCircuitBreaker: true,
    }),
    /ECONNREFUSED/,
  );
  await assert.rejects(
    () => callSenseVoiceAsr({
      audioBuffer: Buffer.from('RIFFtest'),
      config: { asrEndpoint: testAsrUrl, asrTimeoutMs: 500 },
      fetchFn: offlineFetch,
      enableCircuitBreaker: true,
    }),
    /asr_endpoint_cooldown/,
  );
  assert.equal(asrNetHits, 1, 'SenseVoice 未启动时 60 秒熔断期内应 0 网络等待秒回');
  resetAsrEndpointCooldown();

  let pttCalls = 0;
  const mockBot = {
    call: async (action) => {
      if (action === 'voice_msg_to_text') {
        pttCalls += 1;
        throw new Error('404 action unsupported');
      }
      return {};
    },
  };
  await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'a.amr' } }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: '101',
    channel: 'qq',
    bot: mockBot,
    config: { autoAsrEnabled: true, asrEndpoint: testAsrUrl },
    resolveAudioPayload: async () => null,
  });
  await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'b.amr' } }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: '102',
    channel: 'qq',
    bot: mockBot,
    config: { autoAsrEnabled: true, asrEndpoint: testAsrUrl },
    resolveAudioPayload: async () => null,
  });
  assert.equal(pttCalls, 1, 'OneBot 网关不支持 voice_msg_to_text 时应自动进入冷却，不再逐条卡顿');

  // 4. /api/live/abort 一键同步清理唤醒锁与发送链锁
  const wakeSet = new Set(['group:998877']);
  let disarmedKey = '';
  let resetChainKey = '';
  const liveRoutes = createSessionsAndLiveRoutes({
    cfg: { backend: 'agy' },
    state: { sessions: { 'group:998877': 'sess_1' } },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: { stopSessionWork: async () => ({ stopped: true }) },
    withTimeout: (p) => p,
    DSH_CONTROL_TIMEOUT_MS: 3000,
    pendingWakeKeys: wakeSet,
    disarmPendingWakeLease: (k) => { disarmedKey = k; },
    resetSendChain: (k) => { resetChainKey = k; },
    log: () => {},
  });
  let abortOut = null;
  await liveRoutes(
    { method: 'POST', headers: {} },
    {},
    new URL('http://localhost/api/live/abort'),
    {
      readBody: async () => ({ key: 'group:998877' }),
      sendJson: (obj) => { abortOut = obj; },
    },
  );
  assert.equal(abortOut?.ok, true);
  assert.equal(wakeSet.has('group:998877'), false);
  assert.equal(disarmedKey, 'group:998877');
  assert.equal(resetChainKey, 'group:998877');
});

test('v3.2 live-translate: 夹杂大量中文群聊引用与草稿的英文思考识别、原样回显拦截、Edge国内通道与 proxyAwareFetch 接线', async () => {
  const {
    createSessionsAndLiveRoutes,
    shouldTranslateThinkingText,
  } = await import('../src/routes/sessions-and-live.js');

  // 1. 夹杂长段中文群聊引用和回复草稿的英文思考，必须判定为需要中译（不能被 cjkCount*2>=latinCount 误杀）
  const mixedThinking = [
    'The user asked "思考中译还是没效果我是中文，主人今天晚上吃螺蛳粉配冰可乐加两个炸蛋".',
    'Let\'s reply naturally in 星空猫娘 persona: "哇螺蛳粉加双炸蛋也太香了吧喵！我马上帮你把翻译修好～"',
    'Then call qq_send_message and qq_set_wake_config.',
  ].join('\n');
  assert.equal(shouldTranslateThinkingText(mixedThinking), true);

  // 2. 纯中文思考夹带工具名 / 会话 ID 仍应判定为无需翻译
  const cnWithTools = '主人发来了消息，我先调用 qq_get_recent_messages 查看上下文，再用 qq_send_message 发送回复到 private:123456 喵。';
  assert.equal(shouldTranslateThinkingText(cnWithTools), false);

  // 3. Google 通道若未走代理失败或原样回显英文时，自动降级至国内直连 Edge 通道完成翻译
  const seenUrls = [];
  const handler = createSessionsAndLiveRoutes({
    cfg: {},
    state: { sessions: {}, sessionPolicies: {} },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: {},
    ROOT: process.cwd(),
    fetchImpl: async (urlStr) => {
      const u = String(urlStr);
      seenUrls.push(u);
      if (u.includes('clients5.google.com')) {
        // 模拟上游误将中英混排原样回显，必须被 validateTranslatedOutput 拦截并继续降级
        return {
          ok: true,
          status: 200,
          json: async () => [mixedThinking],
        };
      }
      if (u.includes('translate.googleapis.com')) {
        return { ok: false, status: 502 };
      }
      if (u.includes('edge.microsoft.com/translate/auth')) {
        return {
          ok: true,
          status: 200,
          text: async () => 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.sig',
        };
      }
      if (u.includes('api-edge.cognitive.microsofttranslator.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ translations: [{ text: '用户询问“思考中译还是没效果”……现在调用发送消息工具回复喵。' }] }],
        };
      }
      return { ok: false, status: 404 };
    },
  });

  let out = null;
  await handler(
    { method: 'POST', headers: {} },
    {},
    new URL('http://localhost/api/live/translate'),
    {
      readBody: async () => ({ text: mixedThinking }),
      sendJson: (obj) => { out = obj; },
    },
  );
  assert.equal(out?.ok, true);
  assert.equal(out?.translated, true);
  assert.equal(out?.provider, 'edge-ms');
  assert.match(out?.text || '', /用户询问/);
  assert.ok(seenUrls.some((u) => u.includes('sl=en&tl=zh-CN')), 'Google 通道必须显式指定 sl=en&tl=zh-CN 防中英混排误判');

  // 4. 确认 bridge.js 已向路由上下文显式注入 fetchImpl: proxyAwareFetch
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /fetchImpl:\s*proxyAwareFetch/);
});

test('#116: image limits use both sliding windows, owner inheritance and explicit zero', async () => {
  const { checkImageRateLimit, ImageRateLimitError } = await import('../src/image-send-limits.js');
  const now = 4_000_000;
  const check = (ages, send, owner) => checkImageRateLimit(ages.map(ms => now - ms), send, owner, now);
  assert.throws(() => check([59_001, 0]), e => e instanceof ImageRateLimitError && e.retryAfterSeconds === 1);
  check([60_000, 0]);
  check([3_600_000, 0], { maxImagesPerHour: 2 });
  assert.throws(() => check(Array(10).fill(1000)), { retryAfterSeconds: 3599 });
  assert.throws(() => check([50_000, 30_000, 5_000], { maxImagesPerMinute: 1 }), { retryAfterSeconds: 55 });
  const send = { maxImagesPerMinute: 1, maxImagesPerHour: 2, ownerMaxImagesPerMinute: 0 };
  assert.throws(() => check([1000], send, false), ImageRateLimitError);
  check([1000], send, true);
  assert.throws(() => check([1000, 0], send, true), { retryAfterSeconds: 3599 });
  check([1000, 0], { ...send, ownerMaxImagesPerHour: 0 }, true);
  check(Array(12).fill(0), { maxImagesPerMinute: 0, maxImagesPerHour: 0 });
});

test('#116: queued images share quota with web images, return 429 and release unsent reservations', async t => {
  const { createMediaAndVoiceActions } = await import('../src/bridge/v2-media-and-voice-actions.js');
  const { canonicalPlatformSessionKey } = await import('../src/platform-key.js');
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'image-limits-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  fs.mkdirSync(path.join(ROOT, 'cat-workspace'));
  const imagePath = path.join(ROOT, 'cat-workspace', 'a.png');
  fs.writeFileSync(imagePath, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const cfg = { socialV2: { send: { maxImagesPerMinute: 1, ownerMaxImagesPerMinute: 0 } } };
  let calls = 0, releases = 0, chain = Promise.resolve();
  const actions = createMediaAndVoiceActions({
    cfg, ROOT, MAX_MEDIA_BYTES: 1024, canonicalV2Key: canonicalPlatformSessionKey,
    captureSendGuard: () => () => {}, isOwnerChatSessionKey: k => k === 'qq:private:42',
    sendChainFor: () => chain, rememberSendChain: (_, p) => { chain = p; }, randInt: () => 0,
    getBotForKey: () => ({ call: async () => ({ message_id: ++calls }) }),
  });
  const handler = createSocialV2MediaRoutes({
    resolveSessionPlatform: key => ({ ok: true, platform: 'qq', key: 'qq:' + key }),
    cfg, currentMode: 'reserved2', ...actions, agentTokenOk: () => true, v2SessionAllowed: () => true,
    v2ToolEnabled: () => true, modeAllowed: () => true, shouldBlockSilentReply: () => false,
    getSocialV2State: () => ({}), appendActivity: () => {}, log: () => {},
    botPermissions: { evaluate: () => ({ allowed: true }), releaseImageQuota: () => { releases++; } },
  });
  const invoke = async (route, key, file = imagePath) => {
    let result;
    await handler({ method: 'POST', headers: { 'x-agent-token': 'test' } }, {},
      new URL('http://localhost/api/socialV2/' + route), {
        readBody: async () => ({ key, imagePath: file, imageUrl: 'https://example.invalid/a.png' }),
        sendJson: (body, status = 200, opts) => { result = { body, status, opts }; },
      });
    return result;
  };
  const gen = key => invoke('send-generated-image', key);
  const [first, next] = await Promise.all([gen('group:101'), gen('qq:group:101')]);
  assert.equal(first.status, 200);
  const web = await invoke('send-web-image', 'group:101');
  for (const res of [next, web]) {
    assert.equal(res.status, 429);
    assert.match(res.body.error, /每分钟最多 1 张/);
    assert.ok(res.body.retryAfterSeconds > 0 && res.body.retryAfterSeconds <= 60);
  }
  assert.equal(calls, 1);
  assert.equal(releases, 2);
  for (const key of ['private:42', 'private:42', 'private:43']) assert.equal((await gen(key)).status, 200);
  assert.equal((await gen('private:43')).status, 429);
  const invalid = await invoke('send-generated-image', 'private:42', 'invalid');
  assert.equal(invalid.status, 500);
  assert.ok(!invalid.opts?.safeError);
});
