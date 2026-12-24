<p align="center">
  <img src="assets/logo.svg" alt="darts logo" width="120" height="120">
</p>

<h1 align="center">darts</h1>

<p align="center">
  A minimal CLI coding agent built from scratch on any OpenAI-compatible endpoint.
</p>

<p align="center">
  <a href="#usage"><img src="https://img.shields.io/badge/usage-REPL%20%2F%20single--shot-4169E1?style=flat-square" alt="usage"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A520-3C873A?style=flat-square&logo=node.js&logoColor=white" alt="node >= 20">
  <img src="https://img.shields.io/badge/runtime%20deps-1%20(openai)-8A2BE2?style=flat-square" alt="one runtime dependency">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-E0533D?style=flat-square" alt="license MITNC-1.0"></a>
  <a href="DESIGN.md"><img src="https://img.shields.io/badge/design-DESIGN.md-6B7280?style=flat-square" alt="design doc"></a>
</p>

---

**darts** is a coding agent you run from the terminal. Point it at any
OpenAI-compatible endpoint (OpenAI, Ollama, vLLM, OpenRouter, LM Studio, …)
and it reads your repo, edits files, runs your tests, searches the web, and
even drives macOS apps for you — with up to 20 agents working side by side.

No frameworks. No plugin marketplace. One runtime dependency (`openai`).
Every tool is a single readable file in [`plugins/`](plugins).

## Quick start

```bash
npm install -g @rckstrbhushan/darts

export OPENAI_API_KEY=sk-...

cd your-project
darts "fix the failing tests"     # single-shot
darts                             # or start the REPL
```

Works with any endpoint — set `OPENAI_BASE_URL` and go:

```bash
OPENAI_BASE_URL=http://localhost:11434/v1 AGENT_MODEL=llama3 darts "explain this codebase"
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

```bash
npm install -g @rckstrbhushan/darts    # or npm install in a clone
```

Set your API key:

```bash
export OPENAI_API_KEY=sk-...
```

Optional environment variables (CLI flags override):

| Var                | Default                                             |
|--------------------|-----------------------------------------------------|
| `OPENAI_BASE_URL`  | `https://api.openai.com/v1`                          |
| `OPENAI_API_KEY`   | required                                             |
| `AGENT_MODEL`      | `gpt-4o-mini`                                        |
| `AGENT_COMPACT_AT` | `64000` (set it below your model's context window)   |
| `AGENT_MAX_TURNS`  | `25` (raise it for long tasks, e.g. `500`)           |

Values in a `.env` file are picked up too — see [`.env.example`](.env.example).

## Usage

```bash
darts "fix the failing tests"           # single-shot
darts                                  # REPL
darts --yolo --model llama3 "..."       # flags
```

(From a clone: `npm start -- "task"`.)

### Flags

- `--model <name>` — override the model
- `--yolo` — skip all tool confirmations
- `--max-turns <n>` — cap agent loop iterations (default 25, or `AGENT_MAX_TURNS`)
- `--compact-at <n>` — summarize older messages past this many tokens
- `--trust` — run this folder's plugins and MCP servers without asking
- `--fresh` — start a new session, ignoring the saved one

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

- `/clear` — reset conversation history and clear the screen
- `/session` — list sessions; `/session <name>` loads or starts one
- `/undo` — put back the files the agent's last turn changed (`write_file` and
  `edit_file` only; what `bash` did is not undone). Repeat to go further back,
  up to 20 turns. The model is told its edits are gone.
- `/yolo` — toggle confirmation mode
- `/exit` — quit (bare `exit`/`quit` also work)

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
window of its own, so they don't wait for each other. Each has a name and a colour of its own, on its lines in the
terminal and on its pointer on screen; royal blue stays the main agent's. A
question says which task asks. Esc stops them all. Each agent uses its own
tokens.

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
- It asks once before reading an app and before every action; `/yolo` skips both.
  What it reads goes to your model.
- A form is filled all at once, with a pointer on each field (up to 20), and is
  submitted only after every field has been checked.
- It remembers how each app works: steps that worked and what the menus offer, one
  file per app in `~/.darts/apps/`. The next run starts with them. It asks before
  saving a note; read, edit or delete the files as you like.
- It never types into password fields and stays out of password managers.

## Adding your own tools

Each built-in tool is one file in [`plugins/`](plugins) — plain JS with JSDoc
types, no build step. Copy [`plugins/examples/now.js`](plugins/examples/now.js)
into a `plugins/` folder in your project and darts picks it up:

```js
/**
 * @param {{ task: string }} args
 */
export default async function now({ task }, { say }) {
  say(`It is ${new Date().toLocaleTimeString()}`);
  return `The time is ${new Date().toISOString()}`;
}
```

Shared helpers live in `plugins/lib/`. Plugins may import only types from `src/`.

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

House rules ([AGENTS.md](AGENTS.md)):

- **Build after every source change** — the global `darts` command runs
  `dist/cli.js`, not the source.
- **Every tool is a file in `plugins/`** — `npx tsc --noEmit` checks them.
- **Requests stay cache-friendly** — never change earlier messages, the tool
  list or its order mid-session, except in `compact()`.
- **Tests-first where possible** — one `test/*.test.ts` per module.
- **`src/` stays framework-free** — the only runtime dependency is `openai`.

## Design

[DESIGN.md](DESIGN.md) has the full design and the reasoning behind the
decisions — the agent loop, compaction, sessions, trust prompts, and why
darts looks the way it does.

## Contributing

Bug reports, ideas and pull requests are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) for how to get set up, and the
[Code of Conduct](CODE_OF_CONDUCT.md) for how we treat each other.

## License

MIT + NO CLAUDE (MITNC-1.0) — MIT-style terms for everyone, except
Anthropic, PBC and its systems. Source-available, not OSI open source
(the Open Source Definition forbids restrictions targeting specific
parties). See [LICENSE](LICENSE).