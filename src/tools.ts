import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import type { RunContext, ToolDef, ToolResult } from './types.js';
import { webTools } from './web.js';

const MAX_RESULT_BYTES = 200_000;
// One read stays well inside the default compaction budget: about 12k tokens.
const READ_MAX_LINES = 2_000;
const READ_MAX_CHARS = 50_000;
const BASH_MAX_OUTPUT = 30_000;
const EXIT_GRACE_MS = 500;
const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILE_BYTES = 2_000_000;
const GREP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
const GLOB_MAX_RESULTS = 500;

function resolvePath(ctx: RunContext, p: unknown): string {
  return path.resolve(ctx.settings.cwd, String(p ?? '.'));
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function truncateOutput(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated ${s.length - max} bytes]`;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

async function readFileTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const p = resolvePath(ctx, args.path);
  let content: string;
  try {
    content = await fs.readFile(p, 'utf8');
  } catch (err) {
    return { content: `error reading file: ${(err as Error).message}`, isError: true };
  }
  const lines = content.split('\n');
  const offset = typeof args.offset === 'number' ? Math.max(1, Math.floor(args.offset)) : 1;
  const asked = typeof args.limit === 'number' ? Math.max(0, Math.floor(args.limit)) : READ_MAX_LINES;
  const limit = Math.min(asked, READ_MAX_LINES);
  const slice = lines.slice(offset - 1, offset - 1 + limit);

  // Cut at a line boundary near the cap, so the next read starts on a whole line.
  let chars = 0;
  let kept = 0;
  while (kept < slice.length && chars + slice[kept].length + 1 <= READ_MAX_CHARS) {
    chars += slice[kept].length + 1;
    kept++;
  }
  if (kept === 0 && slice.length > 0) {
    // a single line over the cap: show its start
    return { content: truncateOutput(slice[0], READ_MAX_CHARS) + `\n[line ${offset} is too long to show whole]` };
  }
  const shown = slice.slice(0, kept);
  const last = offset + kept - 1;
  // a trailing newline ends the last line; it doesn't start another
  const total = content.endsWith('\n') ? lines.length - 1 : lines.length;
  // The note appears only when our caps, not the model's own limit, stopped
  // the read before the end; a whole file comes back exactly as on disk.
  const capped = kept < slice.length || typeof args.limit !== 'number' || asked > READ_MAX_LINES;
  if (!capped || last >= total) return { content: shown.join('\n') };
  return {
    content: `${shown.join('\n')}\n[lines ${offset}-${last} of ${total}; read on with offset=${last + 1}]`,
  };
}

async function writeFileTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const p = resolvePath(ctx, args.path);
  const content = String(args.content ?? '');
  try {
    await ctx.checkpoint?.(p);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, 'utf8');
  } catch (err) {
    return { content: `error writing file: ${(err as Error).message}`, isError: true };
  }
  return { content: `wrote ${content.length} bytes to ${String(args.path)}` };
}

async function editFileTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const p = resolvePath(ctx, args.path);
  const oldStr = String(args.old_string ?? '');
  const newStr = String(args.new_string ?? '');
  const replaceAll = args.replace_all === true;
  if (!oldStr) {
    return { content: 'old_string is empty; use write_file to create or replace a file', isError: true };
  }

  let content: string;
  try {
    content = await fs.readFile(p, 'utf8');
  } catch (err) {
    return { content: `error reading file: ${(err as Error).message}`, isError: true };
  }

  if (!content.includes(oldStr)) {
    return { content: `old_string not found in ${String(args.path)}`, isError: true };
  }
  const count = content.split(oldStr).length - 1;
  if (count > 1 && !replaceAll) {
    return {
      content: `old_string appears ${count} times in ${String(args.path)}; pass replace_all or make it more specific`,
      isError: true,
    };
  }

  // split/join, not String.replace: that would expand $& and $1 in new_string.
  const updated = content.split(oldStr).join(newStr);
  try {
    await ctx.checkpoint?.(p);
    await fs.writeFile(p, updated, 'utf8');
  } catch (err) {
    return { content: `error writing file: ${(err as Error).message}`, isError: true };
  }
  return { content: `replaced ${replaceAll ? count : 1} occurrence(s) in ${String(args.path)}` };
}

async function listDirTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const p = resolvePath(ctx, args.path);
  try {
    const entries = await fs.readdir(p, { withFileTypes: true });
    const names = entries
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => a.localeCompare(b));
    return { content: names.length ? names.join('\n') : '(empty directory)' };
  } catch (err) {
    return { content: `error listing directory: ${(err as Error).message}`, isError: true };
  }
}

async function grepTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const pattern = String(args.pattern ?? '');
  if (!pattern) return { content: 'empty pattern', isError: true };

  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (err) {
    return { content: `invalid regex: ${(err as Error).message}`, isError: true };
  }

  const include = typeof args.include === 'string' && args.include ? args.include : null;
  const includeRe = include ? globToRegex(include) : null;
  const root = resolvePath(ctx, args.path);

  const matches: string[] = [];
  const record = (full: string, lineNo: number, line: string): boolean => {
    matches.push(`${path.relative(ctx.settings.cwd, full)}:${lineNo}:${clip(line.trim(), 300)}`);
    return matches.length >= GREP_MAX_MATCHES;
  };
  const checkLines = (full: string, content: string): boolean => {
    if (content.includes('\u0000')) return false;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]) && record(full, i + 1, lines[i])) return true;
    }
    return false;
  };

  let truncated = false;
  try {
    const stat = await fs.stat(root);
    if (stat.isFile()) {
      const content = await fs.readFile(root, 'utf8');
      truncated = checkLines(root, content);
    } else if (stat.isDirectory()) {
      const walk = async (dir: string): Promise<boolean> => {
        const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (GREP_SKIP_DIRS.has(entry.name)) continue;
            if (await walk(full)) return true;
          } else if (entry.isFile()) {
            if (includeRe && !includeRe.test(entry.name)) continue;
            const fileStat = await fs.stat(full);
            if (fileStat.size > GREP_MAX_FILE_BYTES) continue;
            const content = await fs.readFile(full, 'utf8');
            if (checkLines(full, content)) return true;
          }
        }
        return false;
      };
      truncated = await walk(root);
    } else {
      return { content: `not a file or directory: ${String(args.path)}`, isError: true };
    }
  } catch (err) {
    return { content: `error searching: ${(err as Error).message}`, isError: true };
  }

  if (!matches.length) return { content: `no matches for /${pattern}/` };
  let out = matches.join('\n');
  if (truncated) out += `\n... [truncated at ${GREP_MAX_MATCHES} matches]`;
  return { content: out };
}

// Collects a stream without holding all of it: the first and last halves of
// the budget survive, because errors and test summaries come at the end.
class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  private readonly half: number;

  constructor(max: number) {
    this.half = Math.floor(max / 2);
  }

  push(chunk: string): void {
    const room = this.half - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    this.tail += chunk;
    if (this.tail.length > this.half) {
      this.dropped += this.tail.length - this.half;
      this.tail = this.tail.slice(-this.half);
    }
  }

  toString(): string {
    if (!this.dropped) return this.head + this.tail;
    return `${this.head}\n... [truncated ${this.dropped} characters] ...\n${this.tail}`;
  }
}

// Each command leads its own process group, so killing the group reaches
// everything it spawned. Groups stay listed until their pipes close.
const runningGroups = new Set<number>();

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** Kill every command still running; called when darts exits. */
export function killRunningCommands(): void {
  for (const pid of runningGroups) killGroup(pid);
  runningGroups.clear();
}

function bashTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const command = String(args.command ?? '');
  if (!command) return Promise.resolve({ content: 'empty command', isError: true });
  const timeoutSec = typeof args.timeout === 'number' && args.timeout > 0 ? args.timeout : 120;

  return new Promise((resolve) => {
    // stdin is empty: nobody is there to answer a command that reads it.
    const child = spawn(command, {
      shell: true,
      cwd: ctx.settings.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { pid } = child;
    if (pid) runningGroups.add(pid);
    const stdout = new OutputBuffer(BASH_MAX_OUTPUT);
    const stderr = new OutputBuffer(BASH_MAX_OUTPUT);
    let ending = '';
    let settled = false;
    let grace: NodeJS.Timeout | undefined;

    const settle = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const finish = (code: number | null, note = ''): void => {
      const parts: string[] = [];
      const out = stdout.toString();
      const err = stderr.toString();
      if (out) parts.push(`stdout:\n${out}`);
      if (err) parts.push(`stderr:\n${err}`);
      if (ending) parts.push(`(${ending})`);
      if (note) parts.push(`(${note})`);
      parts.push(`exit code: ${ending ? -1 : code}`);
      settle({ content: parts.join('\n'), isError: ending !== '' || code !== 0 });
    };
    const stop = (why: string): void => {
      ending = why;
      if (pid) killGroup(pid);
    };
    const onAbort = (): void => stop('cancelled by user');
    const timer = setTimeout(() => stop(`killed after ${timeoutSec}s timeout`), timeoutSec * 1000);

    child.stdout.setEncoding('utf8').on('data', (d: string) => stdout.push(d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => stderr.push(d));
    child.on('error', (err) => settle({ content: `spawn error: ${err.message}`, isError: true }));
    child.on('close', (code) => {
      if (pid) runningGroups.delete(pid);
      finish(code);
    });
    // 'close' waits for everyone holding the pipes, so a background process
    // would block it. Once the shell is gone, give output a moment to drain,
    // then return; the pipes keep draining so the process isn't stalled.
    child.on('exit', (code) => {
      grace = setTimeout(() => {
        (child.stdout as Socket).unref();
        (child.stderr as Socket).unref();
        finish(code, ending ? '' : 'background process still running; it stops when darts exits');
      }, EXIT_GRACE_MS);
    });

    if (ctx.signal?.aborted) onAbort();
    else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// A glob over paths: ** spans folders, * and ? stay inside one.
function pathGlobToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Pattern without a slash: matched against file names at any depth.
async function globTool(args: Record<string, unknown>, ctx: RunContext): Promise<ToolResult> {
  const pattern = String(args.pattern ?? '').replace(/^\.\//, '');
  if (!pattern) return { content: 'error: empty pattern', isError: true };
  const root = resolvePath(ctx, args.path);
  const byName = !pattern.includes('/');
  const re = pathGlobToRegex(pattern);
  const found: string[] = [];
  let more = false;
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (more) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!GREP_SKIP_DIRS.has(e.name)) await walk(full);
        continue;
      }
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (re.test(byName ? e.name : rel)) {
        if (found.length >= GLOB_MAX_RESULTS) {
          more = true;
          return;
        }
        found.push(path.relative(ctx.settings.cwd, full).split(path.sep).join('/'));
      }
    }
  };
  await walk(root);
  if (found.length === 0) return { content: `no files match ${pattern}` };
  found.sort();
  return { content: found.join('\n') + (more ? `\n... [more than ${GLOB_MAX_RESULTS} matches; narrow the pattern]` : '') };
}

export const builtinTools: ToolDef[] = [
  {
    name: 'read_file',
    icon: '📄',
    description: `Read a file. Returns at most ${READ_MAX_LINES} lines (about ${READ_MAX_CHARS / 1000} KB) per call; a note at the end gives the offset to read on from.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to the working directory.' },
        offset: { type: 'number', description: '1-indexed first line to return.' },
        limit: { type: 'number', description: 'Maximum number of lines to return.' },
      },
      required: ['path'],
    },
    autoApprove: true,
    concurrent: true,
    execute: readFileTool,
  },
  {
    name: 'write_file',
    icon: '📝',
    description: 'Write content to a file, creating it if it does not exist or overwriting it.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to the working directory.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['path', 'content'],
    },
    execute: writeFileTool,
  },
  {
    name: 'edit_file',
    icon: '✏️',
    description:
      'Replace an exact string in a file. old_string must match uniquely unless replace_all is true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to the working directory.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    execute: editFileTool,
  },
  {
    name: 'list_dir',
    icon: '📁',
    description: 'List entries of a directory, sorted.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path, relative to the working directory.' },
      },
      required: ['path'],
    },
    autoApprove: true,
    concurrent: true,
    execute: listDirTool,
  },
  {
    name: 'grep',
    icon: '🔍',
    description: 'Search file contents with a regex. Skips node_modules, .git, and dist.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'Directory or file to search (default: cwd).' },
        include: { type: 'string', description: 'Glob filter for filenames, e.g. "*.ts".' },
      },
      required: ['pattern'],
    },
    autoApprove: true,
    concurrent: true,
    execute: grepTool,
  },
  {
    name: 'bash',
    icon: '💻',
    description: 'Run a shell command and return stdout, stderr, and exit code. Stdin is empty, so use non-interactive flags.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run.' },
        timeout: { type: 'number', description: 'Timeout in seconds (default 120).' },
      },
      required: ['command'],
    },
    execute: bashTool,
  },
  {
    name: 'glob',
    icon: '📂',
    description:
      'Find files by name. "*.ts" matches names at any depth; patterns with a slash match paths, e.g. "src/**/*.test.ts". Skips node_modules, .git, and dist.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern.' },
        path: { type: 'string', description: 'Directory to search (default: cwd).' },
      },
      required: ['pattern'],
    },
    autoApprove: true,
    concurrent: true,
    execute: globTool,
  },
  ...webTools,
];
