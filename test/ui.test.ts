import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStatusBar,
  contextBar,
  formatTokens,
  gapFor,
  plainLen,
  toolBrief,
  toolLine,
  userBubble,
  CursorTracker,
} from '../src/ui.js';
import type { Palette, StatusBarState } from '../src/ui.js';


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

const baseState: StatusBarState = {
  model: 'test-model',
  yolo: false,
  historyTokens: 4000,
  compactAt: 16000,
  sessionTokens: 1234,
  messages: 8,
};

describe('formatTokens', () => {
  it('formats below and above 1000', () => {
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(999), '999');
    assert.equal(formatTokens(1000), '1k');
    assert.equal(formatTokens(1234), '1.2k');
    assert.equal(formatTokens(15_500), '16k');
    assert.equal(formatTokens(100_000), '100k');
  });
});

describe('contextBar', () => {
  it('fills proportionally', () => {
    const { p } = recordingPalette();
    assert.equal(contextBar(0, p), '░'.repeat(10));
    assert.equal(contextBar(50, p), '▓▓▓▓▓' + '░'.repeat(5));
    assert.equal(contextBar(100, p), '▓'.repeat(10));
    assert.equal(contextBar(150, p), '▓'.repeat(10));
  });

  it('colors by threshold', () => {
    const low = recordingPalette();
    contextBar(30, low.p);
    assert.ok(low.used.includes('green'));

    const mid = recordingPalette();
    contextBar(70, mid.p);
    assert.ok(mid.used.includes('yellow'));

    const high = recordingPalette();
    contextBar(90, high.p);
    assert.ok(high.used.includes('red'));
  });
});

describe('buildStatusBar', () => {
  it('includes model, mode, context, tokens, and message count', () => {
    const { p } = recordingPalette();
    const bar = buildStatusBar(baseState, p);
    assert.match(bar, /test-model/);
    assert.match(bar, /confirm/);
    assert.match(bar, /ctx/);
    assert.match(bar, /1\.2k tok/);
    assert.match(bar, /8 msg/);
    assert.match(bar, /25%/); // 4000 / 16000
  });

  it('shows yolo in magenta when enabled', () => {
    const { used, p } = recordingPalette();
    const bar = buildStatusBar({ ...baseState, yolo: true }, p);
    assert.match(bar, /yolo/);
    assert.ok(used.includes('magenta'));
    assert.ok(!used.includes('yellow'));
  });

  it('omits the per-turn delta when no usage is known', () => {
    const { p } = recordingPalette();
    assert.doesNotMatch(buildStatusBar(baseState, p), /↑/);
  });

  it('shows how much of the last prompt came from the cache', () => {
    const { p } = recordingPalette();
    assert.match(buildStatusBar({ ...baseState, lastIn: 1000, lastOut: 5, lastCached: 870 }, p), /\(87% cached\)/);
    assert.doesNotMatch(buildStatusBar({ ...baseState, lastIn: 1000, lastOut: 5, lastCached: 0 }, p), /cached/);
  });

  it('shows the per-turn delta when usage is known', () => {
    const { p } = recordingPalette();
    const bar = buildStatusBar({ ...baseState, lastIn: 1200, lastOut: 45 }, p);
    assert.match(bar, /↑1\.2k ↓45/);
  });
});

