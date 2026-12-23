import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  boxTextWidth,
  wrapInput,
  boxTop,
  boxContentRow,
  boxBottom,
  renderBox,
  cursorInBox,
  boxGeometry,
  hintRows,
  promptMark,
  queuedRows,
  takeQueued,
} from '../src/inputbox.js';
import { REPL_COMMANDS, filterCommands } from '../src/commands.js';
import { colors, plainLen } from '../src/ui.js';

const p = colors;

describe('boxTextWidth', () => {
  it('leaves room for the border, prompt and right margin', () => {
    assert.equal(boxTextWidth(80), 74);
    assert.equal(boxTextWidth(12), 6);
  });

  it('never goes below one column', () => {
    assert.equal(boxTextWidth(4), 1);
    assert.equal(boxTextWidth(1), 1);
  });
});

describe('wrapInput', () => {
  it('keeps empty text as a single empty line', () => {
    assert.deepEqual(wrapInput('', 10), ['']);
  });

  it('keeps short text on one line', () => {
    assert.deepEqual(wrapInput('hello', 10), ['hello']);
  });

  it('splits exactly at the width', () => {
    assert.deepEqual(wrapInput('abcdef', 6), ['abcdef']);
    assert.deepEqual(wrapInput('abcdefg', 6), ['abcdef', 'g']);
  });

  it('splits into several lines on overflow', () => {
    assert.deepEqual(wrapInput('abcdefghijklm', 5), ['abcde', 'fghij', 'klm']);
  });

  it('works at the one-column floor', () => {
    assert.deepEqual(wrapInput('ab', 1), ['a', 'b']);
  });
});

describe('boxTop', () => {
  it('fills the width with dashes when there is no label', () => {
    const top = boxTop('', 10, p);
    assert.equal(plainLen(top), 10);
    assert.equal(top, '╭' + '─'.repeat(8) + '╮');
  });

  it('places a padded label after the opening corner', () => {
    const top = boxTop('proj', 12, p);
    assert.equal(plainLen(top), 12);
    assert.equal(top, '╭─ proj ───╮');
  });

  it('truncates a label that cannot fit', () => {
    const top = boxTop('a-very-long-project-name', 10, p);
    assert.equal(plainLen(top), 10);
    assert.match(top, /^╭─ .*…?─*╮$/);
    assert.ok(top.includes('…'), 'truncated label gets an ellipsis');
  });

  it('survives tiny widths without throwing', () => {
    for (const w of [1, 2, 3, 4]) {
      const top = boxTop('x', w, p);
      assert.ok(plainLen(top) >= 1);
      assert.equal(plainLen(top), Math.min(w, plainLen(boxTop('', w, p))));
    }
  });
});

describe('boxContentRow', () => {
  it('puts the prompt on the first row and text at a fixed column', () => {
    const row = boxContentRow('hi', 12, p, true);
    assert.equal(plainLen(row), 12);
    assert.ok(row.startsWith('│ ❯ '), 'first row starts with the prompt');
    assert.ok(row.endsWith(' │'), 'row ends with a margin and the border');
    assert.equal(plainLen(row.slice(0, 4)), 4, 'text starts at column 5');
  });

  it('aligns continuation rows with the first row text', () => {
    const row = boxContentRow('hi', 12, p, false);
    assert.equal(plainLen(row), 12);
    assert.ok(row.startsWith('│   '), 'continuation rows keep the indent');
    assert.equal(plainLen(row.slice(0, 4)), 4, 'text starts at column 5');
  });

  it('pads short text to the full width', () => {
    assert.equal(plainLen(boxContentRow('x', 20, p, true)), 20);
  });

  it('fills exactly when the text reaches the text width', () => {
    // width 12 leaves 6 columns for text; 'abcdef' fills them exactly
    const row = boxContentRow('abcdef', 12, p, true);
    assert.equal(plainLen(row), 12);
  });
});

describe('boxBottom', () => {
  it('closes the box across the full width', () => {
    const bottom = boxBottom(10, p);
    assert.equal(plainLen(bottom), 10);
    assert.equal(bottom, '╰' + '─'.repeat(8) + '╯');
  });

  it('survives tiny widths without throwing', () => {
    for (const w of [1, 2, 3]) {
      assert.ok(plainLen(boxBottom(w, p)) >= 1);
    }
  });
});

