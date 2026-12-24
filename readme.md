# darts

A CLI coding agent built from scratch on any OpenAI-compatible endpoint.

## Setup

```bash
npm install -g @rckstrbhushan/darts    # or npm install in a clone
```

Set your API key:

```bash
export OPENAI_API_KEY=sk-...
```

Optional environment variables (CLI flags override):

| Var               | Default                        |
|-------------------|--------------------------------|
| `OPENAI_BASE_URL` | `https://api.openai.com/v1`    |
| `OPENAI_API_KEY`  | required                       |
| `AGENT_MODEL`     | `gpt-4o-mini`                  |
| `AGENT_COMPACT_AT` | `64000` (set it below your model's context window) |
| `AGENT_MAX_TURNS` | `25` (raise it for long tasks, e.g. `500`) |

## Usage

```bash
npm start -- "fix the failing tests"      # single-shot
npm start                                 # REPL
npm start -- --yolo --model llama3 "..."  # flags
```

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

Each tool is one file in [`plugins/`](plugins). To add your own, copy
`plugins/examples/now.js` into a `plugins/` folder in your project.

In a git project, darts adds `.darts/` (its sessions and saved output) to your
`.gitignore`.

Output too long for the conversation is saved in `.darts/outputs/`
(deleted after 30 days), where the model can look it up again.

See `DESIGN.md` for the full design and decisions.

## License

MIT + NO CLAUDE (MITNC-1.0) — MIT-style terms for everyone, except
Anthropic, PBC and its systems. Source-available, not OSI open source
(the Open Source Definition forbids restrictions targeting specific
parties). See [LICENSE](LICENSE).