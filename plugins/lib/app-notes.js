// What computer_use has learned about each app, kept between runs in
// ~/.darts/apps/<bundle id>.md: plain files the user can read, edit or delete.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_NOTES = 30;
const MAX_NOTE = 300;
const MAX_ITEMS = 40;
/** menus that list what the user did or has, not what the app can do */
const PERSONAL = /history|bookmark|recent|window|apple|profile|people|tab|account|favou?rite|playlist|mailbox|services/i;

/** @typedef {{ name: string, bundle: string }} App */
/** @typedef {{ learned: string[], menus: string[] }} Notes */

/** @param {string} s */
const oneLine = (s) => s.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();

export function createAppNotes(dir = path.join(os.homedir(), '.darts', 'apps')) {
  /** @type {Promise<unknown>} one change at a time: tasks learn side by side */
  let last = Promise.resolve();

  /** @param {App} app */
  const fileOf = (app) => path.join(dir, `${(app.bundle || app.name).replace(/[^\w.-]/g, '_').replace(/^\.+/, '_')}.md`);

  /** @param {App} app @returns {Promise<Notes>} */
  const load = async (app) => {
    const text = await readFile(fileOf(app), 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    /** @type {Notes} */
    const notes = { learned: [], menus: [] };
    let into = notes.learned;
    for (const line of text.split('\n')) {
      if (line.startsWith('## ')) into = line === '## Menus' ? notes.menus : notes.learned;
      else if (line.startsWith('- ')) into.push(oneLine(line.slice(2)));
    }
    return notes;
  };

  /** @param {App} app @param {(notes: Notes) => boolean | void} edit false: nothing to save */
  const change = (app, edit) => {
    const turn = last.then(async () => {
      const notes = await load(app);
      if (edit(notes) === false) return;
      const list = (/** @type {string} */ title, /** @type {string[]} */ lines) => (lines.length ? `\n## ${title}\n\n${lines.map((l) => `- ${l}\n`).join('')}` : '');
      const text = `# ${oneLine(app.name)}\n\nWhat darts learned about this app. Edit or delete anything here.\n${list('Learned', notes.learned)}${list('Menus', notes.menus)}`;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const partial = `${fileOf(app)}.${process.pid}`;
      await writeFile(partial, text, { mode: 0o600 });
      await rename(partial, fileOf(app));
    });
    last = turn.catch(() => {});
    return turn;
  };

  return {
    /** @param {App} app @returns {Promise<string>} '' when nothing is known */
    recall: async (app) => {
      await last;
      const { learned, menus } = await load(app);
      return [...learned.slice(-MAX_NOTES), ...menus].map((l) => `- ${l}`).join('\n');
    },

    /** @param {App} app @param {string} note */
    learn: async (app, note) => {
      const line = oneLine(note);
      if (!line) throw new Error('the note is empty');
      if (line.length > MAX_NOTE) throw new Error(`a note is one line of at most ${MAX_NOTE} characters`);
      await change(app, (n) => {
        if (n.learned.includes(line)) return false;
        n.learned = [...n.learned, line].slice(-MAX_NOTES);
      });
    },

    /** @param {App} app @param {string} note */
    forget: (app, note) =>
      change(app, (n) => {
        const left = n.learned.filter((l) => l !== oneLine(note));
        if (left.length === n.learned.length) throw new Error('there is no note with exactly that text');
        n.learned = left;
      }),

    // Only items with a shortcut are passed in: those belong to the app, while
    // pages, files and people a menu lists have none, in any language.
    /** What a top-level menu offers. @param {App} app @param {string[]} at @param {string[]} items */
    menu: async (app, at, items) => {
      if (at.length !== 1 || PERSONAL.test(at[0]) || !items.length) return;
      const start = `${oneLine(at[0])}: `;
      const line = start + items.slice(0, MAX_ITEMS).map((i) => oneLine(i).slice(0, 60)).join(', ');
      await change(app, (n) => {
        if (n.menus.includes(line)) return false;
        n.menus = [...n.menus.filter((l) => !l.startsWith(start)), line];
      });
    },
  };
}
