// Builds and talks to mac-helper.swift. Compiled on first use with the Swift
// compiler that comes with the Command Line Tools, and kept in ~/.darts/bin.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SOURCE = fileURLToPath(new URL('./mac-helper.swift', import.meta.url));
const BIN = path.join(os.homedir(), '.darts', 'bin');
const TIMEOUT_MS = 45_000;
/** macOS prepares its text recognition model the first time it is used. */
const OCR_TIMEOUT_MS = 150_000;

/** @typedef {{ resolve: (reply: any) => void, reject: (err: Error) => void, timer: NodeJS.Timeout }} Waiting */

async function build() {
  const hash = createHash('sha256').update(await readFile(SOURCE)).digest('hex').slice(0, 12);
  const file = path.join(BIN, `mac-helper-${hash}`);
  if (await access(file).then(() => true, () => false)) return file;
  await mkdir(BIN, { recursive: true, mode: 0o700 });
  const partial = `${file}.${process.pid}`;
  try {
    await promisify(execFile)('/usr/bin/xcrun', ['swiftc', '-O', '-swift-version', '5', SOURCE, '-o', partial], {
      timeout: 180_000,
      // DEVELOPER_DIR and the like would choose which compiler runs
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir(), TMPDIR: os.tmpdir() },
    });
  } catch (err) {
    await rm(partial, { force: true });
    const e = /** @type {Error & { stderr?: string }} */ (err);
    throw new Error(`could not build the macOS helper; it needs the Command Line Tools (xcode-select --install). ${(e.stderr || e.message).slice(0, 500)}`);
  }
  await rename(partial, file);
  for (const old of await readdir(BIN)) {
    if (/^mac-helper-[0-9a-f]{12}$/.test(old) && path.join(BIN, old) !== file) await rm(path.join(BIN, old), { force: true });
  }
  return file;
}

/** Half a character is not valid JSON to the helper. @param {string} _key @param {unknown} value */
const wellFormed = (_key, value) => (typeof value === 'string' ? value.replace(/[\ud800-\udfff]/gu, '\ufffd') : value);

let started = 0;
/** The numbers of elements hold for one start only. */
export const starts = () => started;

async function start() {
  const file = await build();
  started++;
  const child = spawn(file, { stdio: ['pipe', 'pipe', 'ignore'] });
  /** @type {Map<number, Waiting>} */
  const waiting = new Map();
  let stopped = false;
  // It must not keep darts running; it stops when its stdin closes with us.
  child.unref();
  /** @type {import('node:net').Socket} */ (child.stdout).unref();
  /** @type {import('node:net').Socket} */ (/** @type {unknown} */ (child.stdin)).unref();
  const stop = () => {
    stopped = true;
    helper = undefined;
    for (const { reject, timer } of waiting.values()) {
      clearTimeout(timer);
      reject(new Error('the macOS helper stopped; look again'));
    }
    waiting.clear();
  };
  child.on('error', stop);
  child.on('exit', stop);
  child.stdin.on('error', () => {}); // exit reports it
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // not one of ours
    }
    const { id, error, ...reply } = message ?? {};
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    clearTimeout(w.timer);
    if (error) w.reject(new Error(error));
    else w.resolve(reply);
  });
  let lastId = 0;
  /** @type {Promise<unknown>} the helper does one thing at a time; the clock runs only for that one */
  let line = Promise.resolve();
  return {
    /** @param {Record<string, unknown>} request @param {AbortSignal} [signal] @returns {Promise<any>} */
    send: (request, signal) => {
      const reply = line.then(() => new Promise((resolve, reject) => {
        if (stopped) return reject(new Error('the macOS helper stopped; look again'));
        // it may have waited in line since the user pressed Esc
        if (signal?.aborted) return reject(new Error('cancelled by user'));
        const id = ++lastId;
        // the timer also keeps darts alive while it waits
        const timer = setTimeout(() => {
          child.kill('SIGKILL'); // stuck on an app that does not answer
        }, request.op === 'ocr' ? OCR_TIMEOUT_MS : TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ ...request, id }, wellFormed)}\n`);
      }));
      line = reply.catch(() => {});
      return reply;
    },
  };
}

/** @type {ReturnType<typeof start> | undefined} */
let helper;

/** @param {Record<string, unknown>} request @param {AbortSignal} [signal] */
export async function send(request, signal) {
  if (process.platform !== 'darwin') throw new Error('computer_use works on macOS only');
  if (signal?.aborted) throw new Error('cancelled by user');
  helper ??= start();
  const running = helper;
  try {
    return await (await running).send(request, signal);
  } catch (err) {
    // a failed build is tried again next time
    if (helper === running) await running.catch(() => (helper = undefined));
    throw err;
  }
}