describe('renderBox', () => {
  it('renders a three-row box for single-line text', () => {
    const box = renderBox('hi', 12, 'proj', p);
    assert.equal(box.length, 3);
    for (const row of box) assert.equal(plainLen(row), 12);
    assert.ok(box[0].startsWith('╭'));
    assert.ok(box[1].startsWith('│ ❯ '));
    assert.ok(box[2].startsWith('╰'));
  });

  it('grows one row per wrapped line, prompt only on the first', () => {
    const box = renderBox('abcdefg', 12, '', p); // wraps to 2 rows
    assert.equal(box.length, 4);
    assert.ok(box[1].startsWith('│ ❯ '));
    assert.ok(box[2].startsWith('│   '), 'second content row has no prompt');
    for (const row of box) assert.equal(plainLen(row), 12);
  });

  it('renders an empty prompt line', () => {
    const box = renderBox('', 12, '', p);
    assert.equal(box.length, 3);
    assert.equal(plainLen(box[1]), 12);
  });
});

describe('cursorInBox', () => {
  it('sits after the prompt for empty text', () => {
    assert.deepEqual(cursorInBox('', 12), { row: 0, col: 5 });
  });

  it('tracks the end of short text', () => {
    assert.deepEqual(cursorInBox('hi', 12), { row: 0, col: 7 });
  });

  it('moves to the last wrapped row', () => {
    assert.deepEqual(cursorInBox('abcdefg', 12), { row: 1, col: 6 });
  });

  it('handles text that exactly fills two rows', () => {
    assert.deepEqual(cursorInBox('abcdefghijkl', 12), { row: 1, col: 11 });
  });
});

describe('boxGeometry', () => {
  it('stacks bottom-anchored for one content row', () => {
    assert.deepEqual(boxGeometry(23, 1), { topRow: 21, contentRows: [22], bottomRow: 23 });
  });

  it('grows upward for more content rows', () => {
    assert.deepEqual(boxGeometry(23, 3), {
      topRow: 19,
      contentRows: [20, 21, 22],
      bottomRow: 23,
    });
  });
});

describe('hintRows', () => {
  it('renders nothing when there are no commands to hint', () => {
    assert.deepEqual(hintRows([], 40, p), []);
  });

  it('renders one indented row per command with a padded name column', () => {
    const cmds = [
      { name: '/a', help: 'first' },
      { name: '/bbb', help: 'second' },
    ];
    // the name column is the longest name + two spaces of separation
    assert.deepEqual(hintRows(cmds, 40, p), ['  /a    first', '  /bbb  second']);
  });

  it('lays the built-in commands out within the width', () => {
    const rows = hintRows(REPL_COMMANDS, 60, p);
    assert.equal(rows.length, REPL_COMMANDS.length);
    assert.ok(rows[0].startsWith('  /clear    reset'));
    assert.ok(rows[1].startsWith('  /session  list'));
    assert.ok(rows[2].startsWith('  /undo     put back'));
    assert.ok(rows[3].startsWith('  /yolo     toggle'));
    assert.ok(rows[4].startsWith('  /exit     quit'));
    for (const row of rows) assert.ok(plainLen(row) <= 60);
  });

  it('truncates help text that does not fit, ending in an ellipsis', () => {
    const rows = hintRows([{ name: '/x', help: 'a long description here' }], 12, p);
    // indent 2 + name column 4 leaves 6 columns for help
    assert.equal(plainLen(rows[0]), 12);
    assert.ok(rows[0].endsWith('…'));
  });

  it('renders exactly the commands it is given', () => {
    const rows = hintRows(filterCommands('/c'), 40, p);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].includes('/clear'));
    assert.ok(!rows[0].includes('/yolo'));
  });

  it('survives tiny widths without throwing or overflowing', () => {
    for (const w of [2, 4, 6]) {
      const rows = hintRows(REPL_COMMANDS, w, p);
      assert.equal(rows.length, REPL_COMMANDS.length);
      for (const row of rows) assert.ok(plainLen(row) <= w);
    }
  });
});
describe('shell mode box (input starting with !)', () => {
  // tags instead of escapes, so the colour of each part is visible
  const tag = (t: string) => (s: string) => `<${t}>${s}</${t}>`;
  const tp = { ...colors, dim: tag('dim'), red: tag('red'), green: tag('green'), bold: tag('b') };

  it('draws the frame red instead of dim', () => {
    assert.match(boxTop('proj', 20, tp, true), /^<red>╭/);
    assert.match(boxBottom(20, tp, true), /^<red>╰/);
    const row = boxContentRow('!ls', 20, tp, true, true);
    assert.match(row, /^<red>│<\/red>/);
    assert.match(row, /<red>│<\/red>$/);
    assert.doesNotMatch(row, /<dim>/);
  });

  it('turns the prompt red', () => {
    const row = boxContentRow('ls', 20, tp, true, true, '!');
    assert.match(row, /<b><red>!<\/red><\/b>/);
    assert.doesNotMatch(row, /<green>/);
  });

  it('keeps the normal look by default', () => {
    assert.match(boxTop('proj', 20, tp), /^<dim>╭/);
    assert.match(boxContentRow('hi', 20, tp, true), /<b><green>❯/);
    assert.match(boxBottom(20, tp), /^<dim>╰/);
  });

  it('keeps the same widths', () => {
    assert.equal(plainLen(boxTop('proj', 20, colors, true)), plainLen(boxTop('proj', 20, colors)));
    assert.equal(plainLen(boxContentRow('!ls', 20, colors, true, true)), 20);
  });
});

