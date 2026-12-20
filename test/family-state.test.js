import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canAnswerMarriage, changeFamily, changeMarriage, familyFor, hasChild, hasSibling, marriageFor } from '../family-state.js';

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

test('marriages require both people to be free, remain mutual across chats, and can end', () => {
  const married = changeMarriage({}, 'ana', 'kai', 'platonic', 1234, true);
  assert.deepEqual(marriageFor(married, 'ana'), { partner: 'kai', type: 'platonic', at: 1234 });
  assert.deepEqual(marriageFor(married, 'kai'), { partner: 'ana', type: 'platonic', at: 1234 });
  assert.throws(() => changeMarriage(married, 'ana', 'zoe', 'couple', 1235, true));
  const ended = changeMarriage(married, 'ana', 'kai', 'platonic', 1234, false);
  assert.equal(marriageFor(ended, 'kai'), null);
  assert.deepEqual(changeMarriage(ended, 'ana', 'zoe', 'couple', 1235, true).marriages.zoe,
    { partner: 'ana', type: 'couple', at: 1235 });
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
