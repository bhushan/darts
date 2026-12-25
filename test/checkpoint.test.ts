import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Checkpoints, undoNote } from '../src/checkpoint.js';
import { withTempDir } from './test-utils.js';

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

describe('Checkpoints', () => {
  it('restores a changed file to how it was before the turn', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'a.txt');
      await writeFile(file, 'before', 'utf8');
      const cp = new Checkpoints();
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'first', 'utf8');
      await cp.remember(file); // a second change in the same turn keeps the first copy
      await writeFile(file, 'second', 'utf8');
      assert.deepEqual(await cp.undo(), [file]);
      assert.equal(await readFile(file, 'utf8'), 'before');
    });
  });

  it('restores a file that is not UTF-8 byte for byte', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'latin1.txt');
      const bytes = Buffer.from('caf\xe9\n', 'latin1');
      await writeFile(file, bytes);
      const cp = new Checkpoints();
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'changed', 'utf8');
      await cp.undo();
      assert.deepEqual(await readFile(file), bytes);
    });
  });

  it('keeps the first copy when two tasks change a file at once', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'a.txt');
      await writeFile(file, 'before', 'utf8');
      const cp = new Checkpoints();
      cp.begin();
      await Promise.all(['one', 'two'].map(async (text) => {
        await cp.remember(file);
        await writeFile(file, text, 'utf8');
      }));
      await cp.undo();
      assert.equal(await readFile(file, 'utf8'), 'before');
    });
  });

  it('deletes a file the turn created', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'new.txt');
      const cp = new Checkpoints();
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'made by the agent', 'utf8');
      assert.deepEqual(await cp.undo(), [file]);
      assert.equal(await exists(file), false);
    });
  });

  it('undoes turns one at a time, newest first, skipping turns that changed nothing', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'a.txt');
      await writeFile(file, 'v0', 'utf8');
      const cp = new Checkpoints();
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'v1', 'utf8');
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'v2', 'utf8');
      cp.begin(); // a turn that only read files
      await cp.undo();
      assert.equal(await readFile(file, 'utf8'), 'v1');
      await cp.undo();
      assert.equal(await readFile(file, 'utf8'), 'v0');
      assert.equal(await cp.undo(), null, 'nothing left to undo');
    });
  });

  it('has nothing to undo before any change', async () => {
    const cp = new Checkpoints();
    assert.equal(await cp.undo(), null);
    cp.begin();
    assert.equal(await cp.undo(), null);
  });

  it('forgets everything on clear', async () => {
    await withTempDir(async (cwd) => {
      const file = path.join(cwd, 'a.txt');
      await writeFile(file, 'v0', 'utf8');
      const cp = new Checkpoints();
      cp.begin();
      await cp.remember(file);
      await writeFile(file, 'v1', 'utf8');
      cp.clear();
      assert.equal(await cp.undo(), null);
      assert.equal(await readFile(file, 'utf8'), 'v1');
    });
  });
});

describe('undoNote', () => {
  it('tells the model which files went back, relative to the working directory', () => {
    const note = undoNote(['/repo/src/a.ts', '/elsewhere/b.txt'], '/repo');
    assert.match(note, /undid/i);
    assert.match(note, /src\/a\.ts/);
    assert.match(note, /\/elsewhere\/b\.txt/);
    assert.match(note, /bash/, 'says that shell commands were not undone');
  });
});
