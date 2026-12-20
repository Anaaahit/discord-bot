import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canAnswerMarriage, changeFamily, changeMarriage, familyFor, hasChild, hasSibling, marriageFor, marriagesFor } from '../family-state.js';

test('a parent can adopt any number of consenting children without replacing earlier kids', () => {
  let state = {};
  for (let i = 0; i < 30; i++) state = changeFamily(state, 'guild-one', 'child', 'parent', String(i), true);
  assert.equal(familyFor(state, 'guild-one').children.parent.length, 30);
  state = changeFamily(state, 'guild-one', 'child', 'parent', '0', true);
  assert.equal(familyFor(state, 'guild-one').children.parent.length, 30);
  assert.equal(hasChild(state, 'guild-two', 'parent', '0'), false);
  state = changeFamily(state, 'guild-one', 'child', 'parent', '0', false);
  assert.equal(hasChild(state, 'guild-one', 'parent', '0'), false);
  assert.equal(familyFor(state, 'guild-one').children.parent.length, 29);
});

test('sibling bonds are mutual, scoped to one chat, and revocable', () => {
  const joined = changeFamily({}, 'dm:group', 'sibling', 'one', 'two', true);
  assert.equal(hasSibling(joined, 'dm:group', 'one', 'two'), true);
  assert.equal(hasSibling(joined, 'dm:group', 'two', 'one'), true);
  assert.equal(hasSibling(joined, 'dm:other', 'one', 'two'), false);
  const removed = changeFamily(joined, 'dm:group', 'sibling', 'one', 'two', false);
  assert.equal(hasSibling(removed, 'dm:group', 'two', 'one'), false);
});

test('multiple romantic and platonic partners coexist; divorce removes only the selected pair', () => {
  let state = changeMarriage({}, 'ana', 'kai', 'platonic', 1234, true);
  state = changeMarriage(state, 'ana', 'zoe', 'couple', 1235, true);
  state = changeMarriage(state, 'ana', 'sam', 'couple', 1236, true);
  state = changeMarriage(state, 'kai', 'zoe', 'platonic', 1237, true);
  assert.equal(marriagesFor(state, 'ana').length, 3);
  assert.deepEqual(marriageFor(state, 'kai', 'ana'), { partner: 'ana', type: 'platonic', at: 1234 });
  assert.throws(() => changeMarriage(state, 'ana', 'kai', 'couple', 1238, true));
  assert.throws(() => changeMarriage(state, 'ana', 'ana', 'couple', 1238, true));
  const ended = changeMarriage(state, 'ana', 'kai', 'platonic', 1234, false);
  assert.equal(marriageFor(ended, 'kai', 'ana'), null);
  assert.equal(marriagesFor(ended, 'ana').length, 2);
  assert.equal(marriagesFor(ended, 'kai').length, 1);
  assert.equal(marriagesFor(ended, 'zoe').length, 2);
  const remarried = changeMarriage(ended, 'ana', 'kai', 'platonic', 1239, true);
  assert.throws(() => changeMarriage(remarried, 'ana', 'kai', 'platonic', 1234, false));
});

test('old single-partner saves keep their original marriage and dates', () => {
  const old = { marriages: { ana: { partner: 'kai', type: 'couple', at: 1000 },
    kai: { partner: 'ana', type: 'couple', at: 1000 } } };
  assert.equal(marriagesFor(old, 'ana').length, 1);
  const expanded = changeMarriage(old, 'ana', 'zoe', 'platonic', 2000, true);
  assert.equal(marriagesFor(expanded, 'ana').length, 2);
  assert.equal(marriageFor(expanded, 'ana', 'kai').at, 1000);
  const ended = changeMarriage(expanded, 'kai', 'ana', 'couple', 1000, false);
  assert.deepEqual(marriagesFor(ended, 'ana'), [{ partner: 'zoe', type: 'platonic', at: 2000 }]);
});

test('a proposal sent from one bot DM can only be accepted in the recipient bot DM', () => {
  const request = { recipient: 'kai', channel: 'kai-dm', scope: 'dm:ana-dm', crossDM: true };
  assert.equal(canAnswerMarriage(request, { userId: 'kai', channelId: 'kai-dm', scope: 'dm:kai-dm', botDM: true }), true);
  assert.equal(canAnswerMarriage(request, { userId: 'ana', channelId: 'kai-dm', scope: 'dm:kai-dm', botDM: true }), false);
  assert.equal(canAnswerMarriage(request, { userId: 'kai', channelId: 'ana-dm', scope: 'dm:ana-dm', botDM: true }), false);
  assert.equal(canAnswerMarriage(request, { userId: 'kai', channelId: 'kai-dm', scope: 'dm:kai-dm', botDM: false }), false);
  const shared = { recipient: 'kai', channel: 'group', scope: 'dm:group', crossDM: false };
  assert.equal(canAnswerMarriage(shared, { userId: 'kai', channelId: 'group', scope: 'dm:group', botDM: false }), true);
});
