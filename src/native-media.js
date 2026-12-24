/**
 * 原生音视频媒体处理与受控缓存模块 (src/native-media.js)
 *
 * 为 Antigravity 客户端 `read_file` 原生看视频 / 听音频提供安全可控的本地介质准备：
 * - 魔数校验 + 固定内容哈希命名 (`vid_<sha1_16>.mp4` / `aud_<sha1_16>.mp3`)；
 * - 硬性时长 / 分辨率 / 帧率 / 体积压缩护栏（依赖 `resolveFfmpeg()`，无 ffmpeg 时对合规直传容器放行）；
 * - 可选 3×3 九宫格雪碧图提取（供 `mode="grid"` 或无原生视频能力的 CLI 场景降级）；
 * - 定期自动裁剪过期与超配额缓存文件，防止磁盘膨胀。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

export const NATIVE_VIDEO_DEFAULTS = Object.freeze({
  maxSeconds: 90,
  maxBytes: 8 * 1024 * 1024,
  maxHeight: 480,
  fps: 8,
  timeoutMs: 35_000,
});

export const LOCAL_VIDEO_POLICY_DEFAULTS = Object.freeze({
  watchNoteTtlMs: 3 * 24 * 60 * 60 * 1000,
  videoFileTtlMs: 24 * 60 * 60 * 1000,
  cacheMaxEntries: 100,
  cacheMaxBytes: 300 * 1024 * 1024,
  watchNoteMaxChars: 2400,
  groupFullMaxSec: 600,
  ownerFullMaxSec: 1800,
  groupHeadTailSec: 300,
  ownerHeadTailSec: 900,
  targetMaxBytes: 14 * 1024 * 1024,
  groupRawMaxBytes: 90 * 1024 * 1024,
  ownerRawMaxBytes: 120 * 1024 * 1024,
});

export const NATIVE_AUDIO_DEFAULTS = Object.freeze({
  maxSeconds: 600,
  maxBytes: 16 * 1024 * 1024,
  timeoutMs: 45_000,
});

export function detectVideoFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  // MP4 / MOV: box size(4) + 'ftyp'
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12).toLowerCase();
    return brand.startsWith('qt') ? '.mov' : '.mp4';
  }
  // WebM / MKV: EBML header 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return '.webm';
  }
  // AVI: RIFF....AVI
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') {
    return '.avi';
  }
  return '';
}

export function detectAudioFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  // MP3: 'ID3' or MPEG Audio Frame sync (FF FB / FF F3 / FF F2 / FF E3)
  if (
    buf.toString('ascii', 0, 3) === 'ID3'
    || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  ) {
    return '.mp3';
  }
  // WAV: RIFF....WAVE
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return '.wav';
  }
  // OGG: OggS
  if (buf.toString('ascii', 0, 4) === 'OggS') return '.ogg';
  // FLAC: fLaC
  if (buf.toString('ascii', 0, 4) === 'fLaC') return '.flac';
  // M4A / AAC MP4: ....ftyp
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return '.m4a';
  // AMR: #!AMR
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '#!AMR') return '.amr';
  // Tencent QQ SILK v3: \x02#!SILK_V3 or #!SILK_V3
  if (
    (buf.length >= 9 && buf.toString('ascii', 0, 6) === '#!SILK')
    || (buf.length >= 10 && buf[0] === 0x02 && buf.toString('ascii', 1, 7) === '#!SILK')
  ) {
    return '.silk';
  }
  return '';
}

const CACHE_FILE_RE = /^img_[0-9a-f]{12,40}\.(?:png|jpe?g|webp|gif)$|^(?:vid|aud)_[0-9a-f]{12,40}(?:_s\d+_t\d+)?\.(?:mp4|webm|mov|mp3|wav|m4a|ogg|aac)$/i;
const LOCAL_VIDEO_FILE_RE = /^vid_[0-9a-f]{12,40}(?:_s\d+_t\d+)?\.(?:mp4|webm|mov)$/i;

/**
 * 清理受控音视频缓存目录中的过期或超总容量上限的文件。
 */
export function pruneMediaCache(
  cacheDir,
  {
    maxAgeMs,
    videoMaxAgeMs = LOCAL_VIDEO_POLICY_DEFAULTS.videoFileTtlMs,
    maxTotalBytes = 120 * 1024 * 1024,
    nowMs = Date.now(),
  } = {},
) {
  const explicitMaxAge = maxAgeMs !== undefined;
  const defaultMaxAge = explicitMaxAge ? maxAgeMs : 2 * 3600 * 1000;
  if (!cacheDir || !fs.existsSync(cacheDir)) return { removed: 0, remaining: 0, totalBytes: 0 };
  const files = [];
  for (const ent of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!ent.isFile() || !CACHE_FILE_RE.test(ent.name)) continue;
    const full = path.join(cacheDir, ent.name);
    try {
      const st = fs.statSync(full);
      files.push({
        full,
        name: ent.name,
        isVideo: LOCAL_VIDEO_FILE_RE.test(ent.name),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {}
  }

  let removed = 0;
  const kept = [];
  for (const f of files) {
    const fileMaxAge = (!explicitMaxAge && f.isVideo) ? videoMaxAgeMs : defaultMaxAge;
    if (fileMaxAge > 0 && nowMs - f.mtimeMs > fileMaxAge) {
      try {
        fs.unlinkSync(f.full);
        removed += 1;
      } catch {}
    } else {
      kept.push(f);
    }
  }

  kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let totalBytes = 0;
  let remaining = 0;
  const effectiveMaxTotal = Math.max(maxTotalBytes, explicitMaxAge ? maxTotalBytes : LOCAL_VIDEO_POLICY_DEFAULTS.cacheMaxBytes);
  for (const f of kept) {
    if (totalBytes + f.size <= effectiveMaxTotal) {
      totalBytes += f.size;
      remaining += 1;
    } else {
      try {
        fs.unlinkSync(f.full);
        removed += 1;
      } catch {}
    }
  }

  return { removed, remaining, totalBytes };
}

let activeFfmpegJobs = 0;
const ffmpegWaiters = [];

function withFfmpegSlot(taskFn, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve({ status: -1, stderr: '', aborted: true });
  }
  return new Promise((resolve, reject) => {
    let queued = false;
    const onQueueAbort = () => {
      if (!queued) return;
      queued = false;
      const idx = ffmpegWaiters.indexOf(start);
      if (idx >= 0) ffmpegWaiters.splice(idx, 1);
      resolve({ status: -1, stderr: '', aborted: true });
    };
    const start = () => {
      if (queued && signal) {
        queued = false;
        try { signal.removeEventListener('abort', onQueueAbort); } catch {}
      }
      if (signal?.aborted) {
        const next = ffmpegWaiters.shift();
        if (next) next();
        resolve({ status: -1, stderr: '', aborted: true });
        return;
      }
      activeFfmpegJobs += 1;
      Promise.resolve()
        .then(taskFn)
        .then(resolve, reject)
        .finally(() => {
          activeFfmpegJobs = Math.max(0, activeFfmpegJobs - 1);
          const next = ffmpegWaiters.shift();
          if (next) next();
        });
    };
    if (activeFfmpegJobs < 2) {
      start();
    } else {
      queued = true;
      ffmpegWaiters.push(start);
      if (signal) {
        try { signal.addEventListener('abort', onQueueAbort, { once: true }); } catch {}
      }
    }
  });
}

function runFfmpegAsync(ffmpegPath, args, timeoutMs, { captureStderr = false, signal = null } = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ status: -1, stderr: '', aborted: true });
  }
  return withFfmpegSlot(() => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ status: -1, stderr: '', aborted: true });
      return;
    }
    let settled = false;
    let timer = null;
    let stderrText = '';
    let proc;
    const onProcAbort = () => {
      try { proc?.kill('SIGKILL'); } catch {}
      finish(-1, true);
    };
    function finish(code, wasAborted = false) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onProcAbort); } catch {}
      }
      resolve({
        status: typeof code === 'number' ? code : -1,
        stderr: stderrText,
        ...(wasAborted || signal?.aborted ? { aborted: true } : {}),
      });
    }
    try {
      const ffStr = String(ffmpegPath || '');
      const useWinCmdShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(ffStr);
      const isJsScript = /\.(?:m?js|cjs)$/i.test(ffStr);
      const stdio = captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore';
      proc = useWinCmdShell
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', ffmpegPath, ...args], {
          stdio,
          windowsHide: true,
        })
        : spawn(isJsScript ? process.execPath : ffmpegPath, isJsScript ? [ffmpegPath, ...args] : args, {
          stdio,
          windowsHide: true,
        });
      if (captureStderr && proc.stderr) {
        proc.stderr.on('data', (chunk) => {
          if (stderrText.length < 32768) {
            stderrText += chunk.toString('utf8');
          }
        });
      }
    } catch {
      finish(-1);
      return;
    }
    if (signal) {
      if (signal.aborted) {
        onProcAbort();
        return;
      }
      try { signal.addEventListener('abort', onProcAbort, { once: true }); } catch {}
    }
    timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish(-1);
    }, Math.max(1000, Number(timeoutMs) || 35_000));
    timer.unref?.();
    proc.on('error', () => finish(-1));
    proc.on('close', (code) => finish(code));
  }), signal);
}

