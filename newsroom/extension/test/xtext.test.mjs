import assert from 'node:assert/strict';
import test from 'node:test';
import { norm, tooLong, weightedLength } from '../lib/xtext.js';

test('latin counts one, CJK and emoji two, a link 23', () => {
  assert.equal(weightedLength('hello'), 5);
  assert.equal(weightedLength('巨鲸'), 4);
  assert.equal(weightedLength('🚨'), 2);
  assert.equal(weightedLength('👨‍👩‍👧'), 2);
  assert.equal(weightedLength('see https://hypurrscan.io/address/0x0123456789abcdef0123456789abcdef01234567'), 4 + 23);
});

test('a Chinese post over 140 characters is too long unless the account posts long', () => {
  const zh = '多'.repeat(141);
  assert.deepEqual(tooLong(['ok', zh], false), { index: 1, length: 282, limit: 280 });
  assert.equal(tooLong(['ok', zh], true), null);
});

test('whitespace does not matter when comparing', () => {
  assert.equal(norm('a\n\nb  c '), norm('a b\nc'));
});
