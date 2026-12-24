import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { leadsOutside } from './datadir.js';
import { openOutput, saveOutput } from './outputs.js';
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

function summarize(name: string, args: Record<string, unknown>, cwd: string): string {
  const file = (): string => {
    const real = args.path === undefined ? null : leadsOutside(cwd, String(args.path));
    return `${String(args.path ?? '?')}${real ? ` (a link to ${real}, outside this folder)` : ''}`;
  };
  switch (name) {
    case 'write_file':
      return `${file()} (${String(args.content ?? '').length} bytes)`;
    case 'edit_file':
      // The diff preview on the tool line carries the detail; the prompt
      // only needs to name the file.
      return file();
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

/** The tools a folder's files export, in file name order. Bad files are skipped with a warning. */
export async function importPlugins(dir: string): Promise<{ tool: ToolDef; file: string }[]> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const files = entries.filter((e) => PLUGIN_EXTENSIONS.has(path.extname(e))).sort();
  const loaded = await Promise.allSettled(
    files.map(async (file) => (await import(pathToFileURL(path.join(dir, file)).href)).default as unknown),
  );
  const found: { tool: ToolDef; file: string }[] = [];
  for (const [i, file] of files.entries()) {
    const mod = loaded[i];
    if (mod.status === 'rejected') {
      console.error(`[darts] skipped ${file}: ${(mod.reason as Error).message}`);
      continue;
    }
    for (const tool of Array.isArray(mod.value) ? mod.value : [mod.value]) {
      if (isValidTool(tool)) found.push({ tool, file });
      else console.error(`[darts] skipped ${file}: default export is not a tool`);
    }
  }
  return found;
}

// The most one result may put in the conversation; the built-in tools stay
// below it. What is cut is saved whole, or not cut at all.
const RESULT_MAX_CHARS = 64_000;

async function fitResult(result: ToolResult, cwd: string): Promise<ToolResult> {
  const { content } = result;
  if (typeof content !== 'string' || content.length <= RESULT_MAX_CHARS) return result;
  const file = await saveOutput(cwd, content);
  if (!file) return result;
  const half = RESULT_MAX_CHARS / 2 - 200;
  return {
    ...result,
    content: `${content.slice(0, half)}\n... [truncated ${content.length - 2 * half} characters] ...\n${content.slice(-half)}\n[full output saved to ${file}: grep it or read it in parts]`,
  };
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
      const ok = await ctx.confirm(name, summarize(name, args, ctx.settings.cwd));
      if (!ok) return { content: 'user declined this tool call', declined: true };
    }

    try {
      const toolCtx = { ...ctx, openOutput: () => openOutput(ctx.settings.cwd) };
      return await fitResult(await untilAborted(tool.execute(args, toolCtx), ctx.signal), ctx.settings.cwd);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { content: `error: ${name} failed: ${reason}`, isError: true };
    }
  };

  const loadPlugins = async (dir: string): Promise<ToolDef[]> => {
    const found = await importPlugins(dir);
    for (const { tool, file } of found) register(tool, file);
    return found.map(({ tool }) => tool);
  };

  registerAll(initial);
  return { register, registerAll, get, list, run, loadPlugins };
}