describe('toolBrief / toolLine', () => {
  it('shows the path for file tools', () => {
    assert.equal(toolBrief('read_file', { path: 'src/foo.ts' }), 'src/foo.ts');
    assert.equal(toolBrief('write_file', { path: 'a.txt', content: 'x' }), 'a.txt');
  });

  it('shows the command for bash', () => {
    assert.equal(toolBrief('bash', { command: 'npm test' }), 'npm test');
  });

  it('shows the pattern for grep', () => {
    assert.equal(toolBrief('grep', { pattern: 'foo' }), '/foo/');
  });

  it('shows the query, url or pattern for search tools', () => {
    assert.equal(toolBrief('web_search', { query: 'node readline' }), 'node readline');
    assert.equal(toolBrief('web_fetch', { url: 'https://example.com/a' }), 'https://example.com/a');
    assert.equal(toolBrief('glob', { pattern: '**/*.ts' }), '**/*.ts');
    assert.equal(toolBrief('computer_use', { action: 'look', app: 'Notes', find: 'due' }), 'look Notes due');
    assert.equal(toolBrief('computer_use', { action: 'click', element: 12 }), 'click [12]');
    assert.equal(toolBrief('run_tasks', { tasks: [{ name: 'music' }, { name: 'tests' }] }), 'music, tests');
  });

  it('falls back to clipped JSON for unknown tools', () => {
    const brief = toolBrief('plugin_x', { a: 'b'.repeat(100) });
    assert.ok(brief.length <= 61);
    assert.match(brief, /…$/);
  });

  it('toolLine prefixes the gear', () => {
    const { p } = recordingPalette();
    assert.match(toolLine('bash', { command: 'ls' }, p), /⚙ bash ls/);
  });

  it('toolLine shows the tool\'s own icon when it has one', () => {
    const { p } = recordingPalette();
    assert.match(toolLine('web_search', { query: 'x' }, p, '🌐'), /^🌐 web_search x$/);
  });
});

describe('gapFor', () => {
  it('anchors the block so its last line hits the bottom row', () => {
    assert.equal(gapFor(10, 24), 13); // 24 - 10 - 1
    assert.equal(gapFor(23, 24), 0);
    assert.equal(gapFor(30, 24), 0);
  });

  it('returns 0 without terminal size', () => {
    assert.equal(gapFor(5, undefined), 0);
  });

  it('respects a custom block height', () => {
    assert.equal(gapFor(10, 24, 4), 11); // 24 - 10 - 3
  });
});

describe('buildStatusBar fitting', () => {
  it('drops low-priority parts to fit narrow terminals', () => {
    const { p } = recordingPalette();
    const state: StatusBarState = {
      ...baseState,
      model: 'very-long-model-name-xyz',
      lastIn: 1200,
      lastOut: 45,
    };
    const full = buildStatusBar(state, p);
    assert.ok(plainLen(full) > 40);

    const narrow = buildStatusBar(state, p, 40);
    assert.ok(plainLen(narrow) <= 40);
    assert.match(narrow, /very-long-model-name-xyz/);
    assert.doesNotMatch(narrow, /↑/);
    assert.doesNotMatch(narrow, /ctx/);
  });

  it('truncates the model on absurdly narrow terminals', () => {
    const { p } = recordingPalette();
    const bar = buildStatusBar({ ...baseState, model: 'x'.repeat(200) }, p, 12);
    assert.ok(plainLen(bar) <= 12);
    assert.match(bar, /…/);
  });
});

describe('userBubble', () => {
  it('marks the message with a green bold chevron', () => {
    const { used, p } = recordingPalette();
    const bubble = userBubble('hi there', p);
    assert.match(bubble, /hi there/);
    assert.ok(used.includes('green'));
    assert.ok(used.includes('bold'));
  });
});

