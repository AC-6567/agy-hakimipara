import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(workerData, { readOnly: true });
db.exec('PRAGMA busy_timeout=5000');

function decodeWorkerVector(row, expectedLen) {
  const blob = row.vector_blob;
  if (blob instanceof Uint8Array && blob.byteLength === expectedLen * 4) {
    return (blob.byteOffset & 3) === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, expectedLen)
      : new Float32Array(blob.slice().buffer, 0, expectedLen);
  }
  if (typeof row.vector_json === 'string' && row.vector_json.length > 0) {
    try {
      const parsed = JSON.parse(row.vector_json);
      if (Array.isArray(parsed) && parsed.length === expectedLen) return parsed;
    } catch {}
  }
  return null;
}

parentPort.on('message', ({ sql, args, vector, deadline, limit }) => {
  const best = [];
  const expectedLen = vector?.length || 0;
  try {
    for (const row of db.prepare(sql).iterate(...args)) {
      if (Date.now() >= deadline) break;
      const v = decodeWorkerVector(row, expectedLen);
      if (!v) continue;
      let dot = 0, norm = 0;
      for (let i = 0; i < expectedLen; i++) {
        const val = v[i];
        dot += val * vector[i];
        norm += val * val;
      }
      const score = dot / Math.sqrt(norm);
      if (!Number.isFinite(score) || score <= .05 || (best.length === limit && score <= best.at(-1).score)) continue;
      best.push({ id: row.id, score, stamp: row.stamp });
      best.sort((a, b) => b.score - a.score);
      if (best.length > limit) best.pop();
    }
    parentPort.postMessage(Date.now() >= deadline ? null : best);
  } catch { parentPort.postMessage(null); }
});