function formatDurationText(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

export function localVideoClipModeRank(mode) {
  if (mode === 'full') return 3;
  if (mode === 'head-tail-15m') return 2;
  if (mode === 'head-tail-5m') return 1;
  return 0;
}

/**
 * 利用 ffmpeg stderr 探测本地视频时长（秒），不依赖单独的 ffprobe。
 */
export function computeDynamicVideoRateCap({
  targetMaxBytes = LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
  durationSec = 0,
  audioKbps = 48,
} = {}) {
  const dur = Number(durationSec);
  const capBytes = Number(targetMaxBytes);
  if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(capBytes) || capBytes <= 0) {
    return { totalTargetKbps: 0, videoMaxKbps: 0, bufsizeKbps: 0 };
  }
  // 预留 10% 容器封装与 VBV 瞬时波动余量，确保长视频/高动态画面单遍命中 <= targetMaxBytes
  const usableBits = Math.floor(capBytes * 0.90) * 8;
  const totalTargetKbps = Math.max(32, Math.floor(usableBits / 1000 / Math.max(1, dur)));
  const cleanAudio = Math.max(0, Math.round(Number(audioKbps) || 0));
  const videoMaxKbps = Math.min(2400, Math.max(28, totalTargetKbps - cleanAudio));
  return {
    totalTargetKbps,
    videoMaxKbps,
    bufsizeKbps: videoMaxKbps * 2,
  };
}

export async function probeVideoDurationSec(filePath, { ffmpegPath = '', timeoutMs = 15_000, signal = null } = {}) {
  if (signal?.aborted) return 0;
  const ff = ffmpegPath || resolveFfmpeg();
  if (!ff || !filePath || !fs.existsSync(filePath)) return 0;
  try {
    const res = await runFfmpegAsync(ff, ['-hide_banner', '-i', filePath], timeoutMs, { captureStderr: true, signal });
    const m = String(res?.stderr || '').match(/Duration:\s*(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
    if (!m) return 0;
    const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  } catch {
    return 0;
  }
}

/**
 * 超长本地视频头尾拼接（与 B 站视频能力完全一致：群友头尾各 5m / 主人头尾各 15m，<=14MB，含无音轨降级）。
 */
export async function encodeHeadTailVideoClip({
  ffmpegPath = '',
  inputPath,
  tailStartSec,
  segmentSec = LOCAL_VIDEO_POLICY_DEFAULTS.groupHeadTailSec,
  outPath,
  maxBytes = LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
  signal = null,
  deadlineMs = 0,
} = {}) {
  const ff = ffmpegPath || resolveFfmpeg();
  if (!ff || !inputPath || !outPath) return { ok: false, buffer: null };
  if (signal?.aborted) return { ok: false, buffer: null, aborted: true };
  const inputArgs = (ss) => [
    '-ss', String(Math.max(0, Math.floor(ss))),
    '-t', String(segmentSec),
    '-i', inputPath,
  ];
  const isLongTotal = segmentSec > 300;
  const totalClipSec = Math.max(2, Math.round(Number(segmentSec) || 300) * 2);
  const attempts = isLongTotal
    ? [
        { height: 360, fps: 6, crf: 32, audioBr: '40k', withAudio: true },
        { height: 360, fps: 4, crf: 35, audioBr: '32k', withAudio: true },
        { height: 270, fps: 3, crf: 37, audioBr: '24k', withAudio: true },
        { height: 360, fps: 5, crf: 33, audioBr: '', withAudio: false },
        { height: 270, fps: 3, crf: 37, audioBr: '', withAudio: false },
      ]
    : [
        { height: 480, fps: 8, crf: 30, audioBr: '48k', withAudio: true },
        { height: 360, fps: 6, crf: 33, audioBr: '40k', withAudio: true },
        { height: 270, fps: 4, crf: 37, audioBr: '24k', withAudio: true },
        { height: 480, fps: 8, crf: 30, audioBr: '', withAudio: false },
        { height: 270, fps: 3, crf: 37, audioBr: '', withAudio: false },
      ];
  const encTimeoutMs = isLongTotal ? 180_000 : 120_000;
  for (const cfg of attempts) {
    if (signal?.aborted) return { ok: false, buffer: null, aborted: true };
    const remMs = deadlineMs > 0 ? deadlineMs - Date.now() : Infinity;
    if (remMs < 8_000) return { ok: false, buffer: null, budgetExhausted: true };
    const audioKbps = cfg.withAudio ? (parseInt(cfg.audioBr, 10) || 40) : 0;
    const rateCap = computeDynamicVideoRateCap({
      targetMaxBytes: maxBytes,
      durationSec: totalClipSec,
      audioKbps,
    });
    const filterComplex = cfg.withAudio
      ? `[0:v]scale=-2:'min(${cfg.height},ih)',fps=${cfg.fps},setpts=PTS-STARTPTS[v0];[0:a]asetpts=PTS-STARTPTS[a0];[1:v]scale=-2:'min(${cfg.height},ih)',fps=${cfg.fps},setpts=PTS-STARTPTS[v1];[1:a]asetpts=PTS-STARTPTS[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`
      : `[0:v]scale=-2:'min(${cfg.height},ih)',fps=${cfg.fps},setpts=PTS-STARTPTS[v0];[1:v]scale=-2:'min(${cfg.height},ih)',fps=${cfg.fps},setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0[v]`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      ...inputArgs(0),
      ...inputArgs(tailStartSec),
      '-filter_complex', filterComplex,
      '-map', '[v]',
      ...(cfg.withAudio ? ['-map', '[a]'] : []),
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', String(cfg.crf),
      ...(rateCap.videoMaxKbps > 0 ? ['-maxrate', `${rateCap.videoMaxKbps}k`, '-bufsize', `${rateCap.bufsizeKbps}k`] : []),
      '-pix_fmt', 'yuv420p',
      ...(cfg.withAudio ? ['-c:a', 'aac', '-ac', '1', '-b:a', cfg.audioBr] : ['-an']),
      '-movflags', '+faststart',
      outPath,
    ];
    try {
      const attemptTimeout = Number.isFinite(remMs)
        ? Math.max(2000, Math.min(encTimeoutMs, remMs - 2500))
        : encTimeoutMs;
      const res = await runFfmpegAsync(ff, args, attemptTimeout, { signal });
      if (res.aborted) return { ok: false, buffer: null, aborted: true };
      if (res.status === 0 && fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        if (detectVideoFormat(buf) === '.mp4' && buf.length > 0 && buf.length <= maxBytes) {
          return { ok: true, buffer: buf };
        }
      }
    } catch {}
  }
  return { ok: false, buffer: null };
}

function atomicWriteBuffer(targetPath, buffer) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error('拒绝写入符号链接路径');
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, data) {
  atomicWriteBuffer(filePath, Buffer.from(JSON.stringify(data, null, 2), 'utf8'));
}

function buildLocalVideoCacheFileName(contentHash, clipMode = 'full', ext = '.mp4') {
  const safeExt = ext === '.webm' || ext === '.mov' ? ext : '.mp4';
  const suffix = clipMode && clipMode !== 'full' ? `:${clipMode}` : '';
  const hash = createHash('sha1').update(`local:${String(contentHash)}${suffix}`).digest('hex').slice(0, 16);
  return `vid_${hash}${safeExt}`;
}

function buildMessageRefKey(sessionKey, messageId) {
  const sk = String(sessionKey || '').trim();
  const mid = String(messageId ?? '').trim();
  if (!sk || !mid) return '';
  return `${sk}#${mid}`;
}

let localVideoCacheMemo = {
  cacheFile: '',
  mtimeMs: -1,
  size: -1,
  nextExpiryAt: 0,
  filePaths: [],
  snapshot: null,
};

