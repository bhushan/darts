import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MarkdownRenderer, wrapStyled } from '../src/markdown.js';
import { plainLen } from '../src/ui.js';
import type { Palette } from '../src/ui.js';

// Tags instead of escapes, so nesting is visible in the output.
function tagPalette(): Palette {
  const tag = (t: string) => (s: string): string => `<${t}>${s}</${t}>`;
  return {
    bold: tag('b'),
    dim: tag('dim'),
    cyan: tag('cyan'),
    yellow: tag('yellow'),
    magenta: tag('magenta'),
    green: tag('green'),
    red: tag('red'),
    italic: tag('i'),
    code: tag('code'),
    strike: tag('s'),
  };
}
const plain: Palette = (() => {
  const id = (s: string): string => s;
  return { bold: id, dim: id, cyan: id, yellow: id, magenta: id, green: id, red: id, italic: id, code: id };
})();
const render = (src: string, p: Palette = tagPalette(), width = 80): string => {
  const r = new MarkdownRenderer(p, () => width);
  return r.push(src) + r.flush();
};

function recordingPalette(): { used: string[]; p: Palette } {
  const used: string[] = [];
  const make = (name: string) => (s: string): string => {
    used.push(name);
    return s;
  };
  return {
    used,
    p: {
      bold: make('bold'),
      dim: make('dim'),
      cyan: make('cyan'),
      yellow: make('yellow'),
      magenta: make('magenta'),
      green: make('green'),
      red: make('red'),
      italic: make('italic'),
      code: make('code'),
    },
  };
}

describe('markdown inline styles', () => {
  it('renders bold', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('**hi** there\n'), 'hi there\n');
    assert.ok(used.includes('bold'));
  });

  it('renders italic', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('*em* and _em2_\n'), 'em and em2\n');
    assert.equal(used.filter((u) => u === 'italic').length, 2);
  });

  it('leaves snake_case alone', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('foo_bar_baz\n'), 'foo_bar_baz\n');
  });

  it('renders inline code as chips', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('run `npm test` now\n'), 'run npm test now\n');
    assert.ok(used.includes('code'));
  });

  it('bold inside a list item still renders', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('- **bold** item\n'), '• bold item\n');
    assert.ok(used.includes('dim'));
    assert.ok(used.includes('bold'));
  });
});

describe('markdown block styles', () => {
  it('renders headings bold cyan, stripped of hashes', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('## Title here\n'), 'Title here\n');
    assert.ok(used.includes('bold'));
    assert.ok(used.includes('cyan'));
  });

  it('renders bullets as dim dots, preserving nesting', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('  - sub item\n* star\n'), '  • sub item\n• star\n');
    assert.ok(used.includes('dim'));
  });

  it('renders numbered lists', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('1. first\n2. second\n'), '1. first\n2. second\n');
  });

  it('swallows fences, prefixes code lines with a gutter, and spaces the block', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    const out = r.push('```ts\nconst x = 1;\n```\n');
    assert.equal(out, '\n│ const x = 1;\n\n');
    assert.ok(used.includes('dim'));
  });

  it('handles fences split across pushes', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    let out = r.push('``');
    out += r.push('`ts\n');
    out += r.push('code line\n');
    out += r.push('``');
    out += r.push('`\n');
    assert.equal(out, '\n│ code line\n\n');
  });

  it('keeps text after a closing fence as normal text', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    const out = r.push('```\nc\n```\nplain **word**\n');
    assert.equal(out, '\n│ c\n\nplain word\n');
  });

  it('puts blank lines around a code block but never doubles them', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('before\n```js\nx\n```\nafter\n'), 'before\n\n│ x\n\nafter\n');
    assert.equal(r.push('\n```js\ny\n```\n'), '\n│ y\n\n');
  });

  it('shares one blank line between consecutive blocks', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    const out = r.push('```js\na\n```\n```js\nb\n```\n');
    assert.equal(out, '\n│ a\n\n│ b\n\n');
  });

  it('highlights code lines with the language palette', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    r.push('```ts\nconst x = 1;\n```\n');
    assert.ok(used.includes('magenta'), 'keyword colored');
    assert.ok(used.includes('yellow'), 'number colored');
  });

  it('colors a diff fence', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    const out = r.push('```diff\n+ add\n- del\n@@ h @@\n```\n');
    assert.equal(out, '\n│ + add\n│ - del\n│ @@ h @@\n\n');
    assert.ok(used.includes('green'));
    assert.ok(used.includes('red'));
    assert.ok(used.includes('cyan'));
  });

  it('sniffs an untagged fence holding a git diff', () => {
    const { used, p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    const out = r.push('```\ndiff --git a/x b/x\n+ add\n```\n');
    assert.equal(out, '\n│ diff --git a/x b/x\n│ + add\n\n');
    assert.ok(used.includes('bold'));
    assert.ok(used.includes('green'));
  });
});

