# Changelog

## Unreleased

- **`computer_use`** (macOS): reads and operates any app or browser in the
  background, with a pointer of its own.
- **`run_tasks`**: up to 20 agents side by side, each with a name, a colour and,
  in Chromium browsers, its own window.
- **Forms** are filled in one step and submitted only after every field is checked.
- **App notes**: darts remembers how each app works, shortcuts included, in
  `~/.darts/apps/`.
- `/undo` works when several agents change files at the same time.

## 0.0.4

- Starts faster: MCP servers connect in the background.
- `grep` reads files in parallel; read-only tools start while the reply streams.
- Requests keep a stable start, so the provider's cache is used better.
- Long output is saved in `.darts/outputs/`, where the model can look it up.
- Built-in tools moved to `plugins/`, one file each.

## 0.0.3

- `/undo` puts back the files the last turn changed.
- Read-only tools run in parallel.
- `read_file` reads long files in pages.

## 0.0.2

- Remote MCP servers over streamable HTTP, with sign-in.
- MCP servers in `~/.darts/.mcp.json` load in every folder.
- `AGENT_MAX_TURNS` for longer tasks.
