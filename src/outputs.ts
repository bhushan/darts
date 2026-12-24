// Text too long to keep in the conversation goes to .darts/outputs/, and the
// conversation keeps the path: the model can grep it or read it in parts, so
// shortening the context never loses anything for good.

import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { OutputFile } from './types.js';

const DIR = path.join('.darts', 'outputs');
const KEEP_MS = 30 * 24 * 60 * 60_000;
/** A runaway command must not fill the disk. */
const STREAM_MAX_CHARS = 50_000_000;

const ready = new Map<string, Promise<void>>();

function prepare(cwd: string): Promise<void> {
  const dir = path.join(cwd, DIR);
  let p = ready.get(dir);
  if (!p) {
    p = (async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      // command output can hold secrets: keep it out of the user's commits
      await writeFile(path.join(dir, '.gitignore'), '*\n');
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.txt')) continue;
        const file = path.join(dir, name);
        if (Date.now() - (await stat(file)).mtimeMs > KEEP_MS) await rm(file, { force: true });
      }
    })();
    ready.set(dir, p);
    p.catch(() => ready.delete(dir));
  }
  return p;
}

const relative = (name: string): string => `${DIR.split(path.sep).join('/')}/${name}`;

/** Saves text under a name made from its content; the path relative to cwd, or null if it can't be written. */
export async function saveOutput(cwd: string, text: string): Promise<string | null> {
  const name = `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.txt`;
  try {
    await prepare(cwd);
    await writeFile(path.join(cwd, DIR, name), text, { mode: 0o600 });
    return relative(name);
  } catch {
    return null;
  }
}

/** A file to stream output into while a tool runs. */
export function openOutput(cwd: string): OutputFile {
  const name = `${randomUUID()}.txt`;
  let size = 0;
  let closing: Promise<string | null> | undefined;
  const stream = prepare(cwd).then(
    () => {
      const s = createWriteStream(path.join(cwd, DIR, name), { mode: 0o600 });
      s.on('error', () => {}); // close() reports it
      return s;
    },
    () => null,
  );
  return {
    write(chunk) {
      if (closing || size >= STREAM_MAX_CHARS) return;
      size += chunk.length;
      const last = size >= STREAM_MAX_CHARS ? '\n[output over 50 MB: the rest was not saved]\n' : '';
      void stream.then((s) => s?.write(chunk + last));
    },
    close() {
      closing ??= stream.then(
        (s) =>
          s &&
          new Promise<string | null>((resolve) => {
            if (s.errored) return resolve(null);
            s.once('error', () => resolve(null));
            s.end(() => resolve(relative(name)));
          }),
      );
      return closing;
    },
  };
}