describe('promptMark (a leading / or ! becomes the prompt)', () => {
  it('moves a leading / or ! into the prompt', () => {
    assert.deepEqual(promptMark('/exit'), { mark: '/', text: 'exit' });
    assert.deepEqual(promptMark('!ls -la'), { mark: '!', text: 'ls -la' });
    assert.deepEqual(promptMark('!'), { mark: '!', text: '' });
  });

  it('leaves other input behind the usual prompt', () => {
    assert.deepEqual(promptMark('hi /there'), { mark: '❯', text: 'hi /there' });
    assert.deepEqual(promptMark(''), { mark: '❯', text: '' });
  });

  it('draws the mark where ❯ sits; commands in cyan', () => {
    const tag = (t: string) => (s: string) => `<${t}>${s}</${t}>`;
    const tp = { ...colors, cyan: tag('cyan'), bold: tag('b') };
    const row = boxContentRow('exit', 20, tp, true, false, '/');
    assert.match(row, /<b><cyan>\/<\/cyan><\/b> exit/);
    assert.equal(plainLen(boxContentRow('exit', 20, colors, true, false, '/')), 20);
  });
});

describe('queuedRows', () => {
  it('shows nothing when nothing is queued', () => {
    assert.deepEqual(queuedRows([], 40, p), []);
  });

  it('shows each queued message on its own row, in order', () => {
    const rows = queuedRows(['run tests', 'then commit'], 40, colors).map((r) => r.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.deepEqual(rows, ['  queued: run tests', '  queued: then commit']);
  });

  it('clips long messages to the width', () => {
    const [row] = queuedRows(['x'.repeat(100)], 30, colors);
    assert.equal(plainLen(row), 30);
    assert.match(row, /…/);
  });

  it('folds more than three into a count', () => {
    const rows = queuedRows(['a', 'b', 'c', 'd', 'e'], 40, colors).map((r) => r.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.deepEqual(rows, ['  queued: a', '  queued: b', '  queued: c', '  … 2 more queued']);
  });
});

describe('queuedRows hint', () => {
  it('adds an esc hint below the queued rows while a turn runs', () => {
    const rows = queuedRows(['a'], 40, colors, true).map((r) => r.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.deepEqual(rows, ['  queued: a', '  esc: interrupt and send now']);
  });

  it('shows no hint when nothing is queued', () => {
    assert.deepEqual(queuedRows([], 40, colors, true), []);
  });
});

describe('takeQueued', () => {
  it('joins the leading plain messages into one and removes them', () => {
    const q = ['stop', 'use sqlite instead', '/yolo', 'later'];
    assert.equal(takeQueued(q), 'stop\nuse sqlite instead');
    assert.deepEqual(q, ['/yolo', 'later']);
  });

  it('leaves a leading command or shell line for the loop to run', () => {
    const q = ['!ls', 'then this'];
    assert.equal(takeQueued(q), null);
    assert.deepEqual(q, ['!ls', 'then this']);
  });

  it('returns null for an empty queue', () => {
    assert.equal(takeQueued([]), null);
  });
});
