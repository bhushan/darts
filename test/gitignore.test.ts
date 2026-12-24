import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ignoreDataDir } from '../src/gitignore.js';
import { withTempDir } from './test-utils.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const read = (cwd: string) => readFile(path.join(cwd, '.gitignore'), 'utf8');

// the developer's own global ignore file must not decide these tests
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.XDG_CONFIG_HOME = '/nonexistent';

describe('ignoreDataDir', () => {
  it('creates .gitignore in a git project, once', async () => {
    await withTempDir(async (cwd) => {
      git(cwd, 'init', '-q');
      assert.equal(await ignoreDataDir(cwd), true);
      assert.equal(await ignoreDataDir(cwd), false);
      assert.equal(await read(cwd), '.darts/\n');
      await mkdir(path.join(cwd, '.darts'));
      await writeFile(path.join(cwd, '.darts', 'session.json'), '[]');
      assert.doesNotMatch(git(cwd, 'status', '--porcelain'), /\.darts/);
    });
  });

  it('keeps what is there, even without a final newline', async () => {
    await withTempDir(async (cwd) => {
      git(cwd, 'init', '-q');
      await writeFile(path.join(cwd, '.gitignore'), 'dist\nnode_modules');
      await ignoreDataDir(cwd);
      assert.equal(await read(cwd), 'dist\nnode_modules\n.darts/\n');
    });
  });

  it('uses the repo root from a subfolder', async () => {
    await withTempDir(async (cwd) => {
      git(cwd, 'init', '-q');
      const sub = path.join(cwd, 'packages', 'a');
      await mkdir(sub, { recursive: true });
      assert.equal(await ignoreDataDir(sub), true);
      assert.equal(await read(cwd), '.darts/\n');
      assert.equal(existsSync(path.join(sub, '.gitignore')), false);
    });
  });

  it('does nothing when it is already ignored, or tracked and ignored', async () => {
    await withTempDir(async (cwd) => {
      git(cwd, 'init', '-q');
      await mkdir(path.join(cwd, '.darts'));
      await writeFile(path.join(cwd, '.darts', 'x'), '');
      git(cwd, 'add', '.darts/x');
      await writeFile(path.join(cwd, '.gitignore'), '.darts\n');
      assert.equal(await ignoreDataDir(cwd), false);
      assert.equal(await read(cwd), '.darts\n');
    });
  });

  it('leaves folders outside git alone', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(await ignoreDataDir(cwd), false);
      assert.equal(existsSync(path.join(cwd, '.gitignore')), false);
    });
  });
});
