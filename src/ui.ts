import { printable } from './printable.js';

const isTty = Boolean(process.stdout.isTTY);
const noColor = Boolean(process.env.NO_COLOR) || !isTty;

export interface Palette {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  yellow: (s: string) => string;
  magenta: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  italic: (s: string) => string;
  code: (s: string) => string;
  strike?: (s: string) => string;
}

// Each style ends with its own off code, never a full reset, so a style
// nested inside another leaves the outer one on. Where both share an off
// code (bold and dim: 22), the outer one is switched back on after it.
const wrap = (open: number, close: number) => (s: string): string =>
  `\x1b[${open}m${s.split(`\x1b[${close}m`).join(`\x1b[${close}m\x1b[${open}m`)}\x1b[${close}m`;

export function makePalette(color: boolean): Palette {
  if (!color) {
    const id = (s: string): string => s;
    return { bold: id, dim: id, cyan: id, yellow: id, magenta: id, green: id, red: id, italic: id, code: id, strike: id };
  }
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    cyan: wrap(36, 39),
    yellow: wrap(33, 39),
    magenta: wrap(35, 39),
    green: wrap(32, 39),
    red: wrap(31, 39),
    italic: wrap(3, 23),
    code: (s) => `\x1b[48;5;236m${s}\x1b[49m`,
    strike: wrap(9, 29),
  };
}

export const colorOn = !noColor;
export const colors: Palette = makePalette(!noColor);

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}

export interface StatusBarState {
  model: string;
  yolo: boolean;
  historyTokens: number;
  compactAt: number;
  sessionTokens: number;
  lastIn?: number;
  lastOut?: number;
  /** the part of lastIn the provider served from its cache */
  lastCached?: number;
  messages: number;
}

export const CONTEXT_CELLS = 10;

export function contextBar(pct: number, p: Palette): string {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * CONTEXT_CELLS);
  const bar = '▓'.repeat(filled) + '░'.repeat(CONTEXT_CELLS - filled);
  const color = clamped >= 85 ? p.red : clamped >= 60 ? p.yellow : p.green;
  return color(bar);
}

export function plainLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}

export function buildStatusBar(
  s: StatusBarState,
  p: Palette = colors,
  cols = Number.POSITIVE_INFINITY,
): string {
  const pct = s.compactAt > 0 ? Math.round((s.historyTokens / s.compactAt) * 100) : 0;
  const sep = p.dim(' · ');
  const parts: string[] = [
    p.cyan(p.bold(s.model)),
    s.yolo ? p.magenta('yolo') : p.yellow('confirm'),
    `${p.dim('ctx ')}${contextBar(pct, p)}${p.dim(` ${pct}%`)}`,
    p.dim(`${formatTokens(s.sessionTokens)} tok`),
  ];
  if (s.lastIn !== undefined || s.lastOut !== undefined) {
    const cached = s.lastIn && s.lastCached ? ` (${Math.round((s.lastCached / s.lastIn) * 100)}% cached)` : '';
    parts.push(p.dim(`↑${formatTokens(s.lastIn ?? 0)}${cached} ↓${formatTokens(s.lastOut ?? 0)}`));
  }
  parts.push(p.dim(`${s.messages} msg`));

  // Drop the least important parts until the bar fits on one line — a
  // wrapping bar would break the erase-in-place rendering.
  while (parts.length > 2 && plainLen(parts.join(sep)) > cols) parts.pop();

  if (parts.length > 1 && plainLen(parts.join(sep)) > cols) {
    const modeLen = plainLen(parts[1]) + plainLen(sep);
    const room = Math.max(1, cols - modeLen);
    const model = s.model.length > room ? s.model.slice(0, room - 1) + '…' : s.model;
    parts[0] = p.cyan(p.bold(model));
  }

  return parts.join(sep);
}

export function userBubble(text: string, p: Palette = colors): string {
  return `${p.bold(p.green('❯'))} ${text}`;
}

export function toolBrief(name: string, args: Record<string, unknown>): string {
  return printable(rawBrief(name, args)).replace(/\s+/g, ' ');
}

function rawBrief(name: string, args: Record<string, unknown>): string {
  const clipAt = 60;
  const clip = (s: string): string => (s.length > clipAt ? s.slice(0, clipAt) + '…' : s);
  switch (name) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_dir':
      return String(args.path ?? '');
    case 'bash':
      return clip(String(args.command ?? ''));
    case 'grep':
      return clip(`/${String(args.pattern ?? '')}/`);
    case 'glob':
      return clip(String(args.pattern ?? ''));
    case 'web_search':
      return clip(String(args.query ?? ''));
    case 'web_fetch':
      return clip(String(args.url ?? ''));
    case 'run_tasks':
      return clip((Array.isArray(args.tasks) ? args.tasks : []).map((t) => String(t?.name ?? '?')).join(', '));
    case 'computer_use': {
      const element = args.element === undefined ? undefined : `[${String(args.element)}]`;
      const parts = [args.action, args.app, element, args.url ?? args.text ?? args.keys ?? args.path ?? args.find];
      return clip(parts.filter((x) => x !== undefined).map(String).join(' '));
    }
    default:
      return clip(JSON.stringify(args));
  }
}

