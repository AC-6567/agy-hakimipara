import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewProactiveTopics, UNANSWERED_TOPIC_COOLDOWN_MS } from '../src/proactive-topic-preview.js';
import { buildOwnerProactiveOrAlarmPromptV2 } from '../src/bridge/wake-scheduler-runtime.js';
import { normalizeOwnerProactiveSchedule, normalizeOwnerProactiveState } from '../src/owner-proactive.js';

test('approved topic stays within an eligible owner memory echo and never changes the wake schedule', t => {
  const now = Date.UTC(2026, 1, 1, 6);
  t.mock.method(Date, 'now', () => now);
  const reads = [];
  function prompt(options = {}, state = {}) {
    const op = { ...normalizeOwnerProactiveState(), ...state };
    return buildOwnerProactiveOrAlarmPromptV2({
      key: 'private:9022', reason: 'proactiveCheck', effBase: '',
      st: { lastIncomingAt: now - 3 * 3600000, recentMessages: [] },
      checkOwnerChat: () => true, getOwnerProactiveSchedule: () => normalizeOwnerProactiveSchedule(),
      ensureOwnerProactiveState: () => op, allowApprovedTopics: true,
      sqliteMemory: { approvedPrivateTopic(key) { reads.push(key); return '夜跑'; } },
      ...options,
    });
  }
  assert.match(prompt(), /本次可选话题「夜跑」/);
  for (const result of [
    prompt({ allowApprovedTopics: false }),
    prompt({ checkOwnerChat: () => false, key: 'group:9022' }),
    prompt({ sqliteMemText: '- 已有线索' }),
    prompt({ st: { lastIncomingAt: now - 60_000 } }),
    prompt({}, { unansweredProactiveCount: 1 }),
    prompt({}, { forceTestWake: true }),
    prompt({}, { activeOutboxId: 'pending' }),
  ]) assert.doesNotMatch(result, /夜跑/);
  assert.deepEqual(reads, ['private:9022']);
});

const at = Date.parse('2026-12-18T12:00:00Z');
const scope = 'qq:private:owner-fixture';
const group = 'qq:group:fixture';
const wechat = 'wechat:private:owner-fixture';
const day = 86_400_000;
function topic(id, extra = {}) { return { id, scope, ...extra }; }
function evidence(id, topicId, time, extra = {}) {
  return { id, topicId, at: time, scope, origin: 'user_direct', quoted: false, ...extra };
}
function preview(overrides = {}) {
  return previewProactiveTopics({ nowMs: at, scope, gate: { allowWake: true }, ...overrides });
}

test('gate stays closed even with an unfinished topic', () => {
  for (const gate of [undefined, { allowWake: false }, {}]) {
    assert.deepEqual(preview({ gate, topics: [topic('night', { unfinished: true })] }),
      { decision: 'quiet', reason: 'gate_blocked', selected: null, candidates: [] });
  }
});

test('temporary silence fades, explicit boundary persists', () => {
  const topics = [topic('joke', { unfinished: true })];
  const feedback = [{ scope, topicId: 'joke', at, kind: 'unanswered' }];
  const later = at + UNANSWERED_TOPIC_COOLDOWN_MS;
  assert.equal(preview({ topics, feedback }).decision, 'defer');
  assert.equal(preview({ topics, feedback, nowMs: later }).selected, 'joke');
  const r = preview({ topics, feedback, nowMs: later, boundaries: [{ scope, topicId: 'joke' }] });
  assert.equal(r.decision, 'quiet');
  assert.equal(r.candidates[0].reason, 'explicit_boundary');
});

test('interests need distinct dated direct evidence in exactly the same conversation', () => {
  const topics = [topic('night'), topic('off-scope', { scope: wechat, unfinished: true })];
  const input = { topics, evidence: [
    evidence('e1', 'night', at - day),
    evidence('e2', 'night', at - day - 1),
    evidence('e3', 'night', at, { scope: group }),
    evidence('e4', 'night', at, { scope: wechat }),
    evidence('e5', 'night', at, { origin: 'assistant' }),
    evidence('e6', 'night', at, { quoted: true }),
    evidence('e1', 'night', at),
    evidence('e7', 'night', at + 1),
  ] };
  const before = JSON.stringify(input);
  assert.deepEqual(preview(input).candidates, [{ id: 'night', reason: 'insufficient_evidence', score: 0, days: 1 }]);
  assert.equal(JSON.stringify(input), before);
  assert.equal(preview({ ...input, evidence: [...input.evidence, evidence('e8', 'night', at)] }).selected, 'night');
});

test('unfinished topic wins and archived topics stay out', () => {
  const topics = [topic('night'), topic('unfinished', { unfinished: true }), topic('archived', { unfinished: true, archived: true })];
  assert.equal(preview({ topics, evidence: [evidence('e1', 'night', at - day), evidence('e2', 'night', at)] }).selected, 'unfinished');
  assert.equal(preview({ topics: [topic('unfinished', { unfinished: true })],
    boundaries: Array.from({ length: 129 }, () => ({ scope, topicId: 'unrelated' })) }).reason, 'too_many_boundaries');
  assert.throws(() => preview({ nowMs: NaN }), /clock/);
});

test('CLI shows the full synthetic timeline without changing app state', () => {
  const { stdout, status } = spawnSync(process.execPath, [fileURLToPath(new URL('./proactive-topic-preview.mjs', import.meta.url))], {
    encoding: 'utf8',
  });
  assert.equal(status, 0);
  const result = JSON.parse(stdout);
  assert.equal(result.previewOnly, true);
  const [before, after, muted] = result.groupReplay.comparisons;
  assert.deepEqual([before.selected, after.selected, muted.selected], ['构图', '夜景', null]);
  assert.equal(after.candidates.find(c => c.id === '旧梗').reason, 'explicit_boundary');
  assert.deepEqual(after.candidates.find(c => c.id === '夜景').sources.map(s => s.id), ['first', 'second']);
  for (const row of [before, after]) {
    assert.equal(row.bubbles.length, 2);
    assert.equal(row.bubbles.join(' '), row.draft);
  }
  assert.deepEqual(muted.bubbles, []);
  assert.equal(preview({ topics: [topic('night', { unfinished: true })],
    feedback: Array(129).fill(null) }).reason, 'too_much_feedback');
  assert.deepEqual(result.timeline.map(x => x.decision), ['defer', 'speak', 'quiet', 'quiet']);
  const html = assembleConsoleTemplate(fileURLToPath(new URL('../public/console.html', import.meta.url)));
  const block = html.match(/<details class="settings-group" id="v2OpSyntheticPreview">([\s\S]*?)<\/details>/)?.[1];
  assert.ok(block);
  assert.deepEqual([...block.matchAll(/data-preview-decision="([^"]+)"/g)].map(m => m[1]), result.timeline.map(x => x.decision));
  for (const step of result.timeline) assert.ok(block.includes(step.label));
  assert.doesNotMatch(block, /<(?:script|button|form|input)\b|\son[a-z]+=|\/api\//i);
});
