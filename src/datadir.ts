// A project's .darts/ folder. Git keeps symbolic links, so a cloned project can
// bring one along that leads to the user's own files: darts never reads, writes
// or deletes through a link in there.

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isLink = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false; // not there yet
  }
};

/** The first link on the way to a path in .darts/, or null. In the home folder it is the user's own. */
export function linkIn(cwd: string, ...parts: string[]): string | null {
  if (path.resolve(cwd) === os.homedir()) return null;
  let at = cwd;
  for (const part of ['.darts', ...parts.flatMap((p) => p.split(path.sep))]) {
    at = path.join(at, part);
    if (isLink(at)) return path.relative(cwd, at);
  }
  return null;
}

/** What to tell the user at startup: the links darts will not follow. */
export function dataLinks(cwd: string): string[] {
  const found = [['sessions'], ['outputs'], ['session.json'], ['current'], ['history']].map((p) => linkIn(cwd, ...p));
  return [...new Set(found.filter((f) => f !== null))];
}

/** Where a path really leads, if a link takes it out of the folder. */
export function leadsOutside(cwd: string, file: string): string | null {
  const root = realpathSync(cwd);
  const lexical = path.resolve(cwd, file);
  const inside = (dir: string, p: string): boolean => p === dir || p.startsWith(dir + path.sep);
  if (!inside(path.resolve(cwd), lexical)) return null; // the path itself says so
  let at = lexical;
  let rest = '';
  for (let hops = 0; hops < 40; hops++) {
    try {
      const real = path.join(realpathSync(at), rest);
      return inside(root, real) ? null : real;
    } catch {
      // not there: a link to a file still to be created, or a new file or folder
      if (isLink(at)) at = path.resolve(realpathSync(path.dirname(at)), readlinkSync(at));
      else {
        rest = path.join(path.basename(at), rest);
        at = path.dirname(at);
      }
    }
  }
  return 'a loop of links';
}
