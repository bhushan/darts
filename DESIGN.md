# Design: darts

darts is a CLI coding agent built from scratch on any OpenAI-compatible endpoint.

## Agent loop

```
user prompt
  messages = [system, ...history, user]
  repeat (max N turns, default 25):
    response = model.chat(messages, tools)
    messages.push(response)
    if response has no tool_calls:
      return response.content        # done
    for each tool_call:
      result = dispatch(tool_call)   # may prompt user first
      messages.push(tool result)
```

- **Stop condition:** assistant message with no `tool_calls`. When the model hit
  its output limit (`finish_reason: length`) the answer is marked as cut off;
  a one-off run then exits 1, and a task counts as failed.
- **Iteration cap:** `--max-turns` (default 25) so it can't run away.
- **Parallel reads:** a run of consecutive calls to tools marked
  `concurrent` (read-only, never asks: `read_file`, `list_dir`, `grep`,
  `glob`, `web_search`) starts all at once. A call that may write or ask
  splits the run, so it never races the calls around it. Each call starts as
  soon as its arguments have arrived, while the reply is still streaming.
  Results are still
  reported and answered in the model's order.
- **Errors are recoverable:** a failed tool call returns the error text as the
  tool result; the model sees it and can retry or change approach.
- **Bad calls never run:** malformed JSON or missing required arguments go
  back to the model as an error, before any confirmation. Malformed arguments
  are stored as `{}` so strict servers accept the replayed history.
- **Interrupt:** Esc or Ctrl-C aborts the model call and the running tool,
  and answers the remaining tool calls with "not run".
- **Interrupted turns:** the REPL stays alive and keeps the turn in history,
  partial answer included, ending on an assistant message marked
  `[interrupted by the user]`. Lines queued during the turn are the steer:
  the leading plain ones go next, joined into one message (a queued
  `/command` or `!command` still runs on its own). A failed model call keeps
  the turn only if tools ran in it. Single-shot exits 1 on an error, a
  cancel, or the turn cap.
- **History:** kept in-memory per session; single-shot mode (`agent "task"`)
  starts fresh, REPL mode accumulates turns.

## Tools (v1)

| Tool          | Args                                        | Notes |
|---------------|---------------------------------------------|-------|
| `read_file`   | `path`, `offset?`, `limit?`                 | at most 2000 lines / 50 KB a call, cut at a line boundary, with a note giving the offset to read on from; a file that fits comes back exactly as on disk |
| `write_file`  | `path`, `content`                           | create or overwrite |
| `edit_file`   | `path`, `old_string`, `new_string`, `replace_all?` | exact match; ambiguous (N>1, no replace_all) is an error |
| `list_dir`    | `path`                                      | names + kind, sorted |
| `grep`        | `pattern`, `path?`, `include?`              | native TS walk + regex; skips `node_modules`, `.git`, `dist`, `.darts`; reads 32 files at a time |
| `glob`        | `pattern`, `path?`                          | names at any depth, or paths when the pattern has a slash |
| `bash`        | `command`, `timeout?`                       | own process group, empty stdin; the default 120s timeout kills the whole group; keeps the first and last ~15KB of each stream, and saves longer output whole; background processes holding its output stop when darts exits |
| `run_tasks`   | `tasks: [{ name, prompt }]`                 | 2 to 20 agents side by side; see Tasks |
| `web_search`  | `query`, `count?`                           | Exa's hosted MCP endpoint; results marked untrusted |
| `web_fetch`   | `url`, `offset?`                            | HTML to text, 40k chars a call; URLs no search returned ask first |
| `computer_use` | `action`, then `app`, `element`, `text`, ... | macOS only; see Computer use |

All tools take paths relative to cwd (absolute allowed). No sandbox in v1;
path escapes are noted but permitted.

## Safety model

- **Auto-approve:** tools marked `autoApprove: true` (`read_file`, `list_dir`, `grep`).
- **Confirm:** `write_file`, `edit_file` (show a preview), `bash` (show command).
- `--yolo` flag skips all confirmations.
- **Undo:** before `write_file` or `edit_file` changes a file, the tool hands
  its path to `ctx.checkpoint`; the REPL keeps the file's content from before
  each turn (`src/checkpoint.ts`, last 20 turns, in memory). `/undo` puts the
  newest turn's files back (deleting files it created) and adds a note to
  history so the model knows. A file that can't be put back doesn't stop the
  others, and the next `/undo` tries it again. Changes made through `bash` are not tracked.
