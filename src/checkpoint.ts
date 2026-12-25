// /undo: each turn remembers how the files it changed looked before, so the
// user can put them back. Only write_file and edit_file report changes;
// what a bash command does is not tracked.

import { promises as fs } from 'node:fs';
import path from 'node:path';

/** How many turns /undo can reach back; older copies are dropped to bound memory. */
export const UNDO_DEPTH = 20;

export interface Undone {
  files: string[];
  failed: { file: string; reason: string }[];
}

export class Checkpoints {
  // newest last; null = the file did not exist before the turn
  private turns: Map<string, Buffer | null>[] = [];

  /** Starts a new turn. */
  begin(): void {
    this.turns.push(new Map());
    if (this.turns.length > UNDO_DEPTH) this.turns.shift();
  }

  /** Keeps the file's current content, once per turn, before it is changed. Throws if it can't: don't change it then. */
  async remember(file: string): Promise<void> {
    if (this.turns.length === 0) this.begin();
    const turn = this.turns[this.turns.length - 1];
    if (turn.has(file)) return;
    let before: Buffer | null; // bytes: not every file is UTF-8
    try {
      before = await fs.readFile(file);
    } catch (err) {
      // unreadable is not the same as new: undo would delete it
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      before = null;
    }
    // another task may have got here first, before either changed the file
    if (!turn.has(file)) turn.set(file, before);
  }

  /** Restores the newest turn that changed files, or null if none. Files that fail stay for another try. */
  async undo(): Promise<Undone | null> {
    while (this.turns.length > 0) {
      const turn = this.turns.pop()!;
      if (turn.size === 0) continue;
      const done: Undone = { files: [], failed: [] };
      for (const [file, before] of turn) {
        try {
          if (before === null) await fs.rm(file, { force: true });
          else await fs.writeFile(file, before);
          turn.delete(file);
          done.files.push(file);
        } catch (err) {
          done.failed.push({ file, reason: (err as Error).message });
        }
      }
      if (turn.size > 0) this.turns.push(turn);
      return done;
    }
    return null;
  }

  clear(): void {
    this.turns = [];
  }
}

/** The message added to history so the model knows its edits are gone. */
export function undoNote(files: string[], cwd: string): string {
  const shown = files.map((f) => {
    const rel = path.relative(cwd, f);
    return rel.startsWith('..') || path.isAbsolute(rel) ? f : rel;
  });
  return `[The user ran /undo and undid your file changes from the last turn that made any. These files are back to how they were before it: ${shown.join(', ')}. Effects of bash commands were not undone. Read a file again before you edit it.]`;
}
