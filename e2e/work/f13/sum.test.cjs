const test = require('node:test');
const assert = require('node:assert/strict');
const { sum } = require('./sum.js');

test('sum adds two positive numbers', () => {
  assert.equal(sum(2, 3), 5);
});

test('sum handles negative numbers', () => {
  assert.equal(sum(-1, -2), -3);
});

test('sum with zero', () => {
  assert.equal(sum(0, 7), 7);
});
