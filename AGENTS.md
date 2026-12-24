# darts — agent notes

## Commands

```bash
npm test              # full suite (node:test via tsx, test/*.test.ts)
npm run test:watch    # watch mode
npm run build         # tsc -p tsconfig.build.json → dist/
npm start -- "task"   # run from source (tsx)
```

## Rules

- **Run `npm run build` after every source change.** The global `darts`
  command (npm link) runs `dist/cli.js`, not the source — an unbuilt
  change is invisible locally.
- **Every tool is a file in `plugins/`**, named after the tool, plain JS with
  JSDoc types (`npx tsc --noEmit` checks them). Shared helpers go in
  `plugins/lib/`. Plugins need no build, but may import only types from `src/`.
- Keep requests cache-friendly: never change earlier messages, the tool list or
  its order mid-session, except in `compact()`.
- Tests-first where possible: one `test/*.test.ts` per module.
- Keep `src/` framework-free; the only runtime dependency is `openai`.