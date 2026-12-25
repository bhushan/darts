#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nodeModule, { createRequire } from 'node:module';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { getProjectEnv, loadSettings, useProjectEnv } from './config.js';
import { createClient } from './client.js';
import { dataLinks } from './datadir.js';
import { ignoreDataDir } from './gitignore.js';
import { isBuiltinDir, loadBuiltins } from './builtins.js';
import { createRegistry } from './registry.js';
import { loadMcpTools } from './mcp.js';
import type { McpLoadResult } from './mcp.js';
import { messageTokens } from './compact.js';
import { runAgent } from './loop.js';
import { buildSystemPrompt, findInstructions } from './prompt.js';
import { oneLine, printable, question } from './printable.js';
import { findRepoCode, isTrusted, rememberTrust } from './trust.js';
import type { RepoCode } from './trust.js';
import type { AgentResult } from './loop.js';
import {
  loadSession,
  saveSession,
  freeSessionName,
  clearSession,
  listSessions,
  loadCurrent,
  saveCurrent,
} from './session.js';
import type { RunContext, Settings } from './types.js';
import { colorOn, colors, buildStatusBar, toolLine, userBubble, CursorTracker } from './ui.js';
import { TASK_COLORS, TaskColors, createTaskRunner, paint } from './tasks.js';
import type { TaskEvent } from './tasks.js';
import { MarkdownRenderer } from './markdown.js';
import { Spinner } from './spinner.js';
import { editDiff, writePreview } from './diff.js';
import {
  boxTextWidth,
  wrapInput,
  boxTop,
  boxContentRow,
  boxBottom,
  cursorInBox,
  boxGeometry,
  hintRows,
  promptMark,
  queuedRows,
  takeQueued,
} from './inputbox.js';
import { loadInputHistory, saveInputHistory, HISTORY_SIZE } from './history.js';
import { REPL_COMMANDS, filterCommands } from './commands.js';
import { cleanOutput, scriptCommand, shellNote } from './shell.js';
import { confirmKey, confirmLine } from './confirm.js';
import { Checkpoints, undoNote } from './checkpoint.js';
import { Transcript, LIVE_MARK } from './transcript.js';
import type { LiveLine } from './transcript.js';
import type { StatusBarState } from './ui.js';

// Compiled code is kept between runs (Node 22+), so the SDK loads faster.
nodeModule.enableCompileCache?.();

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

function printHelp(): void {
  const commands = REPL_COMMANDS.map((c) => `  ${c.name.padEnd(27)}${c.help}`).join('\n');
  console.log(`darts — a minimal coding agent

Usage:
  darts                        interactive REPL (starts fresh; /session loads a saved one)
  darts "task"                 single-shot
  darts --fresh                start a new session, ignoring the saved one
  darts --yolo                 skip write/bash confirmations
  darts --model <name>         model (env: AGENT_MODEL)
  darts --max-turns <n>        turn cap (default 25, env: AGENT_MAX_TURNS)
  darts --compact-at <n>       summarize older messages past n tokens (default 64000)
  darts --trust                run this folder's plugins and MCP servers without asking

REPL commands:
${commands}

The status bar sticks to the bottom above the input while the transcript
scrolls. Model output streams live; the box stays live too — lines typed
mid-turn queue up. Esc or Ctrl-C interrupts the running turn: the model
keeps what it did so far, and the queued lines go next as one message, so
you can steer it. At the prompt, Ctrl-C clears the input box. Quit with /exit or Ctrl-D.

!<command> runs a shell command in the terminal; it can ask for input
(a sudo password, a y/n). What it prints is shared with the model; what
you type into it is not.

Config (first match wins per variable):
  shell env > nearest .env (walking up) > ~/.darts/.env
  OPENAI_BASE_URL  OPENAI_API_KEY  AGENT_MODEL  AGENT_COMPACT_AT  AGENT_MAX_TURNS
  EXA_API_KEY      optional: higher limits for web_search (free without)

Instructions: ~/.darts/AGENTS.md, then AGENTS.md from the repo root down to here.

MCP servers: entries in ~/.darts/.mcp.json (every folder) and ./.mcp.json, e.g.
  { "mcpServers": { "myserver": { "command": "node", "args": ["server.js"] } } }
Remote servers connect over streamable HTTP with a url instead of a command:
  { "mcpServers": { "brain": { "url": "https://example.com/mcp" } } }
Header or token values may reference env vars: "Bearer \${MY_TOKEN}". A 401
opens the browser once; tokens are cached in ~/.darts/mcp-auth/. A server
without client registration needs "clientId" (and "clientSecret",
"callbackPort") from the client you registered with it.
Each server's tools are exposed as <server>__<tool>. darts asks before it runs
a folder's plugins/ or MCP servers, or uses the address or key in its .env, and
again when they change.`);
}

/** A new question ignores keys until none came for this long. */
const SETTLE_MS = 400;

