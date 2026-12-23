import type { Palette } from './ui.js';
import type { Command } from './commands.js';

// The bordered prompt box: a bottom-anchored frame around the input line.
// Text wraps inside the frame (hard wrap at the text width, so the echo and
// the redraw agree on line breaks); the frame grows upward as it wraps.

// Columns available for text inside a box of `width`: border, space,
// prompt, space on the left; margin and border on the right.
export function boxTextWidth(width: number): number {
  return Math.max(1, width - 6);
}

export function wrapInput(text: string, width: number): string[] {
  if (text === '') return [''];
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
  return lines;
}

// `shell`: the input starts with '!' and will run as a shell command; the
// frame and prompt turn red so that never happens by accident.
const frame = (p: Palette, shell: boolean) => (shell ? p.red : p.dim);

export function boxTop(label: string, width: number, p: Palette, shell = false): string {
  if (width < 2) return frame(p, shell)('╭');
  const available = width - 2;
  // A label needs corner, dash, two spaces and at least one dash to fit.
  let body: string;
  if (label !== '' && available >= 5) {
    let name = label;
    const maxLabel = available - 4;
    if (name.length > maxLabel) name = name.slice(0, Math.max(0, maxLabel)) + '…';
    const dashes = Math.max(0, available - 3 - name.length);
    body = `─ ${name} ${'─'.repeat(dashes)}`;
  } else {
    body = '─'.repeat(available);
  }
  return frame(p, shell)(`╭${body}╮`);
}

// A leading '/' (a command) or '!' (a shell command) is drawn in the
// prompt's place instead of ❯, and left out of the text after it. Display
// only: the line itself keeps the character.
export type PromptMark = '❯' | '/' | '!';

export function promptMark(line: string): { mark: PromptMark; text: string } {
  if (line.startsWith('/') || line.startsWith('!')) {
    return { mark: line[0] as PromptMark, text: line.slice(1) };
  }
  return { mark: '❯', text: line };
}

export function boxContentRow(
  line: string,
  width: number,
  p: Palette,
  first: boolean,
  shell = false,
  mark: PromptMark = '❯',
): string {
  const tw = boxTextWidth(width);
  const text = line.length > tw ? line.slice(0, tw) : line.padEnd(tw);
  const color = shell ? p.red : mark === '/' ? p.cyan : p.green;
  const prompt = first ? p.bold(color(mark)) : ' ';
  const side = frame(p, shell)('│');
  return `${side} ${prompt} ${text} ${side}`;
}

export function boxBottom(width: number, p: Palette, shell = false): string {
  return frame(p, shell)(`╰${'─'.repeat(Math.max(0, width - 2))}╯`);
}

export function renderBox(text: string, width: number, label: string, p: Palette): string[] {
  const lines = wrapInput(text, boxTextWidth(width));
  return [
    boxTop(label, width, p),
    ...lines.map((line, i) => boxContentRow(line, width, p, i === 0)),
    boxBottom(width, p),
  ];
}

// Where the cursor belongs after the text: the last wrapped row and the
// column just past the final character (the text starts at column 5).
export function cursorInBox(text: string, width: number): { row: number; col: number } {
  const lines = wrapInput(text, boxTextWidth(width));
  return { row: lines.length - 1, col: 5 + lines[lines.length - 1].length };
}

export interface BoxGeometry {
  topRow: number;
  contentRows: number[];
  bottomRow: number;
}

// The frame is anchored at the bottom and grows upward with its content.
export function boxGeometry(bottomRow: number, contentLines: number): BoxGeometry {
  const n = Math.max(1, contentLines);
  const contentRows: number[] = [];
  for (let i = 0; i < n; i++) contentRows.push(bottomRow - n + i);
  return { topRow: bottomRow - n - 1, contentRows, bottomRow };
}

// Command hints shown above the box while the input starts with '/': one
// row per command — an indent, the name padded to a common column, and the
// help text truncated to whatever width is left.
export function hintRows(commands: Command[], width: number, p: Palette): string[] {
  if (commands.length === 0) return [];
  const indent = 2;
  const room = Math.max(0, width - indent);
  const nameCol = Math.min(Math.max(...commands.map((c) => c.name.length)) + 2, room);
  const avail = room - nameCol;
  return commands.map((c) => {
    const name = c.name.slice(0, nameCol).padEnd(nameCol);
    let help = '';
    if (avail > 0) {
      help = c.help.length > avail ? c.help.slice(0, Math.max(1, avail - 1)) + '…' : c.help;
    }
    return p.dim(' '.repeat(indent)) + p.cyan(name) + p.dim(help);
  });
}
// Messages typed while a turn runs, shown above the box until they run:
// one dim row each, clipped to the width; past three, a count.
// `busy`: a turn is running, so Esc can send them now.
export function queuedRows(queued: string[], width: number, p: Palette, busy = false): string[] {
  const max = 3;
  const room = Math.max(1, width - 2);
  const row = (s: string): string => {
    const text = s.length > room ? s.slice(0, Math.max(0, room - 1)) + '…' : s;
    return p.dim(`  ${text}`);
  };
  const rows = queued.slice(0, queued.length > max ? max : queued.length).map((q) => row(`queued: ${q}`));
  if (queued.length > max) rows.push(row(`… ${queued.length - max} more queued`));
  if (busy && rows.length > 0) rows.push(row('esc: interrupt and send now'));
  return rows;
}

// After an interrupt, the plain messages at the front of the queue are the
// steer: they go to the model together, as one message. A leading /command
// or !command stays queued for the REPL loop to run as usual.
export function takeQueued(queue: string[]): string | null {
  let n = 0;
  while (n < queue.length && !/^\s*[/!]/.test(queue[n])) n++;
  const taken = queue.splice(0, n).map((q) => q.trim()).filter((q) => q !== '');
  return taken.length > 0 ? taken.join('\n') : null;
}
