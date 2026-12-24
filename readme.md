<p align="center">
  <img src="assets/logo.svg" alt="" width="96" height="96">
</p>

<h1 align="center">darts</h1>

<p align="center">
  <b>A small coding agent for your terminal that can also use your Mac.</b><br>
  Any OpenAI-compatible model. Up to 20 agents at once. One runtime dependency.
</p>

<p align="center">
  <a href="https://github.com/bhushan/darts/actions/workflows/ci.yml"><img src="https://github.com/bhushan/darts/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@rckstrbhushan/darts"><img src="https://img.shields.io/npm/v/@rckstrbhushan/darts?color=4169E1" alt="npm version"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A520-4169E1" alt="Node 20 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-4169E1" alt="License MITNC-1.0"></a>
</p>

<p align="center">
  <a href="https://bhushan.github.io/darts/">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="DESIGN.md">Design</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

![Named pointers in different colours fill in a form, start music and run tests at the same time](assets/hero.svg)

darts reads your repo, edits files, runs your tests and searches the web. On
macOS it also reads and operates your apps, in the background, while you keep
your own mouse.

- **Your model.** OpenAI, OpenRouter, Ollama, LM Studio, vLLM or anything else
  that speaks the same API.
- **Many hands.** Ask for several things at once and each gets its own agent,
  name and colour.
- **Any Mac app.** It works from the text of the window, not screenshots, so the
  model doesn't need to see images.
- **It asks first.** Before it writes, runs a command or clicks. `/undo` puts
  edited files back.
- **Small enough to read.** Every tool is one file in [`plugins/`](plugins).

## Quick start

You need Node 20 or later.

```bash
npm install -g @rckstrbhushan/darts
export OPENAI_API_KEY=sk-...

cd your-project
darts "fix the failing tests"     # one task
darts                             # or a conversation
```

With a model on your own machine:

```bash
export OPENAI_BASE_URL=http://localhost:11434/v1   # Ollama
export OPENAI_API_KEY=local                        # any value will do
darts --model <a model that can call tools>
```

For the newest version, which can be ahead of npm:

```bash
git clone https://github.com/bhushan/darts && cd darts
npm install && npm run build && npm link
```

### Things to ask

```text
fix the failing tests and explain what was wrong
play some music in Spotify, and run the tests
compare the price of this keyboard on these five shops
fill in the form open in Chrome with my details from about-me.md
```

## Contents