describe('markdown streaming mechanics', () => {
  it('holds partial lines until the newline', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('hel'), '');
    assert.equal(r.push('lo wo'), '');
    assert.equal(r.push('rld\n'), 'hello world\n');
  });

  it('flush emits a trailing partial line with a newline', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('tail'), '');
    assert.equal(r.flush(), 'tail\n');
    assert.equal(r.flush(), '');
  });

  it('flush closes an open code block', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    // the line's newline arrived, so it already rendered during push
    assert.equal(r.push('```\nunclosed code\n'), '\n│ unclosed code\n');
    assert.equal(r.flush(), '');
    // after flush, code state is reset for the next turn
    assert.equal(r.push('plain\n'), 'plain\n');
  });

  it('flush renders a trailing partial line still inside code', () => {
    const { p } = recordingPalette();
    const r = new MarkdownRenderer(p);
    assert.equal(r.push('```\n'), '\n');
    assert.equal(r.push('half a line'), '');
    assert.equal(r.flush(), '│ half a line\n');
    assert.equal(r.push('plain\n'), 'plain\n');
  });
});
describe('markdown inline nesting', () => {
  it('bold holding italic', () => {
    assert.equal(render('**a *b* c**'), '<b>a <i>b</i> c</b>\n');
  });

  it('bold holding inline code', () => {
    assert.equal(render('**use `npm test` here**'), '<b>use <code>npm test</code> here</b>\n');
  });

  it('bold italic with three stars', () => {
    assert.equal(render('***both***'), '<b><i>both</i></b>\n');
  });

  it('strikethrough', () => {
    assert.equal(render('~~gone~~ stays'), '<s>gone</s> stays\n');
  });

  it('leaves markers inside code alone', () => {
    assert.equal(render('`**x**` and `a_b_c`'), '<code>**x**</code> and <code>a_b_c</code>\n');
  });

  it('leaves arithmetic stars and escaped markers alone', () => {
    assert.equal(render('2 * 3 * 4 and \\*not\\*'), '2 * 3 * 4 and *not*\n');
  });

  it('shows links as text with a dim url, and urls whole', () => {
    assert.equal(render('see [the **docs**](https://x.dev/a_b_c)'), 'see <cyan>the <b>docs</b></cyan><dim> (https://x.dev/a_b_c)</dim>\n');
    assert.equal(render('at https://x.dev/a_b_c now'), 'at <cyan>https://x.dev/a_b_c</cyan> now\n');
  });
});

describe('markdown blocks', () => {
  it('styles inline markdown inside headings', () => {
    assert.equal(render('## Summary of **Results**'), '<b><cyan>Summary of <b>Results</b></cyan></b>\n');
  });

  it('quotes get a dim bar', () => {
    assert.equal(render('> a **b**'), '<dim>▎ </dim>a <b>b</b>\n');
  });

  it('horizontal rules span the width, up to 80', () => {
    assert.equal(render('---', plain, 30), '─'.repeat(30) + '\n');
    assert.equal(render('***', plain, 200), '─'.repeat(80) + '\n');
  });

  it('task lists get boxes', () => {
    assert.equal(render('- [ ] todo\n- [x] done', plain), '☐ todo\n☑ done\n');
  });
});

describe('markdown tables', () => {
  const table = '| Name | Score | Notes |\n|------|------:|:-----:|\n| **Alice** | 10 | good |\n| Bob | 7 | ok |\n';

  it('draws a boxed, aligned table', () => {
    assert.equal(
      render(table, plain),
      [
        '┌───────┬───────┬───────┐',
        '│ Name  │ Score │ Notes │',
        '├───────┼───────┼───────┤',
        '│ Alice │    10 │ good  │',
        '│ Bob   │     7 │  ok   │',
        '└───────┴───────┴───────┘',
        '',
      ].join('\n'),
    );
  });

  it('bolds the header and styles cells', () => {
    const out = render(table);
    assert.match(out, /<b>Name<\/b>/);
    assert.match(out, /<b>Alice<\/b>/);
    assert.doesNotMatch(out, /\*\*/);
  });

  it('waits for the end of the table before drawing it', () => {
    const r = new MarkdownRenderer(plain, () => 80);
    assert.equal(r.push(table), '');
    const out = r.push('after\n');
    assert.match(out, /^┌/);
    assert.match(out, /└[─┴]+┘\nafter\n$/);
  });

  it('draws a table still open when the stream ends', () => {
    const r = new MarkdownRenderer(plain, () => 80);
    r.push('| a | b |\n|---|---|\n| 1 | 2 |');
    assert.match(r.flush(), /│ 1 │ 2 │\n└───┴───┘\n$/);
  });

  it('leaves a line with a pipe alone when no separator follows', () => {
    assert.equal(render('a | b\nnext\n', plain), 'a | b\nnext\n');
  });

  it('does not parse tables inside code blocks', () => {
    assert.match(render('```\n| a | b |\n|---|---|\n```\n', plain), /│ \| a \| b \|/);
  });

  it('accepts rows without outer pipes, short rows and escaped pipes', () => {
    const out = render('a | b\n--|--\n1 \\| 2\n', plain);
    assert.match(out, /│ 1 \| 2 │   │/);
  });

  it('wraps cells to fit a narrow terminal', () => {
    const src = '| Key | Description |\n|---|---|\n| one | a fairly long description that will not fit |\n';
    const out = render(src, plain, 30);
    const lines = out.trimEnd().split('\n');
    for (const l of lines) assert.ok(plainLen(l) <= 30, `${plainLen(l)}: ${l}`);
    assert.ok(lines.length > 5, out); // the long cell took several rows
    assert.match(out, /│ one │ a fairly/);
  });
});

describe('wrapStyled', () => {
  it('wraps at spaces and hard-breaks long words', () => {
    assert.deepEqual(wrapStyled('hello world foo', 11), ['hello world', 'foo']);
    assert.deepEqual(wrapStyled('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  });

  it('carries styles across lines', () => {
    const lines = wrapStyled('\x1b[1mhello world\x1b[22m', 5);
    assert.deepEqual(lines, ['\x1b[1mhello\x1b[0m', '\x1b[1mworld\x1b[22m']);
  });
});
