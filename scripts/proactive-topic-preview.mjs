// Built-in, invented timeline only. No private input, live state or delivery.
import { previewProactiveTopics, UNANSWERED_TOPIC_COOLDOWN_MS } from '../src/proactive-topic-preview.js';

const scope = 'qq:private:owner-fixture';
const at = Date.parse('2026-12-18T12:00:00Z');
const topicId = 'night-photography';
const input = {
  scope,
  gate: { allowWake: true },
  topics: [{ id: topicId, scope }],
  evidence: [
    { id: 'first', scope, topicId, at: at - 86400000, origin: 'user_direct', quoted: false },
    { id: 'second', scope, topicId, at: at - 1000, origin: 'user_direct', quoted: false },
  ],
  feedback: [{ scope, topicId, at, kind: 'unanswered' }],
};
const later = at + UNANSWERED_TOPIC_COOLDOWN_MS;
const report = {
  previewOnly: true,
  timeline: [
    { label: '刚冷场', ...previewProactiveTopics({ ...input, nowMs: at }) },
    { label: '冷却结束', ...previewProactiveTopics({ ...input, nowMs: later }) },
    { label: '明确要求不再提起', ...previewProactiveTopics({ ...input, nowMs: later, boundaries: [{ scope, topicId }] }) },
    { label: '免打扰', ...previewProactiveTopics({ ...input, nowMs: later, gate: { allowWake: false } }) },
  ],
};
console.log(JSON.stringify(report, null, 2));