function cloneLocalVideoCacheSnapshot(snapshot) {
  const entriesOut = {};
  const srcEntries = snapshot?.entries && typeof snapshot.entries === 'object' ? snapshot.entries : {};
  for (const [k, v] of Object.entries(srcEntries)) {
    if (!v || typeof v !== 'object') continue;
    entriesOut[k] = {
      ...v,
      ...(v.watchedBySessions && typeof v.watchedBySessions === 'object'
        ? { watchedBySessions: { ...v.watchedBySessions } }
        : {}),
      ...(Array.isArray(v.messageRefs) ? { messageRefs: [...v.messageRefs] } : {}),
    };
  }
  const msgIndexOut = {};
  const srcIdx = snapshot?.messageIndex && typeof snapshot.messageIndex === 'object' ? snapshot.messageIndex : {};
  for (const [rk, arr] of Object.entries(srcIdx)) {
    if (Array.isArray(arr)) msgIndexOut[rk] = [...arr];
  }
  return { entries: entriesOut, messageIndex: msgIndexOut };
}

function updateLocalVideoCacheMemo(cacheFile, snapshot) {
  try {
    const st = fs.statSync(cacheFile);
    let nextExpiryAt = Infinity;
    const filePaths = [];
    for (const item of Object.values(snapshot?.entries || {})) {
      if (!item || typeof item !== 'object') continue;
      const noteExp = Number(item.noteExpiresAt || item.expiresAt) || 0;
      if (noteExp > 0 && noteExp < nextExpiryAt) nextExpiryAt = noteExp;
      if (item.filePath) {
        filePaths.push(item.filePath);
        const fileExp = Number(item.fileExpiresAt) || 0;
        if (fileExp > 0 && fileExp < nextExpiryAt) nextExpiryAt = fileExp;
      }
    }
    localVideoCacheMemo = {
      cacheFile,
      mtimeMs: st.mtimeMs,
      size: st.size,
      nextExpiryAt,
      filePaths,
      snapshot: cloneLocalVideoCacheSnapshot(snapshot),
    };
  } catch {
    if (localVideoCacheMemo.cacheFile === cacheFile) {
      localVideoCacheMemo = { cacheFile: '', mtimeMs: -1, size: -1, nextExpiryAt: 0, filePaths: [], snapshot: null };
    }
  }
}

export function loadAndPruneLocalVideoCache({
  stateDir,
  noteTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteTtlMs,
  fileTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.videoFileTtlMs,
  nowMs = Date.now(),
} = {}) {
  const cacheFile = path.join(stateDir, 'local-video-cache.json');
  let fileStat = null;
  try {
    fileStat = fs.statSync(cacheFile);
  } catch {
    fileStat = null;
  }
  if (!fileStat) {
    if (localVideoCacheMemo.cacheFile === cacheFile) {
      localVideoCacheMemo = { cacheFile: '', mtimeMs: -1, size: -1, nextExpiryAt: 0, filePaths: [], snapshot: null };
    }
    return { entries: {}, messageIndex: {} };
  }
  if (
    localVideoCacheMemo.snapshot
    && localVideoCacheMemo.cacheFile === cacheFile
    && localVideoCacheMemo.mtimeMs === fileStat.mtimeMs
    && localVideoCacheMemo.size === fileStat.size
    && nowMs < localVideoCacheMemo.nextExpiryAt
    && localVideoCacheMemo.filePaths.every((fpItem) => fs.existsSync(fpItem))
  ) {
    return cloneLocalVideoCacheSnapshot(localVideoCacheMemo.snapshot);
  }
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    raw = null;
  }
  const rawEntries = (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object')
    ? raw.entries
    : {};
  const rawMsgIndex = (raw && typeof raw === 'object' && raw.messageIndex && typeof raw.messageIndex === 'object')
    ? raw.messageIndex
    : {};
  const activeList = [];
  let dirty = false;

  const unlinkCachedVideo = (fp) => {
    if (fp && LOCAL_VIDEO_FILE_RE.test(path.basename(fp))) {
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
    }
  };

  for (const [key, item] of Object.entries(rawEntries)) {
    if (!item || typeof item !== 'object') {
      dirty = true;
      continue;
    }
    const noteExp = Number(item.noteExpiresAt || item.expiresAt)
      || ((Number(item.lastWatchedAt || item.createdAt) || 0) + noteTtlMs);
    if (!noteExp || noteExp <= nowMs) {
      dirty = true;
      unlinkCachedVideo(item.filePath);
      continue;
    }
    const nextItem = {
      ...item,
      clipMode: ['head-tail-5m', 'head-tail-15m'].includes(item.clipMode) ? item.clipMode : 'full',
      noteExpiresAt: noteExp,
      expiresAt: noteExp,
    };
    if (nextItem.filePath) {
      const fileExp = Number(nextItem.fileExpiresAt)
        || ((Number(nextItem.fileCreatedAt || nextItem.createdAt) || 0) + fileTtlMs);
      if (!fileExp || fileExp <= nowMs || !fs.existsSync(nextItem.filePath)) {
        dirty = true;
        unlinkCachedVideo(nextItem.filePath);
        nextItem.filePath = '';
        nextItem.bytes = 0;
        nextItem.fileExpiresAt = 0;
      } else {
        nextItem.fileExpiresAt = fileExp;
      }
    }
    activeList.push([key, nextItem]);
  }

  activeList.sort((a, b) => (Number(b[1].lastWatchedAt || b[1].createdAt || 0) - Number(a[1].lastWatchedAt || a[1].createdAt || 0)));

  const keptEntries = {};
  let totalBytes = 0;
  let keptCount = 0;
  for (const [key, item] of activeList) {
    if (keptCount >= LOCAL_VIDEO_POLICY_DEFAULTS.cacheMaxEntries) {
      dirty = true;
      unlinkCachedVideo(item.filePath);
      continue;
    }
    const fileSize = item.filePath ? (Number(item.bytes) || 0) : 0;
    if (item.filePath && fileSize > 0 && totalBytes + fileSize > LOCAL_VIDEO_POLICY_DEFAULTS.cacheMaxBytes) {
      // 超出本地视频容量上限时仅清理较旧视频文件，保留 3 天看片笔记
      dirty = true;
      unlinkCachedVideo(item.filePath);
      item.filePath = '';
      item.bytes = 0;
      item.fileExpiresAt = 0;
    }
    keptEntries[key] = item;
    if (item.filePath) totalBytes += fileSize;
    keptCount += 1;
  }

  const keptMsgIndex = {};
  for (const [refKey, hashes] of Object.entries(rawMsgIndex)) {
    const arr = (Array.isArray(hashes) ? hashes : [hashes])
      .map((h) => String(h || '').trim())
      .filter((h) => h && Boolean(keptEntries[h]));
    if (arr.length > 0) {
      keptMsgIndex[refKey] = [...new Set(arr)];
      if (!Array.isArray(hashes) || arr.length !== hashes.length) dirty = true;
    } else {
      dirty = true;
    }
  }

  const resultSnapshot = { entries: keptEntries, messageIndex: keptMsgIndex };
  if (dirty) {
    try {
      atomicWriteJson(cacheFile, { version: 1, entries: keptEntries, messageIndex: keptMsgIndex });
    } catch {}
  }
  updateLocalVideoCacheMemo(cacheFile, resultSnapshot);
  return cloneLocalVideoCacheSnapshot(resultSnapshot);
}

function saveLocalVideoCache(stateDir, cacheObj) {
  const cacheFile = path.join(stateDir, 'local-video-cache.json');
  const normalized = {
    entries: cacheObj?.entries && typeof cacheObj.entries === 'object' ? cacheObj.entries : {},
    messageIndex: cacheObj?.messageIndex && typeof cacheObj.messageIndex === 'object' ? cacheObj.messageIndex : {},
  };
  atomicWriteJson(cacheFile, {
    version: 1,
    ...normalized,
  });
  updateLocalVideoCacheMemo(cacheFile, normalized);
}

/**
 * 写前重读合并 local-video-cache.json：单次事件循环内无 await 同步读取最新落盘快照并合并，
 * 确保双槽并行压制完成时不会用压制前的旧快照互相覆盖对方刚写入的条目与 messageIndex。
 */
function mergeAndSaveLocalVideoCache(stateDir, { noteTtlMs, fileTtlMs, nowMs } = {}, mutateFn) {
  const latest = loadAndPruneLocalVideoCache({ stateDir, noteTtlMs, fileTtlMs, nowMs });
  if (typeof mutateFn === 'function') {
    mutateFn(latest);
  }
  saveLocalVideoCache(stateDir, latest);
  return latest;
}

