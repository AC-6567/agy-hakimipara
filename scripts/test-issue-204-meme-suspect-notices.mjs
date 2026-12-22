import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSuspectedMemeTurnHint,
  detectSuspectedMeme,
} from '../src/meme-suspect.js';

test('Issue #204: system notices (poke/join/tabletop) never trigger meme-suspect, and localAlreadyMatched/hasLocalHit both work', () => {
  // 1) Single & repeated poke with alphanumeric nickname and preceding short chat sentence
  const repeatedPoke = detectSuspectedMeme({
    unreadMessages: [
      { seq: 1, sender: '路人甲', plain: '今晚吃火锅', text: '今晚吃火锅', isSelf: false },
      { seq: 2, sender: 'ksk99', kind: 'poke', plain: '[拍一拍] ksk99 戳了戳 你', text: '[拍一拍] ksk99 戳了戳 你', isSelf: false },
      { seq: 3, sender: 'ksk99', kind: 'poke', plain: '[拍一拍] ksk99 戳了戳 你', text: '[拍一拍] ksk99 戳了戳 你', isSelf: false },
    ],
    wakeReason: 'poke',
    directedWake: true, // even if caller passes directedWake=true, poke wakeReason must suppress short_drop
  });
  assert.equal(repeatedPoke.suspected, false);

  // 2) wakeReason with colon suffix (e.g. poke:123) must also suppress short_drop
  const pokeWithSuffix = detectSuspectedMeme({
    unreadMessages: [
      { seq: 4, sender: '路人甲', plain: '今晚吃火锅', text: '今晚吃火锅', isSelf: false },
    ],
    wakeReason: 'poke:123',
    directedWake: true,
  });
  assert.equal(pokeWithSuffix.suspected, false);

  // 3) System notice prefix present only in text (not plain) must still be skipped
  const textOnlyPrefix = detectSuspectedMeme({
    unreadMessages: [
      { seq: 5, sender: 'Alice', plain: 'Alice 戳了戳 你', text: '[拍一拍] Alice 戳了戳 你', isSelf: false },
    ],
    wakeReason: 'atMention',
    directedWake: true,
  });
  assert.equal(textOnlyPrefix.suspected, false);

  // 4) Group join & tabletop system directives (sender: '系统', no kind field)
  const joinAndTabletop = detectSuspectedMeme({
    unreadMessages: [
      { seq: 10, sender: '系统', plain: '[新人入群] Alice123 (10001) 刚刚加入了群聊', text: '[新人入群] Alice123 (10001) 刚刚加入了群聊', isSelf: false },
      { seq: 11, sender: '系统', plain: '[海龟汤汤主指令] 开局提示测试', text: '[海龟汤汤主指令] 开局提示测试', isSelf: false },
    ],
    wakeReason: 'group_increase',
    directedWake: false,
  });
  assert.equal(joinAndTabletop.suspected, false);

  // 5) Real memes are still detected
  const realMeme = detectSuspectedMeme({
    unreadMessages: [{ seq: 20, sender: '群友', plain: '康神开播了', text: '康神开播了', isSelf: false }],
    wakeReason: 'atMention',
    directedWake: true,
  });
  assert.equal(realMeme.suspected, true);
  assert.equal(realMeme.candidate, '康神开播了');

  const abbrevMeme = detectSuspectedMeme({
    unreadMessages: [{ seq: 21, sender: '群友', plain: 'kskbl', text: 'kskbl', isSelf: false }],
    wakeReason: 'atMention',
    directedWake: true,
  });
  assert.equal(abbrevMeme.suspected, true);

  // 6) buildSuspectedMemeTurnHint accepts both hasLocalHit and localAlreadyMatched
  const hintCanonical = buildSuspectedMemeTurnHint(realMeme, { hasLocalHit: true, hasNativeSearchWeb: true });
  const hintLegacy = buildSuspectedMemeTurnHint(realMeme, { localAlreadyMatched: true, hasNativeSearchWeb: true });
  const hintMiss = buildSuspectedMemeTurnHint(realMeme, { hasLocalHit: false, hasNativeSearchWeb: true });
  assert.match(hintCanonical, /^【接梗提示】/);
  assert.match(hintLegacy, /^【接梗提示】/);
  assert.match(hintMiss, /^【疑似梗先查后接】/);
});
