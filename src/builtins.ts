// The built-in tools are plugins like any other: one file per tool in the
// package's own plugins/ folder, next to src/ and dist/.

import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { importPlugins } from './registry.js';
import type { ToolDef } from './types.js';

export const BUILTIN_DIR = fileURLToPath(new URL('../plugins', import.meta.url));

export async function loadBuiltins(): Promise<ToolDef[]> {
  return (await importPlugins(BUILTIN_DIR)).map(({ tool }) => tool);
}

/** True when `dir` is that folder: darts running in its own repo. */
export async function isBuiltinDir(dir: string): Promise<boolean> {
  try {
    return (await realpath(dir)) === (await realpath(BUILTIN_DIR));
  } catch {
    return false;
  }
}