- Confirmation prompt shows the action + a short preview; `y/N` to run. On a
  terminal only a line entered after the prompt counts, so a queued message
  can't approve a command.

## Tasks

`run_tasks` runs 2 to 20 agents at the same time (`src/tasks.ts`; the plugin only
checks its arguments). Each is a `runAgent` of its own with a fresh conversation.
It gets the same system prompt and tool list as the main agent, so the provider's
cache covers it, and its text comes back as the tool result.

- **Who is who.** `ctx.task` carries a name and a colour. The CLI paints the
  task's lines with it and computer_use its pointer. A name keeps its colour for
  the session; two tasks in one run never share one; royal blue is the main
  agent's.
- **Questions** go through one queue in the CLI, prefixed with the task's name.
  Task lines are held back while one is on screen.
- **By default.** The first rule of the system prompt is to split work that can be
  split. Model calls retry longer inside tasks, for rate limits.
- **One place, one task at a time.** computer_use takes turns per app; different
  apps go in parallel. A task that opens a link in a Chromium browser gets its own
  window (`--new-window`), sees and acts only in that one, and shares no turn:
  before keys go out, the helper makes that window the app's main one, without
  bringing the app forward. The helper does one thing at a time, so a task waits for
  its page in short checks and the pages load side by side. The helper runs one request at a time, but pointers move
  on timers and the waiting happens in Node, so they glide together.
- One level deep: `ctx.runTasks` is missing inside a task.
- Tasks share the working directory. They are told to stay out of each other's
  files; nothing enforces it.

## Computer use

`plugins/computer_use.js` is the tool, `lib/computer.js` its logic (testable
without a Mac app), `lib/mac-helper.swift` the macOS side, and
`lib/mac-helper.js` builds that and keeps one running, as JSON lines over stdio.

- **Text, not screenshots.** `look` prints the accessibility tree, one line per
  element, with a number on whatever can be acted on. Any text model can use it,
  a page costs far fewer tokens than an image, and there are no coordinates to
  miss. Browsers expose the whole page the same way, so there is no browser
  driver, extension or separate profile. Chromium and Electron build that tree
  only when asked (`AXEnhancedUserInterface`, `AXManualAccessibility`).
- **Background.** Clicks are accessibility actions; keys go to the app's process.
  The user's pointer and focus stay put, except when an app brings itself forward.
  Background apps ignore wheel events and Command shortcuts, so scrolling works the
  scroll bar (page keys on the web), a shortcut presses its menu item, and
  replacing selects the text range.
- **Forms go in one step.** `fill` takes up to 20 text fields: one pointer glides
  to each, then the helper sets them all in one request and reads each back.
  Chrome turns a value set this way into real `input` and `change` events, so no
  field needs the focus. `then_click` runs only if every field kept its text, and
  asks separately. One model call, where an agent per field would need twenty and
  still take turns on the page.
- **Actions answer with a diff** of the screen, so most steps need no second look.
  An element keeps its number while the helper runs.
- **Safety.** One question per app before reading it, one per action. The helper
  checks that the element still has the approved role and name. Typing needs the
  field to have the focus, and Return is pressed only there. No password fields,
  no known password managers (apps or browser pages), even in yolo. Terminals and
  the app darts runs in are read-only: a key sent there could answer darts' own
  question. New lines show as ⏎ in the question and are typed as Return only with
  `submit`. A click on text found by OCR reads the picture again first.
- **Pointer.** A click-through panel per task shows the target and the action
  while the user is asked and while it runs.
- **App notes.** `lib/app-notes.js` keeps `~/.darts/apps/<bundle id>.md`: up to 30
  one-line notes the model saved with `learn`, and the top-level menus it opened, with their shortcuts.
  They are added to the first result about an app, once per agent, so earlier
  messages never change. Screen text could try to plant a note, so saving asks the
  user, and notes come back labelled as hints, never instructions. Only menu items
  with a shortcut are kept: pages, files and people a menu lists have none.
- **OCR** (`ocr: true`) is the fallback for apps that expose nothing: text found
  in a picture of the window, on this Mac, clicked by position.

## Config

Variables (shell env wins; then the nearest `.env` walking up from cwd,
git-style; then `~/.darts/.env`). A project's `.env` is part of the repo: until the
folder is trusted only `AGENT_*` is read from it, and variables darts doesn't use
are never set:

