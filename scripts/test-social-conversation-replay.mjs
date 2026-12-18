import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { replayBundledConversationFixtures, replaySocialCase } from './social-conversation-replay.mjs';

test('direct @ wins and every in-scope alternative carries a reason', () => {
  const [first] = replayBundledConversationFixtures().cases;
  const [step] = first.steps;
  assert.equal(step.decision, 'start-time');
  assert.deepEqual(step.topics.map(x => x.reason), ['higher_priority', 'selected', 'higher_priority']);
});

test('group preview does not serialize any cross-scope data or claim learned habits', () => {
  const [, second] = replayBundledConversationFixtures().cases;
  assert.doesNotMatch(JSON.stringify(second), /PRIVATE_REPLAY_MARKER|fixture:dm|private-one|private-two/);
  assert.equal(second.steps[0].decision, 'incoming');
  assert.equal(second.steps[0].topics[1].reason, 'no_fixture_evidence');
});

test('cooldown clears; explicit boundary remains and hidden topic draft stays hidden', () => {
  const [, , third] = replayBundledConversationFixtures().cases;
  const [before, after] = third.steps;
  assert.equal(before.decision, null);
  assert.deepEqual(before.topics.map(x => x.reason), ['cooldown', 'explicit_boundary']);
  assert.equal(after.decision, 'joke');
  assert.deepEqual(after.topics.map(x => x.reason), ['selected', 'explicit_boundary']);
  const skipped = replaySocialCase({ id: 'skip', scope: 'a', steps: [{
    at: '2026-12-18T20:00:00Z', boundary: ['bad'],
    topics: [{ id: 'bad', scope: 'a', kind: 'proactive', text: 'blocked' }],
    draft: { forTopicId: 'bad', text: 'DRAFT_MUST_NOT_APPEAR' },
  }] });
  assert.equal(skipped.steps[0].preview, null);
  assert.doesNotMatch(JSON.stringify(skipped), /DRAFT_MUST_NOT_APPEAR/);
});

test('real formatting plan keeps selected quote on first bubble only', () => {
  const preview = replayBundledConversationFixtures().cases[3].steps[0].preview;
  assert.equal(preview.rawDraft, '**今晚八点。** 地图你选。');
  assert.equal(preview.burstOff.length, 1);
  assert.deepEqual(preview.burstOn, [
    { text: '今晚八点。', quoteTarget: 'synthetic-message-2' },
    { text: '地图你选。', quoteTarget: null },
  ]);
  assert.equal(preview.burstOff[0].quoteTarget, 'synthetic-message-2');
});

test('real JSON CLI is deterministic under read-only permissions', () => {
  const cli = fileURLToPath(new URL('./social-conversation-replay.mjs', import.meta.url));
  const checkout = fileURLToPath(new URL('../', import.meta.url));
  const run = () => execFileSync(process.execPath, ['--permission', '--allow-fs-read=' + checkout, cli, '--json'], {
    encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' },
  });
  const first = run();
  assert.equal(first, run());
  assert.deepEqual(JSON.parse(first), replayBundledConversationFixtures());
  assert.equal(JSON.parse(first).mode, 'synthetic_fixture_only');
});
