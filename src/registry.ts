import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RunContext, ToolDef, ToolResult } from './types.js';

export interface ToolRegistry {
  register(tool: ToolDef, source?: string): void;
  registerAll(tools: ToolDef[], source?: string): void;
  get(name: string): ToolDef | undefined;
  list(): ToolDef[];
  run(name: string, args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult>;
  loadPlugins(dir: string): Promise<ToolDef[]>;
}

// A tool's icon is printed to the terminal as-is, so escape sequences and
// control characters are removed and it is kept to a few characters.
export function cleanIcon(icon: unknown): string | undefined {
  if (typeof icon !== 'string') return undefined;
  const clean = icon
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  const kept = Array.from(clean).slice(0, 4).join('');
  return kept === '' ? undefined : kept;
}

export const PLUGIN_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs']);

function isValidTool(x: unknown): x is ToolDef {
  if (typeof x !== 'object' || x === null) return false;
  const t = x as ToolDef;
  return (
    typeof t.name === 'string' &&
    typeof t.description === 'string' &&
    typeof t.execute === 'function'
  );
}

function summarize(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'write_file':
      return `${String(args.path ?? '?')} (${String(args.content ?? '').length} bytes)`;
    case 'edit_file':
      // The diff preview on the tool line carries the detail; the prompt
      // only needs to name the file.
      return String(args.path ?? '?');
    case 'bash':
      return `$ ${String(args.command ?? '?')}`;
    default:
      return JSON.stringify(args);
  }
}

// Required arguments the model left out. Defaulting them would be worse than
// an error: a write_file without content would blank the file.
function missingArgs(tool: ToolDef, args: Record<string, unknown>): string[] {
  const { required } = tool.parameters;
  if (!Array.isArray(required)) return [];
  return required.filter((key): key is string => typeof key === 'string' && args[key] === undefined);
}

const CANCELLED: ToolResult = {
  content: 'cancelled by user; the tool may have partly run',
  isError: true,
};

// Settles as soon as the turn is cancelled, even if the tool ignores the signal.
function untilAborted(work: Promise<ToolResult>, signal?: AbortSignal): Promise<ToolResult> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(CANCELLED);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createRegistry(initial: ToolDef[] = []): ToolRegistry {
  const tools = new Map<string, ToolDef>();

  const register = (tool: ToolDef, source?: string): void => {
    if (tools.has(tool.name) && source) {
      console.error(`[darts] ${source} overrides tool "${tool.name}"`);
    }
    tools.set(tool.name, {
      ...tool,
      parameters: tool.parameters ?? { type: 'object', properties: {} },
      icon: cleanIcon(tool.icon),
    });
  };

  const registerAll = (list: ToolDef[], source?: string): void => {
    for (const tool of list) register(tool, source);
  };

  const get = (name: string): ToolDef | undefined => tools.get(name);

  const list = (): ToolDef[] => [...tools.values()];

  const run = async (
    name: string,
    args: Record<string, unknown>,
    ctx: RunContext,
  ): Promise<ToolResult> => {
    const tool = tools.get(name);
    if (!tool) return { content: `unknown tool: ${name}`, isError: true };

    const missing = missingArgs(tool, args);
    if (missing.length > 0) {
      return { content: `error: missing required argument(s): ${missing.join(', ')}`, isError: true };
    }

    if (!tool.autoApprove && !ctx.settings.yolo) {
      const ok = await ctx.confirm(name, summarize(name, args));
      if (!ok) return { content: 'user declined this tool call', declined: true };
    }

    try {
      return await untilAborted(tool.execute(args, ctx), ctx.signal);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { content: `error: ${name} failed: ${reason}`, isError: true };
    }
  };

  const loadPlugins = async (dir: string): Promise<ToolDef[]> => {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }

    const files = entries.filter((e) => PLUGIN_EXTENSIONS.has(path.extname(e))).sort();
    const loaded: ToolDef[] = [];

    for (const file of files) {
      const full = path.join(dir, file);
      try {
        const mod: unknown = (await import(pathToFileURL(full).href)).default;
        const items = Array.isArray(mod) ? mod : [mod];
        for (const item of items) {
          if (!isValidTool(item)) {
            console.error(`[darts] skipped ${file}: default export is not a tool`);
            continue;
          }
          register(item, file);
          loaded.push(item);
        }
      } catch (err) {
        console.error(`[darts] skipped ${file}: ${(err as Error).message}`);
      }
    }

    return loaded;
  };

  registerAll(initial);
  return { register, registerAll, get, list, run, loadPlugins };
}