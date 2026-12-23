# darts

A CLI coding agent built from scratch on any OpenAI-compatible endpoint.

## Setup

```bash
npm install darts -g    # or npm install in a clone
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
- `/yolo` — toggle confirmation mode
- `/exit` — quit (bare `exit`/`quit` also work)

Typing `/` as the first character pops up autocomplete hints for these
commands above the input box; they narrow as you type (`/c` → `/clear`).

## Tools

| Tool          | Notes                                            |
|---------------|--------------------------------------------------|
| `read_file`   | read a file, optionally at an offset/limit       |
| `write_file`  | create or overwrite a file                       |
| `edit_file`   | exact-match string replacement                   |
| `list_dir`    | list a directory (sorted)                        |
| `grep`        | regex search, skips `node_modules` and `.git`    |
| `bash`        | run a shell command, captures output             |

See `DESIGN.md` for the full design and decisions.

## License

MIT + NO CLAUDE (MITNC-1.0) — MIT-style terms for everyone, except
Anthropic, PBC and its systems. Source-available, not OSI open source
(the Open Source Definition forbids restrictions targeting specific
parties). See [LICENSE](LICENSE).