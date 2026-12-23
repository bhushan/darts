import type { Palette } from './ui.js';
import { plainLen } from './ui.js';
import { makeHighlighter } from './highlight.js';
import type { CodeRenderer } from './highlight.js';

const FENCE = /^(```|~~~)(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const SGR = /\x1b\[[0-9;]*m/g;

type Align = 'left' | 'right' | 'center';

// Cells of a table row: outer pipes optional, \| is a literal pipe.
function cellsOf(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function pad(s: string, width: number, align: Align): string {
  const room = Math.max(0, width - plainLen(s));
  if (align === 'right') return ' '.repeat(room) + s;
  if (align === 'center') return ' '.repeat(Math.floor(room / 2)) + s + ' '.repeat(Math.ceil(room / 2));
  return s + ' '.repeat(room);
}

// Splits a styled string into tokens: escape sequences and single characters.
function tokens(s: string): string[] {
  return s.match(/\x1b\[[0-9;]*m|[\s\S]/gu) ?? [];
}

/**
 * Wraps a string that may hold colour escapes to `width` visible columns,
 * at spaces where it can. A line that ends inside a style is reset, and the
 * next one starts with the styles in force again.
 */
export function wrapStyled(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const raw: string[] = [];
  let line = '';
  let len = 0;
  for (const word of s.split(' ')) {
    const wlen = plainLen(word);
    if (len > 0 && len + 1 + wlen <= w) {
      line += ' ' + word;
      len += 1 + wlen;
      continue;
    }
    if (len > 0) {
      raw.push(line);
      line = '';
      len = 0;
    }
    if (wlen <= w) {
      line = word;
      len = wlen;
      continue;
    }
    // a word wider than the column: break it
    for (const t of tokens(word)) {
      if (t.startsWith('\x1b')) {
        line += t;
        continue;
      }
      if (len === w) {
        raw.push(line);
        line = '';
        len = 0;
      }
      line += t;
      len++;
    }
  }
  raw.push(line);
  // carry styles over line breaks
  let active: string[] = [];
  return raw.map((l) => {
    const prefix = active.join('');
    for (const esc of l.match(SGR) ?? []) {
      if (esc === '\x1b[0m' || esc === '\x1b[m') active = [];
      else active.push(esc);
    }
    // closing codes cancel what they close; if every open has a close, nothing is active
    const opens = active.filter((e) => !/^\x1b\[(2[2-9]|39|49)m$/.test(e)).length;
    const closes = active.length - opens;
    const open = opens > closes;
    return prefix + l + (open ? '\x1b[0m' : '');
  });
}

// Renders a terminal-friendly subset of markdown from a streamed delta
// stream. Lines render when their newline arrives, so nothing half-styled
// flickers mid-stream. renderLine returns null for lines swallowed whole
// (fence markers), which also removes their newline. Code blocks are
// highlighted (src/highlight.ts) and set off by a blank line on each side —
// never doubled when the block already follows a blank line.
//
// Tables need every row before any can be drawn (column widths), so a line
// with a pipe is held until the next one shows whether a table starts, and
// a table is drawn when the first line after it arrives.
export class MarkdownRenderer {
  private buf = '';
  private inCode = false;
  // the last rendered line was blank — the fence spacer must not double up
  private blank = false;
  private codeRender: CodeRenderer = (s) => s;
  // a line with a pipe, held until we know whether it heads a table
  private candidate: string | null = null;
  private table: string[] | null = null;

  constructor(
    private p: Palette,
    private width: () => number = () => 80,
  ) {}

  push(text: string): string {
    let out = '';
    for (const ch of text) {
      if (ch === '\n') {
        const line = this.feed(this.buf);
        this.buf = '';
        if (line !== null) out += line + '\n';
      } else {
        this.buf += ch;
      }
    }
    return out;
  }

  flush(): string {
    const parts: string[] = [];
    if (this.buf !== '') {
      const line = this.feed(this.buf);
      if (line !== null) parts.push(line);
    }
    this.buf = '';
    const held = this.release();
    if (held !== null) parts.push(held);
    this.inCode = false;
    return parts.length > 0 ? parts.join('\n') + '\n' : '';
  }

  // Draws whatever is held back: a pending table or a candidate line.
  private release(): string | null {
    if (this.table) {
      const t = this.renderTable(this.table);
      this.table = null;
      this.blank = false;
      return t;
    }
    if (this.candidate !== null) {
      const c = this.candidate;
      this.candidate = null;
      return this.renderLine(c);
    }
    return null;
  }

  private feed(raw: string): string | null {
    if (this.inCode) return this.renderLine(raw);
    if (this.table) {
      if (raw.includes('|') && raw.trim() !== '') {
        this.table.push(raw);
        return null;
      }
      return join(this.release(), this.feed(raw));
    }
    if (this.candidate !== null) {
      const head = this.candidate;
      if (SEPARATOR.test(raw) && raw.includes('|') && cellsOf(raw).length === cellsOf(head).length) {
        this.candidate = null;
        this.table = [head, raw];
        return null;
      }
      return join(this.release(), this.feed(raw));
    }
    if (raw.includes('|') && !FENCE.test(raw)) {
      this.candidate = raw;
      return null;
    }
    return this.renderLine(raw);
  }

  private renderLine(raw: string): string | null {
    const line = this.render(raw);
    // remember whether the line just rendered was blank, so the fence
    // spacers on the next block don't stack two blank lines
    if (line === '') this.blank = true;
    else if (line !== null) this.blank = false;
    return line;
  }

  private render(raw: string): string | null {
    const p = this.p;
    const fence = raw.match(FENCE);
    if (this.inCode) {
      if (fence) {
        this.inCode = false;
        return this.blank ? null : '';
      }
      return p.dim('│ ') + this.codeRender(raw);
    }
    if (fence) {
      this.inCode = true;
      const info = fence[2].trim().toLowerCase().split(/\s+/)[0];
      this.codeRender = makeHighlighter(info, p);
      return this.blank ? null : '';
    }
    const heading = raw.match(HEADING);
    if (heading) return p.bold(p.cyan(this.inline(heading[2])));
    if (RULE.test(raw)) return p.dim('─'.repeat(Math.max(1, Math.min(this.width(), 80))));
    const quote = raw.match(QUOTE);
    if (quote) return p.dim('▎ ') + this.inline(quote[1]);
    const list = raw.match(LIST);
    if (list) {
      const [, indent, marker, rest] = list;
      const task = rest.match(TASK);
      if (task && !/\d/.test(marker)) return indent + (task[1] === ' ' ? '☐' : '☑') + ' ' + this.inline(task[2]);
      const shown = /\d/.test(marker) ? marker : '•';
      return indent + p.dim(shown) + ' ' + this.inline(rest);
    }
    return this.inline(raw);
  }

  private inline(s: string): string {
    const p = this.p;
    // Code spans, escaped characters, links and bare URLs are set aside
    // first, so emphasis markers inside them are never touched.
    const held: string[] = [];
    const hold = (rendered: string): string => `\uE000${held.push(rendered) - 1}\uE001`;
    let out = s
      .replace(/`([^`]+)`/g, (_, c: string) => hold(p.code(c)))
      .replace(/\\([\\`*_~|[\]()#>!-])/g, (_, c: string) => hold(c))
      .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, text: string, url: string) =>
        hold(text === url ? p.cyan(url) : p.cyan(this.inline(text)) + p.dim(` (${url})`)),
      )
      .replace(/<?(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])>?/g, (_, url: string) => hold(p.cyan(url)));
    out = out
      .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, (_, t: string) => p.bold(p.italic(t)))
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, (_, t: string) => p.bold(t))
      .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, (_, t: string) => p.bold(t))
      .replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (_, t: string) => p.italic(t))
      .replace(/(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])/g, (_, t: string) => p.italic(t))
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, (_, t: string) => (p.strike ? p.strike(t) : t));
    // held pieces can hold others (a link's text), so restore until none are left
    while (/\uE000\d+\uE001/.test(out)) {
      out = out.replace(/\uE000(\d+)\uE001/g, (_, i: string) => held[Number(i)]);
    }
    return out;
  }

  private renderTable(lines: string[]): string {
    const p = this.p;
    const header = cellsOf(lines[0]);
    const n = header.length;
    const aligns: Align[] = cellsOf(lines[1]).map((c) =>
      c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left',
    );
    const rows = lines.slice(2).map((l) => {
      const cells = cellsOf(l).slice(0, n);
      while (cells.length < n) cells.push('');
      return cells;
    });
    const styled = [header.map((c) => p.bold(this.inline(c))), ...rows.map((r) => r.map((c) => this.inline(c)))];
    const widths = header.map((_, i) => Math.max(1, ...styled.map((r) => plainLen(r[i]))));
    // shrink the widest columns until the table fits the terminal
    const room = this.width() - (3 * n + 1);
    while (widths.reduce((a, b) => a + b, 0) > room) {
      const widest = widths.indexOf(Math.max(...widths));
      if (widths[widest] <= 3) break;
      widths[widest]--;
    }
    const rule = (l: string, m: string, r: string): string =>
      p.dim(l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
    const bar = p.dim('│');
    const drawRow = (cells: string[]): string[] => {
      const wrapped = cells.map((c, i) => wrapStyled(c, widths[i]));
      const height = Math.max(...wrapped.map((w) => w.length));
      const out: string[] = [];
      for (let k = 0; k < height; k++) {
        const parts = wrapped.map((w, i) => pad(w[k] ?? '', widths[i], aligns[i] ?? 'left'));
        out.push(`${bar} ${parts.join(` ${bar} `)} ${bar}`);
      }
      return out;
    };
    return [
      rule('┌', '┬', '┐'),
      ...drawRow(styled[0]),
      rule('├', '┼', '┤'),
      ...styled.slice(1).flatMap(drawRow),
      rule('└', '┴', '┘'),
    ].join('\n');
  }
}

function join(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return `${a}\n${b}`;
}