| Var              | Default                  |
|------------------|--------------------------|
| `OPENAI_BASE_URL`| `https://api.openai.com/v1` |
| `OPENAI_API_KEY` | required (local servers may accept any value) |
| `AGENT_MODEL`    | `gpt-4o-mini`            |
| `AGENT_COMPACT_AT` | `64000`                |

Flags: `--model`, `--yolo`, `--trust`, `--max-turns`, `--compact-at`, `--fresh`, `--help`, `--version`.

## Layout

```
package.json / tsconfig.json / tsconfig.build.json
plugins/                 the built-in tools, one file each (shipped with the package)
  lib/         helpers they share
  examples/    a plugin to copy
src/
  config.ts    env + flags -> resolved settings
  types.ts     shared types (ToolDef, ToolResult, RunContext, Settings)
  client.ts    OpenAI adapter (chat.completions with tools, baseURL override)
  builtins.ts  loads the package's own plugins/
  cache.ts     prompt-cache hints per provider
  gitignore.ts adds .darts/ to the project's .gitignore
  outputs.ts   long output saved under .darts/outputs/
  checkpoint.ts file copies from before each turn, for /undo
  registry.ts  tool registry: discovery, overrides, gate + dispatch
  loop.ts      the agent loop above
  compact.ts   measuring, deduplicating and shrinking the context
  prompt.ts    system prompt, environment, AGENTS.md files
  server.ts    model server errors with an action, waiting while it starts
  trust.ts     asks before a folder's plugins and MCP servers run
  session.ts   history persistence (.darts/session.json, .darts/sessions/)
  commands.ts  the REPL command list (help text, banner, autocomplete hints)
  cli.ts       entry: REPL + single-shot modes
test/                  one *.test.ts per module + test-utils.ts helpers
```

## Decisions

- **`openai` SDK, not raw fetch** — one dep, and `baseURL` makes it work with
  OpenRouter, Ollama, vLLM, etc.
- **Chat Completions API, not Responses API** — far better support across
  OpenAI-compatible endpoints.
- **Streaming** — answers and tool calls stream; tool-call fragments are
  joined by index.
- **grep implemented natively** — no ripgrep dependency, predictable behavior.
- **System prompt** (`BASE_PROMPT` in `src/prompt.ts`): look before
  changing, batch independent reads, grep big files first, keep going until the
  task is verified, change approach on failure, no destructive commands
  unless asked, and treat file/command/web text as untrusted data. The model
  picks the expert role for each task itself, so the prompt stays the same and
  cached. Code is test-first; secrets stay unread and nothing is
  published unless asked; answers are a few short, honest sentences. When
  something is unclear it asks one question at a time; one-off runs and tasks,
  where nobody can answer, state their assumptions instead (`NO_ANSWERS`).
  Then the environment and AGENTS.md files.

## CLI

```
darts "fix the failing tests"       # single-shot
darts                               # REPL (starts fresh; /session loads a saved one)
darts --fresh                       # new session, ignoring the saved one
darts --yolo --model llama3 "..."   # flags
darts --help / --version
```

REPL commands: `/clear` (reset conversation history + clear screen),
`/session` (list sessions; load or start one by name), `/undo` (put back
the files the last turn changed), `/yolo` (toggle
confirmation mode), `/exit` (quit; bare `exit`/`quit` also work). Model
output streams live; Esc or Ctrl-C interrupts the running turn and sends
any queued lines next (at the prompt Ctrl-C clears the input box).

## Terminal UI

Model output is rendered from a streamed subset of markdown:
fenced code blocks (fences swallowed, dim `│ ` gutter, blank lines above
and below the block), headings (bold cyan), lists (dim markers, nesting
preserved), bold, italic, and inline code chips. Fenced code is
syntax-highlighted (`src/highlight.ts`): keywords magenta, strings green,
numbers yellow, comments dim italic — for the common languages, with
multi-line state for block comments, template literals and docstrings. A
fence holding a git diff (`diff`/`git`/`patch`, or an untagged fence whose
first line looks like diff output) renders `+` green, `-` red, `@@` cyan,
file headers dim and the `diff --git` line bold. Lines render when their
newline arrives, so nothing flickers half-styled mid-stream
(`src/markdown.ts`).

