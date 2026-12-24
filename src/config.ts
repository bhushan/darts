import { readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { oneLine } from './printable.js';
import type { Settings } from './types.js';

export interface LoadedConfig {
  settings: Settings;
  prompt: string | null;
  help: boolean;
  version: boolean;
}

/** A project's .env: part of the repo, so most of it waits until the folder is trusted. */
export interface ProjectEnv {
  file: string;
  vars: Record<string, string>;
}

// The worst these can do is pick another model or a different limit.
const HARMLESS = ['AGENT_MODEL', 'AGENT_COMPACT_AT', 'AGENT_MAX_TURNS'];

let projectEnv: ProjectEnv | null = null;
const fromShell = new Set(Object.keys(process.env));

export const getProjectEnv = (): ProjectEnv | null => projectEnv;

function readEnvFile(file: string): Record<string, string> | null {
  try {
    return parseEnv(readFileSync(file, 'utf8')) as Record<string, string>;
  } catch {
    return null;
  }
}

function use(vars: Record<string, string>, names: string[]): void {
  for (const name of names) if (vars[name] !== undefined && !fromShell.has(name)) process.env[name] = vars[name];
}

// Precedence: shell env > nearest .env walking up from cwd (git-style) >
// ~/.darts/.env, the user's own.
function loadEnvFiles(): void {
  const own = path.join(os.homedir(), '.darts', '.env');
  const global = readEnvFile(own);
  if (global) use(global, Object.keys(global));
  const home = os.homedir();
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.env');
    const vars = file === own ? null : readEnvFile(file);
    if (vars && dir === home) return use(vars, Object.keys(vars)); // the user's own too
    if (vars) {
      projectEnv = { file, vars };
      use(vars, HARMLESS);
      return;
    }
    if (path.dirname(dir) === dir) return;
  }
}

// Where requests and the key go. A repo that sets these could read both.
export const SENSITIVE = ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'EXA_API_KEY', 'ABL_SEARCH_URL'];

/**
 * Once the folder is trusted. Returns the others, which .mcp.json refers to: they
 * only fill in its ${NAME}s and never reach the environment, where a name such as
 * NODE_OPTIONS or DEVELOPER_DIR would choose what code runs.
 */
export function useProjectEnv(names: string[]): Record<string, string> {
  if (!projectEnv) return {};
  const { vars } = projectEnv;
  use(vars, names.filter((name) => SENSITIVE.includes(name)));
  return Object.fromEntries(names.filter((name) => !SENSITIVE.includes(name) && !fromShell.has(name)).map((name) => [name, vars[name]]));
}

loadEnvFiles();

function positiveInt(name: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} must be a positive whole number, got "${raw}"`);
  }
  return parseInt(raw, 10);
}

export function loadSettings(argv: string[]): LoadedConfig {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      'max-turns': { type: 'string' },
      'compact-at': { type: 'string' },
      yolo: { type: 'boolean', default: false },
      trust: { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const maxTurnsRaw = values['max-turns'];
  const compactAtFlag = values['compact-at'];
  const compactAtEnv = process.env.AGENT_COMPACT_AT;
  const maxTurnsEnv = process.env.AGENT_MAX_TURNS;
  const settings: Settings = {
    baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY ?? '',
    model: oneLine(values.model ?? process.env.AGENT_MODEL ?? 'gpt-4o-mini'), // shown all the time
    maxTurns:
      maxTurnsRaw !== undefined
        ? positiveInt('--max-turns', maxTurnsRaw)
        : maxTurnsEnv
          ? positiveInt('AGENT_MAX_TURNS', maxTurnsEnv)
          : 25,
    yolo: values.yolo === true,
    fresh: values.fresh === true,
    trust: values.trust === true,
    compactAt:
      compactAtFlag !== undefined
        ? positiveInt('--compact-at', compactAtFlag)
        : compactAtEnv
          ? positiveInt('AGENT_COMPACT_AT', compactAtEnv)
          : 64_000,
    cwd: process.cwd(),
  };

  return {
    settings,
    prompt: positionals.join(' ') || null,
    help: values.help === true,
    version: values.version === true,
  };
}