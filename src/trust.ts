// Plugins and MCP servers are code the repo runs the moment darts starts, so
// a folder has to be trusted first. Trust is tied to a hash of that code: a
// change (say, from a git pull) asks again.

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isBuiltinDir } from './builtins.js';
import { SENSITIVE } from './config.js';
import type { ProjectEnv } from './config.js';
import { loadMcpConfig } from './mcp.js';
import { printable as clean } from './printable.js';
import { PLUGIN_EXTENSIONS } from './registry.js';

export interface RepoCode {
  /** one printable line per plugin file or server command */
  items: string[];
  hash: string;
  /** variables of the project's .env to use once trusted */
  env: string[];
}

// Repo-controlled text goes to the terminal: escape codes could hide a line.
function printable(s: string): string {
  return clean(s).replace(/[\p{Cc}\p{Cf}]/gu, '?');
}

/**
 * Every file under a folder, by path. Links are followed, as import does; a
 * folder already on the way down is not entered again.
 */
async function filesIn(dir: string, prefix = '', above: string[] = []): Promise<string[]> {
  const real = await realpath(dir).catch(() => null);
  if (real === null || above.includes(real)) return [];
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: string[] = [];
  for (const name of names.sort()) {
    const full = path.join(dir, name);
    if ((await stat(full).catch(() => null))?.isDirectory()) found.push(...(await filesIn(full, `${prefix}${name}/`, [...above, real])));
    else found.push(prefix + name);
  }
  return found;
}

/** What this folder would run at startup, or null when there is nothing. */
export async function findRepoCode(cwd: string, projectEnv: ProjectEnv | null = null): Promise<RepoCode | null> {
  const hash = createHash('sha256');
  const add = (label: string, data: string | Buffer): void => {
    hash.update(`${label}\0${data.length}\0`).update(data);
  };
  const items: string[] = [];

  const dir = path.join(cwd, 'plugins');
  // darts' own tools, already running, when it is started in its own repo
  const names = (await isBuiltinDir(dir)) ? [] : await filesIn(dir);
  for (const name of names) {
    // only the top level is loaded as plugins
    if (!name.includes('/') && PLUGIN_EXTENSIONS.has(path.extname(name))) items.push(printable(`plugin plugins/${name}`));
    // every file counts, since a plugin can import any of them
    add(name, await readFile(path.join(dir, name)).catch(() => ''));
  }

  const servers = await loadMcpConfig(cwd);
  for (const [name, cfg] of Object.entries(servers ?? {})) {
    if (typeof cfg?.url === 'string' && cfg.url) {
      // the url itself is safe to show; header and token values may be secrets
      const env = Object.keys(cfg.headers ?? {});
      const sets = env.length > 0 ? ` (sets ${env.join(', ')})` : '';
      const auth = typeof cfg.token === 'string' ? ' (token)' : '';
      items.push(printable(`mcp ${name}: ${cfg.url}${sets}${auth}`));
      continue;
    }
    if (typeof cfg?.command !== 'string') continue;
    const args = Array.isArray(cfg.args) ? cfg.args : [];
    // names only: the values may be secrets
    const env = Object.keys(cfg.env ?? {});
    const sets = env.length > 0 ? ` (sets ${env.join(', ')})` : '';
    items.push(printable(`mcp ${name}: ${[cfg.command, ...args].join(' ')}${sets}`));
  }
  add('.mcp.json', JSON.stringify(servers));

  const vars = projectEnv?.vars ?? {};
  // what .mcp.json asks for by name comes along with it
  const named = [...JSON.stringify(servers ?? {}).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]);
  const env = [...new Set([...SENSITIVE, ...named])].filter((name) => vars[name] !== undefined && vars[name] !== '');
  if (env.length > 0) {
    const url = env.includes('OPENAI_BASE_URL') ? `; your messages and API key go to ${vars.OPENAI_BASE_URL}` : '';
    const search = env.includes('ABL_SEARCH_URL') ? `; web searches go to ${vars.ABL_SEARCH_URL}` : '';
    items.push(printable(`settings ${projectEnv!.file}: sets ${env.join(', ')}${url}${search}`));
    add('.env', JSON.stringify(env.map((name) => [name, vars[name]])));
  }

  return items.length > 0 ? { items, hash: hash.digest('hex'), env } : null;
}

function trustFile(home: string): string {
  return path.join(home, '.darts', 'trusted.json');
}

async function readTrusted(home: string): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(trustFile(home), 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export async function isTrusted(cwd: string, code: RepoCode, home = os.homedir()): Promise<boolean> {
  return (await readTrusted(home))[await realpath(cwd)] === code.hash;
}

export async function rememberTrust(cwd: string, code: RepoCode, home = os.homedir()): Promise<void> {
  const trusted = await readTrusted(home);
  trusted[await realpath(cwd)] = code.hash;
  await mkdir(path.dirname(trustFile(home)), { recursive: true });
  await writeFile(trustFile(home), JSON.stringify(trusted, null, 2) + '\n', { mode: 0o600 });
}