function evaluateCachedEntryHit({
  entry,
  videoKey,
  isOwner = false,
  forceRewatch = false,
  sessionKey = '',
  messageId = '',
  groupFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.groupFullMaxSec,
  ownerFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.ownerFullMaxSec,
  targetMaxBytes = LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
  noteTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteTtlMs,
  nowMs = Date.now(),
  cacheObj = null,
  stateDir = '',
}) {
  if (!entry || typeof entry !== 'object') return null;
  const fullLimitSec = isOwner ? ownerFullMaxSec : groupFullMaxSec;
  const durationSec = Math.max(0, Number(entry.durationSec) || 0);
  const requestedClipMode = durationSec > fullLimitSec
    ? (isOwner ? 'head-tail-15m' : 'head-tail-5m')
    : 'full';
  const noteExp = Number(entry.noteExpiresAt || entry.expiresAt) || 0;
  const isFreshWatched = noteExp > nowMs && Number(entry.watchCount || 0) >= 1;
  const cacheSatisfiesClip = isFreshWatched
    && localVideoClipModeRank(entry.clipMode || 'full') >= localVideoClipModeRank(requestedClipMode);
  let cachedFileSize = 0;
  if (entry.filePath && Number(entry.fileExpiresAt) > nowMs && fs.existsSync(entry.filePath)) {
    try { cachedFileSize = fs.statSync(entry.filePath).size; } catch { cachedFileSize = 0; }
  }
  const hasFreshFile = Boolean(
    cachedFileSize > 0
    && (!targetMaxBytes || cachedFileSize <= targetMaxBytes)
    && localVideoClipModeRank(entry.clipMode || 'full') >= localVideoClipModeRank(requestedClipMode),
  );

  const isStagedForwardNodeLookup = /^fwd_/i.test(String(messageId || ''))
    && !entry.watchNote
    && hasFreshFile
    && Array.isArray(entry.messageRefs)
    && entry.messageRefs.length > 0
    && entry.messageRefs.every((r) => /#fwd[:_]/i.test(String(r)));

  if (cacheSatisfiesClip && !forceRewatch && !isStagedForwardNodeLookup) {
    const fileExp = hasFreshFile ? Number(entry.fileExpiresAt) : 0;
    return {
      ok: true,
      mode: 'cached-watched',
      videoKey,
      clipMode: entry.clipMode || 'full',
      durationSec,
      fullLimitSec,
      alreadyWatched: true,
      cached: true,
      fileCached: hasFreshFile,
      watchCount: Number(entry.watchCount) || 1,
      watchedAt: new Date(Number(entry.lastWatchedAt || entry.createdAt || nowMs)).toISOString(),
      noteExpiresAt: new Date(noteExp).toISOString(),
      expiresAt: new Date(noteExp).toISOString(),
      ...(fileExp ? { fileExpiresAt: new Date(fileExp).toISOString() } : {}),
      bytes: hasFreshFile ? (Number(entry.bytes) || 0) : 0,
      watchNote: String(entry.watchNote || ''),
      noteUpdatedAt: entry.noteUpdatedAt ? new Date(Number(entry.noteUpdatedAt)).toISOString() : '',
      note: entry.watchNote
        ? '命中3天看片笔记缓存：该视频近期已看过，直接参考 watchNote 看片笔记互动即可，无需重复调用 read_file 观看'
        : '命中3天观看记录缓存：该视频近期已看过，无需重复调用 read_file 观看；仅当明确要求重看画面细节时传 forceRewatch=true',
    };
  }

  if (cacheSatisfiesClip && (forceRewatch || isStagedForwardNodeLookup) && hasFreshFile) {
    const st = fs.statSync(entry.filePath);
    const nextNoteExp = nowMs + noteTtlMs;
    entry.watchCount = (Number(entry.watchCount) || 1) + 1;
    entry.lastWatchedAt = nowMs;
    entry.noteExpiresAt = nextNoteExp;
    entry.expiresAt = nextNoteExp;
    if (sessionKey) {
      entry.watchedBySessions = { ...(entry.watchedBySessions || {}), [String(sessionKey)]: nowMs };
    }
    if (cacheObj && stateDir) saveLocalVideoCache(stateDir, cacheObj);
    return {
      ok: true,
      mode: 'native',
      videoKey,
      clipMode: entry.clipMode || 'full',
      durationSec,
      fullLimitSec,
      filePath: entry.filePath,
      mimeType: entry.mimeType || 'video/mp4',
      bytes: st.size,
      cached: true,
      fromCache: true,
      fileCached: true,
      alreadyWatched: true,
      rewatching: true,
      transcoded: Boolean(entry.transcoded),
      watchCount: entry.watchCount,
      watchNote: String(entry.watchNote || ''),
      fileExpiresAt: new Date(Number(entry.fileExpiresAt)).toISOString(),
      noteExpiresAt: new Date(nextNoteExp).toISOString(),
      expiresAt: new Date(nextNoteExp).toISOString(),
      note: '命中1天本地视频缓存（免重复拉取），可直接调用 read_file 原生重看',
    };
  }

  return null;
}

/**
 * 零拉流预检：根据 sessionKey + messageId 查询 3 天看片笔记或 1 天本地缓存（命中即省去 OneBot 拉流）。
 */
export function lookupLocalVideoCacheByMessage({
  stateDir,
  sessionKey = '',
  messageId = '',
  expectedCount = 0,
  isOwner = false,
  forceRewatch = false,
  noteTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteTtlMs,
  fileTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.videoFileTtlMs,
  groupFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.groupFullMaxSec,
  ownerFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.ownerFullMaxSec,
  targetMaxBytes = LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
  nowMs = Date.now(),
} = {}) {
  if (!stateDir) return null;
  const refKey = buildMessageRefKey(sessionKey, messageId);
  if (!refKey) return null;
  const minCount = Math.max(0, Math.round(Number(expectedCount) || 0));
  const cacheObj = loadAndPruneLocalVideoCache({ stateDir, noteTtlMs, fileTtlMs, nowMs });
  const hashes = cacheObj.messageIndex[refKey];
  if (!Array.isArray(hashes) || hashes.length === 0 || (minCount > 0 && hashes.length < minCount)) return null;
  const results = [];
  for (let i = 0; i < hashes.length; i += 1) {
    const h = hashes[i];
    const entry = cacheObj.entries[h];
    const hit = evaluateCachedEntryHit({
      entry,
      videoKey: h,
      isOwner,
      forceRewatch,
      sessionKey,
      messageId,
      groupFullMaxSec,
      ownerFullMaxSec,
      targetMaxBytes,
      noteTtlMs,
      nowMs,
      cacheObj,
      stateDir,
    });
    if (!hit) return null;
    results.push({ index: i + 1, ...hit });
  }
  return results.length ? results : null;
}

/**
 * 保存本地视频 3 天看片笔记（与 B 站 bili_read_video(saveNote) 保持完全一致）。
 */
export function saveLocalVideoWatchNote({
  stateDir,
  sessionKey = '',
  messageId = '',
  videoKey = '',
  note = '',
  noteTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteTtlMs,
  fileTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.videoFileTtlMs,
  nowMs = Date.now(),
} = {}) {
  const cleanNote = String(note || '').replace(/\r\n/g, '\n').trim().slice(0, LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteMaxChars);
  if (!cleanNote) {
    throw new Error('看片笔记内容不能为空');
  }
  if (!stateDir) {
    throw new Error('未指定状态目录 stateDir');
  }
  const cacheObj = loadAndPruneLocalVideoCache({ stateDir, noteTtlMs, fileTtlMs, nowMs });
  const refKey = buildMessageRefKey(sessionKey, messageId);
  let targetHash = String(videoKey || '').trim();
  if (!targetHash && refKey && Array.isArray(cacheObj.messageIndex[refKey]) && cacheObj.messageIndex[refKey].length > 0) {
    targetHash = cacheObj.messageIndex[refKey][0];
  }
  if (!targetHash && messageId) {
    // 兼容只传 messageId 或转发索引时从各条目 messageRefs 反查
    for (const [k, item] of Object.entries(cacheObj.entries)) {
      if (Array.isArray(item?.messageRefs) && item.messageRefs.some((r) => r === refKey || r.endsWith(`#${messageId}`))) {
        targetHash = k;
        break;
      }
    }
  }
  if (!targetHash) {
    throw new Error('未找到对应的本地视频观看记录，请先调用 qq_get_message_video 观看后再保存笔记');
  }
  const prev = cacheObj.entries[targetHash];
  const noteExpiresAt = nowMs + noteTtlMs;
  const nextEntry = {
    ...(prev || {}),
    key: targetHash,
    contentHash: targetHash,
    clipMode: ['head-tail-5m', 'head-tail-15m'].includes(prev?.clipMode) ? prev.clipMode : 'full',
    createdAt: Number(prev?.createdAt) || nowMs,
    lastWatchedAt: Number(prev?.lastWatchedAt) || nowMs,
    watchCount: Math.max(1, Number(prev?.watchCount) || 1),
    watchNote: cleanNote,
    noteUpdatedAt: nowMs,
    noteExpiresAt,
    expiresAt: noteExpiresAt,
    watchedBySessions: {
      ...(prev?.watchedBySessions || {}),
      ...(sessionKey ? { [String(sessionKey)]: nowMs } : {}),
    },
    messageRefs: [...new Set([...(Array.isArray(prev?.messageRefs) ? prev.messageRefs : []), ...(refKey ? [refKey] : [])])].slice(-20),
  };
  cacheObj.entries[targetHash] = nextEntry;
  if (refKey) {
    const existingList = Array.isArray(cacheObj.messageIndex[refKey]) ? cacheObj.messageIndex[refKey] : [];
    cacheObj.messageIndex[refKey] = [...new Set([targetHash, ...existingList])];
  }
  saveLocalVideoCache(stateDir, cacheObj);
  return {
    ok: true,
    key: targetHash,
    videoKey: targetHash,
    clipMode: nextEntry.clipMode,
    watchNote: cleanNote,
    noteUpdatedAt: new Date(nowMs).toISOString(),
    noteExpiresAt: new Date(noteExpiresAt).toISOString(),
    fileCached: Boolean(nextEntry.filePath && Number(nextEntry.fileExpiresAt) > nowMs && fs.existsSync(nextEntry.filePath)),
    ...(nextEntry.fileExpiresAt > nowMs ? { fileExpiresAt: new Date(Number(nextEntry.fileExpiresAt)).toISOString() } : {}),
  };
}

/**
 * 本地视频全功能管线（与 B 站视频能力完全一致）：
 * - 群友 10 分钟内完整直看 / 超长自动拼接头尾各 5 分钟；
 * - 主人 30 分钟内完整直看 / 超长自动拼接头尾各 15 分钟（支持从群友头尾版自动升级）；
 * - 完整模式原片 ≤14MB 零转码直存，>14MB 保留完整时长平滑压制至 ≤14MB；
 * - 1 天本地视频文件缓存 + 3 天看片笔记与去重记录缓存（按内容哈希跨消息去重）。
 */
export async function prepareLocalVideoWithCache({
  buffer,
  sourceFilePath = '',
  stateDir,
  cacheDir = '',
  sessionKey = '',
  messageId = '',
  isOwner = false,
  forceRewatch = false,
  durationSec: explicitDurationSec = 0,
  ffmpegPath = '',
  nowMs = Date.now(),
  noteTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.watchNoteTtlMs,
  fileTtlMs = LOCAL_VIDEO_POLICY_DEFAULTS.videoFileTtlMs,
  groupFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.groupFullMaxSec,
  ownerFullMaxSec = LOCAL_VIDEO_POLICY_DEFAULTS.ownerFullMaxSec,
  groupHeadTailSec = LOCAL_VIDEO_POLICY_DEFAULTS.groupHeadTailSec,
  ownerHeadTailSec = LOCAL_VIDEO_POLICY_DEFAULTS.ownerHeadTailSec,
  targetMaxBytes = LOCAL_VIDEO_POLICY_DEFAULTS.targetMaxBytes,
  signal = null,
  deadlineMs = 0,
  minTranscodeBudgetMs = 15_000,
} = {}) {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: '客户端连接已断开，已中止视频处理' };
  }
  const cleanSourcePath = typeof sourceFilePath === 'string' && sourceFilePath.trim()
    ? path.resolve(sourceFilePath.trim())
    : '';
  let videoBuf = Buffer.isBuffer(buffer) && buffer.length > 0 ? buffer : null;
  if (!videoBuf && cleanSourcePath) {
    try {
      videoBuf = await fs.promises.readFile(cleanSourcePath);
    } catch (err) {
      return { ok: false, error: `读取视频源文件失败：${err?.message ?? err}` };
    }
    if (signal?.aborted) {
      return { ok: false, aborted: true, error: '客户端连接已断开，已中止视频处理' };
    }
  }
  if (!Buffer.isBuffer(videoBuf) || videoBuf.length === 0) {
    return { ok: false, error: '视频内容为空' };
  }
  const detectedExt = detectVideoFormat(videoBuf);
  if (!detectedExt) {
    return { ok: false, error: '不支持的视频容器格式（未命中 MP4/MOV/WebM/AVI 魔数）' };
  }
  const resolvedStateDir = stateDir || (cacheDir ? path.dirname(cacheDir) : '');
  const resolvedCacheDir = cacheDir || (resolvedStateDir ? path.join(resolvedStateDir, 'media-cache') : '');
  if (!resolvedStateDir || !resolvedCacheDir) {
    return { ok: false, error: '未指定受控缓存目录 stateDir / cacheDir' };
  }

  fs.mkdirSync(resolvedCacheDir, { recursive: true });
  const cacheObj = loadAndPruneLocalVideoCache({ stateDir: resolvedStateDir, noteTtlMs, fileTtlMs, nowMs });
  const contentHash = createHash('sha1').update(videoBuf).digest('hex').slice(0, 16);
  const refKey = buildMessageRefKey(sessionKey, messageId);
  const existing = cacheObj.entries[contentHash] || null;

  const linkMessageRefOn = (targetCache) => {
    if (!refKey || !targetCache) return;
    const prevRefs = Array.isArray(targetCache.messageIndex[refKey]) ? targetCache.messageIndex[refKey] : [];
    if (!prevRefs.includes(contentHash)) {
      targetCache.messageIndex[refKey] = [...prevRefs, contentHash];
    }
    const entry = targetCache.entries[contentHash];
    if (entry) {
      entry.messageRefs = [...new Set([...(Array.isArray(entry.messageRefs) ? entry.messageRefs : []), refKey])].slice(-20);
    }
  };

  // 先检查内容哈希缓存（跨消息/跨群转发同一个视频也能秒命中 3 天笔记去重或 1 天重看复用）
  if (existing) {
    const hit = evaluateCachedEntryHit({
      entry: existing,
      videoKey: contentHash,
      isOwner,
      forceRewatch,
      sessionKey,
      messageId,
      groupFullMaxSec,
      ownerFullMaxSec,
      targetMaxBytes,
      noteTtlMs,
      nowMs,
      cacheObj: null,
      stateDir: '',
    });
    if (hit) {
      if (refKey || hit.rewatching) {
        mergeAndSaveLocalVideoCache(resolvedStateDir, { noteTtlMs, fileTtlMs, nowMs }, (fresh) => {
          const cur = fresh.entries[contentHash];
          if (cur && hit.rewatching) {
            const nextNoteExp = nowMs + noteTtlMs;
            cur.watchCount = Math.max(Number(cur.watchCount) || 1, Number(hit.watchCount) || 1);
            cur.lastWatchedAt = nowMs;
            cur.noteExpiresAt = nextNoteExp;
            cur.expiresAt = nextNoteExp;
            if (sessionKey) {
              cur.watchedBySessions = { ...(cur.watchedBySessions || {}), [String(sessionKey)]: nowMs };
            }
          }
          linkMessageRefOn(fresh);
        });
      }
      return hit;
    }
  }

  const remainingBudgetMs = () => (deadlineMs > 0 ? deadlineMs - Date.now() : Infinity);
  const effectiveMinTranscodeMs = Math.max(2_000, Number(minTranscodeBudgetMs) || 15_000);
  const ff = ffmpegPath || resolveFfmpeg();
  let durationSec = Number(explicitDurationSec) > 0 ? Math.round(Number(explicitDurationSec)) : (Number(existing?.durationSec) || 0);
  let tmpDir = '';
  let tmpInFile = '';
  const canReuseSourceInput = Boolean(cleanSourcePath && fs.existsSync(cleanSourcePath));

  const ensureTmpDir = () => {
    if (!tmpDir) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-lvid-'));
    }
    return tmpDir;
  };

  const ensureTmpInput = () => {
    if (canReuseSourceInput) return cleanSourcePath;
    const dir = ensureTmpDir();
    if (!tmpInFile) {
      tmpInFile = path.join(dir, `in${detectedExt}`);
      fs.writeFileSync(tmpInFile, videoBuf);
    }
    return tmpInFile;
  };

  try {
    const isZeroTranscodeCandidate = (detectedExt === '.mp4' || detectedExt === '.webm' || detectedExt === '.mov')
      && videoBuf.length <= targetMaxBytes;
    if (!durationSec && ff) {
      if (signal?.aborted) return { ok: false, aborted: true, error: '客户端连接已断开，已中止视频处理' };
      if (!isZeroTranscodeCandidate && remainingBudgetMs() < effectiveMinTranscodeMs) {
        return {
          ok: false,
          budgetExhausted: true,
          error: '剩余响应时间预算不足以完成完整视频压制，已提前切换九宫格快览',
        };
      }
      const probeTimeout = Number.isFinite(remainingBudgetMs())
        ? Math.max(1500, Math.min(15_000, remainingBudgetMs() - 2000))
        : 15_000;
      durationSec = await probeVideoDurationSec(ensureTmpInput(), { ffmpegPath: ff, timeoutMs: probeTimeout, signal });
      if (signal?.aborted) return { ok: false, aborted: true, error: '客户端连接已断开，已中止视频处理' };
    }
    const fullLimitSec = isOwner ? ownerFullMaxSec : groupFullMaxSec;
    const needHeadTail = durationSec > fullLimitSec;
    const clipMode = needHeadTail ? (isOwner ? 'head-tail-15m' : 'head-tail-5m') : 'full';
    const segSec = Math.max(
      1,
      Number(isOwner ? ownerHeadTailSec : groupHeadTailSec)
        || (isOwner ? LOCAL_VIDEO_POLICY_DEFAULTS.ownerHeadTailSec : LOCAL_VIDEO_POLICY_DEFAULTS.groupHeadTailSec),
    );
    const tailStartSec = needHeadTail ? Math.max(segSec, Math.floor(durationSec - segSec)) : 0;

    let finalBuf = null;
    let finalExt = '.mp4';
    let finalMime = 'video/mp4';
    let transcoded = false;

    if (needHeadTail) {
      if (!ff) {
        return {
          ok: false,
          clipMode,
          durationSec,
          error: `视频时长 ${formatDurationText(durationSec)} 超过${isOwner ? '主人 30 分钟' : '群友 10 分钟'}完整点播上限，需 FFmpeg 截取头尾各 ${isOwner ? '15' : '5'} 分钟，但未检测到 ffmpeg`,
        };
      }
      if (signal?.aborted) return { ok: false, aborted: true, clipMode, durationSec, error: '客户端连接已断开，已中止视频压制' };
      if (remainingBudgetMs() < effectiveMinTranscodeMs) {
        return {
          ok: false,
          budgetExhausted: true,
          clipMode,
          durationSec,
          error: '剩余响应时间预算不足以完成超长视频头尾压制，已提前切换九宫格快览',
        };
      }
      const inPath = ensureTmpInput();
      const outPath = path.join(ensureTmpDir(), 'head_tail.mp4');
      const ht = await encodeHeadTailVideoClip({
        ffmpegPath: ff,
        inputPath: inPath,
        tailStartSec,
        segmentSec: segSec,
        outPath,
        maxBytes: targetMaxBytes,
        signal,
        deadlineMs,
      });
      if (!ht.ok || !ht.buffer) {
        return {
          ok: false,
          clipMode,
          durationSec,
          ...(ht.aborted ? { aborted: true } : {}),
          ...(ht.budgetExhausted ? { budgetExhausted: true } : {}),
          error: ht.aborted
            ? '客户端连接已断开，已中止视频压制'
            : (ht.budgetExhausted
              ? '剩余响应时间预算不足，已提前切换九宫格快览'
              : `超长视频头尾各 ${isOwner ? '15' : '5'} 分钟拼接失败`),
        };
      }
      finalBuf = ht.buffer;
      finalExt = '.mp4';
      finalMime = 'video/mp4';
      transcoded = true;
    } else if (isZeroTranscodeCandidate) {
      // 完整点播模式下体积 <=14MB 且容器原生受支持：零转码直存（与 B 站一致）
      finalBuf = videoBuf;
      finalExt = detectedExt;
      finalMime = detectedExt === '.webm' ? 'video/webm' : (detectedExt === '.mov' ? 'video/quicktime' : 'video/mp4');
      transcoded = false;
    } else {
      // 完整点播模式下原片 >14MB 或非原生容器（如 AVI）：保留完整时长平滑压制到 <=14MB
      if (!ff) {
        return {
          ok: false,
          clipMode,
          durationSec,
          error: `视频体积 (${Math.round(videoBuf.length / 1024 / 1024)}MB) 超过原生直看上限 (${Math.round(targetMaxBytes / 1024 / 1024)}MB) 且未检测到 ffmpeg 压缩`,
        };
      }
      if (signal?.aborted) return { ok: false, aborted: true, clipMode, durationSec, error: '客户端连接已断开，已中止视频压制' };
      if (remainingBudgetMs() < effectiveMinTranscodeMs) {
        return {
          ok: false,
          budgetExhausted: true,
          clipMode,
          durationSec,
          error: '剩余响应时间预算不足以完成完整视频压制，已提前切换九宫格快览',
        };
      }
      const inPath = ensureTmpInput();
      const outPath = path.join(ensureTmpDir(), 'out.mp4');
      const baseCap = durationSec > 0
        ? computeDynamicVideoRateCap({ targetMaxBytes, durationSec, audioKbps: 40 })
        : null;
      const useCompactPasses = durationSec > 900 || (baseCap && baseCap.totalTargetKbps < 140);
      const passes = useCompactPasses
        ? [
            { height: 360, fps: 6, crf: 32, audioBr: '40k' },
            { height: 360, fps: 4, crf: 35, audioBr: '32k' },
            { height: 270, fps: 3, crf: 37, audioBr: '24k' },
          ]
        : [
            { height: 480, fps: 8, crf: 30, audioBr: '48k' },
            { height: 360, fps: 6, crf: 34, audioBr: '40k' },
            { height: 270, fps: 4, crf: 37, audioBr: '24k' },
          ];
      let budgetShort = false;
      for (const p of passes) {
        if (signal?.aborted) return { ok: false, aborted: true, clipMode, durationSec, error: '客户端连接已断开，已中止视频压制' };
        const remPassMs = remainingBudgetMs();
        if (remPassMs < Math.min(8_000, effectiveMinTranscodeMs)) {
          budgetShort = true;
          break;
        }
        const passRateCap = durationSec > 0
          ? computeDynamicVideoRateCap({
              targetMaxBytes,
              durationSec,
              audioKbps: parseInt(p.audioBr, 10) || 40,
            })
          : null;
        const passTimeoutMs = Number.isFinite(remPassMs)
          ? Math.max(2000, Math.min(120_000, remPassMs - 2500))
          : 120_000;
        const res = await runFfmpegAsync(
          ff,
          [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-i', inPath,
            '-vf', `scale=-2:'min(${p.height},ih)',fps=${p.fps}`,
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', String(p.crf),
            ...(passRateCap?.videoMaxKbps > 0
              ? ['-maxrate', `${passRateCap.videoMaxKbps}k`, '-bufsize', `${passRateCap.bufsizeKbps}k`]
              : []),
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac',
            '-ac', '1',
            '-b:a', p.audioBr,
            '-movflags', '+faststart',
            outPath,
          ],
          passTimeoutMs,
          { signal },
        );
        if (res.aborted) return { ok: false, aborted: true, clipMode, durationSec, error: '客户端连接已断开，已中止视频压制' };
        if (res.status === 0 && fs.existsSync(outPath)) {
          const cmpBuf = fs.readFileSync(outPath);
          if (detectVideoFormat(cmpBuf) === '.mp4' && cmpBuf.length > 0 && cmpBuf.length <= targetMaxBytes) {
            finalBuf = cmpBuf;
            finalExt = '.mp4';
            finalMime = 'video/mp4';
            transcoded = true;
            break;
          }
        }
      }
      if (!finalBuf) {
        return {
          ok: false,
          clipMode,
          durationSec,
          ...(budgetShort ? { budgetExhausted: true } : {}),
          error: budgetShort
            ? '剩余响应时间预算不足以继续多遍视频压制，已提前切换九宫格快览'
            : `视频压缩后仍超出 ${Math.round(targetMaxBytes / 1024 / 1024)}MB 体积上限，可降级为九宫格模式`,
        };
      }
    }

    const filePath = path.resolve(resolvedCacheDir, buildLocalVideoCacheFileName(contentHash, clipMode, finalExt));
    atomicWriteBuffer(filePath, finalBuf);

    const noteExpiresAt = nowMs + noteTtlMs;
    const fileExpiresAt = nowMs + fileTtlMs;
    let committedWatchNote = String(existing?.watchNote || '');
    let isFreshWatched = false;

    mergeAndSaveLocalVideoCache(resolvedStateDir, { noteTtlMs, fileTtlMs, nowMs }, (freshCache) => {
      const latestPrev = freshCache.entries[contentHash] || existing || null;
      const prevFilePath = latestPrev?.filePath && latestPrev.filePath !== filePath ? latestPrev.filePath : '';
      if (prevFilePath && LOCAL_VIDEO_FILE_RE.test(path.basename(prevFilePath))) {
        try { if (fs.existsSync(prevFilePath)) fs.unlinkSync(prevFilePath); } catch {}
      }
      const nextWatchCount = (Number(latestPrev?.watchCount) || 0) + 1;
      isFreshWatched = Boolean(
        latestPrev
        && Number(latestPrev.noteExpiresAt || latestPrev.expiresAt) > nowMs
        && Number(latestPrev.watchCount || 0) >= 1,
      );
      committedWatchNote = String(latestPrev?.watchNote || existing?.watchNote || '');
      freshCache.entries[contentHash] = {
        key: contentHash,
        contentHash,
        clipMode,
        durationSec,
        filePath,
        mimeType: finalMime,
        bytes: finalBuf.length,
        transcoded,
        createdAt: Number(latestPrev?.createdAt || existing?.createdAt) || nowMs,
        fileCreatedAt: nowMs,
        fileExpiresAt,
        lastWatchedAt: nowMs,
        noteExpiresAt,
        expiresAt: noteExpiresAt,
        watchCount: nextWatchCount,
        watchNote: committedWatchNote,
        noteUpdatedAt: Number(latestPrev?.noteUpdatedAt || existing?.noteUpdatedAt) || 0,
        watchedBySessions: {
          ...(existing?.watchedBySessions || {}),
          ...(latestPrev?.watchedBySessions || {}),
          ...(sessionKey ? { [String(sessionKey)]: nowMs } : {}),
        },
        messageRefs: [...new Set([
          ...(Array.isArray(existing?.messageRefs) ? existing.messageRefs : []),
          ...(Array.isArray(latestPrev?.messageRefs) ? latestPrev.messageRefs : []),
          ...(refKey ? [refKey] : []),
        ])].slice(-20),
      };
      linkMessageRefOn(freshCache);
    });

    const isHeadTail = clipMode === 'head-tail-5m' || clipMode === 'head-tail-15m';
    const segMinLabel = clipMode === 'head-tail-15m' ? '15' : '5';
    const durLabel = durationSec > 0 ? formatDurationText(durationSec) : '未知时长';
    const clipDesc = isHeadTail
      ? `原片 ${durLabel} 超出${isOwner ? '主人 30 分钟' : '群友 10 分钟'}完整点播上限，已自动拼接头 ${segMinLabel} 分钟（00:00–${formatDurationText(segSec)}）与尾 ${segMinLabel} 分钟（${formatDurationText(tailStartSec)}–${durLabel}）`
      : `完整视频${durationSec > 0 ? ` ${durLabel}` : ''}（未裁切）`;

    return {
      ok: true,
      mode: 'native',
      videoKey: contentHash,
      clipMode,
      durationSec,
      fullLimitSec,
      ...(isHeadTail
        ? {
            headSec: segSec,
            tailStartSec,
            tailSec: Math.min(segSec, Math.max(0, durationSec - tailStartSec)),
          }
        : {}),
      filePath,
      mimeType: finalMime,
      bytes: finalBuf.length,
      cached: false,
      fromCache: false,
      fileCached: true,
      alreadyWatched: isFreshWatched,
      ...(isFreshWatched && forceRewatch ? { rewatching: true } : {}),
      transcoded,
      watchNote: committedWatchNote,
      fileExpiresAt: new Date(fileExpiresAt).toISOString(),
      noteExpiresAt: new Date(noteExpiresAt).toISOString(),
      expiresAt: new Date(noteExpiresAt).toISOString(),
      note: `${clipDesc}已落盘（视频缓存1天），请调用 read_file 原生观看画面与声音，并在看完后保存3天看片笔记以免重复观看`,
    };
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * 准备可直接供 Antigravity `read_file` 原生观看的视频文件。
 */
export async function prepareNativeVideoFile({
  buffer,
  cacheDir,
  maxSeconds = NATIVE_VIDEO_DEFAULTS.maxSeconds,
  maxBytes = NATIVE_VIDEO_DEFAULTS.maxBytes,
  maxHeight = NATIVE_VIDEO_DEFAULTS.maxHeight,
  fps = NATIVE_VIDEO_DEFAULTS.fps,
  ffmpegPath = '',
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, error: '视频内容为空' };
  }
  const detectedExt = detectVideoFormat(buffer);
  if (!detectedExt) {
    return { ok: false, error: '不支持的视频容器格式（未命中 MP4/MOV/WebM/AVI 魔数）' };
  }
  if (!cacheDir) return { ok: false, error: '未指定受控缓存目录 cacheDir' };

  fs.mkdirSync(cacheDir, { recursive: true });
  pruneMediaCache(cacheDir);

  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  const directCacheExt = detectedExt === '.webm' || detectedExt === '.mov' ? detectedExt : '.mp4';
  const cachedMp4 = path.resolve(cacheDir, `vid_${hash}.mp4`);
  const cachedDirect = path.resolve(cacheDir, `vid_${hash}${directCacheExt}`);

  if (fs.existsSync(cachedMp4)) {
    const st = fs.statSync(cachedMp4);
    if (st.size > 0 && st.size <= maxBytes) {
      return { ok: true, filePath: cachedMp4, mimeType: 'video/mp4', bytes: st.size, fromCache: true, transcoded: true };
    }
  }
  if (fs.existsSync(cachedDirect)) {
    const st = fs.statSync(cachedDirect);
    if (st.size > 0 && st.size <= maxBytes) {
      const cachedMime = detectedExt === '.webm' ? 'video/webm' : (detectedExt === '.mov' ? 'video/quicktime' : 'video/mp4');
      return { ok: true, filePath: cachedDirect, mimeType: cachedMime, bytes: st.size, fromCache: true, transcoded: false };
    }
  }

  const ff = ffmpegPath || resolveFfmpeg();
  if (ff) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-nvid-'));
    const inFile = path.join(tmpDir, `in${detectedExt}`);
    const outFile = path.join(tmpDir, 'out.mp4');
    try {
      fs.writeFileSync(inFile, buffer);
      const runPass = (h, targetFps, crf) => runFfmpegAsync(
        ff,
        [
          '-y', '-v', 'error',
          '-t', String(maxSeconds),
          '-i', inFile,
          '-vf', `scale=-2:'min(${h},ih)',fps=${targetFps}`,
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', String(crf),
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-ac', '1',
          '-b:a', '48k',
          '-movflags', '+faststart',
          outFile,
        ],
        NATIVE_VIDEO_DEFAULTS.timeoutMs,
      );

      let res = await runPass(maxHeight, fps, 30);
      if (res.status === 0 && fs.existsSync(outFile)) {
        let outStat = fs.statSync(outFile);
        if (outStat.size > maxBytes) {
          res = await runPass(360, 4, 34);
          if (res.status === 0 && fs.existsSync(outFile)) {
            outStat = fs.statSync(outFile);
          }
        }
        if (outStat.size > 0 && outStat.size <= maxBytes) {
          atomicWriteBuffer(cachedMp4, fs.readFileSync(outFile));
          return {
            ok: true,
            filePath: cachedMp4,
            mimeType: 'video/mp4',
            bytes: outStat.size,
            fromCache: false,
            transcoded: true,
            maxSecondsApplied: maxSeconds,
          };
        }
      }
    } catch {}
    finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  // 无 ffmpeg 或转码未能缩到更小时：若原视频是浏览器原生支持的 mp4/webm/mov 且体积达标，直接落盘复用
  if ((detectedExt === '.mp4' || detectedExt === '.webm' || detectedExt === '.mov') && buffer.length <= maxBytes) {
    atomicWriteBuffer(cachedDirect, buffer);
    return {
      ok: true,
      filePath: cachedDirect,
      mimeType: detectedExt === '.webm' ? 'video/webm' : (detectedExt === '.mov' ? 'video/quicktime' : 'video/mp4'),
      bytes: buffer.length,
      fromCache: false,
      transcoded: false,
    };
  }

  return {
    ok: false,
    error: `视频体积 (${Math.round(buffer.length / 1024)}KB) 超过原生上限 (${Math.round(maxBytes / 1024)}KB) 且未能压缩成功，可尝试 mode="grid" 抽取九宫格画面`,
  };
}

