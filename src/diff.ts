import { printable } from './printable.js';
import type { Palette } from './ui.js';

// Preview of an edit_file change: removed lines in red, added lines in
// green. Capped so a huge replacement doesn't flood the transcript — the
// short side of the budget goes to whichever side has fewer lines, and a
// dim note reports what was left out.
export function editDiff(oldStr: string, newStr: string, maxLines: number, p: Palette): string[] {
  const oldLines = printable(oldStr).split('\n');
  const newLines = printable(newStr).split('\n');
  const shownOld = oldLines.slice(0, Math.ceil(maxLines / 2));
  const shownNew = newLines.slice(0, Math.max(0, maxLines - shownOld.length));
  const omitted = oldLines.length - shownOld.length + newLines.length - shownNew.length;
  const lines = [
    ...shownOld.map((l) => p.red(`- ${l}`)),
    ...shownNew.map((l) => p.green(`+ ${l}`)),
  ];
  if (omitted > 0) lines.push(p.dim(`… +${omitted} more`));
  return lines;
}

// Preview of a write_file payload: a new file is all additions, so every
// line renders green. Capped like editDiff, with a dim remainder note.
export function writePreview(content: string, maxLines: number, p: Palette): string[] {
  const all = printable(content).split('\n');
  const shown = all.slice(0, maxLines);
  const omitted = all.length - shown.length;
  const lines = shown.map((l) => p.green(`+ ${l}`));
  if (omitted > 0) lines.push(p.dim(`… +${omitted} more`));
  return lines;
}