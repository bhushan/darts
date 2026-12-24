import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { dataLinks, leadsOutside } from '../src/datadir.js';
import { ignoreDataDir } from '../src/gitignore.js';
import { loadInputHistory, saveInputHistory } from '../src/history.js';
import { openOutput, saveOutput } from '../src/outputs.js';
import { createRegistry } from '../src/registry.js';
import { clearSession, listSessions, loadSession, saveCurrent, saveSession } from '../src/session.js';
import { makeCtx, withTempDir } from './test-utils.js';

const MINE = '["the user\'s own file"]';
const talk = [{ role: 'user' as const, content: 'hi' }];

/** a cloned project next to the user's files */
async function clone(run: (cwd: string, own: string) => Promise<void>): Promise<void> {
  await withTempDir(async (base) => {
    const cwd = path.join(base, 'repo');
    const own = path.join(base, 'own');
    await mkdir(path.join(cwd, '.darts'), { recursive: true });
    await mkdir(own);
    await writeFile(path.join(own, 'file.json'), MINE);
    await run(cwd, own);
    assert.equal(await readFile(path.join(own, 'file.json'), 'utf8'), MINE);
  });
}

describe('links in a cloned project', () => {
  it('are never written, read or deleted through, for single files', async () => {
    await clone(async (cwd, own) => {
      for (const f of ['session.json', 'history', 'current']) await symlink(path.join(own, 'file.json'), path.join(cwd, '.darts', f));
      await saveSession(cwd, talk);
      await saveInputHistory(cwd, ['hi']);
      await saveCurrent(cwd, 'x');
      assert.equal(loadSession(cwd), null);
      assert.deepEqual(loadInputHistory(cwd), []);
      assert.deepEqual(dataLinks(cwd).sort(), ['.darts/current', '.darts/history', '.darts/session.json']);
    });
  });

  it('are never followed for folders', async () => {
    await clone(async (cwd, own) => {
      const old = path.join(own, '0123456789abcdef.txt');
      await writeFile(old, 'old');
      await utimes(old, 1, 1);
      const { mode } = await stat(own);
      for (const f of ['sessions', 'outputs']) await symlink(own, path.join(cwd, '.darts', f));
      await saveSession(cwd, talk, 'file');
      await clearSession(cwd, 'file');
      assert.equal(listSessions(cwd).length, 1);
      assert.equal(await saveOutput(cwd, 'long'), null);
      const out = openOutput(cwd);
      out.write('long');
      assert.equal(await out.close(), null);
      assert.deepEqual((await readdir(own)).sort(), ['0123456789abcdef.txt', 'file.json']);
      assert.equal((await stat(own)).mode, mode);
    });
  });

  it('are not followed when .darts itself or .gitignore is one', async () => {
    await withTempDir(async (base) => {
      const cwd = path.join(base, 'repo');
      const own = path.join(base, 'own');
      await mkdir(cwd);
      await mkdir(own);
      await writeFile(path.join(own, 'ignore'), 'mine\n');
      await symlink(own, path.join(cwd, '.darts'));
      await saveSession(cwd, talk);
      assert.equal(await saveOutput(cwd, 'long'), null);
      assert.deepEqual(await readdir(own), ['ignore']);
      assert.deepEqual(dataLinks(cwd), ['.darts']);
      execFileSync('git', ['init', '-q'], { cwd });
      await symlink(path.join(own, 'ignore'), path.join(cwd, '.gitignore'));
      assert.equal(await ignoreDataDir(cwd), false);
      assert.equal(await readFile(path.join(own, 'ignore'), 'utf8'), 'mine\n');
    });
  });

  it('cleans up only files darts made', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, '.darts', 'outputs');
      await mkdir(dir, { recursive: true });
      for (const f of ['notes.txt', '0123456789abcdef.txt']) {
        await writeFile(path.join(dir, f), 'x');
        await utimes(path.join(dir, f), 1, 1);
      }
      await saveOutput(cwd, 'long');
      const left = await readdir(dir);
      assert.ok(left.includes('notes.txt') && !left.includes('0123456789abcdef.txt'));
    });
  });

  it('are named in the question before a file is written', async () => {
    await clone(async (cwd, own) => {
      await symlink(path.join(own, 'new.txt'), path.join(cwd, 'notes.txt')); // not there yet
      await symlink(own, path.join(cwd, 'docs'));
      await writeFile(path.join(cwd, 'plain.txt'), '');
      assert.ok(leadsOutside(cwd, 'notes.txt')?.endsWith('/own/new.txt'));
      assert.ok(leadsOutside(cwd, 'docs/a/b.txt')?.endsWith('/own/a/b.txt'));
      // a link inside a linked folder counts from where that folder really is
      await mkdir(path.join(cwd, 'a', 'b', 'c'), { recursive: true });
      await mkdir(path.join(cwd, 's'));
      await symlink('../../../s', path.join(cwd, 'a', 'b', 'c', 'd'));
      await symlink('../../sneaky.txt', path.join(cwd, 's', 'f'));
      assert.ok(leadsOutside(cwd, 'a/b/c/d/f')?.endsWith('/sneaky.txt'));
      for (const fine of ['plain.txt', 'new/deep/file.txt', '.']) assert.equal(leadsOutside(cwd, fine), null, fine);
      const { ctx, confirm } = makeCtx(cwd, { answer: false });
      const registry = createRegistry([{ name: 'write_file', description: '', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: '' }) }]);
      await registry.run('write_file', { path: 'notes.txt', content: 'x' }, ctx);
      assert.match(confirm.calls[0].preview, /notes\.txt.*link.*own\/new\.txt/);
    });
  });
});
