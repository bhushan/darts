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
- Tests-first where possible: one `test/*.test.ts` per module.
- Keep `src/` framework-free; the only runtime dependency is `openai`.