export function toolLine(
  name: string,
  args: Record<string, unknown>,
  p: Palette = colors,
  icon = '⚙',
): string {
  const brief = toolBrief(name, args);
  // the icon stays out of the dim: emoji keep their colour
  return `${icon} ${p.dim(`${name}${brief ? ' ' + brief : ''}`)}`;
}

export function gapFor(cursorRow: number, rows: number | undefined, blockLines = 2): number {
  if (!rows || rows <= 0) return 0;
  // The block's last line should land on the terminal's last row.
  return Math.max(0, rows - cursorRow - (blockLines - 1));
}

// Tracks cursor row/col as text (including ANSI escape sequences) is written,
// so the renderer can compute where things are without cursor-position
// round-trips through stdin (which would collide with readline input).
export class CursorTracker {
  row = 1;
  col = 1;
  columns: number;
  regionBottom = Number.POSITIVE_INFINITY;
  // lines the scroll region has scrolled so far: rows remembered by the
  // caller (a live spinner line) move up by the difference
  scrolls = 0;
  // set when the previous printable char overflowed the last column: the
  // line already wrapped, so a newline right after must not advance again
  private wrapped = false;

  constructor(columns: number = process.stdout.columns ?? 80) {
    this.columns = columns > 0 ? columns : 80;
  }

  // after a resize; the terminal reflows what it shows, so the caller
  // redraws everything anyway
  setColumns(columns: number): void {
    this.columns = columns > 0 ? columns : 80;
  }

  setRegionBottom(bottom: number): void {
    this.regionBottom = bottom;
  }

  write(text: string): void {
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\x1b') {
        // escapes that move the cursor clear a pending wrap (handled in
        // consumeEscape); non-moving ones like SGR resets must not
        i = this.consumeEscape(text, i);
        continue;
      }
      if (ch === '\n') {
        // a full-width line already wrapped onto this row; only advance when
        // it didn't. at the region bottom the region scrolls and we stay.
        if (!this.wrapped) {
          if (this.row !== this.regionBottom) this.row++;
          else this.scrolls++;
        }
        this.col = 1;
        this.wrapped = false;
      } else if (ch === '\r') {
        this.col = 1;
        this.wrapped = false;
      } else {
        this.col++;
        if (this.col > this.columns) {
          // a wrapped line at the region bottom scrolls the region, exactly
          // like an explicit newline there — the cursor stays put
          if (this.row !== this.regionBottom) this.row++;
          else this.scrolls++;
          this.col = 1;
          this.wrapped = true;
        } else {
          this.wrapped = false;
        }
      }
      i++;
    }
  }

  reset(): void {
    this.row = 1;
    this.col = 1;
    this.wrapped = false;
  }

  // Re-sync after something wrote to the terminal behind our back (a
  // command run with the terminal handed over).
  moveTo(row: number, col: number): void {
    this.row = row;
    this.col = col;
    this.wrapped = false;
  }

  private consumeEscape(text: string, start: number): number {
    let i = start + 1; // skip ESC
    if (text[i] !== '[') {
      return i < text.length ? i + 1 : i; // ESC + one char (e.g. ESC c)
    }
    i++; // skip '['
    let params = '';
    while (i < text.length && !/[A-Za-z@~]/.test(text[i])) {
      params += text[i];
      i++;
    }
    const final = text[i];
    if (final === undefined) return i;
    // cursor-positioning commands invalidate any pending wrap
    if ('ABCDdHfG'.includes(final)) this.wrapped = false;
    const n = params.includes(';') || params === '' ? 1 : parseInt(params, 10) || 1;
    switch (final) {
      case 'A':
        this.row = Math.max(1, this.row - n);
        break;
      case 'B':
        this.row += n;
        break;
      case 'C':
        this.col += n;
        break;
      case 'D':
        this.col = Math.max(1, this.col - n);
        break;
      case 'd':
        this.row = n; // vertical position absolute; the column is untouched
        break;
      case 'H':
      case 'f': {
        const [r, c] = params.split(';');
        this.row = r ? parseInt(r, 10) || 1 : 1;
        this.col = c ? parseInt(c, 10) || 1 : 1;
        break;
      }
      default:
        break; // K, J, etc. — no movement
    }
    return i + 1;
  }
}