#!/usr/bin/env node
/**
 * 多核并发测试池调度器 (scripts/run-tests.mjs)
 * - 支持 CLI 显式传入测试文件列表（`node scripts/run-tests.mjs a.mjs b.mjs ...`）或自动解析 `package.json` `scripts.test`
 * - 采用 LPT（按脚本字节体积降序优先派发）调度策略，让万行巨型套件（如 test-second-batch.mjs）在 t=0 立即上核，消除长尾等待
 * - 任一子进程退出码非 0 时原样输出其完整 stdout/stderr 并以非 0 状态码退出，兼容 Linux/macOS/Windows CI
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

export function resolveDefaultTestConcurrency(cpuCount = (os.cpus()?.length || 4)) {
  const envVal = Number(process.env.HAKIMI_TEST_CONCURRENCY || 0);
  if (Number.isInteger(envVal) && envVal >= 1) return Math.min(16, envVal);
  return Math.min(6, Math.max(2, cpuCount - 1));
}

export function parseTestSuiteList(rawInput) {
  const out = [];
  const seen = new Set();
  const pushFile = (tok) => {
    const clean = String(tok || '').trim().replace(/^['"]|['"]$/g, '');
    if (!clean || clean === 'node' || clean.startsWith('-')) return;
    if (!clean.endsWith('.mjs') && !clean.endsWith('.js')) return;
    if (clean === 'scripts/run-tests.mjs' || clean.endsWith('/run-tests.mjs')) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  if (Array.isArray(rawInput)) {
    for (const item of rawInput) pushFile(item);
    return out;
  }

  const str = String(rawInput || '').trim();
  if (!str) return out;
  for (const segment of str.split('&&')) {
    for (const part of segment.trim().split(/\s+/)) {
      pushFile(part);
    }
  }
  return out;
}

export function orderSuitesLongestFirst(files, rootDir = DEFAULT_ROOT) {
  return [...files]
    .map((rel, idx) => {
      let size = 0;
      try {
        size = fs.statSync(path.join(rootDir, rel)).size;
      } catch {}
      return { rel, idx, size };
    })
    .sort((a, b) => (b.size - a.size) || (a.idx - b.idx))
    .map((x) => x.rel);
}

function runSingleNodeTestAsync(relFile, rootDir) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [relFile], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      resolve({
        code: 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: `${Buffer.concat(errChunks).toString('utf8')}\n${err?.message ?? err}`,
        elapsedMs: Math.round(performance.now() - t0),
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        elapsedMs: Math.round(performance.now() - t0),
      });
    });
  });
}

export async function runTestSuitePool(files, {
  rootDir = DEFAULT_ROOT,
  concurrency = resolveDefaultTestConcurrency(),
  serial = false,
  logPrefix = '[run-tests]',
} = {}) {
  const uniqueFiles = parseTestSuiteList(files);
  if (uniqueFiles.length === 0) {
    return { ok: true, total: 0, elapsedMs: 0, failedFiles: [] };
  }

  const t0 = performance.now();
  if (serial || concurrency <= 1) {
    const failedFiles = [];
    for (const rel of uniqueFiles) {
      const r = spawnSync(process.execPath, [rel], { cwd: rootDir, stdio: 'inherit', windowsHide: true });
      if (r.status !== 0) {
        failedFiles.push(rel);
        return {
          ok: false,
          total: uniqueFiles.length,
          elapsedMs: Math.round(performance.now() - t0),
          failedFiles,
        };
      }
    }
    return {
      ok: true,
      total: uniqueFiles.length,
      elapsedMs: Math.round(performance.now() - t0),
      failedFiles: [],
    };
  }

  const ordered = orderSuitesLongestFirst(uniqueFiles, rootDir);
  const effConcurrency = Math.min(ordered.length, Math.max(1, concurrency));
  let cursor = 0;
  let doneCount = 0;
  const failedFiles = [];

  const workers = Array.from({ length: effConcurrency }, async () => {
    while (cursor < ordered.length) {
      const i = cursor;
      cursor += 1;
      const rel = ordered[i];
      const r = await runSingleNodeTestAsync(rel, rootDir);
      doneCount += 1;
      if (r.code !== 0) {
        failedFiles.push(rel);
        console.error(`\n${logPrefix} ❌ 测试失败 [${doneCount}/${ordered.length}] ${rel} (${r.elapsedMs}ms):`);
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
      } else {
        console.log(`${logPrefix}    ✔ [${doneCount}/${ordered.length}] ${rel} (${r.elapsedMs}ms)`);
      }
    }
  });
  await Promise.all(workers);

  const elapsedMs = Math.round(performance.now() - t0);
  return {
    ok: failedFiles.length === 0,
    total: ordered.length,
    elapsedMs,
    failedFiles,
  };
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  const argv = process.argv.slice(2);
  let serial = false;
  let concurrency = resolveDefaultTestConcurrency();
  const explicitFiles = [];
  for (const arg of argv) {
    if (arg === '--serial') {
      serial = true;
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.split('=')[1]);
      if (Number.isInteger(n) && n >= 1) concurrency = n;
    } else {
      explicitFiles.push(arg);
    }
  }
  let targetFiles = parseTestSuiteList(explicitFiles);
  if (targetFiles.length === 0) {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'package.json'), 'utf8'));
    targetFiles = parseTestSuiteList(pkg?.scripts?.test || '');
  }
  console.log(`[run-tests] 启动测试池（套件数=${targetFiles.length}, 并发=${serial ? 1 : concurrency}）...`);
  const res = await runTestSuitePool(targetFiles, {
    rootDir: DEFAULT_ROOT,
    concurrency,
    serial,
    logPrefix: '[run-tests]',
  });
  if (!res.ok) {
    console.error(`[run-tests] ❌ 共 ${res.failedFiles.length} 组测试失败: ${res.failedFiles.join(', ')}`);
    process.exit(1);
  }
  console.log(`[run-tests] ✅ 全部 ${res.total} 组测试通过（总耗时 ${(res.elapsedMs / 1000).toFixed(1)}s）`);
}
