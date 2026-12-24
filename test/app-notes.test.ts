import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createAppNotes } from '../plugins/lib/app-notes.js';

const edits = { name: 'Edits', bundle: 'com.burbn.basel.mac' };
const fresh = async () => { const dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'darts-notes-')), 'apps'); return { dir, notes: createAppNotes(dir) }; };

describe('app notes', () => {
  it('knows nothing about a new app', async () => {
    assert.equal(await (await fresh()).notes.recall(edits), '');
  });

  it('keeps what was learned for the next run, in a private file per app', async () => {
    const { dir, notes } = await fresh();
    await notes.learn(edits, 'Paste takes files');
    const again = createAppNotes(dir);
    assert.match(await again.recall(edits), /Paste takes files/);
    assert.equal(await again.recall({ name: 'Notes', bundle: 'com.apple.Notes' }), '');
    assert.deepEqual(await readdir(dir), ['com.burbn.basel.mac.md']);
    assert.equal((await stat(path.join(dir, 'com.burbn.basel.mac.md'))).mode & 0o777, 0o600);
  });

  it('keeps a note once, on one line, and rejects long or empty ones', async () => {
    const { notes } = await fresh();
    await notes.learn(edits, 'a\n# b');
    await notes.learn(edits, 'a # b');
    assert.equal((await notes.recall(edits)).split('\n').filter((l) => l.includes('a # b')).length, 1);
    await assert.rejects(notes.learn(edits, ' '), /empty/);
    await assert.rejects(notes.learn(edits, 'x'.repeat(301)), /300/);
  });

  it('forgets a note, and says when there is none like it', async () => {
    const { notes } = await fresh();
    await notes.learn(edits, 'old way');
    await notes.learn(edits, 'new way');
    await notes.forget(edits, 'old way');
    assert.doesNotMatch(await notes.recall(edits), /old way/);
    assert.match(await notes.recall(edits), /new way/);
    await assert.rejects(notes.forget(edits, 'nope'), /no note/);
  });

  it('keeps the newest 30 notes', async () => {
    const { notes } = await fresh();
    for (let i = 0; i < 32; i++) await notes.learn(edits, `note ${i}.`);
    const text = await notes.recall(edits);
    assert.doesNotMatch(text, /note [01]\./);
    assert.match(text, /note 31\./);
  });

  it('remembers menus, but not those that list what the user did', async () => {
    const { notes } = await fresh();
    await notes.menu(edits, ['Clip'], ['Split', 'Replace…']);
    await notes.menu(edits, ['Clip'], ['Split', 'Replace…', 'Crop']);
    for (const m of ['History', 'Bookmarks', 'Window', 'Apple', 'Profiles']) await notes.menu(edits, [m], ['private page']);
    await notes.menu(edits, ['File', 'Open Recent'], ['secret.pdf']);
    const text = await notes.recall(edits);
    assert.match(text, /Clip: Split, Replace…, Crop/);
    assert.equal(text.match(/Clip:/g)?.length, 1);
    assert.doesNotMatch(text, /private|secret/);
  });

  it('loses nothing when tasks learn at the same time', async () => {
    const { notes } = await fresh();
    await Promise.all(Array.from({ length: 20 }, (_, i) => notes.learn(edits, `fact ${i};`)));
    const text = await notes.recall(edits);
    for (let i = 0; i < 20; i++) assert.ok(text.includes(`fact ${i};`));
  });

  it('keeps lines the user wrote in the file', async () => {
    const { dir, notes } = await fresh();
    await notes.learn(edits, 'one');
    const file = path.join(dir, 'com.burbn.basel.mac.md');
    await writeFile(file, `${await readFile(file, 'utf8')}- my own tip\n`);
    await notes.learn(edits, 'two');
    assert.match(await notes.recall(edits), /my own tip/);
  });

  it('never leaves its folder', async () => {
    const { dir, notes } = await fresh();
    await notes.learn({ name: 'x', bundle: '../../evil' }, 'n');
    assert.equal((await readdir(dir)).length, 1);
  });
});
