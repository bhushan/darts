import { readFileSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { linkIn } from './datadir.js';
import { printable } from './printable.js';

// What was typed into the input box, kept per project in .darts/history so
// the up arrow reaches messages from earlier runs. The file reads oldest
// first, one entry per line; in memory it is newest first, like
// readline's own history.
export const HISTORY_SIZE = 500;

function historyFile(cwd: string): string {
  return path.join(cwd, '.darts', 'history');
}

export function loadInputHistory(cwd: string): string[] {
  if (linkIn(cwd, 'history')) return [];
  try {
    const lines = printable(readFileSync(historyFile(cwd), 'utf8')).split('\n').filter((l) => l.trim() !== '');
    return lines.reverse().slice(0, HISTORY_SIZE);
  } catch {
    return [];
  }
}

export async function saveInputHistory(cwd: string, newestFirst: string[]): Promise<void> {
  const kept = newestFirst.filter((l) => l.trim() !== '' && !l.includes('\n')).slice(0, HISTORY_SIZE);
  if (linkIn(cwd, 'history')) return;
  const file = historyFile(cwd);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, kept.reverse().map((l) => l + '\n').join(''), { encoding: 'utf8', mode: 0o600 });
}
