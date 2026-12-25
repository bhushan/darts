import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  clearSession,
  freeSessionName,
  listSessions,
  loadCurrent,
  loadSession,
  saveCurrent,
  saveSession,
  sessionFile,
} from '../src/session.js';
import { withTempDir } from './test-utils.js';

const history: ChatCompletionMessageParam[] = [
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{"path": "."}' } },
    ],
  },
  { role: 'tool', tool_call_id: 'c1', content: 'src/' },
  { role: 'assistant', content: 'done' },
];

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('sessionFile', () => {
  it('points at .darts/session.json under the cwd', () => {
    assert.equal(sessionFile('/some/cwd'), path.join('/some/cwd', '.darts', 'session.json'));
  });

  it('points named sessions under .darts/sessions/', () => {
    assert.equal(
      sessionFile('/some/cwd', 'refactor'),
      path.join('/some/cwd', '.darts', 'sessions', 'refactor.json'),
    );
  });
});

describe('saveSession / loadSession', () => {
  it('round-trips history exactly, including tool calls', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      const loaded = loadSession(cwd);
      assert.deepEqual(loaded, history);
    });
  });

  it('creates the .darts directory if missing', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      assert.ok(await exists(path.join(cwd, '.darts', 'session.json')));
    });
  });

  it('leaves no half-written or temporary file behind', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      await saveSession(cwd, history);
      assert.deepEqual(await readdir(path.join(cwd, '.darts')), ['session.json']);
    });
  });

  it('overwrites a previous session', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      await saveSession(cwd, [{ role: 'user', content: 'fresh' }]);
      const loaded = loadSession(cwd);
      assert.equal(loaded?.length, 1);
      assert.equal(loaded?.[0].role, 'user');
    });
  });
});

describe('freeSessionName', () => {
  const now = new Date(2026, 11, 25, 9, 5, 7);

  it('keeps a name nothing is saved under, or only an empty conversation', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(freeSessionName(cwd, '', now), '');
      await saveSession(cwd, [], 'alpha');
      assert.equal(freeSessionName(cwd, 'alpha', now), 'alpha');
    });
  });

  it('gives a dated name when a conversation is saved there, and never the same one twice', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      assert.equal(freeSessionName(cwd, '', now), '2026-12-25-090507');
      await saveSession(cwd, history, '2026-12-25-090507');
      assert.equal(freeSessionName(cwd, '', now), '2026-12-25-090507-2');
    });
  });

  it('does not take a file it cannot read for an empty one', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, '.darts'), { recursive: true });
      await writeFile(sessionFile(cwd), '{not json', 'utf8');
      assert.equal(freeSessionName(cwd, '', now), '2026-12-25-090507');
    });
  });
});

describe('loadSession edge cases', () => {
  it('returns null when no session exists', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(loadSession(cwd), null);
    });
  });

  it('returns null on corrupt JSON', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, '.darts'), { recursive: true });
      await writeFile(sessionFile(cwd), '{not json', 'utf8');
      assert.equal(loadSession(cwd), null);
    });
  });

  it('returns null when the file is not an array', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, '.darts'), { recursive: true });
      await writeFile(sessionFile(cwd), '{"messages": []}', 'utf8');
      assert.equal(loadSession(cwd), null);
    });
  });
});

describe('clearSession', () => {
  it('deletes the session file', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      await clearSession(cwd);
      assert.ok(!await exists(sessionFile(cwd)));
      assert.equal(loadSession(cwd), null);
    });
  });

  it('does not throw when there is nothing to clear', async () => {
    await withTempDir(async (cwd) => {
      await clearSession(cwd);
      assert.ok(!await exists(sessionFile(cwd)));
    });
  });

  it('keeps the file human-readable', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      const raw = await readFile(sessionFile(cwd), 'utf8');
      assert.ok(raw.includes('\n'));
      assert.equal(JSON.parse(raw).length, history.length);
      await rm(sessionFile(cwd));
    });
  });
});

describe('named sessions', () => {
  it('round-trips a named session without touching the default', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history, 'refactor');
      assert.deepEqual(loadSession(cwd, 'refactor'), history);
      assert.equal(loadSession(cwd), null); // default stays separate
      assert.ok(await exists(path.join(cwd, '.darts', 'sessions', 'refactor.json')));
    });
  });

  it('keeps two named sessions independent', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history, 'a');
      await saveSession(cwd, [{ role: 'user', content: 'other' }], 'b');
      assert.equal(loadSession(cwd, 'a')?.length, 4);
      assert.equal(loadSession(cwd, 'b')?.length, 1);
    });
  });

  it('clears a named session', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history, 'refactor');
      await clearSession(cwd, 'refactor');
      assert.equal(loadSession(cwd, 'refactor'), null);
      assert.ok(await exists(sessionFile(cwd)) === false);
    });
  });
});

describe('listSessions', () => {
  it('lists the default session even when it is empty', async () => {
    await withTempDir(async (cwd) => {
      assert.deepEqual(listSessions(cwd), [{ name: '', messages: 0 }]);
    });
  });

  it('includes named sessions with counts, sorted after the default', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history, 'refactor'); // 4 messages
      await saveSession(cwd, [{ role: 'user', content: 'x' }], 'alpha'); // 1
      assert.deepEqual(listSessions(cwd), [
        { name: '', messages: 0 },
        { name: 'alpha', messages: 1 },
        { name: 'refactor', messages: 4 },
      ]);
    });
  });

  it('counts the default session messages', async () => {
    await withTempDir(async (cwd) => {
      await saveSession(cwd, history);
      assert.equal(listSessions(cwd)[0].messages, 4);
    });
  });
});

describe('current session pointer', () => {
  it('defaults to the empty name', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(loadCurrent(cwd), '');
    });
  });

  it('round-trips the current name', async () => {
    await withTempDir(async (cwd) => {
      await saveCurrent(cwd, 'refactor');
      assert.equal(loadCurrent(cwd), 'refactor');
    });
  });

  it('reads back an empty name as the default', async () => {
    await withTempDir(async (cwd) => {
      await saveCurrent(cwd, 'refactor');
      await saveCurrent(cwd, '');
      assert.equal(loadCurrent(cwd), '');
    });
  });
});