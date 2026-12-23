import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeHighlighter } from '../src/highlight.js';
import type { Palette } from '../src/ui.js';

// A palette that wraps everything in visible tags so coloring is assertable.
function taggedPalette(): Palette {
  const tag = (name: string) => (s: string): string => `<${name}${s}>`;
  return {
    bold: tag('b'),
    dim: tag('d'),
    cyan: tag('c'),
    yellow: tag('y'),
    magenta: tag('m'),
    green: tag('g'),
    red: tag('r'),
    italic: tag('i'),
    code: tag('k'),
  };
}

const p = taggedPalette();

describe('makeHighlighter keywords', () => {
  it('colors js keywords and numbers', () => {
    assert.equal(makeHighlighter('js', p)('const x = 1;'), '<mconst> x = <y1>;');
  });

  it('knows python keywords', () => {
    assert.equal(makeHighlighter('python', p)('def f():'), '<mdef> f():');
  });

  it('knows bash keywords', () => {
    assert.equal(makeHighlighter('bash', p)('if x; then'), '<mif> x; <mthen>');
  });

  it('knows go and rust keywords', () => {
    assert.equal(makeHighlighter('go', p)('func main() {'), '<mfunc> main() {');
    assert.equal(makeHighlighter('rust', p)('fn run() {'), '<mfn> run() {');
  });

  it('resolves aliases', () => {
    assert.equal(makeHighlighter('typescript', p)('interface X {'), '<minterface> X {');
    assert.equal(makeHighlighter('py', p)('def'), '<mdef>');
    assert.equal(makeHighlighter('sh', p)('while'), '<mwhile>');
  });

  it('colors json booleans and yaml keys values', () => {
    assert.equal(makeHighlighter('json', p)('{"a": true}'), '{<g"a">: <mtrue>}');
    assert.equal(makeHighlighter('yaml', p)('key: true'), 'key: <mtrue>');
  });

  it('leaves unknown languages keyword-free but still structural', () => {
    assert.equal(makeHighlighter('brainfuck', p)('def x = 1'), 'def x = <y1>');
  });
});

describe('makeHighlighter strings and numbers', () => {
  it('colors single and double quoted strings', () => {
    const h = makeHighlighter('js', p);
    assert.equal(h('"hello"'), '<g"hello">');
    assert.equal(h("'hi'"), "<g'hi'>");
  });

  it('keeps escapes inside the string', () => {
    assert.equal(makeHighlighter('js', p)('"a\\"b"'), '<g"a\\"b">');
  });

  it('colors an unterminated string to the end of the line', () => {
    assert.equal(makeHighlighter('js', p)('say "abc'), 'say <g"abc>');
  });

  it('does not mistake // inside a string for a comment', () => {
    assert.equal(makeHighlighter('js', p)('"http://x"'), '<g"http://x">');
  });

  it('colors hex and float numbers', () => {
    const h = makeHighlighter('js', p);
    assert.equal(h('0xFF'), '<y0xFF>');
    assert.equal(h('3.14'), '<y3.14>');
  });

  it('does not split a number glued to a word', () => {
    assert.equal(makeHighlighter('js', p)('abc123'), 'abc123');
  });
});

describe('makeHighlighter comments', () => {
  it('colors // and # line comments dim italic', () => {
    assert.equal(makeHighlighter('js', p)('// hi'), '<i<d// hi>>');
    assert.equal(makeHighlighter('python', p)('# hi'), '<i<d# hi>>');
  });

  it('colors a same-line block comment', () => {
    assert.equal(makeHighlighter('js', p)('/* x */ y'), '<i<d/* x */>> y');
  });

  it('carries a block comment across lines', () => {
    const h = makeHighlighter('js', p);
    assert.equal(h('/* start'), '<i<d/* start>>');
    assert.equal(h('still */ end'), '<i<dstill */>> end');
    assert.equal(h('after'), 'after');
  });

  it('colors a backtick template literal across lines (js)', () => {
    const h = makeHighlighter('js', p);
    assert.equal(h('`hello'), '<g`hello>');
    assert.equal(h('world`'), '<gworld`>');
  });

  it('colors a python triple-quoted docstring across lines', () => {
    const h = makeHighlighter('python', p);
    assert.equal(h('"""doc'), '<g"""doc>');
    assert.equal(h('end""" x'), '<gend"""> x');
  });
});

describe('makeHighlighter diffs', () => {
  it('colors diff lines by git convention', () => {
    const d = makeHighlighter('diff', p);
    assert.equal(d('+ add'), '<g+ add>');
    assert.equal(d('- del'), '<r- del>');
    assert.equal(d('@@ -1,4 +1,6 @@'), '<c@@ -1,4 +1,6 @@>');
    assert.equal(d('diff --git a/x b/x'), '<bdiff --git a/x b/x>');
    assert.equal(d('index 3f2a..4c5d 100644'), '<dindex 3f2a..4c5d 100644>');
    assert.equal(d('--- a/x'), '<d--- a/x>');
    assert.equal(d('+++ b/x'), '<d+++ b/x>');
    assert.equal(d(' context'), ' context');
  });

  it('accepts git and patch as diff languages', () => {
    assert.equal(makeHighlighter('git', p)('+ a'), '<g+ a>');
    assert.equal(makeHighlighter('patch', p)('- a'), '<r- a>');
  });
});

describe('makeHighlighter untagged fences', () => {
  it('sniffs a diff from the first line and stays in diff mode', () => {
    const h = makeHighlighter('', p);
    assert.equal(h('diff --git a/x b/x'), '<bdiff --git a/x b/x>');
    assert.equal(h('+ add'), '<g+ add>');
  });

  it('sniffs a diff starting with a bare +/- line', () => {
    const h = makeHighlighter('', p);
    assert.equal(h('- old'), '<r- old>');
  });

  it('falls back to generic highlighting for code', () => {
    const h = makeHighlighter('', p);
    // no keyword set for the anonymous language, but numbers still color
    assert.equal(h('const x = 1;'), 'const x = <y1>;');
  });
});