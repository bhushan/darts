import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { editDiff, writePreview } from '../src/diff.js';
import { colors } from '../src/ui.js';
import type { Palette } from '../src/ui.js';

const p = colors; // identity under the test runner

describe('editDiff', () => {
  it('renders a single-line replacement', () => {
    assert.deepEqual(editDiff('const x = 1;', 'const x = 2;', 8, p), [
      '- const x = 1;',
      '+ const x = 2;',
    ]);
  });

  it('renders multiple lines, removals first then additions', () => {
    assert.deepEqual(editDiff('a\nb', 'x\ny', 8, p), ['- a', '- b', '+ x', '+ y']);
  });

  it('caps the lines and reports the remainder', () => {
    const many = (prefix: string) =>
      Array.from({ length: 10 }, (_, i) => `${prefix}${i}`).join('\n');
    const lines = editDiff(many('o'), many('n'), 8, p);
    assert.equal(lines.length, 9, '4 removals + 4 additions + the note');
    assert.equal(lines[0], '- o0');
    assert.equal(lines[3], '- o3');
    assert.equal(lines[4], '+ n0');
    assert.equal(lines[7], '+ n3');
    assert.equal(lines[8], '… +12 more');
  });

  it('gives the leftover budget to the short side', () => {
    const manyNew = Array.from({ length: 10 }, (_, i) => `n${i}`).join('\n');
    const lines = editDiff('one', manyNew, 8, p);
    assert.deepEqual(lines, [
      '- one',
      '+ n0',
      '+ n1',
      '+ n2',
      '+ n3',
      '+ n4',
      '+ n5',
      '+ n6',
      '… +3 more',
    ]);
  });

  it('handles an empty side', () => {
    assert.deepEqual(editDiff('', 'x', 8, p), ['- ', '+ x']);
    assert.deepEqual(editDiff('x', '', 8, p), ['- x', '+ ']);
  });

  it('colors removals red, additions green', () => {
    const cp: Palette = {
      bold: (s) => s,
      dim: (s) => s,
      cyan: (s) => s,
      yellow: (s) => s,
      magenta: (s) => s,
      green: (s) => `<g${s}>`,
      red: (s) => `<r${s}>`,
      italic: (s) => s,
      code: (s) => s,
    };
    assert.deepEqual(editDiff('a', 'b', 8, cp), ['<r- a>', '<g+ b>']);
  });

  it('dims the remainder note', () => {
    const cp: Palette = {
      bold: (s) => s,
      dim: (s) => `<${s}>`,
      cyan: (s) => s,
      yellow: (s) => s,
      magenta: (s) => s,
      green: (s) => s,
      red: (s) => s,
      italic: (s) => s,
      code: (s) => s,
    };
    const many = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const lines = editDiff(many, 'x', 4, cp);
    // 2 old + 1 new shown, 18 old lines omitted
    assert.equal(lines[lines.length - 1], '<… +18 more>');
  });
});

describe('writePreview', () => {
  it('renders every line of the payload as an addition', () => {
    assert.deepEqual(writePreview('line one\nline two', 8, p), ['+ line one', '+ line two']);
  });

  it('caps the lines and reports the remainder', () => {
    const content = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const lines = writePreview(content, 8, p);
    assert.equal(lines.length, 9, '8 additions + the note');
    assert.equal(lines[0], '+ l0');
    assert.equal(lines[7], '+ l7');
    assert.equal(lines[8], '… +12 more');
  });

  it('renders an empty payload as a single empty addition', () => {
    assert.deepEqual(writePreview('', 8, p), ['+ ']);
  });

  it('colors additions green and dims the remainder note', () => {
    const cp: Palette = {
      bold: (s) => s,
      dim: (s) => `<${s}>`,
      cyan: (s) => s,
      yellow: (s) => s,
      magenta: (s) => s,
      green: (s) => `<g${s}>`,
      red: (s) => s,
      italic: (s) => s,
      code: (s) => s,
    };
    const many = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n');
    const lines = writePreview(many, 4, cp);
    assert.equal(lines[0], '<g+ l0>');
    assert.equal(lines[lines.length - 1], '<… +8 more>');
  });
});