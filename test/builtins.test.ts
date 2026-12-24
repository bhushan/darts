import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_DIR, isBuiltinDir, loadBuiltins } from '../src/builtins.js';
import { findRepoCode } from '../src/trust.js';
import { withTempDir } from './test-utils.js';

describe('built-in tools', () => {
  it('are one file per tool in plugins/, named after the tool', async () => {
    const files = (await readdir(BUILTIN_DIR)).filter((f) => f.endsWith('.js')).sort();
    assert.equal(path.basename(BUILTIN_DIR), 'plugins');
    assert.deepEqual(files, (await loadBuiltins()).map((t) => `${t.name}.js`));
  });

  it('come in the same order every time: the tool list leads the cached prefix', async () => {
    const names = (await loadBuiltins()).map((t) => t.name);
    assert.deepEqual(names, [...names].sort());
  });

  it('need no trust prompt when darts runs in its own repo', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(await isBuiltinDir(path.join(cwd, 'plugins')), false);
      await symlink(BUILTIN_DIR, path.join(cwd, 'plugins'));
      assert.equal(await isBuiltinDir(path.join(cwd, 'plugins')), true);
      assert.equal(await findRepoCode(cwd), null);
    });
  });
});
