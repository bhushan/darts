# Contributing to darts

Thanks for your interest! darts is a small, opinionated codebase — that's the
point — so contributions that keep it small and readable are the ones most
likely to land.

## Ground rules

- **`src/` stays framework-free.** The only runtime dependency is `openai`.
  If a feature needs a library, it probably belongs in a plugin.
- **Every tool is a file in `plugins/`** — plain JS with JSDoc types, named
  after the tool. Shared helpers go in `plugins/lib/`.
- **Tests-first where possible** — one `test/*.test.ts` per module, using
  `node:test`.
- **Requests stay cache-friendly** — never change earlier messages, the tool
  list or its order mid-session, except in `compact()`.

## Getting set up

```bash
git clone https://github.com/bhushan/darts
cd darts
npm install

npm start -- "task"    # run from source (tsx)
npm test               # full suite
npm run build          # tsc → dist/
```

`npx tsc --noEmit` type-checks both `src/` and the JSDoc-typed plugins.

Run the global command against your build with:

```bash
npm link               # the `darts` command now runs your dist/cli.js
```

Remember to `npm run build` after source changes — the global command runs
`dist/`, not the source.

## Opening a pull request

1. Branch from `main` and keep the change focused — one idea per PR.
2. Add or update a test in `test/` for anything you change in `src/`.
3. Make sure `npm test`, `npx tsc --noEmit` and `npm run build` all pass.
4. Update `readme.md` / `DESIGN.md` if behaviour or design changed.
5. Describe what and why in the PR; link any related issue.

## Adding a tool plugin

Copy [`plugins/examples/now.js`](plugins/examples/now.js) into `plugins/`,
give it JSDoc types for its arguments and return value, and export a default
async function. That's the whole contract.

## Reporting issues

Please include:

- what you ran and what happened (terminal output if it's a bug)
- your model and endpoint (`AGENT_MODEL`, and whether `OPENAI_BASE_URL` is set)
- your Node version (`node --version`)

Thanks for making darts better.