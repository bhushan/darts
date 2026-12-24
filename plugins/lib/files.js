// Shared by the file tools: paths, and the directory walk behind grep and glob.

import { promises as fs } from 'node:fs';
import path from 'node:path';

/** @typedef {import('../../src/types.js').RunContext} RunContext */

// .darts holds darts' own sessions and saved outputs: a search that found
// those would feed the conversation back to itself.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.darts']);

// the order localeCompare gives, several times faster
const { compare } = new Intl.Collator();

/** @param {RunContext} ctx @param {unknown} p */
export function resolvePath(ctx, p) {
  return path.resolve(ctx.settings.cwd, String(p ?? '.'));
}

/** @param {string} s @param {number} max */
export function truncateOutput(s, max) {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated ${s.length - max} bytes]`;
}

/** @param {string} dir */
const list = (dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => null);

/**
 * Every file under `root`, in sorted order. A directory's subdirectories are
 * read ahead all at once, so the walk rarely waits for the disk. Unreadable
 * directories are reported through `onSkip`.
 * @param {string} root
 * @param {{ signal?: AbortSignal, onSkip?: (dir: string) => void }} [opts]
 * @param {ReturnType<typeof list>} [listing]
 * @returns {AsyncGenerator<string, void, void>}
 */
export async function* walkFiles(root, opts = {}, listing = list(root)) {
  const entries = await listing;
  if (!entries) {
    opts.onSkip?.(root);
    return;
  }
  entries.sort((a, b) => compare(a.name, b.name));
  /** @type {Map<string, ReturnType<typeof list>>} */
  const ahead = new Map();
  for (const e of entries) {
    if (e.isDirectory() && !SKIP_DIRS.has(e.name)) ahead.set(e.name, list(path.join(root, e.name)));
  }
  for (const e of entries) {
    if (opts.signal?.aborted) return;
    const full = path.join(root, e.name);
    const sub = ahead.get(e.name);
    if (sub) yield* walkFiles(full, opts, sub);
    else if (!e.isDirectory()) yield full;
  }
}
