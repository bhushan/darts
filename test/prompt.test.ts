import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildSystemPrompt, findInstructions } from '../src/prompt.js';
import { withTempDir } from './test-utils.js';

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

describe('findInstructions', () => {
  it('collects global, repo root and nested files, most specific last', async () => {
    await withTempDir(async (base) => {
      const home = path.join(base, 'home');
      const repo = path.join(base, 'repo');
      const cwd = path.join(repo, 'packages', 'app');
      await mkdir(path.join(repo, '.git'), { recursive: true });
      await put(path.join(home, '.darts', 'AGENTS.md'), 'global');
      await put(path.join(base, 'AGENTS.md'), 'outside the repo');
      await put(path.join(repo, 'AGENTS.md'), 'root');
      await put(path.join(cwd, 'AGENTS.md'), 'nested');
      const found = await findInstructions(cwd, home);
      assert.deepEqual(found.map((f) => f.content), ['global', 'root', 'nested']);
    });
  });

  it('looks only in the working directory outside a git repo', async () => {
    await withTempDir(async (base) => {
      const cwd = path.join(base, 'sub');
      await put(path.join(base, 'AGENTS.md'), 'parent');
      await put(path.join(cwd, 'AGENTS.md'), 'here');
      const found = await findInstructions(cwd, path.join(base, 'home'));
      assert.deepEqual(found.map((f) => f.content), ['here']);
    });
  });

  it('skips empty files', async () => {
    await withTempDir(async (cwd) => {
      await put(path.join(cwd, 'AGENTS.md'), '  \n');
      assert.deepEqual(await findInstructions(cwd, path.join(cwd, 'home')), []);
    });
  });
});

describe('buildSystemPrompt', () => {
  it('includes the environment and the instructions', () => {
    const text = buildSystemPrompt('/work/repo', [{ path: '/work/repo/AGENTS.md', content: 'Use tabs.' }]);
    assert.match(text, /coding agent/);
    assert.match(text, /Working directory: \/work\/repo/);
    assert.match(text, new RegExp(`Platform: ${process.platform}`));
    assert.match(text, /Date: \d{4}-\d{2}-\d{2}/);
    assert.match(text, /\/work\/repo\/AGENTS\.md[\s\S]*Use tabs\./);
  });

  it('has no instructions section when there are none', () => {
    assert.ok(!buildSystemPrompt('/work/repo', []).includes('# Instructions'));
  });
});