While a turn runs, one "live" line animates a braille-frame spinner
(`src/spinner.ts`): first the dim `thinking` line — replaced in place by the
first delta — then each tool call's `⚙ tool brief` line, which spins while
its tool runs and swaps the frame for a green ✔ the moment the result is in
hand (`onToolDone`), freezing when the next output arrives. The
tick redraws only that line and restores the cursor, so streaming text and
the confirmation prompt are undisturbed; when stdout isn't a TTY the
spinner is skipped. `edit_file` calls print a diff preview below the tool
line — removals red, additions green — and `write_file` previews the file
it puts down the same way, all additions green; both are capped with a
`… +N more` note (`src/diff.ts`), so the code being written is visible
whether or not the run is confirmed. The `edit_file` confirmation prompt
then carries just the path.

On a real terminal the REPL sets a scroll region covering everything but
the footer, in the normal buffer so terminal scrollback keeps working. The
transcript scrolls inside the region — including when you scroll up to read
old messages — while the footer stays pinned to the bottom. The footer is
the status bar on the last row with the input box above it: a `╭─╮`/`╰─╯`
frame around the `❯ ` prompt line (`src/inputbox.ts`). The input wraps hard
at the box's text width (terminal columns minus the frame, prompt and
margins), so the echo and the redraw always agree on line breaks; the frame
grows upward as the text wraps and shrinks back on submit. Every keystroke
redraws the whole footer in place — the erase zone starts at the higher of
the old and new frame top, so a shrunken box leaves no remnant.

When the input starts with `/`, autocomplete hints ride above the frame
(`src/commands.ts` + `hintRows` in `src/inputbox.ts`): the command list
filtered by prefix, so `/` shows every command, `/c` narrows to
`/clear`, and the hint stays up while `/session`'s argument is typed. The
hints share the frame's erase zone and never climb past the first row, so
they leave no remnant when they vanish.

On submit the message is promoted into a green `❯` bubble at the *end of the
transcript* (`endRow`, recorded after each turn) — the cursor itself lives
in the box, so the bubble no longer depends on where the echo landed. The
response then streams from the row below the bubble. During a turn the
keystroke redraw is suspended (the cursor belongs to the transcript, and
typed-ahead input echoes into the flow); the box redraws empty when a line
is submitted. When stdout isn't a TTY (pipes, tests) readline emits no
keypress events, so the box is drawn once per prompt and the frame anchors
to a phantom 24 rows. The bar shows: model, mode (`confirm`/`yolo`), a
context-usage bar measured against the compaction threshold, session token
total, the last turn's in/out delta, and message count — parts are dropped
by lowest priority so the bar always fits one line (a wrapped bar would
break the erase-in-place rendering). Tool calls print a dim `⚙ tool brief`
line as they happen.

Anchoring uses a cursor tracker (`src/ui.ts`) that follows row/col through
every write, including escape sequences — no cursor-position round-trips
through stdin (which would collide with readline input). All writes, mine
and readline's echo alike, go through a tracked stdout wrapper — which has
to report `isTTY`, or readline never emits the keypress events the redraw
listens for. The rendering positions the footer with absolute line jumps
(`\x1b[{row}d`, which the tracker follows), so the footer never lingers in
the transcript. The tracker treats a wrapped line and a newline at the
region bottom the same way — the region scrolls and the cursor stays put —
so a long streamed answer can never drift below the region into the footer.
Colors respect `NO_COLOR` and switch off automatically when
stdout isn't a TTY.

Known rough edges: readline tracks cursor position against the terminal
width, not the box's text width, so history recall (↑/↓) on a wrapped line
can land the cursor off; and the box width is fixed at startup, so a resize
redraws at the old width until the next prompt.

## Context and cache

**Stable prefix.** Providers reuse the longest unchanged start of a request, so
darts only appends: the tool list keeps its order (built-ins by file name, MCP
servers in config order) and is complete before the first turn, and earlier
messages never change outside compaction. `src/cache.ts` adds
`prompt_cache_key` (a hash of the folder) on OpenAI and OpenRouter, and
`cache_control` for Claude models on OpenRouter. Other endpoints get no extra
fields, since strict servers reject them. The status bar shows the cached share
of the last turn's prompt.

**Nothing is lost for good.** Long text goes to `.darts/outputs/` (ignored by
git, readable only by the user, deleted after 30 days) and the conversation
keeps the path, so the model can grep or read it:

- `bash` output over its budget, up to 50 MB a stream
- any other result over 64k characters, MCP tools included; if it can't be
  saved it is kept whole instead
- whatever compaction removes

**Repeated output** of 1,000 characters or more is stored once. A repeat becomes
a pointer to the first copy; compaction puts the text back if that copy goes.