// Asked before the UI starts, with its own short-lived readline. Anything
// but a yes, including Ctrl-D, means no.
async function askTrust(cwd: string, code: RepoCode): Promise<boolean> {
  console.log(`This folder wants to change what darts runs or connects to:\n  ${oneLine(cwd)}\n`);
  for (const item of code.items) console.log(`  - ${item}`);
  if (code.items.some((i) => /^(plugin|mcp) /.test(i))) console.log('\nCode these load from outside plugins/ can change without a new question.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => process.exit(130));
  const answer = await Promise.race([
    rl.question('\nOnly say yes if you trust it. Allow it, now and until it changes? [y/N] '),
    new Promise<string>((resolve) => rl.once('close', () => resolve(''))),
  ]);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function mayRunRepoCode(settings: Settings, code: RepoCode): Promise<boolean> {
  if (settings.trust || (await isTrusted(settings.cwd, code))) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  if (!(await askTrust(settings.cwd, code))) return false;
  await rememberTrust(settings.cwd, code);
  return true;
}

async function main(): Promise<void> {
  let config: ReturnType<typeof loadSettings>;
  try {
    config = loadSettings(process.argv.slice(2));
  } catch (err) {
    console.error(`darts: ${oneLine((err as Error).message)}`);
    process.exit(1);
  }
  const { settings, prompt, help, version } = config;

  if (help) {
    printHelp();
    return;
  }
  if (version) {
    console.log(pkg.version);
    return;
  }

  let clientLoading: ReturnType<typeof createClient> | undefined;
  const getClient = (): ReturnType<typeof createClient> => (clientLoading ??= createClient(settings, onWaiting));
  const pluginDir = path.join(settings.cwd, 'plugins');
  const [builtins, repoCode, ownRepo] = await Promise.all([
    loadBuiltins(),
    findRepoCode(settings.cwd, getProjectEnv()),
    isBuiltinDir(pluginDir),
  ]);
  const registry = createRegistry(builtins);
  const runRepoCode = repoCode !== null && (await mayRunRepoCode(settings, repoCode));
  let mcpVars: Record<string, string> = {};
  if (runRepoCode) {
    mcpVars = useProjectEnv(repoCode.env);
    const { baseUrl, apiKey } = loadSettings(process.argv.slice(2)).settings;
    Object.assign(settings, { baseUrl, apiKey });
  }
  if (!settings.apiKey) {
    const held = repoCode?.env.includes('OPENAI_API_KEY') ? ` The one in ${getProjectEnv()?.file} is used only once you trust this folder (--trust, or say yes when asked).` : '';
    console.error(`OPENAI_API_KEY is not set.${oneLine(held)}`);
    process.exit(1);
  }
  const pluginTools = runRepoCode && !ownRepo ? await registry.loadPlugins(pluginDir) : [];

  const p = colors;
  const track = new CursorTracker();
  // Row of the animating spinner line (see below); 0 = nothing live.
  let liveRow = 0;
  // Route every write (ours and readline's echo) through the tracker so the
  // rendered cursor position is always known exactly.
  const tracked = new Writable({
    write(chunk, _enc, cb) {
      process.stdout.write(chunk);
      const before = track.scrolls;
      track.write(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      // output that scrolled the region moved the live line up with it
      const scrolled = track.scrolls - before;
      if (scrolled > 0 && liveRow) liveRow = liveRow > scrolled ? liveRow - scrolled : 0;
      cb();
    },
  });
  Object.defineProperty(tracked, 'columns', { get: () => process.stdout.columns });
  Object.defineProperty(tracked, 'rows', { get: () => process.stdout.rows });
  // readline only emits keypress events for terminal-ish output; the box
  // redraw listens for them, so the wrapper has to look like a TTY.
  Object.defineProperty(tracked, 'isTTY', { get: () => Boolean(process.stdout.isTTY) });
  const out = (text: string): void => {
    tracked.write(text);
  };
  // The transcript end: everything below the footer writes here first, so
  // the terminal cursor can stay in the input box (typing stays visible
  // while the agent works) without the transcript losing its place.
  let tRow = 1;
  let tCol = 1;
  // Where the cursor rests in the input box; set by drawFooter once it exists.
  let boxCursor: { row: number; col: number } | null = null;
  const park = (): void => {
    if (!boxCursor || (track.row === boxCursor.row && track.col === boxCursor.col)) return;
    out(`\x1b[${boxCursor.row}d\r`);
    if (boxCursor.col > 1) out(`\x1b[${boxCursor.col - 1}C`);
  };
  const jump = (): void => {
    if (track.row === tRow && track.col === tCol) return;
    out(`\x1b[${tRow}d\r`);
    if (tCol > 1) out(`\x1b[${tCol - 1}C`);
  };
  // Everything the transcript shows, to draw it again after a resize.
  const transcript = new Transcript(
    undefined,
    '✅',
    (src, closed, width) => {
      const r = new MarkdownRenderer(p, () => width);
      return r.push(src) + (closed ? r.flush() : '');
    },
    '❌',
  );
  const outT = (text: string): void => {
    jump();
    if (text) {
      out(text);
      transcript.add(text);
    }
    tRow = track.row;
    tCol = track.col;
    park(); // the cursor always rests in the input box
  };
  // Model output: drawn through the markdown renderer, and kept as source
  // so a resize can lay it out again for the new width.
  const outMd = (delta: string): void => {
    const text = md.push(delta);
    jump();
    if (text) out(text);
    tRow = track.row;
    tCol = track.col;
    park();
    transcript.markdown(delta);
  };
  const flushMd = (): void => {
    const text = md.flush();
    jump();
    if (text) out(text);
    tRow = track.row;
    tCol = track.col;
    park();
    transcript.closeMarkdown();
  };
  // Start from a clean slate: home the cursor and clear the visible screen
  // (scrollback is kept, so the pre-darts shell history stays reachable).
  out('\x1b[H\x1b[2J');
  const md = new MarkdownRenderer(p, () => track.columns); // tables fit the terminal
  const boxLabel = oneLine(path.basename(settings.cwd));
  let lastBoxTop = 0;
  // The footer machinery (rows, region, drawFooter) is only built for the
  // REPL; until it exists, submitted lines must not trigger a redraw — in
  // single-shot mode stdin can arrive mid-turn, before any box exists.
  let footerLive = false;

  // MCP servers connect in the background: the prompt is there at once, and
  // the first turn waits for them, so the tool list never changes after it.
  // ~/.darts/.mcp.json is the user's own and always loads; the folder's
  // .mcp.json only once the folder is trusted.
  let mcp = null as McpLoadResult | null;
  const connectMcp = async (): Promise<void> => {
    try {
      mcp = await loadMcpTools(settings.cwd, {
        log: notice,
        globalDir: path.join(os.homedir(), '.darts'),
        folder: runRepoCode,
        vars: mcpVars,
      });
    } catch (err) {
      notice(`mcp: ${(err as Error).message}`);
      return;
    }
    registry.registerAll(mcp.tools, 'mcp');
    if (mcp.servers.length > 0) {
      notice(`mcp tools: ${mcp.servers.join(', ')} (${mcp.tools.length} tool${mcp.tools.length === 1 ? '' : 's'})`);
    }
  };

  if (repoCode && !runRepoCode) {
    outT(p.dim(`not loaded, folder not trusted (use --trust): ${repoCode.items.join(', ')}`) + '\n');
  }
  const links = dataLinks(settings.cwd);
  if (links.length > 0) {
    outT(p.yellow(`${links.join(', ')} came as a link to somewhere else: darts won't use it, so what it holds is not saved`) + '\n');
  }
  const instructions = await findInstructions(settings.cwd);
  if (instructions.length > 0) {
    const names = instructions.map((f) => {
      const rel = path.relative(settings.cwd, f.path);
      return f.path.startsWith(os.homedir()) && rel.startsWith('..')
        ? `~${f.path.slice(os.homedir().length)}`
        : rel;
    });
    outT(p.dim(`instructions: ${oneLine(names.join(', '))}`) + '\n');
  }
  if (pluginTools.length > 0) {
    outT(p.dim(`plugins loaded: ${oneLine(pluginTools.map((t) => t.name).join(', '))}`) + '\n');
  }

  // readline's echo is suppressed: the box redraws rl.line on every
  // keypress in both modes, so echo would double-render — and during a
  // turn it would scatter typed characters across the transcript.
  const sink = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  // The sink isn't a TTY, so readline must be told it is on a terminal;
  // otherwise it skips raw mode and never emits the keypresses the box needs.
  const rl = createInterface({
    input: process.stdin,
    output: sink,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    // the up arrow reaches messages from earlier runs in this folder
    history: loadInputHistory(settings.cwd),
    historySize: HISTORY_SIZE,
    removeHistoryDuplicates: true,
  });
  rl.on('history', (h: string[]) => {
    saveInputHistory(settings.cwd, h).catch(() => {}); // a read-only folder just forgets
  });

  // Buffer lines so input arriving while the agent works isn't dropped,
  // and EOF (Ctrl-D or end of pipe) resolves to null instead of throwing.
  const lineQueue: string[] = [];
  let pending: ((line: string | null) => void) | null = null;
  let closed = false;

  rl.on('line', (line) => {
    // enter on the Yes/No toggle: the keypress handler answers it
    if (confirming) return;
    if (pending) {
      const resolve = pending;
      pending = null;
      resolve(line);
    } else if (rl.terminal && line.trim() === '/yolo') {
      // a mode switch, not a message: it applies at once, even to the
      // running turn's next tool call (the registry reads settings.yolo live)
      toggleYolo();
    } else if (line.trim() !== '' || !rl.terminal) {
      lineQueue.push(line); // typed mid-turn: runs once the turn ends
    }
    // Submitted: the box redraws with the (now empty) input line.
    if (footerLive) drawFooter();
  });
  rl.on('close', () => {
    closed = true;
    if (pending) {
      const resolve = pending;
      pending = null;
      resolve(null);
    }
  });

  // Flip confirmations; the status bar shows the new mode right away.
  function toggleYolo(): void {
    settings.yolo = !settings.yolo;
    // on the live thinking line, the answer would wipe it
    const wasThinking = liveRow !== 0 && liveKind === 'thinking';
    if (wasThinking) freezeLiveForDelta();
    outT(
      (settings.yolo
        ? p.yellow('yolo on: file writes and commands run without asking')
        : p.dim('yolo off: darts asks before file writes and commands')) + '\n',
    );
    if (wasThinking) startThinking();
    if (footerLive) drawFooter();
  }

  // `fresh` skips lines typed before the question was shown.
  const ask = (promptText: string, fresh = false): Promise<string | null> => {
    if (promptText) outT(promptText);
    if (!fresh && lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      pending = resolve;
    });
  };

  // Ctrl-C: during a turn, cancel it; at the prompt, exit (a signal, or a
  // piped run). In the REPL on a terminal, Ctrl-C at the prompt clears the
  // input box instead (see the rl SIGINT handler below).
  let active: AbortController | null = null;
  // set while a !command owns the terminal: its Ctrl-C is the command's
  let shellRunning = false;
  // The Yes/No toggle waiting for an answer. `line` and `cursor` hold the
  // input box as it was: keys pressed on the toggle must not change it.
  let confirming: { choice: boolean; since: number; line: string; cursor: number; resolve: (yes: boolean) => void } | null = null;
  const onSigint = () => {
    if (shellRunning) return;
    if (confirming) finishConfirm(false);
    if (active) {
      active.abort();
      // mid-turn, only a confirmation waits for a line: cancelling declines it
      if (pending) {
        const resolve = pending;
        pending = null;
        resolve(null);
      }
    } else {
      out('\x1b[r'); // no-op when no scroll region was set (single-shot)
      out('\n');
      rl.close();
    }
  };
  rl.on('SIGINT', () => {
    if (active || !footerLive || !rl.terminal) {
      onSigint();
      return;
    }
    // end of line, then delete back to its start: the box empties, darts stays
    rl.write('', { ctrl: true, name: 'e' });
    rl.write('', { ctrl: true, name: 'u' });
    drawFooter();
  });
  process.on('SIGINT', onSigint);
  // exiting also stops the commands the bash tool left running
  process.on('SIGTERM', () => process.exit(143));
  process.on('SIGHUP', () => process.exit(129));

  const drawConfirm = (): void => {
    if (!confirming) return;
    // the toggle sits at the transcript end without becoming part of it
    jump();
    out(`\r\x1b[2K${confirmLine(confirming.choice, p, track.columns)}`);
    park();
  };
  function finishConfirm(yes: boolean): void {
    if (!confirming) return;
    const { resolve } = confirming;
    confirming = null;
    jump();
    out('\r\x1b[2K');
    outT(`Run? ${yes ? 'Yes' : 'No'}\n`);
    for (const line of heldTaskLines.splice(0)) taskLine(line);
    if (footerLive) drawFooter();
    resolve(yes);
  }

  // /undo: how the files each turn changed looked before it
  const checkpoints = new Checkpoints();

  const ctx: RunContext = {
    settings,
    checkpoint: (file) => checkpoints.remember(file),
    palette: TASK_COLORS,
    confirm: (action, preview) => {
      // tasks can ask at the same moment: one question at a time
      const turn = active;
      const answer = asking.then(() => (turn?.signal.aborted ? false : askConfirm(action, preview)));
      asking = answer.catch(() => {});
      return answer;
    },
  };
  let asking: Promise<unknown> = Promise.resolve();
  const askConfirm = async (action: string, preview: string): Promise<boolean> => {
    flushMd();
    action = oneLine(action);
    preview = question(preview);
    if (footerLive && rl.terminal) {
      // a Yes/No toggle on No: arrows and enter, or y / n
      outT(`\n${action}: ${preview}\n`);
      return new Promise<boolean>((resolve) => {
        confirming = { choice: false, line: rl.line, cursor: rl.cursor, resolve, since: Date.now() };
        drawConfirm();
        drawFooter();
      });
    }
    // On a terminal, a message queued mid-turn ("yes, and also...") must not
    // approve a command its author never saw. Piped answers arrive early.
    const typed = Boolean(process.stdin.isTTY);
    const answer = await ask(`\n${action}: ${preview}\nRun? [y/N] `, typed);
    // readline's echo is off, so print the answer (and end the line) here
    outT(`${answer?.trim() ?? ''}\n`);
    return answer !== null && /^y(es)?$/i.test(answer.trim());
  };

  // ---- spinner / live line ----
  // While a turn runs, one "live" line animates: the thinking line before
  // the first output, then each tool line while its tool runs. The line is
  // frozen by whatever comes next (a delta replaces or drops below it, the
  // next tool call stacks below it, the turn ends). A clock joins the line
  // after a few seconds, so a slow tool reads as "still running" instead
  // of "frozen".
  const isTTY = Boolean(process.stdout.isTTY);
  const sp = new Spinner();
  let spinnerTimer: NodeJS.Timeout | null = null;
  let liveLine: LiveLine | null = null; // the live tool line, as the transcript keeps it
  // done: a check; declined: the user said no, a red cross
  let liveKind: 'thinking' | 'tool' | 'done' | 'declined' = 'thinking';
  let liveText = '';
  let liveStart = 0;

  const drawLive = (): void => {
    // a finished tool call swaps the spinner frame for ✅, a declined one for ❌
    const ended = liveKind === 'done' || liveKind === 'declined';
    const icon = liveKind === 'done' ? '✅' : liveKind === 'declined' ? '❌' : p.cyan(p.bold(sp.frame()));
    const secs = Math.floor((Date.now() - liveStart) / 1000);
    const clock = !ended && secs >= 5 ? p.dim(` ${secs}s`) : '';
    // Redraw in place on the line's own row; appending at the transcript end
    // would print a second copy beside the first.
    out(`\x1b[${liveRow}d\r\x1b[2K${icon} ${liveText}${clock}`);
    // The transcript ends after this line unless output (an edit diff) has
    // already moved below it.
    if (tRow === liveRow) tCol = track.col;
    park();
  };

  const startThinking = (): void => {
    liveKind = 'thinking';
    liveText = p.dim('thinking');
    liveStart = Date.now();
    jump();
    liveRow = track.row;
    drawLive();
  };

  // The model server was asleep: the request goes out again until it answers.
  let toldWaiting = false;
  function onWaiting(waiting: boolean): void {
    const text = 'the model server is starting, please wait (it can take a few minutes)';
    if (isTTY) {
      if (liveRow && liveKind === 'thinking') liveText = p.dim(waiting ? text : 'thinking');
    } else if (waiting && !toldWaiting) outT(`${text}\n`);
    toldWaiting = waiting;
  }

  const startToolLine = (name: string, args: Record<string, unknown>): void => {
    jump();
    if (liveRow && liveKind === 'thinking') {
      out(`\x1b[${liveRow}d\r\x1b[2K`); // the tool line takes over the thinking row
    } else if (liveRow && track.row === liveRow) {
      out('\n'); // the cursor is still on the previous tool line
      transcript.add('\n');
    }
    tRow = track.row;
    tCol = track.col;
    liveRow = track.row;
    liveKind = 'tool';
    liveText = toolLine(name, args, p, registry.get(name)?.icon);
    liveStart = Date.now();
    if (isTTY) {
      liveLine = transcript.live(liveText);
      drawLive();
    } else outT(liveText + '\n');
  };

  const freezeLiveForDelta = (): void => {
    if (!liveRow) return;
    jump();
    if (liveKind === 'thinking') {
      outT(`\x1b[${liveRow}d\r\x1b[2K`); // the delta replaces the thinking line
    } else if (track.row === liveRow) {
      outT('\n'); // drop below the frozen tool line
    }
    liveRow = 0;
  };

  const tickSpinner = (): void => {
    if (!liveRow || liveKind === 'done' || liveKind === 'declined') return;
    const savedRow = track.row;
    const savedCol = track.col;
    sp.next();
    drawLive();
    out(`\x1b[${savedRow}d\r`);
    if (savedCol > 1) out(`\x1b[${savedCol - 1}C`);
  };

  // A line from the background. It must not land on the live thinking line,
  // or on the screen while a !command owns the terminal.
  const heldNotices: string[] = [];
  function notice(line: string): void {
    if (shellRunning) {
      heldNotices.push(line);
      return;
    }
    const wasThinking = liveRow !== 0 && liveKind === 'thinking';
    if (wasThinking) freezeLiveForDelta();
    outT(p.dim(oneLine(line)) + '\n');
    if (wasThinking) startThinking();
  }

  // What a task does, below the live run_tasks line. Held while a question
  // is up: that sits at the end of the transcript.
  const heldTaskLines: string[] = [];
  function taskLine(line: string): void {
    if (confirming) {
      heldTaskLines.push(line);
      return;
    }
    if (isTTY && liveRow && tRow === liveRow) outT('\n');
    outT(line + '\n');
  }
  const taskColors = new TaskColors();
  let taskTokens = 0; // spent by tasks in this turn
  const onTaskEvent = (e: TaskEvent): void => {
    const who = paint(e.task.color, `● ${oneLine(e.task.name)}`, colorOn);
    if (e.kind === 'tool') taskLine(`  ${who}  ${toolLine(e.name, e.args, p, registry.get(e.name)?.icon)}`);
    else {
      const first = oneLine(e.text.trim().split('\n')[0]);
      taskLine(`  ${who}  ${e.ok ? '✅' : '❌'} ${first.length > 100 ? `${first.slice(0, 100)}…` : first}`);
    }
  };
  const mcpReady = connectMcp();
  const ignoreReady = ignoreDataDir(settings.cwd).then((added) => {
    if (added) notice('added .darts/ to .gitignore');
  });

  const endOfStream = (answer: string): void => {
    if (answer.length > 0 && !answer.endsWith('\n')) outT('\n');
  };

  const runTurn = async (
    text: string,
    prior: ChatCompletionMessageParam[],
  ): Promise<AgentResult> => {
    active = new AbortController();
    checkpoints.begin();
    if (isTTY) {
      sp.reset();
      startThinking();
      spinnerTimer = setInterval(tickSpinner, 100);
    }
    const { signal } = active;
    try {
      // Esc doesn't have to wait for a slow server
      const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([Promise.all([mcpReady, ignoreReady]), aborted]);
      const client = await getClient();
      // re-read every turn, so edits to AGENTS.md apply at once
      const systemPrompt = buildSystemPrompt(settings.cwd, await findInstructions(settings.cwd), !prompt);
      const runTasks = createTaskRunner({
        client,
        settings,
        registry,
        systemPrompt,
        colors: taskColors,
        onEvent: onTaskEvent,
        onUsage: (u) => {
          taskTokens += u.promptTokens + u.completionTokens;
        },
      });
      return await runAgent({
        client,
        settings,
        ctx: { ...ctx, runTasks },
        prompt: text,
        registry,
        history: prior,
        systemPrompt,
        signal,
        onCompact: () => {
          freezeLiveForDelta();
          outT(p.dim('summarizing earlier messages to free up context') + '\n');
          if (isTTY) startThinking();
        },
        onDelta: (t) => {
          freezeLiveForDelta();
          outMd(printable(t));
        },
        onTool: (name, args) => {
          flushMd();
          startToolLine(name, args);
          if (name === 'edit_file') {
            if (isTTY) outT('\n'); // the diff sits below the live tool line
            for (const line of editDiff(
              String(args.old_string ?? ''),
              String(args.new_string ?? ''),
              8,
              p,
            )) {
              outT(line + '\n');
            }
          }
          if (name === 'write_file') {
            if (isTTY) outT('\n'); // the preview sits below the live tool line
            for (const line of writePreview(String(args.content ?? ''), 8, p)) {
              outT(line + '\n');
            }
          }
        },
        onToolDone: (_name, result) => {
          if (!liveRow) return;
          // swap the spinner frame for a green check, then put the cursor
          // back where it was (below an edit diff, or on the tool line)
          const savedRow = track.row;
          const savedCol = track.col;
          liveKind = result.declined ? 'declined' : 'done';
          if (liveLine) {
            liveLine.done = true;
            liveLine.declined = result.declined;
          }
          drawLive();
          out(`\x1b[${savedRow}d\r`);
          if (savedCol > 1) out(`\x1b[${savedCol - 1}C`);
        },
      });
    } finally {
      active = null;
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = null;
      }
      if (liveRow && liveKind === 'thinking') outT(`\x1b[${liveRow}d\r\x1b[2K`);
      liveRow = 0;
      if (liveLine) liveLine.done = true; // a cancelled tool line stays in the record
      liveLine = null;
    }
  };

  // Why a turn ended without an answer; the text never went through onDelta.
  const reportEnd = (result: AgentResult): void => {
    if (result.error !== undefined) outT(`\n${p.red(`[error] ${printable(result.error)}`)}\n`);
    else if (result.stopped) outT(`\n${p.red(printable(result.answer))}\n`);
    else endOfStream(result.answer);
    if (result.cutOff) outT(p.red(`[cut off: the model reached its output limit${prompt ? '' : '; say "go on" for the rest'}]`) + '\n');
  };

  if (prompt) {
    const result = await runTurn(prompt, []);
    flushMd();
    if (result.cancelled) outT(`\n${p.red('[cancelled]')}\n`);
    else reportEnd(result);
    if (result.cancelled || result.stopped || result.cutOff || result.error !== undefined) process.exitCode = 1;
    await mcp?.close();
    rl.close();
    if (!mcp) process.exit(); // cancelled while servers were still connecting
    return;
  }

  // ---- REPL ----
  // On a real terminal: a scroll region covering everything but the
  // footer, in the normal buffer so terminal scrollback keeps working.
  // The transcript scrolls inside the region; the status bar + input
  // stay pinned to the bottom.
  let rows = process.stdout.rows ?? 0;
  const regionFlow = Boolean(process.stdout.isTTY) && rows > 4;
  // The footer block (status bar + input box) anchors to these rows; when
  // the terminal reports none (piped output) fall back to a phantom 24.
  const anchorRows = (): number => (rows > 0 ? rows : 24);
  if (regionFlow) {
    out(`\x1b[1;${rows - 4}r`);
    track.setRegionBottom(rows - 4);
    // A resize reflows the screen, so the rows darts remembers are wrong:
    // clear it and draw the transcript's tail and the footer again. Bursts of
    // resize events (a window being dragged) redraw once they settle.
    let resizeTimer: NodeJS.Timeout | null = null;
    process.on('SIGWINCH', () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (shellRunning) resizePending = true; // the command owns the screen
        else redrawAll();
      }, 40);
    });
  }

  let resizePending = false;
  const redrawAll = (): void => {
    resizePending = false;
    const r = process.stdout.rows ?? 0;
    if (r <= 4) return;
    rows = r;
    track.setColumns(process.stdout.columns ?? 0);
    const regionBottom = rows - 4;
    out('\x1b[r\x1b[H\x1b[2J');
    out(`\x1b[1;${regionBottom}r`); // homes the cursor
    track.setRegionBottom(regionBottom);
    track.moveTo(1, 1);
    lastBoxTop = 0;
    const wasThinking = liveRow !== 0 && liveKind === 'thinking';
    liveRow = 0;
    // one row stays free for a toggle or thinking line at the end
    const { text } = transcript.tail(track.columns, regionBottom - 1);
    const mark = text.indexOf(LIVE_MARK);
    if (mark === -1) out(text);
    else {
      out(text.slice(0, mark));
      liveRow = track.row;
      out(text.slice(mark + 1));
    }
    tRow = track.row;
    tCol = track.col;
    if (liveRow) drawLive();
    if (wasThinking) {
      liveRow = tRow;
      drawLive();
    }
    if (footerLive) drawFooter();
    drawConfirm();
  };

  const banner = `${p.bold('darts ready')} ${p.dim(`(${settings.model}, ${settings.yolo ? 'yolo' : 'confirm on'}) — commands: ${REPL_COMMANDS.map((c) => c.name).join(', ')} · ${oneLine(path.basename(settings.cwd))}`)}`;

  let sessionTokens = 0;
  let lastIn: number | undefined;
  let lastOut: number | undefined;
  let lastCached: number | undefined;
  // The active session: '' is the default (.darts/session.json), otherwise a
  // named one under .darts/sessions/. The name is remembered across restarts
  // via .darts/current, but the context always starts empty — /session <name>
  // is the only way to load a saved conversation.
  let currentName = loadCurrent(settings.cwd);
  let history: ChatCompletionMessageParam[] = [];
  // True once this run made or loaded the file under currentName. Until then
  // that file is an earlier conversation, which must not be written over.
  let ownsFile = false;
  const save = async (): Promise<void> => {
    if (!ownsFile) {
      const name = freeSessionName(settings.cwd, currentName);
      if (name !== currentName) {
        currentName = name;
        await saveCurrent(settings.cwd, name);
        outT(p.dim(`saving this conversation as '${name}'`) + '\n');
      }
      ownsFile = true;
    }
    await saveSession(settings.cwd, history, currentName);
  };

  const uiState = (): StatusBarState => ({
    model: settings.model,
    yolo: settings.yolo,
    historyTokens: messageTokens(history),
    compactAt: settings.compactAt,
    sessionTokens,
    lastIn,
    lastOut,
    lastCached,
    messages: history.length,
  });

  // Footer: the status bar pinned to the last row, the input box above it.
  // The box grows upward as the input wraps; everything redraws in place so
  // the transcript above never moves. Piped runs get the phantom 24 rows.
  const drawFooter = (): void => {
    const bottom = anchorRows();
    const width = track.columns;
    const { mark, text: shown } = promptMark(rl.line);
    const lines = wrapInput(shown, boxTextWidth(width));
    const geo = boxGeometry(bottom - 1, lines.length);
    // Command hints ride above the box while the input starts with '/';
    // they never climb past the first terminal row.
    // Queued messages sit right above the box, command hints above them.
    let hints = [...hintRows(filterCommands(rl.line), width, p), ...queuedRows(lineQueue, width, p, active !== null)];
    if (hints.length > geo.topRow - 1) hints = hints.slice(hints.length - Math.max(0, geo.topRow - 1));
    const topRow = geo.topRow - hints.length;
    // In the region flow the transcript's scroll region ends right above the
    // footer, so hints and a wrapped input never draw over (and then erase)
    // transcript lines. A taller footer first scrolls the transcript up to
    // make room; the lines go to scrollback, not into the void.
    if (regionFlow && track.regionBottom !== topRow - 1) {
      const newBottom = topRow - 1;
      const need = tRow - newBottom;
      if (need > 0) {
        out(`\x1b[${track.regionBottom}d\r${'\n'.repeat(need)}`);
        tRow -= need;
      }
      out(`\x1b[1;${newBottom}r`); // homes the cursor
      track.setRegionBottom(newBottom);
      track.moveTo(1, 1);
    }
    // Erase from the higher of the old and new footer top so a shrunken box
    // (or vanished hints) clears its remnant; rows above the old top belong
    // to the transcript and stay untouched.
    const zone = regionFlow ? bottom - 3 : topRow;
    const eraseFrom = Math.max(1, Math.min(lastBoxTop || zone, topRow));
    out(`\x1b[${eraseFrom}d\r\x1b[0J`);
    out(`\x1b[${bottom}d\r\x1b[2K${buildStatusBar(uiState(), p, width)}`);
    for (let i = 0; i < hints.length; i++) {
      out(`\x1b[${topRow + i}d\r\x1b[2K${hints[i]}`);
    }
    // a line starting with '!' runs as a shell command: the box turns red
    const shell = rl.line.startsWith('!');
    let label = shell ? `${boxLabel} · shell command` : boxLabel;
    if (confirming) label += ' · answer Run? above';
    out(`\x1b[${geo.topRow}d\r\x1b[2K${boxTop(label, width, p, shell)}`);
    for (let i = 0; i < geo.contentRows.length; i++) {
      out(`\x1b[${geo.contentRows[i]}d\r\x1b[2K${boxContentRow(lines[i], width, p, i === 0, shell, mark)}`);
    }
    out(`\x1b[${geo.bottomRow}d\r\x1b[2K${boxBottom(width, p, shell)}`);
    const cur = cursorInBox(shown, width);
    boxCursor = { row: geo.contentRows[cur.row], col: cur.col };
    out(`\x1b[${boxCursor.row}d\r`);
    if (cur.col > 1) out(`\x1b[${cur.col - 1}C`);
    lastBoxTop = topRow;
  };

  // The box is live in both modes: keystrokes redraw it even while the
  // agent works, so typed lines are visible (and queue up) mid-turn.
  // Enter is skipped: the line event already redrew it after the submit.
  process.stdin.on('keypress', (_chunk, key) => {
    if (confirming) {
      // readline has already applied the key to the input line: undo it,
      // the key belongs to the toggle
      const r = rl as unknown as { line: string; cursor: number };
      r.line = confirming.line;
      r.cursor = confirming.cursor;
      if (key?.ctrl || key?.meta) return;
      // keys already on their way when the question appeared were not an answer to it
      if (Date.now() - confirming.since < SETTLE_MS) {
        confirming.since = Date.now(); // still typing, or a held key
        return;
      }
      const next = confirmKey(confirming.choice, key);
      if (next.done) finishConfirm(next.choice);
      else if (next.choice !== confirming.choice) {
        confirming.choice = next.choice;
        drawConfirm();
      }
      return;
    }
    // Esc mid-turn interrupts it, like Ctrl-C; queued messages then go next
    if (key?.name === 'escape' && active) {
      onSigint();
      return;
    }
    if (key?.name === 'enter' || !footerLive) return;
    drawFooter();
  });

  // The terminal row and column of the cursor, asked of the terminal itself
  // (DSR); null if it doesn't answer. readline ignores the reply: escape
  // sequences reach its keypress handler without text.
  const readCursor = (): Promise<{ row: number; col: number } | null> =>
    new Promise((resolve) => {
      let buf = '';
      const done = (pos: { row: number; col: number } | null): void => {
        clearTimeout(timer);
        process.stdin.off('data', onData);
        process.stdin.pause();
        resolve(pos);
      };
      const onData = (d: Buffer | string): void => {
        buf += d.toString();
        const m = /\x1b\[(\d+);(\d+)R/.exec(buf);
        if (m) done({ row: Number(m[1]), col: Number(m[2]) });
      };
      const timer = setTimeout(() => done(null), 500);
      process.stdin.on('data', onData);
      process.stdin.resume();
      process.stdout.write('\x1b[6n');
    });

  // Pausing stdin only stops it emitting: the tty handle keeps reading into
  // its buffer, stealing what is typed for a !command (a sudo password).
  // Stop the handle itself, and restart it the way net.Socket does.
  type TtyHandle = { reading?: boolean; readStop?: () => number; readStart?: () => number };
  const stdinHandle = (): TtyHandle | undefined =>
    (process.stdin as unknown as { _handle?: TtyHandle })._handle;
  const stopReading = (): boolean => {
    const h = stdinHandle();
    if (!h?.readStop || !h.reading) return false;
    h.reading = false;
    h.readStop();
    return true;
  };
  const startReading = (): void => {
    const h = stdinHandle();
    if (!h?.readStart || h.reading) return;
    h.reading = true;
    h.readStart();
  };

  // `!cmd`: run a shell command with the terminal handed over, so it can
  // prompt for input (sudo's hidden password included: it reads /dev/tty).
  // Its output lands in the transcript; darts re-syncs the cursor afterwards.
  // On a terminal it runs under script(1), which logs what the command
  // printed (never what was typed with echo off) so the model can read it.
  // Returns the exit code and the cleaned output, or null when none was
  // captured.
  const runShell = async (cmd: string): Promise<{ code: number; output: string | null }> => {
    const handOver = regionFlow && Boolean(process.stdin.isTTY);
    footerLive = false;
    if (regionFlow) {
      out(`\x1b[${rows - 3}d\r\x1b[0J`);
      out(`\x1b[${rows}d\r${p.dim('running a command · input goes to it · Ctrl-C stops it')}`);
    }
    jump();
    rl.pause();
    const stopped = handOver && stopReading();
    if (handOver) process.stdin.setRawMode(false);
    shellRunning = true;
    const shell = process.env.SHELL || '/bin/sh';
    let piped = '';
    // resolves with the exit code, or null if the program couldn't start
    const run = (file: string, args: string[], opts: SpawnOptions): Promise<number | null> =>
      new Promise((resolve) => {
        const child = spawn(file, args, { cwd: settings.cwd, ...opts });
        const show = (d: Buffer): void => {
          piped += d.toString();
          outT(d.toString());
        };
        child.stdout?.on('data', show);
        child.stderr?.on('data', show);
        child.on('error', () => resolve(null));
        child.on('close', (c, sig) => resolve(c ?? (sig === 'SIGINT' ? 130 : 1)));
      });
    let code: number | null = null;
    let output: string | null = null;
    if (handOver) {
      const logDir = await mkdtemp(path.join(os.tmpdir(), 'darts-sh-'));
      const logPath = path.join(logDir, 'output.log');
      const viaScript = scriptCommand(process.platform, logPath, shell, cmd);
      if (viaScript) {
        code = await run(viaScript.file, viaScript.args, { stdio: 'inherit', env: { ...process.env, SHELL: shell } });
        if (code !== null) output = cleanOutput(await readFile(logPath, 'utf8').catch(() => ''));
      }
      await rm(logDir, { recursive: true, force: true });
      // no script(1) here: still run it, just without capturing the output
      if (code === null) code = await run(shell, ['-c', cmd], { stdio: 'inherit' });
    } else {
      code = await run(shell, ['-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
      output = cleanOutput(piped);
    }
    code ??= 127;
    shellRunning = false;
    if (handOver) {
      process.stdin.setRawMode(true);
      if (stopped) startReading();
      const pos = await readCursor();
      const regionBottom = rows - 4;
      // the command may have reset the scroll region; setting it homes the cursor
      out(`\x1b[1;${regionBottom}r`);
      track.setRegionBottom(regionBottom);
      track.moveTo(1, 1);
      tRow = Math.min(pos?.row ?? regionBottom, regionBottom);
      tCol = pos && pos.row <= regionBottom ? pos.col : 2;
      if (output) transcript.add(output); // it never went through outT
      if (tCol > 1) outT('\n'); // the command left its last line open
    }
    if (code !== 0) outT(p.dim(`exit ${code}`) + '\n');
    outT(p.dim(output === null ? '(output not captured: the model will not see it)' : '(the model can see this output)') + '\n');
    rl.resume();
    footerLive = true;
    for (const line of heldNotices.splice(0)) notice(line);
    if (resizePending) redrawAll();
    else drawFooter();
    return { code, output };
  };

  const leaveRepl = async (): Promise<void> => {
    if (regionFlow) out('\x1b[r');
    await mcp?.close();
    rl.close();
    if (!mcp) process.exit(); // don't wait for servers still connecting
  };

  footerLive = true;
  outT(banner + '\n');
  if (settings.fresh) outT(p.dim('starting fresh session') + '\n');
  else {
    const label = currentName === '' ? 'default' : currentName;
    const saved = loadSession(settings.cwd, currentName)?.length ?? 0;
    if (saved > 0) outT(p.dim(`last conversation: /session ${label} loads it (${saved} msg)`) + '\n');
    else if (currentName !== '') outT(p.dim(`session '${currentName}' (empty)`) + '\n');
  }
  drawFooter();
  getClient().catch(() => {}); // load the SDK while the user types; a turn reports a failure

  for (;;) {
    const line = await ask('');
    if (line === null) break;
    const input = line.trim();
    if (!input) continue;

    // The 'line' event already redrew the box empty; promote the input
    // into the transcript at the end of the previous output. The response
    // then streams from the cursor below it.
    // several queued messages sent together after an interrupt: a bubble each
    for (const part of input.split('\n')) outT(userBubble(printable(part), p) + '\n');
    drawFooter(); // one fewer queued

    if (input === '/exit' || input === 'exit' || input === 'quit') {
      await leaveRepl();
      return;
    }
    if (input === '/clear') {
      history = [];
      sessionTokens = 0;
      lastIn = undefined;
      lastOut = undefined;
      if (ownsFile) await clearSession(settings.cwd, currentName);
      ownsFile = false;
      checkpoints.clear();
      if (regionFlow) {
        out('\x1b[2J');
        track.reset();
      } else {
        console.clear();
        track.reset();
      }
      tRow = 1;
      tCol = 1;
      transcript.clear();
      outT(banner + '\n');
      outT(p.dim('conversation cleared') + '\n');
      drawFooter();
      continue;
    }
    if (input.startsWith('!')) {
      const cmd = input.slice(1).trim();
      if (!cmd) {
        drawFooter();
        continue;
      }
      const { code, output } = await runShell(cmd);
      if (output !== null) {
        // the next turn sees it, like anything else said in this session
        history = [...history, { role: 'user', content: shellNote(cmd, code, output) }];
        await save();
        drawFooter();
      }
      continue;
    }
    if (input === '/undo') {
      const undone = await checkpoints.undo();
      if (undone === null) outT(p.dim('nothing to undo') + '\n');
      const { files, failed } = undone ?? { files: [], failed: [] };
      for (const f of files) outT(p.dim(`restored ${oneLine(path.relative(settings.cwd, f) || f)}`) + '\n');
      for (const f of failed) outT(p.red(`could not restore ${oneLine(path.relative(settings.cwd, f.file) || f.file)}: ${oneLine(f.reason)} (/undo tries again)`) + '\n');
      if (files.length > 0) {
        // the model must know its edits are gone, or it builds on them
        history = [...history, { role: 'user', content: undoNote(files, settings.cwd) }];
        await save();
      }
      drawFooter();
      continue;
    }
    if (input === '/yolo') {
      toggleYolo();
      continue;
    }
    if (input === '/session' || input.startsWith('/session ')) {
      const label = input.slice('/session'.length).trim();
      if (label === '') {
        outT(p.dim('sessions') + '\n');
        for (const s of listSessions(settings.cwd)) {
          const shown = s.name === '' ? 'default' : s.name;
          const isCur = s.name === currentName;
          const line = `  ${oneLine(shown)} — ${s.messages} msg${isCur ? ' · current' : ''}`;
          outT(isCur ? line + '\n' : p.dim(line) + '\n');
        }
      } else {
        // 'default' is the reserved label for the unnamed session, so every
        // row in the list can be loaded by the label it shows. An empty
        // context has nothing to save on the way out.
        const name = label === 'default' ? '' : label;
        if (history.length > 0) await save();
        currentName = name;
        await saveCurrent(settings.cwd, name);
        const loaded = loadSession(settings.cwd, name);
        history = loaded ?? [];
        ownsFile = loaded !== null;
        if (!loaded) await save(); // a new name, or a file that can't be read
        sessionTokens = 0;
        lastIn = undefined;
        lastOut = undefined;
        const shown = name === '' ? 'default' : name;
        outT(p.dim(`switched to ${oneLine(shown)} (${history.length} msg)`) + '\n');
      }
      drawFooter();
      continue;
    }

    const result = await runTurn(input, history);
    flushMd();
    if (result.cancelled) {
      // Kept, partial answer and all, so the next message can steer it.
      history = result.history;
      await save();
      outT(`\n${p.red('[interrupted]')}\n`);
      // what was typed meanwhile is the steer: it goes next, as one message
      const steer = takeQueued(lineQueue);
      if (steer !== null) lineQueue.unshift(steer);
      drawFooter();
      continue;
    }
    // A failed turn is remembered only if tools ran in it: the model must
    // know which files it already changed.
    if (result.error !== undefined && result.history.at(-1)?.role === 'tool') {
      history = result.history;
      await save();
    }
    if (result.error !== undefined) {
      reportEnd(result);
      drawFooter();
      continue;
    }
    history = result.history;
    sessionTokens += taskTokens;
    taskTokens = 0;
    if (result.usage) {
      sessionTokens += result.usage.promptTokens + result.usage.completionTokens;
      lastIn = result.usage.promptTokens;
      lastOut = result.usage.completionTokens;
      lastCached = result.usage.cachedTokens;
    }
    await save();
    reportEnd(result);
    drawFooter();
  }
  await leaveRepl();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});