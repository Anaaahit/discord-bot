import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeFamily, familyFor, hasChild, hasSibling } from '../family-state.js';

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