**Compaction** (`src/compact.ts`) runs before a model call once the context
reaches `compactAt` tokens (default 64k; `--compact-at` or `AGENT_COMPACT_AT`),
also in the middle of a turn. The size is the server's own count of the last
request plus an estimate (chars/4) of what came after. Recent messages up to
half the limit stay as they are, and so do the current request and the latest
tool step. Tool calls are never split from their results. In order:

1. Older tool output is replaced by a note with the path of its saved copy. No
   model call; done if that frees enough.
2. Otherwise the model summarizes the older messages. The request is the
   previous one plus an instruction, with `tool_choice: none`, so the provider's
   cache covers it. If the server refuses it, a plain-text transcript with
   shortened tool output is sent instead. The summary names the file holding the
   full transcript.

If the server says the context is too long, darts compacts once and retries, so
a model with a smaller window still works. Set the limit below the model's
window to avoid that failed call. A failed summary falls back to the full
history and isn't retried in that run. The summary goes inside the one system
message, because some chat templates reject a second.

## Startup

The prompt appears before the slow parts are done. MCP servers connect in
parallel in the background and the first turn waits for them (Esc doesn't);
browser sign-ins still happen one at a time. The `openai` SDK loads after the
prompt is drawn, and Node's compile cache keeps it compiled between runs.

## Project instructions

The system prompt (`src/prompt.ts`) adds the working directory, platform and
date, then `~/.darts/AGENTS.md` and every `AGENTS.md` from the git root down to
cwd, most specific last. Files are re-read each turn. Outside a git repo only
cwd is checked.

## Trust

Plugins and MCP servers run code at startup, so darts first lists them and asks
(`src/trust.ts`). A yes is stored in `~/.darts/trusted.json` with a hash of
`.mcp.json` and every file under `plugins/`, subfolders and links
included; a change asks again. Scripts that an MCP command points to, and what
plugins import from elsewhere, are not hashed. Without a terminal nothing is
loaded unless `--trust` is passed. `--yolo` does not imply trust.

## Sessions

In a git project darts adds `.darts/` to the repo root's `.gitignore` at startup,
unless git already ignores it (`src/gitignore.ts`).

The REPL persists history to `.darts/` after every turn. Each run
starts with a fresh (empty) context — a saved conversation is only loaded
when asked for: `/session` lists the sessions, `/session <name>` loads one
(`'default'` is the unnamed session; named ones live in
`.darts/sessions/<name>.json`). The active session's name is remembered
across restarts in `.darts/current`, but its messages stay on disk until
loaded. A run only writes to, or clears, a session file it made or loaded: when
a conversation is already saved under the active name, the new one gets a dated
name (`2026-12-25-143205`), and startup says how to load the earlier one. Files
are written beside the old one and renamed, so a crash can't damage it.
`/clear` wipes the active session; single-shot mode is stateless. Stored history excludes the system
prompt (re-prepended each run).

## Testing

`npm test` runs the suite with Node's built-in test runner (`node:test`) via
tsx — no test framework dependency. One test file per module (SRP): config,
tools, registry, loop, session, client. The CLI is tested end-to-end: spawned
processes talk to a mock HTTP server that scripts model responses, covering
tool dispatch, confirmation gates, EOF handling, session save/load, and plugin
loading. Tests live in `test/`; the base tsconfig type-checks `src` + `test`,
while `tsconfig.build.json` emits only `src` to `dist`.

## Plugins

The built-in tools are plugins in the package's own `plugins/` folder, always
loaded and never asked about. Add yours in your project:

Anything in `plugins/` (cwd) matching `.ts` / `.mts` / `.js` / `.mjs` is
auto-loaded at startup once the folder is trusted. Each file default-exports a tool, or an array of
tools; `name`, `description`, and `execute` are required (`parameters` is
optional — an empty schema is filled in). Plugins load after the built-ins,
so a plugin can override a built-in by name (warning to stderr). Tools need
confirmation unless they set `autoApprove: true`. An optional `icon` (an
emoji, say) replaces the ⚙ on the tool's line; escape sequences and control
characters are stripped and it is cut to four characters. `.ts` plugins need a TS
runtime (`npm start` runs via tsx); the built `darts` runs plain node, so
`.js` / `.mjs` is the portable plugin format. Broken plugins (syntax errors,
invalid exports) are skipped with a warning — the agent still starts.
See `plugins/examples/now.js`.
