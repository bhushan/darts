import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { confirmKey, confirmLine } from '../src/confirm.js';
import { plainLen } from '../src/ui.js';
import type { Palette } from '../src/ui.js';

const id = (s: string): string => s;
const p: Palette = { bold: id, dim: id, cyan: id, yellow: id, magenta: id, green: id, red: id, italic: id, code: id };

describe('confirmKey', () => {
  it('arrows move between Yes and No without answering', () => {
    assert.deepEqual(confirmKey(false, { name: 'left' }), { choice: true, done: false });
    assert.deepEqual(confirmKey(true, { name: 'right' }), { choice: false, done: false });
    assert.deepEqual(confirmKey(false, { name: 'up' }), { choice: true, done: false });
    assert.deepEqual(confirmKey(true, { name: 'down' }), { choice: false, done: false });
    assert.deepEqual(confirmKey(false, { name: 'tab' }), { choice: true, done: false });
  });

  it('y and n answer at once', () => {
    assert.deepEqual(confirmKey(false, { name: 'y' }), { choice: true, done: true });
    assert.deepEqual(confirmKey(true, { name: 'n' }), { choice: false, done: true });
    assert.deepEqual(confirmKey(false, { name: 'y', shift: true }), { choice: true, done: true });
  });

  it('enter takes the highlighted choice; escape is no', () => {
    assert.deepEqual(confirmKey(true, { name: 'return' }), { choice: true, done: true });
    assert.deepEqual(confirmKey(false, { name: 'enter' }), { choice: false, done: true });
    assert.deepEqual(confirmKey(true, { name: 'escape' }), { choice: false, done: true });
  });

  it('ignores any other key', () => {
    assert.deepEqual(confirmKey(false, { name: 'x' }), { choice: false, done: false });
    assert.deepEqual(confirmKey(true, undefined), { choice: true, done: false });
  });
});

describe('confirmLine', () => {
  it('marks the highlighted choice', () => {
    assert.match(confirmLine(false, p, 80), /Yes\s+❯ No/);
    assert.match(confirmLine(true, p, 80), /❯ Yes\s+No/);
  });

  it('drops the key hint on a narrow terminal instead of wrapping', () => {
    assert.match(confirmLine(false, p, 80), /enter/);
    const narrow = confirmLine(false, p, 24);
    assert.ok(plainLen(narrow) <= 24, narrow);
    assert.match(narrow, /No/);
  });
});
