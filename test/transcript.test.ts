import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Transcript } from '../src/transcript.js';

describe('Transcript', () => {
  it('keeps printable text and drops cursor movement', () => {
    const t = new Transcript();
    t.add('one\n\x1b[5d\r\x1b[2K\x1b[1mtwo\x1b[0m\n');
    assert.equal(t.tail(80, 10).text, 'one\n\x1b[1mtwo\x1b[0m\n');
  });

  it('keeps only the lines that fit, counting wrapped rows', () => {
    const t = new Transcript();
    t.add('a\nb\n' + 'x'.repeat(25) + '\nc\n');
    // 10 columns: the long line takes 3 rows; the cursor row after "c\n" takes one
    assert.equal(t.tail(10, 5).text, 'x'.repeat(25) + '\nc\n');
    assert.equal(t.tail(10, 6).text, 'b\n' + 'x'.repeat(25) + '\nc\n');
  });

  it('renders a live line with its current state', () => {
    const t = new Transcript();
    t.add('before\n');
    const live = t.live('⚙ bash ls');
    assert.equal(t.tail(80, 10).text, 'before\n\u0000⚙ bash ls');
    live.done = true;
    t.add('\n');
    assert.equal(t.tail(80, 10).text, 'before\n✔ ⚙ bash ls\n');
  });

  it('marks a declined live line with a cross', () => {
    const t = new Transcript(undefined, '✔', undefined, '✘');
    const live = t.live('⚙ bash rm -rf x');
    live.done = true;
    live.declined = true;
    assert.equal(t.tail(80, 10).text, '✘ ⚙ bash rm -rf x');
  });

  it('clears', () => {
    const t = new Transcript();
    t.add('gone\n');
    t.clear();
    assert.equal(t.tail(80, 10).text, '');
  });

  it('forgets the oldest text past its cap', () => {
    const t = new Transcript(100);
    for (let i = 0; i < 50; i++) t.add(`line ${i}\n`);
    const all = t.tail(80, 1000).text;
    assert.ok(all.length <= 200, String(all.length));
    assert.match(all, /line 49\n$/);
  });

  it('re-renders markdown at the width asked for', () => {
    const t = new Transcript(undefined, '✔', (src, closed, width) => `[${width}${closed ? ' closed' : ''}]${src.toUpperCase()}`);
    t.add('before\n');
    t.markdown('one ');
    t.markdown('two\n');
    assert.equal(t.tail(40, 10).text, 'before\n[40]ONE TWO\n');
    t.closeMarkdown();
    t.add('after\n');
    t.markdown('three\n'); // a new answer starts a new block
    assert.equal(t.tail(20, 10).text, 'before\n[20 closed]ONE TWO\nafter\n[20]THREE\n');
  });
});
