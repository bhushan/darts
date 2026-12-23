import type { Palette } from './ui.js';
import { plainLen } from './ui.js';

// The Yes/No toggle shown for "Run?". It starts on No; arrows (and tab)
// move between the two, enter takes the highlighted one, y and n answer at
// once, escape is no.

export interface Key {
  name?: string;
  shift?: boolean;
}

export function confirmKey(choice: boolean, key: Key | undefined): { choice: boolean; done: boolean } {
  switch (key?.name) {
    case 'left':
    case 'up':
      return { choice: true, done: false };
    case 'right':
    case 'down':
      return { choice: false, done: false };
    case 'tab':
      return { choice: !choice, done: false };
    case 'y':
      return { choice: true, done: true };
    case 'n':
    case 'escape':
      return { choice: false, done: true };
    case 'return':
    case 'enter':
      return { choice, done: true };
    default:
      return { choice, done: false };
  }
}

export function confirmLine(choice: boolean, p: Palette, width: number): string {
  const opt = (label: string, on: boolean): string =>
    on ? p.bold(p.cyan(`❯ ${label}`)) : p.dim(`  ${label}`);
  const line = `Run? ${opt('Yes', choice)}  ${opt('No', !choice)}`;
  const hint = p.dim('   ←/→ choose · enter · y/n');
  return plainLen(line + hint) < width ? line + hint : line;
}
