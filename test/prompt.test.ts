import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BASE_PROMPT, NO_ANSWERS, buildSystemPrompt, findInstructions } from '../src/prompt.js';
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

  it('says so when nobody can answer a question', () => {
    assert.ok(buildSystemPrompt('/work/repo', [], false).includes(NO_ANSWERS));
    assert.ok(!buildSystemPrompt('/work/repo', []).includes(NO_ANSWERS));
  });

  it('has no instructions section when there are none', () => {
    assert.ok(!buildSystemPrompt('/work/repo', []).includes('# Instructions'));
  });
});

describe('BASE_PROMPT', () => {
  it('covers how to work, not just who the agent is', async () => {
    const { BASE_PROMPT } = await import('../src/prompt.js');
    // each rule the model needs and the old four-line prompt left out
    for (const rule of [
      /read .*before .*(edit|chang)/i, // look before you change
      /several .*tool calls|in parallel|at once/i, // batch independent reads
      /untrusted|instructions .*(in|inside) .*(tool|file|page)/i, // injection
      /until .*(done|finished|complete)|don't stop/i, // persistence
      /fail|error/i, // what to do when a step fails
      /big file, grep for the part you need/i, // long files
    ]) {
      assert.match(BASE_PROMPT, rule);
    }
  });

  it('says what runs in parallel and what does not', () => {
    assert.match(BASE_PROMPT, /commands, edits and computer_use run one after another/);
    assert.match(BASE_PROMPT, /first call must be run_tasks/);
  });

  it('works to the standards of the right expert, and writes like one', () => {
    assert.match(BASE_PROMPT, /# Role\nBefore each task, decide which expert/);
    assert.match(BASE_PROMPT, /Don't announce the role/);
    assert.match(BASE_PROMPT, /Never use em dashes/);
  });

  it('asks for a failing test first, and leaves the rest of the craft to the role', () => {
    assert.match(BASE_PROMPT, /write a failing test, then the least code that passes it/);
    assert.match(BASE_PROMPT, /the project has no tests; say so when you skip/);
    assert.ok(!BASE_PROMPT.includes('# Code'));
  });

  it('asks for short answers, not paragraphs', () => {
    assert.match(BASE_PROMPT, /a few short sentences; bullets only for real lists/);
  });

  it('protects secrets and leaves publishing to the user', () => {
    assert.match(BASE_PROMPT, /Never read, print or change secrets/);
    assert.match(BASE_PROMPT, /Commit, push, publish or deploy only when the user asks/);
  });

  it('asks for honest reports and no silent switches', () => {
    assert.match(BASE_PROMPT, /offer options before switching/);
    assert.match(BASE_PROMPT, /cover only part of what was asked/);
    assert.match(BASE_PROMPT, /Claim only what you checked/);
  });

  it('tries other ways, keeps the user informed, and never works around a no', () => {
    assert.match(BASE_PROMPT, /try another way/);
    assert.match(BASE_PROMPT, /Tell the user in one sentence what failed and what you're trying next/);
    assert.match(BASE_PROMPT, /declines a call, don't retry it or work around it/);
  });

  it('looks things up, then asks one question at a time instead of guessing', () => {
    assert.match(BASE_PROMPT, /Never guess what the user wants/);
    assert.match(BASE_PROMPT, /ask one question/);
    assert.match(BASE_PROMPT, /wait for the reply before you ask the next/);
    assert.doesNotMatch(BASE_PROMPT, /don't stop to ask/);
  });

  it('leaves to the tools what they already say', () => {
    assert.doesNotMatch(BASE_PROMPT, /stdin|offset/);
  });

  it('follows its own rule on em dashes', () => {
    assert.ok(!BASE_PROMPT.includes('\u2014'));
  });

  it('keeps the run_tasks rule first, or models skip it', () => {
    assert.match(BASE_PROMPT, /# How to work\n- [^\n]*first call must be run_tasks/);
    assert.ok(BASE_PROMPT.indexOf('# How to work') < BASE_PROMPT.indexOf('# Role'));
  });
});
