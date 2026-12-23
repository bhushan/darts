import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SPINNER_FRAMES, Spinner } from '../src/spinner.js';

describe('SPINNER_FRAMES', () => {
  it('is a set of single-character braille frames', () => {
    assert.ok(SPINNER_FRAMES.length >= 8);
    for (const f of SPINNER_FRAMES) assert.equal(f.length, 1);
  });
});

describe('Spinner', () => {
  it('starts on the first frame and advances', () => {
    const s = new Spinner();
    assert.equal(s.frame(), SPINNER_FRAMES[0]);
    assert.equal(s.next(), SPINNER_FRAMES[1]);
    assert.equal(s.next(), SPINNER_FRAMES[2]);
  });

  it('wraps around at the end', () => {
    const s = new Spinner();
    for (let i = 0; i < SPINNER_FRAMES.length; i++) s.next();
    assert.equal(s.frame(), SPINNER_FRAMES[0]);
  });

  it('reset returns to the first frame', () => {
    const s = new Spinner();
    s.next();
    s.next();
    s.reset();
    assert.equal(s.frame(), SPINNER_FRAMES[0]);
  });
});