describe('CursorTracker', () => {
  it('moveTo sets the position and clears a pending wrap', () => {
    const t = new CursorTracker(4);
    t.write('abcd'); // full width: wrapped onto row 2
    t.moveTo(7, 3);
    assert.deepEqual([t.row, t.col], [7, 3]);
    t.write('\n'); // no pending wrap left, so the newline advances
    assert.deepEqual([t.row, t.col], [8, 1]);
  });

  it('counts newlines', () => {
    const t = new CursorTracker(80);
    t.write('abc\n');
    assert.equal(t.row, 2);
    assert.equal(t.col, 1);
    t.write('x');
    assert.equal(t.row, 2);
    assert.equal(t.col, 2);
  });

  it('wraps at the column limit', () => {
    const t = new CursorTracker(5);
    t.write('abcdef');
    assert.equal(t.row, 2);
    assert.equal(t.col, 2);
  });

  it('scrolls within the region at its bottom', () => {
    const t = new CursorTracker(80);
    t.setRegionBottom(3);
    t.write('a\nb\nc\n');
    assert.equal(t.row, 3); // third newline scrolled, cursor stayed
    t.write('d\ne\n');
    assert.equal(t.row, 3);
    assert.equal(t.col, 1);
  });

  it('a newline right after a full-width line does not add a blank row', () => {
    const t = new CursorTracker(5);
    t.write('abcde'); // exactly fills the width: the wrap lands on row 2
    assert.equal(t.row, 2);
    assert.equal(t.col, 1);
    t.write('\n'); // the wrap already advanced; the newline must not again
    assert.equal(t.row, 2);
    assert.equal(t.col, 1);
  });

  it('wrapping at the region bottom scrolls instead of descending', () => {
    const t = new CursorTracker(5);
    t.setRegionBottom(3);
    t.write('a\nb\nc');
    assert.equal(t.row, 3); // at the region bottom
    t.write('abcdefg'); // wraps mid-line: the region scrolls, row stays
    assert.equal(t.row, 3);
    assert.equal(t.col, 4);
  });

  it('falls back to 80 columns when the terminal reports none', () => {
    const t = new CursorTracker(0);
    t.write('ab');
    assert.equal(t.row, 1);
    assert.equal(t.col, 3);
  });

  it('handles carriage return', () => {
    const t = new CursorTracker(80);
    t.write('abc\r');
    assert.equal(t.col, 1);
  });

  it('tracks cursor movement escapes', () => {
    const t = new CursorTracker(80);
    t.write('a\nb\nc');
    assert.equal(t.row, 3);
    t.write('\x1b[1A');
    assert.equal(t.row, 2);
    t.write('\x1b[2B');
    assert.equal(t.row, 4);
    t.write('\x1b[3C');
    assert.equal(t.col, 5);
    t.write('\x1b[1D');
    assert.equal(t.col, 4);
  });

  it('jumps to an absolute row with vertical position absolute', () => {
    const t = new CursorTracker(80);
    t.write('a\nb\nc');
    assert.equal(t.row, 3);
    t.col = 9;
    t.write('\x1b[5d');
    assert.equal(t.row, 5);
    assert.equal(t.col, 9, 'the column is untouched by the row jump');
    t.write('\r');
    assert.equal(t.col, 1);
  });

  it('treats clear-line as no movement', () => {
    const t = new CursorTracker(80);
    t.write('hello');
    const before = { row: t.row, col: t.col };
    t.write('\x1b[2K');
    assert.deepEqual({ row: t.row, col: t.col }, before);
  });

  it('takes a new width after a resize', () => {
    const t = new CursorTracker(80);
    t.setColumns(5);
    assert.equal(t.columns, 5);
    t.write('abcdef');
    assert.deepEqual([t.row, t.col], [2, 2]);
    t.setColumns(0); // a terminal reporting no width keeps the 80 fallback
    assert.equal(t.columns, 80);
  });

  it('counts the lines the region scrolled', () => {
    const t = new CursorTracker(5);
    t.setRegionBottom(3);
    t.write('a\nb\n');
    assert.equal(t.scrolls, 0);
    t.write('c\nd\n'); // two newlines at the bottom row
    assert.equal(t.scrolls, 2);
    t.write('abcdefg'); // a wrap at the bottom scrolls too
    assert.equal(t.scrolls, 3);
  });

  it('resets to the top', () => {
    const t = new CursorTracker(80);
    t.write('a\nb\n');
    t.reset();
    assert.equal(t.row, 1);
    assert.equal(t.col, 1);
  });
});
describe('palette nesting', () => {
  it('ends each style with its own off code, so outer styles survive', async () => {
    const { makePalette } = await import('../src/ui.js');
    const colors = makePalette(true);
    assert.equal(colors.bold('a' + colors.italic('b') + 'c'), '\x1b[1ma\x1b[3mb\x1b[23mc\x1b[22m');
    assert.equal(colors.bold('a' + colors.dim('b') + 'c'), '\x1b[1ma\x1b[2mb\x1b[22m\x1b[1mc\x1b[22m');
  });
});
