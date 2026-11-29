import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCreated } from '../lib/xparse.js';

test('a created post gives its id and handle', () => {
  const ok = { data: { create_tweet: { tweet_results: { result: { rest_id: '186', core: { user_results: { result: { core: { screen_name: 'PerpSleuth' } } } } } } } } };
  assert.deepEqual(parseCreated(JSON.stringify(ok)), { id: '186', handle: 'PerpSleuth' });
  const wrapped = { data: { create_tweet: { tweet_results: { result: { tweet: { rest_id: '187', core: { user_results: { result: { legacy: { screen_name: 'x' } } } } } } } } } };
  assert.equal(parseCreated(JSON.stringify(wrapped)).id, '187');
});

test('a refusal posts nothing; a duplicate is told apart; garbage is unknown', () => {
  const dup = parseCreated(JSON.stringify({ errors: [{ message: 'Status is a duplicate.', code: 187 }] }));
  assert.ok(dup.duplicate && dup.refused && !dup.id);
  const auto = parseCreated(JSON.stringify({ errors: [{ message: 'looks automated', code: 226 }], data: {} }));
  assert.ok(auto.refused && !auto.duplicate);
  assert.ok(parseCreated('<html>').unknown);
});
