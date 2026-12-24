# Security

darts runs commands, edits files and can operate your apps, so security reports
are taken seriously.

**Please report privately**, through
[a security advisory](https://github.com/bhushan/darts/security/advisories/new),
not a public issue. Say what an attacker could do and how to reproduce it. Only
the latest version gets fixes.

## What darts protects against

- Writing files, running commands and acting in apps ask first, unless you turn
  that off with `--yolo`.
- A folder's plugins and MCP servers run, and the address and key in its `.env`
  are used, only after you trust the folder.
- `computer_use` does not type into fields macOS marks as password fields. It
  stays out of the password managers it knows, as apps and as browser pages. That
  is a list, so keep others closed while it works.
- `computer_use` reads the terminals it knows and the app darts runs in, but does
  not act in them. That is a list too: a terminal it doesn't know, or one reached
  through screen sharing, is not covered. Read what you approve.
- Text from files, web pages and app windows is marked as untrusted for the
  model. A model can still be fooled by it, so read what darts asks before you
  say yes.

## What it does not

- There is no sandbox. A command you approve runs as you.
- With `--yolo`, nothing asks. Use it only where a mistake is cheap.
- What the model reads, your windows included, goes to the endpoint you set.
