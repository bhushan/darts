# Changelog

## 0.2.0

- Asks instead of guessing: one question at a time, with a recommended answer. In a
  one-off run or a parallel task, where you can't reply, it says what it assumed.
- When something fails, it tells you and tries another way. If you say no to an
  action, it asks what you want instead.
- Writes a failing test before the code, in projects that have tests.
- Works to the standards of the right expert for each task, and answers in a few
  short, plain sentences.
- Told to leave secrets alone, and to commit, push, publish or deploy only when you ask.
- Shows a waiting message while a model server starts, then sends your request by
  itself. Servers ask for it with `503` and the error code `model_starting`.
- Sign-in, payment and access errors (401, 402, 403) say what to do, and never
  print a web page.
- Says which checks it didn't run and which parts it didn't cover.

## 0.1.0

### Security

- A project's `.env` can no longer redirect your messages and API key, or set
  other variables, until you trust the folder. **You will be asked once in your own
  projects that keep them there.** Variables darts doesn't use are ignored.
- Links inside a project's `.darts` folder are not followed, so a cloned project
  can't make darts overwrite or delete your files. A question about writing a
  file says so when the path is a link out of the project.
- Text from the model can no longer move the cursor or rewrite a question.
- `computer_use` doesn't act in the terminals it knows or the app darts runs in,
  shows new lines and tabs it would type, and asks before an action lets it read
  an app.
- Keys pressed as a question appears no longer answer it, and a typed answer has to
  be `y` or `yes`.

### New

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
