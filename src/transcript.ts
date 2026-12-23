import { plainLen } from './ui.js';

// What the transcript shows, kept so it can be drawn again after a resize:
// the terminal reflows its screen on a resize, which breaks the rows darts
// remembers, so darts clears the screen and redraws the tail from here.

export interface LiveLine {
  text: string;
  done: boolean;
  /** the user said no: drawn with a cross instead of a check */
  declined?: boolean;
}

// A model answer kept as markdown source, drawn again at the new width
// (tables and rules are laid out for the width they were drawn at).
// `closed` once its renderer was flushed: until then the renderer may be
// holding back a partial line or table that isn't on screen yet.
interface MdBlock {
  md: string;
  closed: boolean;
}

export type RenderMarkdown = (src: string, closed: boolean, width: number) => string;

type Entry = string | LiveLine | MdBlock;

const isMd = (e: Entry): e is MdBlock => typeof e !== 'string' && 'md' in e;

// Marks where the running live line starts in tail(): the caller draws
// its spinner there.
export const LIVE_MARK = '\u0000';

// Keeps SGR (colours); drops every other escape (cursor moves, erases)
// and carriage returns.
const strip = (s: string): string =>
  s.replace(/\x1b\[[0-9;?]*[A-Za-ln-z@~]/g, '').replace(/\x1b[^[]/g, '').replace(/\r/g, '');

export class Transcript {
  private entries: Entry[] = [];
  private size = 0;

  constructor(
    private readonly cap = 512 * 1024,
    private readonly doneIcon = '✔',
    private readonly renderMd: RenderMarkdown = (src) => src,
    private readonly declinedIcon = '✘',
  ) {}

  markdown(src: string): void {
    if (!src) return;
    const last = this.entries.at(-1);
    if (last !== undefined && isMd(last) && !last.closed) last.md += src;
    else this.entries.push({ md: src, closed: false });
    this.size += src.length;
    this.trim();
  }

  closeMarkdown(): void {
    const last = this.entries.at(-1);
    if (last !== undefined && isMd(last)) last.closed = true;
  }

  add(text: string): void {
    const s = strip(text);
    if (!s) return;
    const last = this.entries.at(-1);
    if (typeof last === 'string') this.entries[this.entries.length - 1] = last + s;
    else this.entries.push(s);
    this.size += s.length;
    this.trim();
  }

  live(text: string): LiveLine {
    const line: LiveLine = { text, done: false };
    this.entries.push(line);
    this.size += text.length;
    return line;
  }

  clear(): void {
    this.entries = [];
    this.size = 0;
  }

  // The end of the transcript that fits in `rows` rows of `columns`
  // columns; the last (open) line counts as one row even when empty.
  tail(columns: number, rows: number): { text: string } {
    const full = this.entries
      .map((e) => {
        if (typeof e === 'string') return e;
        if (isMd(e)) return this.renderMd(e.md, e.closed, columns);
        if (!e.done) return LIVE_MARK + e.text;
        return `${e.declined ? this.declinedIcon : this.doneIcon} ${e.text}`;
      })
      .join('');
    const lines = full.split('\n');
    let used = 0;
    let start = lines.length;
    while (start > 0) {
      const len = plainLen(lines[start - 1].replace(LIVE_MARK, ''));
      const h = Math.max(1, Math.ceil(len / columns));
      if (used + h > rows) break;
      used += h;
      start--;
    }
    return { text: lines.slice(start).join('\n') };
  }

  private trim(): void {
    while (this.size > this.cap && this.entries.length > 0) {
      const first = this.entries[0];
      if (typeof first !== 'string') {
        this.entries.shift();
        this.size -= isMd(first) ? first.md.length : first.text.length;
        continue;
      }
      // drop whole lines from the front
      const over = this.size - this.cap;
      const cut = first.indexOf('\n', over - 1);
      if (cut === -1) {
        this.entries.shift();
        this.size -= first.length;
      } else {
        this.entries[0] = first.slice(cut + 1);
        this.size -= cut + 1;
      }
    }
  }
}
