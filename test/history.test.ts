import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withTempDir } from './test-utils.js';
import { loadInputHistory, saveInputHistory, HISTORY_SIZE } from '../src/history.js';

describe('input history', () => {
  it('is empty before anything was saved', async () => {
    await withTempDir(async (cwd) => {
      assert.deepEqual(loadInputHistory(cwd), []);
    });
  });

  it('round-trips newest first, as readline keeps it', async () => {
    await withTempDir(async (cwd) => {
      await saveInputHistory(cwd, ['third', 'second', 'first']);
      assert.deepEqual(loadInputHistory(cwd), ['third', 'second', 'first']);
      // the file reads oldest first, one entry per line
      const raw = await readFile(path.join(cwd, '.darts', 'history'), 'utf8');
      assert.equal(raw, 'first\nsecond\nthird\n');
    });
  });

  it('keeps the newest entries up to the cap and skips blanks', async () => {
    await withTempDir(async (cwd) => {
      const many = Array.from({ length: HISTORY_SIZE + 20 }, (_, i) => `m${HISTORY_SIZE + 19 - i}`);
      await saveInputHistory(cwd, ['', ...many]);
      const loaded = loadInputHistory(cwd);
      assert.equal(loaded.length, HISTORY_SIZE);
      assert.equal(loaded[0], `m${HISTORY_SIZE + 19}`);
    });
  });

  it('ignores blank lines in the file', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, '.darts'));
      await writeFile(path.join(cwd, '.darts', 'history'), 'a\n\n  \nb\n');
      assert.deepEqual(loadInputHistory(cwd), ['b', 'a']);
    });
  });
});
