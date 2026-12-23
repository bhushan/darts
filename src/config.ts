import { parseArgs } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import type { Settings } from './types.js';

export interface LoadedConfig {
  settings: Settings;
  prompt: string | null;
  help: boolean;
  version: boolean;
}

function tryLoadEnvFile(file: string): boolean {
  try {
    process.loadEnvFile(file);
    return true;
  } catch {
    return false;
  }
}

// Precedence: shell env > nearest .env walking up from cwd (git-style) >
// ~/.darts/.env as a global fallback. loadEnvFile does not overwrite existing
// variables, so loading local first makes it win over the global fallback.
function loadEnvFiles(): void {
  let dir = process.cwd();
  for (;;) {
    if (tryLoadEnvFile(path.join(dir, '.env'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  tryLoadEnvFile(path.join(os.homedir(), '.darts', '.env'));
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
    model: values.model ?? process.env.AGENT_MODEL ?? 'gpt-4o-mini',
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