- [Setup](#setup)
- [Usage](#usage)
- [Flags](#flags)
- [Project instructions](#project-instructions)
- [Plugins and MCP servers](#plugins-and-mcp-servers)
- [REPL commands](#repl-commands)
- [Tools](#tools)
- [Several things at once](#several-things-at-once)
- [Computer use (macOS)](#computer-use-macos)
- [Developing darts](#developing-darts)
- [Design](#design)
- [Contributing](#contributing)
- [License](#license)

## Setup

Environment variables (flags win over them):

| Var                | Default                                             |
|--------------------|-----------------------------------------------------|
| `OPENAI_BASE_URL`  | `https://api.openai.com/v1`                          |
| `OPENAI_API_KEY`   | required                                             |
| `AGENT_MODEL`      | `gpt-4o-mini`                                        |
| `AGENT_COMPACT_AT` | `64000` (set it below your model's context window)   |
| `AGENT_MAX_TURNS`  | `25` (raise it for long tasks, e.g. `500`)           |

These can also go in `~/.darts/.env`, or in a project's `.env` (see
[`.env.example`](.env.example)). From a project, darts asks once before it uses
the address or a key, because a stranger's project could point them elsewhere.

## Usage

```bash
darts "fix the failing tests"           # single-shot
darts                                  # REPL
darts --yolo --model llama3 "..."       # flags
```

(From a clone: `npm start -- "task"`.)

### Flags

- `--model <name>`: override the model
- `--yolo`: skip all tool confirmations
- `--max-turns <n>`: cap agent loop iterations (default 25, or `AGENT_MAX_TURNS`)
- `--compact-at <n>`: summarize older messages past this many tokens
- `--trust`: run this folder's plugins and MCP servers without asking
- `--fresh`: start a new session, ignoring the saved one

### Project instructions

darts reads `~/.darts/AGENTS.md`, then `AGENTS.md` from the repo root down to the
current folder.

### Plugins and MCP servers

Both run code at startup, so darts lists them and asks before the first run in a
folder, and again when they change.

MCP servers live in `.mcp.json`: `~/.darts/.mcp.json` loads in every folder (no trust
prompt, it's yours), the folder's own `./.mcp.json` once the folder is trusted, and
the folder's entry wins a name clash. A `command` runs a local server over stdio; a
`url` connects to a remote one over streamable HTTP (https, or http on localhost):

```json
{
  "mcpServers": {
    "local": { "command": "node", "args": ["server.js"] },
    "notion": { "url": "https://mcp.notion.com/mcp" },
    "api": { "url": "https://example.com/mcp", "headers": { "x-api-key": "${MY_KEY}" } }
  }
}
```

A remote server that asks for sign-in opens the browser once (OAuth with PKCE);
tokens are cached in `~/.darts/mcp-auth/` and refreshed when they expire. For a
server without client registration, add the client you registered with it:
`"clientId"`, `"clientSecret"` (may be `${ENV_VAR}`) and `"callbackPort"` (its
redirect is `http://127.0.0.1:<port>/callback`). A static `"token"` is sent as a
bearer header instead.

### REPL commands

- `/clear`: reset conversation history and clear the screen
- `/session`: list sessions; `/session <name>` loads or starts one
- `/undo`: put back the files the agent's last turn changed (`write_file` and
  `edit_file` only; what `bash` did is not undone). Repeat to go further back,
  up to 20 turns. The model is told its edits are gone.
- `/yolo`: toggle confirmation mode
- `/exit`: quit (bare `exit`/`quit` also work)

Typing `/` as the first character pops up autocomplete hints for these
commands above the input box; they narrow as you type (`/c` → `/clear`).

## Tools

| Tool          | Notes                                            |
|---------------|--------------------------------------------------|
| `read_file`   | up to 2000 lines / ~50 KB per call, then a note with the offset to read on from |
| `write_file`  | create or overwrite a file (asks first)          |
| `edit_file`   | exact-match string replacement (asks first)      |
| `list_dir`    | list a directory (sorted)                        |
| `grep`        | regex search, skips `node_modules`, `.git`, `dist`, `.darts` |
| `glob`        | find files by name or path pattern               |
| `bash`        | run a shell command, captures output (asks first) |
| `run_tasks`   | several things at once, each with its own agent, colour and pointer |
| `web_search`  | search the web (Exa, free; `EXA_API_KEY` raises limits) |
| `web_fetch`   | fetch a page as text; URLs no search returned ask first |
| `computer_use` | read and operate any macOS app or browser in the background |

Read-only tools (`read_file`, `list_dir`, `grep`, `glob`, `web_search`) run in
parallel when the model asks for several at once.

### Several things at once

Ask for independent things together, e.g. "play some music in Spotify, and run
the tests and fix what fails", or for the same thing many times, e.g. "compare
this price on eight shops". darts starts an agent for each part (up to 20) and
runs them side by side. In Chrome and other Chromium browsers each agent opens a
window of its own, so they don't wait for each other. Each has a name and a
colour, on its lines in the terminal and on its pointer on screen; royal blue
stays the main agent's. A question says which task asks. Esc stops them all. Each
agent uses its own tokens.

### Computer use (macOS)

Ask for something in any app, e.g. "find the invoice from March in Mail" or "fill
in the form open in Chrome". darts reads the app as text through the macOS
Accessibility API and presses its buttons directly. It works with any model, uses
your own signed-in windows, and leaves your mouse alone: the agent has its own
royal blue pointer, which shows where it is about to act and what it will do.

- Allow your terminal app under System Settings > Privacy & Security >
  Accessibility. Reading an app that draws its own interface (`ocr`) also needs
  Screen & System Audio Recording.
- The first use builds a small helper into `~/.darts/bin`, which needs the
  Command Line Tools (`xcode-select --install`).
- It asks once before reading an app, and before every action; `/yolo` skips both.
  What it reads goes to your model.
- A form is filled all at once, with a pointer on each field (up to 20), and is
  submitted only after every field has been checked.
- It remembers how each app works: steps that worked, and its menus with their
  shortcuts, one file per app in `~/.darts/apps/`. The next run starts with them. It asks before
  saving a note; read, edit or delete the files as you like.
- It doesn't type into password fields, and stays out of the password managers it
  knows. Keep others closed while it works.
- It reads terminals but never acts in them, or in the app darts runs in.

## Adding your own tools

A tool is one JavaScript file, with no build step. Put this in
`plugins/now.js` in your project and darts offers it to the model:

```js
export default {
  name: 'now',
  description: 'Return the current date and time in UTC (ISO 8601).',
  parameters: { type: 'object', properties: {} },
  autoApprove: true, // don't ask before running it
  async execute() {
    return { content: new Date().toISOString() };
  },
};
```

[`plugins/examples/now.js`](plugins/examples/now.js) explains every field, and the
built-in tools are longer examples.

## Developing darts

```bash
git clone https://github.com/bhushan/darts && cd darts
npm install

npm start -- "task"    # run from source (tsx)
npm run dev            # watch mode
npm test               # full suite (node:test via tsx)
npm run test:watch     # watch mode
npm run build          # tsc → dist/ (the global `darts` runs dist/cli.js)
```

The rules for changes are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Design

[DESIGN.md](DESIGN.md) covers how it all works and why: the agent loop, context and
caching, sessions, trust, and computer use.

## Contributing

Bug reports, ideas and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
Report security problems [privately](SECURITY.md).

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE): MIT-style terms for everyone except
Anthropic, PBC and its systems. That makes it source-available rather than open
source as the OSI defines it.