/**
 * 兜底/九宫格模式：从视频抽取 9 帧拼成 3×3 JPEG 雪碧图。
 */
export async function extractVideoStoryboardGrid({
  buffer,
  ffmpegPath = '',
  tileWidth = 320,
  signal = null,
  deadlineMs = 0,
} = {}) {
  if (signal?.aborted) return { ok: false, aborted: true, error: '客户端连接已断开，已中止九宫格抽帧' };
  const ff = ffmpegPath || resolveFfmpeg();
  if (!ff) return { ok: false, error: '未检测到 ffmpeg，无法抽取视频九宫格画面' };
  const remMs = deadlineMs > 0 ? deadlineMs - Date.now() : Infinity;
  if (remMs < 1200) return { ok: false, budgetExhausted: true, error: '剩余响应时间预算不足，已跳过九宫格抽帧' };
  const gridTimeoutMs = Number.isFinite(remMs)
    ? Math.max(1500, Math.min(NATIVE_VIDEO_DEFAULTS.timeoutMs, remMs - 300))
    : NATIVE_VIDEO_DEFAULTS.timeoutMs;
  const ext = detectVideoFormat(buffer) || '.mp4';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-grid-'));
  const inFile = path.join(tmpDir, `in${ext}`);
  const outFile = path.join(tmpDir, 'grid.jpg');
  try {
    fs.writeFileSync(inFile, buffer);
    const res = await runFfmpegAsync(
      ff,
      [
        '-y', '-v', 'error',
        '-i', inFile,
        '-frames:v', '1',
        '-vf', `fps=1/3,scale=${tileWidth}:-1,tile=3x3:padding=2:color=black`,
        '-q:v', '4',
        outFile,
      ],
      gridTimeoutMs,
      { signal },
    );
    if (res.aborted) return { ok: false, aborted: true, error: '客户端连接已断开，已中止九宫格抽帧' };
    if (res.status === 0 && fs.existsSync(outFile)) {
      const outBuf = fs.readFileSync(outFile);
      if (outBuf.length > 0) {
        return { ok: true, mimeType: 'image/jpeg', data: outBuf.toString('base64'), bytes: outBuf.length };
      }
    }
    return { ok: false, error: 'ffmpeg 抽帧九宫格失败' };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 准备可直接供 Antigravity `read_file` 原生收听的音频文件。
 */
export async function prepareNativeAudioFile({
  buffer,
  cacheDir,
  startSec = 0,
  maxSeconds = NATIVE_AUDIO_DEFAULTS.maxSeconds,
  maxBytes = NATIVE_AUDIO_DEFAULTS.maxBytes,
  ffmpegPath = '',
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, error: '音频内容为空' };
  }
  const detectedExt = detectAudioFormat(buffer);
  if (!detectedExt) {
    return { ok: false, error: '不支持的音频容器格式（未命中 MP3/WAV/OGG/FLAC/M4A/AMR/SILK 魔数）' };
  }
  if (!cacheDir) return { ok: false, error: '未指定受控缓存目录 cacheDir' };

  fs.mkdirSync(cacheDir, { recursive: true });
  pruneMediaCache(cacheDir);

  const cleanStartSec = Number.isFinite(Number(startSec)) && Number(startSec) > 0
    ? Math.min(3600, Math.round(Number(startSec) * 10) / 10)
    : 0;
  const parsedMaxSec = Number(maxSeconds);
  const isUnlimitedDuration = !Number.isFinite(parsedMaxSec) || parsedMaxSec <= 0;
  const effectiveMaxSec = isUnlimitedDuration ? 0 : Math.round(parsedMaxSec);
  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  const clipSuffix = (cleanStartSec > 0 || effectiveMaxSec !== NATIVE_AUDIO_DEFAULTS.maxSeconds)
    ? `_s${Math.round(cleanStartSec)}_t${effectiveMaxSec}`
    : '';
  const cachedMp3 = path.resolve(cacheDir, `aud_${hash}${clipSuffix}.mp3`);
  const directExt = ['.mp3', '.wav', '.ogg', '.m4a', '.aac'].includes(detectedExt) ? detectedExt : '';
  const cachedDirect = (directExt && cleanStartSec === 0 && (isUnlimitedDuration || effectiveMaxSec === NATIVE_AUDIO_DEFAULTS.maxSeconds))
    ? path.resolve(cacheDir, `aud_${hash}${directExt}`)
    : '';

  if (fs.existsSync(cachedMp3)) {
    const st = fs.statSync(cachedMp3);
    if (st.size > 0 && st.size <= maxBytes) {
      return {
        ok: true,
        filePath: cachedMp3,
        mimeType: 'audio/mpeg',
        bytes: st.size,
        fromCache: true,
        transcoded: true,
        startSecApplied: cleanStartSec,
        maxSecondsApplied: effectiveMaxSec,
      };
    }
  }
  if (cachedDirect && fs.existsSync(cachedDirect)) {
    const st = fs.statSync(cachedDirect);
    if (st.size > 0 && st.size <= maxBytes) {
      return { ok: true, filePath: cachedDirect, mimeType: `audio/${directExt.slice(1)}`, bytes: st.size, fromCache: true, transcoded: false };
    }
  }

  const ff = ffmpegPath || resolveFfmpeg();
  if (ff && detectedExt !== '.silk') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-naud-'));
    const inFile = path.join(tmpDir, `in${detectedExt}`);
    const outFile = path.join(tmpDir, 'out.mp3');
    try {
      fs.writeFileSync(inFile, buffer);
      let appliedStart = cleanStartSec;
      const buildFfmpegArgs = (seekSec) => [
        '-y', '-v', 'error',
        ...(seekSec > 0 ? ['-ss', String(seekSec)] : []),
        ...(effectiveMaxSec > 0 ? ['-t', String(effectiveMaxSec)] : []),
        '-i', inFile,
        '-vn',
        '-ac', '1',
        '-ar', '22050',
        '-b:a', '64k',
        outFile,
      ];
      let res = await runFfmpegAsync(ff, buildFfmpegArgs(appliedStart), NATIVE_AUDIO_DEFAULTS.timeoutMs);
      let validOut = res.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size >= 1024;
      // 若音源是 30 秒试听片段而 startSec 超出总长，自动回退到从 0 秒截取
      if (!validOut && appliedStart > 0) {
        try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch {}
        appliedStart = 0;
        res = await runFfmpegAsync(ff, buildFfmpegArgs(0), NATIVE_AUDIO_DEFAULTS.timeoutMs);
        validOut = res.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0;
      }
      if (res.status === 0 && fs.existsSync(outFile)) {
        const outStat = fs.statSync(outFile);
        if (outStat.size > 0 && outStat.size <= maxBytes) {
          atomicWriteBuffer(cachedMp3, fs.readFileSync(outFile));
          return {
            ok: true,
            filePath: cachedMp3,
            mimeType: 'audio/mpeg',
            bytes: outStat.size,
            fromCache: false,
            transcoded: true,
            startSecApplied: appliedStart,
            maxSecondsApplied: effectiveMaxSec,
          };
        }
      }
    } catch {}
    finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (cachedDirect && buffer.length <= maxBytes) {
    atomicWriteBuffer(cachedDirect, buffer);
    const mimeMap = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
    };
    return {
      ok: true,
      filePath: cachedDirect,
      mimeType: mimeMap[directExt] || 'audio/mpeg',
      bytes: buffer.length,
      fromCache: false,
      transcoded: false,
    };
  }

  return {
    ok: false,
    error: detectedExt === '.silk'
      ? 'QQ 返回了未解码 SILK 语音流，请在 OneBot 网关（NapCat/OpenQQ）开启 mp3 转码返回，或参考上方转写文本'
      : `音频体积 (${Math.round(buffer.length / 1024)}KB) 超过原生上限 (${Math.round(maxBytes / 1024)}KB) 且未能转码为 MP3`,
  };
}
