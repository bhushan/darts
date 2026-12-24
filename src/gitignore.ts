// .darts/ holds conversations and command output, which can contain secrets,
// so in a git project it is always ignored.

import { execFile } from 'node:child_process';
import { appendFile, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

/** Exit code and output; code is null when git can't be run. */
function git(cwd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = execFile('git', args, { cwd }, (_err, out) => resolve({ code: child.exitCode, out }));
  });
}

/** Adds .darts/ to the repo root's .gitignore unless git ignores it already; true if it did. */
export async function ignoreDataDir(cwd: string): Promise<boolean> {
  // 0: ignored (a global ignore file counts), 1: not ignored, else: not a repo.
  // --no-index: a tracked file in there must not make it look unignored.
  if ((await git(cwd, ['check-ignore', '-q', '--no-index', '.darts/'])).code !== 1) return false;
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  const root = top.out.replace(/\r?\n$/, '');
  if (top.code !== 0 || !root) return false;
  const file = path.join(root, '.gitignore');
  try {
    // a link would lead the change to a file outside the project
    if ((await lstat(file).catch(() => null))?.isSymbolicLink()) return false;
    const before = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    await appendFile(file, `${before === '' || before.endsWith('\n') ? '' : '\n'}.darts/\n`);
    return true;
  } catch {
    return false; // a read-only project
  }
}
