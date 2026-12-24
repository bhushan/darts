import { spawn } from 'node:child_process';

const BASH_MAX_OUTPUT = 30_000;
const EXIT_GRACE_MS = 500;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */
/** @typedef {import('node:net').Socket} Socket */

// Collects a stream without holding all of it: the first and last halves of
// the budget stay in the result, because errors and test summaries come at
// the end. Output over the budget also goes to a file, from its first byte.
class OutputBuffer {
  head = '';
  tail = '';
  dropped = 0;
  /** @type {import('../src/types.js').OutputFile | null} */
  file = null;

  /** @param {number} max @param {import('../src/types.js').RunContext} ctx */
  constructor(max, ctx) {
    this.half = Math.floor(max / 2);
    this.ctx = ctx;
  }

  /** @param {string} chunk */
  push(chunk) {
    this.file?.write(chunk);
    const room = this.half - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    this.tail += chunk;
    if (this.tail.length > this.half) {
      if (!this.dropped) {
        this.file = this.ctx.openOutput?.() ?? null;
        this.file?.write(this.head + this.tail); // nothing dropped yet
      }
      this.dropped += this.tail.length - this.half;
      this.tail = this.tail.slice(-this.half);
    }
  }

  async read() {
    if (!this.dropped) return this.head + this.tail;
    const saved = await this.file?.close();
    const where = saved ? `\n[full output saved to ${saved}: grep it or read it in parts]` : '';
    return `${this.head}\n... [truncated ${this.dropped} characters] ...\n${this.tail}${where}`;
  }
}

// Each command leads its own process group, so killing the group reaches
// everything it spawned. Groups stay listed until their pipes close.
/** @type {Set<number>} */
const runningGroups = new Set();

/** @param {number} pid */
function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** Kill every command still running; called when darts exits. */
export function killRunningCommands() {
  for (const pid of runningGroups) killGroup(pid);
  runningGroups.clear();
}

// They don't get the terminal's signals either; take them down with us.
process.on('exit', killRunningCommands);

/** @type {ToolDef['execute']} */
function execute(args, ctx) {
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
    const stdout = new OutputBuffer(BASH_MAX_OUTPUT, ctx);
    const stderr = new OutputBuffer(BASH_MAX_OUTPUT, ctx);
    let ending = '';
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let grace;

    /** @param {import('../src/types.js').ToolResult} result */
    const settle = (result) => {
      clearTimeout(timer);
      clearTimeout(grace);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    /** @param {number | null} code */
    const finish = async (code, note = '') => {
      if (settled) return;
      settled = true;
      const parts = [];
      const [out, err] = await Promise.all([stdout.read(), stderr.read()]);
      if (out) parts.push(`stdout:\n${out}`);
      if (err) parts.push(`stderr:\n${err}`);
      if (ending) parts.push(`(${ending})`);
      if (note) parts.push(`(${note})`);
      parts.push(`exit code: ${ending ? -1 : code}`);
      settle({ content: parts.join('\n'), isError: ending !== '' || code !== 0 });
    };
    /** @param {string} why */
    const stop = (why) => {
      ending = why;
      if (pid) killGroup(pid);
    };
    const onAbort = () => stop('cancelled by user');
    const timer = setTimeout(() => stop(`killed after ${timeoutSec}s timeout`), timeoutSec * 1000);

    child.stdout.setEncoding('utf8').on('data', (/** @type {string} */ d) => stdout.push(d));
    child.stderr.setEncoding('utf8').on('data', (/** @type {string} */ d) => stderr.push(d));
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
        /** @type {Socket} */ (child.stdout).unref();
        /** @type {Socket} */ (child.stderr).unref();
        finish(code, ending ? '' : 'background process still running; it stops when darts exits');
      }, EXIT_GRACE_MS);
    });

    if (ctx.signal?.aborted) onAbort();
    else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** @type {ToolDef} */
export default {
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
  execute,
};
