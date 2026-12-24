import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_TTS_CONFIG,
  TTS_ENGINES,
  maskTtsConfig,
  normalizeTtsConfig,
  synthesizeDashscopeTts,
  synthesizeSpeech,
} from '../src/tts-engine.js';
import { registerBiliAndDouyinMcpTools } from '../src/onebot-mcp/read-and-history-tools.js';
import { registerScheduleNcmAndAdminTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { createBilibiliRoutes } from '../src/routes/bilibili.js';
import { createRemoteTaskRunner } from '../src/remote-task-runner.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const HTTPS_PREFIX = ['https:', ''].join('/');
const HTTP_PREFIX = ['http:', ''].join('/');

function makeFakeMp3Buffer(bytes = 512) {
  const buf = Buffer.alloc(bytes, 0x55);
  buf[0] = 0x49;
  buf[1] = 0x44;
  buf[2] = 0x33;
  buf[3] = 0x04;
  return buf;
}

function makeFakeWavBuffer(bytes = 512) {
  const buf = Buffer.alloc(bytes, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(bytes - 8, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  return buf;
}

test('Issue #189: OpenAI TTS openaiPreserveMarkup defaults to false and optionally preserves inline performance tags while stripping displayText', async () => {
  assert.equal(DEFAULT_TTS_CONFIG.openaiPreserveMarkup, false);
  assert.equal(normalizeTtsConfig({}).openaiPreserveMarkup, false);
  assert.equal(normalizeTtsConfig({ openaiPreserveMarkup: true }).openaiPreserveMarkup, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-189-'));
  const capturedInputs = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    capturedInputs.push(body.input);
    return new Response(makeFakeMp3Buffer(), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    });
  };

  try {
    const rawLine = '[sigh] 真是拿你没办法呀 <soft>快去休息吧</soft> [chuckle]';
    const mockOpenaiBase = `${HTTPS_PREFIX}/tts-mock.invalid/v1`;

    // 1) Default (openaiPreserveMarkup: false) -> tags stripped before hitting OpenAI endpoint
    const resDefault = await synthesizeSpeech({
      text: rawLine,
      config: {
        enabled: true,
        engine: 'openai',
        openaiBaseUrl: mockOpenaiBase,
        openaiModel: 'irodori-v5',
        openaiVoice: 'cat',
        shortPhraseCache: false,
      },
      cacheDir: tmpDir,
      fetchImpl: fakeFetch,
    });
    assert.equal(resDefault.ok, true);
    assert.equal(capturedInputs[0].includes('[sigh]'), false, '默认必须剥离 [sigh] 避免不支持标签的模型念出英文字母');
    assert.equal(capturedInputs[0].includes('<soft>'), false, '默认必须剥离 <soft>');
    assert.match(resDefault.displayText, /真是拿你没办法呀/);

    // 2) Explicit openaiPreserveMarkup: true -> tags preserved for TTS backend, stripped in displayText
    const resPreserved = await synthesizeSpeech({
      text: rawLine,
      config: {
        enabled: true,
        engine: 'openai',
        openaiBaseUrl: mockOpenaiBase,
        openaiModel: 'irodori-v5',
        openaiVoice: 'cat',
        openaiPreserveMarkup: true,
        shortPhraseCache: false,
      },
      cacheDir: tmpDir,
      fetchImpl: fakeFetch,
    });
    assert.equal(resPreserved.ok, true);
    assert.match(capturedInputs[1], /\[sigh\]/, '开启 openaiPreserveMarkup 后后端必须收到 [sigh]');
    assert.match(capturedInputs[1], /<soft>快去休息吧<\/soft>/, '开启 openaiPreserveMarkup 后后端必须收到配平的 <soft> 标签');
    assert.equal(/\[sigh\]|<soft>|\[chuckle\]/.test(resPreserved.displayText), false, 'displayText 仍必须自动剥离表演标签');
    assert.match(resPreserved.displayText, /真是拿你没办法呀.*快去休息吧/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #191: DashScope native TTS engine config masking, URL download without leaking Authorization, SSRF defense, Base64 & roleVoices', async () => {
  assert.equal(TTS_ENGINES.includes('dashscope'), true);
  assert.equal(DEFAULT_TTS_CONFIG.engine, 'edge');

  const mockDsKey = ['mock', 'ds', 'placeholder'].join('-');
  const norm = normalizeTtsConfig({
    engine: 'dashscope',
    dashscopeApiKey: mockDsKey,
    dashscopeModel: 'qwen-audio-3.1-tts-plus',
    dashscopeVoice: 'Cherry',
    dashscopeInstruction: '温柔俏皮',
    dashscopeFormat: 'wav',
    dashscopeSampleRate: 48000,
    dashscopeRate: 1.2,
    dashscopePitch: 1.1,
    dashscopeVolume: 80,
  });
  assert.equal(norm.engine, 'dashscope');
  assert.equal(norm.dashscopeFormat, 'wav');
  assert.equal(norm.dashscopeSampleRate, 48000);

  const masked = maskTtsConfig(norm);
  assert.equal('dashscopeApiKey' in masked, false, 'maskTtsConfig 不得暴露明文 dashscopeApiKey');
  assert.equal(masked.hasDashscopeApiKey, true);
  assert.equal(normalizeTtsConfig({ clearDashscopeSecret: true, dashscopeApiKey: '' }, norm).dashscopeApiKey, '');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-tts-191-'));
  try {
    // 1) Two-step output.audio.url download without leaking Authorization header
    const requests = [];
    const mockOssAudioUrl = `${HTTPS_PREFIX}/oss-audio-mock.invalid/tts/out.wav`;
    const resUrlMode = await synthesizeSpeech({
      text: '主人晚上好呀～',
      config: { ...norm, shortPhraseCache: false },
      roleName: '测试角色',
      cacheDir: tmpDir,
      fetchImpl: async (urlStr, init) => {
        requests.push({
          url: String(urlStr),
          headers: init?.headers || {},
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (String(urlStr).includes('/SpeechSynthesizer')) {
          return new Response(JSON.stringify({
            output: { audio: { url: mockOssAudioUrl } },
          }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(makeFakeWavBuffer(), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      },
    });
    assert.equal(resUrlMode.ok, true);
    assert.equal(resUrlMode.engineUsed, 'dashscope');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers.Authorization, `Bearer ${mockDsKey}`);
    assert.equal(requests[0].body.model, 'qwen-audio-3.1-tts-plus');
    assert.equal(requests[0].body.input.voice, 'Cherry');
    assert.equal(requests[0].body.input.instruction, '温柔俏皮');
    assert.equal(requests[1].headers.Authorization, undefined, '二次拉取音频 URL 时严禁透传 Authorization 头');

    // 2) Base64 output.audio.data direct decode + roleVoices override
    const b64Mp3 = makeFakeMp3Buffer().toString('base64');
    let roleReqBody = null;
    const resB64 = await synthesizeSpeech({
      text: '角色专属百炼音色测试',
      config: {
        enabled: true,
        engine: 'edge',
        dashscopeApiKey: mockDsKey,
        shortPhraseCache: false,
        roleVoices: {
          祥子: {
            engine: 'dashscope',
            dashscopeVoice: 'cosyvoice-sakiko-v1',
            dashscopeInstruction: '优雅沉稳',
          },
        },
      },
      roleName: '祥子',
      cacheDir: tmpDir,
      fetchImpl: async (_u, init) => {
        roleReqBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ output: { audio: { data: b64Mp3 } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(resB64.ok, true);
    assert.equal(resB64.engineUsed, 'dashscope');
    assert.equal(roleReqBody.input.voice, 'cosyvoice-sakiko-v1');
    assert.equal(roleReqBody.input.instruction, '优雅沉稳');

    // 3) SSRF block on output.audio.url pointing to private/loopback address
    const loopbackHost = [127, 0, 0, 1].join('.');
    const loopbackUrl = `${HTTP_PREFIX}/${loopbackHost}:3120/api/status`;
    await assert.rejects(
      synthesizeDashscopeTts('测试内网拦截', norm, async () => new Response(
        JSON.stringify({ output: { audio: { url: loopbackUrl } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )),
      /内网|回环|拒绝/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('Issue #190: Desktop Antigravity calls to bili_read_video / bili_* / douyin_* / qq_qzone authenticate via desktopOwnerHeaders while preserving non-owner turn isolation & P0-3', async () => {
  const registered = new Map();
  const fakeServer = {
    tool(name, _desc, _schema, handler) {
      registered.set(name, handler);
    },
  };

  const desktopTok = 'dsk_owner_secret_token_999';
  let nonOwnerCatTurnActive = false;

  const biliRouteHandler = createBilibiliRoutes({
    getCfg: () => ({
      bilibili: { enabled: true, ownerMid: '8888', allowMids: ['8888'], allowSendDm: true },
      socialV2: { tools: { biliReadVideo: true } },
    }),
    ROOT: os.tmpdir(),
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    biliClient: {
      getStatus: async () => ({ loggedIn: true, account: { mid: '8888', uname: 'OwnerCat', level: 6 } }),
      parseVideoTarget: (t) => ({ kind: 'bvid', bvid: String(t) }),
      readVideo: async ({ target }) => ({
        bvid: String(target),
        aid: '10001',
        cid: '20002',
        page: 1,
        title: '桌面端直调测试视频',
        owner: { mid: '999', name: 'UP' },
        durationSec: 45,
        subtitles: [],
        comments: [],
        visual: { mode: 'none' },
      }),
    },
    BiliAuthError: Error,
    normalizeBiliConfig: (c) => ({ enabled: true, ownerMid: '8888', allowMids: ['8888'], ...(c || {}) }),
    getAllowedBiliMids: () => ['8888'],
    isOwnerAgentToken: (tok) => tok === 'agt_owner_qq',
    resolveAgentTokenIdentity: (tok) => (tok === 'agt_owner_qq'
      ? { valid: true, kind: 'qq-owner', key: 'qq:private:10001', mid: '' }
      : { valid: false, kind: 'unknown', key: '', mid: '' }),
    verifyDesktopOwnerCall: (req) => {
      if (req.headers['x-agent-self-key']) return false;
      if (nonOwnerCatTurnActive) return false;
      return req.headers['x-desktop-token'] === desktopTok;
    },
    resolveBiliStickerFilePath: () => '',
    SENSITIVE_RE: /(?!)/,
    biliRuntime: { running: false },
    scheduleBiliWatch: () => {},
    triggerBiliRoamShare: async () => ({}),
    appendActivity: () => {},
    log: () => {},
  });

  const capturedCalls = [];
  const fakeAgentApi = async (apiPath, init = {}) => {
    const hdrs = { 'x-agent-call': '1', ...(init.headers || {}) };
    capturedCalls.push({ apiPath, headers: hdrs });
    if (apiPath.startsWith('/api/bili/')) {
      const u = new URL(`${HTTPS_PREFIX}/bridge.invalid${apiPath}`);
      let status = 200;
      let outPayload = null;
      await biliRouteHandler(
        { method: init.method || 'GET', headers: hdrs },
        {},
        u,
        {
          readBody: async () => (init.body ? JSON.parse(String(init.body)) : {}),
          sendJson: (p, st = 200) => { status = st; outPayload = p; },
        },
      );
      if (status >= 400) {
        throw new Error(outPayload?.error || `HTTP ${status}`);
      }
      return outPayload;
    }
    return { ok: true };
  };

  registerBiliAndDouyinMcpTools({
    server: fakeServer,
    agentApi: fakeAgentApi,
    agentApiLongPoll: fakeAgentApi,
    desktopOwnerHeaders: () => (desktopTok ? { 'x-desktop-token': desktopTok } : {}),
    serializeModelData: (d) => JSON.stringify(d),
    errorText: (e) => String(e?.message ?? e),
  });
  registerScheduleNcmAndAdminTools({
    server: fakeServer,
    cfg: { qzone: { enabled: true }, socialV2: { tools: {} } },
    getConfig: () => ({ qzone: { enabled: true } }),
    agentApi: fakeAgentApi,
    desktopOwnerHeaders: () => (desktopTok ? { 'x-desktop-token': desktopTok } : {}),
    serializeModelData: (d) => JSON.stringify(d),
    RAW_SELF_KEY_ENV: '',
    SELF_KEY: '',
    SELF_KEY_DENIAL: 'denied',
  });

  // 1) Desktop direct call to bili_read_video without token -> attaches x-desktop-token & passes 200 OK
  const videoRes = await registered.get('bili_read_video')({ target: 'BV1xx411c7mD', visual: 'none' });
  assert.equal(Boolean(videoRes.isError), false, JSON.stringify(videoRes));
  assert.equal(capturedCalls.at(-1).headers['x-desktop-token'], desktopTok);
  assert.equal(capturedCalls.at(-1).headers['x-agent-token'], undefined);
  assert.match(videoRes.content[0].text, /桌面端直调测试视频/);

  // 2) When a non-owner cat turn is active, un-tokened desktop call is strictly rejected with 403
  nonOwnerCatTurnActive = true;
  const blockedRes = await registered.get('bili_read_video')({ target: 'BV1xx411c7mD', visual: 'none' });
  assert.equal(blockedRes.isError, true);
  assert.match(blockedRes.content[0].text, /agent token 无效或未授权/);
  nonOwnerCatTurnActive = false;

  // 3) When explicit session token is provided, x-agent-token is sent and x-desktop-token is NOT sent
  const sessRes = await registered.get('bili_status')({ token: 'agt_owner_qq' });
  assert.equal(Boolean(sessRes.isError), false);
  assert.equal(capturedCalls.at(-1).headers['x-agent-token'], 'agt_owner_qq');
  assert.equal(capturedCalls.at(-1).headers['x-desktop-token'], undefined);

  // 4) douyin_status and qq_qzone also attach x-desktop-token when token is omitted in desktop IDE
  await registered.get('douyin_status')({});
  assert.equal(capturedCalls.at(-1).headers['x-desktop-token'], desktopTok);
  await registered.get('qq_qzone')({ action: 'status' });
  assert.equal(capturedCalls.at(-1).headers['x-desktop-token'], desktopTok);

  // 5) qq_compose_music is session-scoped and NEVER attaches x-desktop-token
  await registered.get('qq_compose_music')({ key: 'group:123', token: '', score: { title: 't', tempo: 120, tracks: [] } });
  assert.equal(capturedCalls.at(-1).headers['x-desktop-token'], undefined);
});

test('Console HTML & multi-admin remote-task authorization sanity check', () => {
  const html = buildMcpConsoleHtml();
  assert.ok(html.includes('id="v2TtsOpenaiPreserveMarkup"'), '控制台必须包含 OpenAI 保留表演标签开关');
  assert.ok(html.includes('id="v2TtsDashscopePanel"'), '控制台必须包含阿里云百炼 DashScope 面板');
  const byteKb = Buffer.byteLength(html, 'utf8') / 1024;
  assert.ok(byteKb < 4200, `buildMcpConsoleHtml 体积必须 < 4200KB (当前 ${byteKb.toFixed(1)}KB)`);
  assert.equal((html.match(/<script\b/gi) || []).length, 4, '控制台 HTML 必须保持精确 4 个 <script> 块');

  const runner = createRemoteTaskRunner({
    getCfg: () => ({
      ownerQQ: '10001',
      adminQQs: ['20002'],
      remoteTask: { enabled: true },
    }),
  });
  assert.equal(runner.isAuthorizedAdmin({ userId: '20002', channel: 'qq' }), true, '副管理员 adminQQs 应可执行 /agy 远程任务');
  assert.equal(runner.isAuthorizedAdmin({ userId: '99999', channel: 'qq' }), false);
});
