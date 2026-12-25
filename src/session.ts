import { existsSync, readFileSync, readdirSync, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { linkIn } from './datadir.js';
import { oneLine } from './printable.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

// Sessions live under .darts/: the default one is session.json (kept for
// backward compatibility), named ones under sessions/<name>.json, and the
// active one is remembered in a small `current` file.
export function sessionFile(cwd: string, name = ''): string {
  return name === ''
    ? path.join(cwd, '.darts', 'session.json')
    : path.join(cwd, '.darts', 'sessions', `${name}.json`);
}

function currentFile(cwd: string): string {
  return path.join(cwd, '.darts', 'current');
}

/** Links that came with the project are not followed; cli.ts says so at startup. */
const linked = (cwd: string, file: string): boolean => linkIn(cwd, path.relative(path.join(cwd, '.darts'), file)) !== null;

export function loadSession(cwd: string, name = ''): ChatCompletionMessageParam[] | null {
  if (linked(cwd, sessionFile(cwd, name))) return null;
  try {
    const raw = readFileSync(sessionFile(cwd, name), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatCompletionMessageParam[]) : null;
  } catch {
    return null;
  }
}

/**
 * The name a new conversation is saved under: `name`, or a dated one when a
 * conversation (or a file that can't be read) is already there.
 */
export function freeSessionName(cwd: string, name: string, now = new Date()): string {
  const taken = (n: string): boolean => existsSync(sessionFile(cwd, n)) && loadSession(cwd, n)?.length !== 0;
  if (!taken(name)) return name;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const dated = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let free = dated;
  for (let i = 2; taken(free); i++) free = `${dated}-${i}`;
  return free;
}

export async function saveSession(
  cwd: string,
  history: ChatCompletionMessageParam[],
  name = '',
): Promise<void> {
  const file = sessionFile(cwd, name);
  if (linked(cwd, file)) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  // written beside it first: a crash halfway must not damage the saved one
  const partial = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(partial, JSON.stringify(history, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(partial, file);
  } catch (err) {
    await fs.rm(partial, { force: true });
    throw err;
  }
}

export async function clearSession(cwd: string, name = ''): Promise<void> {
  if (linked(cwd, sessionFile(cwd, name))) return;
  try {
    await fs.unlink(sessionFile(cwd, name));
  } catch {
    // no session file to clear
  }
}

export interface SessionInfo {
  name: string; // '' is the default session
  messages: number;
}

// The default session is always listed first, then named ones alphabetically.
export function listSessions(cwd: string): SessionInfo[] {
  const result: SessionInfo[] = [{ name: '', messages: loadSession(cwd)?.length ?? 0 }];
  let names: string[] = [];
  try {
    if (!linked(cwd, sessionFile(cwd, 'x'))) names = readdirSync(path.join(cwd, '.darts', 'sessions'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  } catch {
    // no sessions directory yet
  }
  for (const name of names) {
    result.push({ name, messages: loadSession(cwd, name)?.length ?? 0 });
  }
  return result;
}

export function loadCurrent(cwd: string): string {
  if (linked(cwd, currentFile(cwd))) return '';
  try {
    const name = oneLine(readFileSync(currentFile(cwd), 'utf8').trim());
    // a cloned repo can bring this file along: it must not point anywhere else
    return sessionFile(cwd, name).startsWith(path.join(cwd, '.darts') + path.sep) ? name : '';
  } catch {
    return '';
  }
}

export async function saveCurrent(cwd: string, name: string): Promise<void> {
  const file = currentFile(cwd);
  if (linked(cwd, file)) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, name, { encoding: 'utf8', mode: 0o600 });
}