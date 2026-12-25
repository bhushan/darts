import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { killRunningCommands } from '../plugins/bash.js';
import { loadBuiltins } from '../src/builtins.js';
import { createRegistry } from '../src/registry.js';
import { makeCtx, withTempDir } from './test-utils.js';

const builtinTools = await loadBuiltins();

const registry = createRegistry(builtinTools);

describe('tool registry', () => {
  it('defines the built-in tools', () => {
    assert.deepEqual(
      builtinTools.map((t) => t.name).sort(),
      ['bash', 'computer_use', 'edit_file', 'glob', 'grep', 'list_dir', 'read_file', 'run_tasks', 'web_fetch', 'web_search', 'write_file'],
    );
  });

  it('rejects unknown tools', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('teleport', {}, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /unknown tool/);
    });
  });
});

describe('read_file', () => {
  it('reads full content', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'one\ntwo\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'a.txt' }, ctx);
      assert.equal(res.content, 'one\ntwo\n');
      assert.ok(!res.isError);
    });
  });

  it('slices with offset and limit', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'a\nb\nc\nd\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'a.txt', offset: 2, limit: 2 }, ctx);
      assert.equal(res.content, 'b\nc');
    });
  });

  it('errors on a missing file', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'nope.txt' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /error reading file/);
    });
  });

  it('truncates files over the result cap', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'big.txt'), 'x'.repeat(250_000), 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'big.txt' }, ctx);
      assert.match(res.content, /truncated/);
      assert.ok(res.content.length < 250_000);
    });
  });

  it('returns at most 2000 lines by default and says where to go on', async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`);
      await writeFile(path.join(cwd, 'long.txt'), lines.join('\n'), 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'long.txt' }, ctx);
      assert.ok(res.content.startsWith('line 1\n'));
      assert.match(res.content, /line 2000\n/);
      assert.doesNotMatch(res.content, /line 2001\b/);
      assert.match(res.content, /lines 1-2000 of 2500.*offset=2001/);
    });
  });

  it('cuts a read at a line boundary near the byte cap and says where to go on', async () => {
    await withTempDir(async (cwd) => {
      // 1000 lines of ~100 chars: ~100 KB, over the cap but under the line limit
      const lines = Array.from({ length: 1000 }, (_, i) => `${String(i + 1).padStart(4, '0')} ${'y'.repeat(95)}`);
      await writeFile(path.join(cwd, 'wide.txt'), lines.join('\n'), 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'wide.txt' }, ctx);
      assert.ok(res.content.length < 60_000, `got ${res.content.length} chars`);
      const shown = res.content.split('\n').filter((l) => /^\d{4} y+$/.test(l));
      const last = Number(shown.at(-1)!.slice(0, 4));
      assert.ok(shown.every((l) => l.length === 100), 'no line is cut in half');
      assert.match(res.content, new RegExp(`lines 1-${last} of 1000.*offset=${last + 1}`));
    });
  });

  it('pages on from an offset', async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`);
      await writeFile(path.join(cwd, 'long.txt'), lines.join('\n'), 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('read_file', { path: 'long.txt', offset: 2001 }, ctx);
      assert.ok(res.content.startsWith('line 2001\n'));
      assert.ok(res.content.endsWith('line 2500'), 'the rest fits, so no note');
    });
  });
});

describe('checkpoints', () => {
  it('write_file and edit_file report the file before changing it', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'hello', 'utf8');
      const seen: { file: string; content: string | null }[] = [];
      const { ctx } = makeCtx(cwd, { yolo: true });
      ctx.checkpoint = async (file) => {
        seen.push({ file, content: await readFile(file, 'utf8').catch(() => null) });
      };
      await registry.run('write_file', { path: 'b.txt', content: 'new' }, ctx);
      await registry.run('edit_file', { path: 'a.txt', old_string: 'hello', new_string: 'bye' }, ctx);
      assert.deepEqual(seen, [
        { file: path.join(cwd, 'b.txt'), content: null },
        { file: path.join(cwd, 'a.txt'), content: 'hello' },
      ]);
    });
  });

  it('a failed edit records nothing', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'hello', 'utf8');
      const seen: string[] = [];
      const { ctx } = makeCtx(cwd, { yolo: true });
      ctx.checkpoint = async (file) => {
        seen.push(file);
      };
      await registry.run('edit_file', { path: 'a.txt', old_string: 'absent', new_string: 'x' }, ctx);
      assert.deepEqual(seen, []);
    });
  });
});

describe('write_file', () => {
  it('creates the file and any parent directories', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('write_file', { path: 'deep/nested/note.txt', content: 'hello' }, ctx);
      assert.ok(!res.isError);
      assert.equal(await readFile(path.join(cwd, 'deep/nested/note.txt'), 'utf8'), 'hello');
    });
  });

  it('reports bytes written', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('write_file', { path: 'note.txt', content: 'hello' }, ctx);
      assert.equal(res.content, 'wrote 5 bytes to note.txt');
    });
  });
});

describe('edit_file', () => {
  it('leaves a file that is not UTF-8 alone', async () => {
    await withTempDir(async (cwd) => {
      const bytes = Buffer.from('caf\xe9 = 1\nx = 2\n', 'latin1');
      await writeFile(path.join(cwd, 'a.txt'), bytes);
      const { ctx } = makeCtx(cwd, { yolo: true });
      const res = await registry.run('edit_file', { path: 'a.txt', old_string: 'x = 2', new_string: 'x = 3' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /not UTF-8/);
      assert.deepEqual(await readFile(path.join(cwd, 'a.txt')), bytes);
    });
  });

  it('keeps a byte order mark', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), '\ufeffx = 2\n', 'utf8');
      const { ctx } = makeCtx(cwd, { yolo: true });
      await registry.run('edit_file', { path: 'a.txt', old_string: 'x = 2', new_string: 'x = 3' }, ctx);
      assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), '\ufeffx = 3\n');
    });
  });

  it('replaces an exact match', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'hello world\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run(
        'edit_file',
        { path: 'a.txt', old_string: 'hello', new_string: 'goodbye' },
        ctx,
      );
      assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), 'goodbye world\n');
      assert.match(res.content, /replaced 1 occurrence/);
    });
  });

  it('errors when old_string is missing', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'hello\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run(
        'edit_file',
        { path: 'a.txt', old_string: 'zebra', new_string: 'x' },
        ctx,
      );
      assert.equal(res.isError, true);
      assert.match(res.content, /not found/);
    });
  });

  it('errors on ambiguous matches without replace_all', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'ab\nab\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run(
        'edit_file',
        { path: 'a.txt', old_string: 'ab', new_string: 'x' },
        ctx,
      );
      assert.equal(res.isError, true);
      assert.match(res.content, /appears 2 times/);
    });
  });

  it('replaces all occurrences with replace_all', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'ab\nab\nab\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run(
        'edit_file',
        { path: 'a.txt', old_string: 'ab', new_string: 'x', replace_all: true },
        ctx,
      );
      assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), 'x\nx\nx\n');
      assert.match(res.content, /replaced 3 occurrence/);
    });
  });
});

describe('list_dir', () => {
  it('lists sorted entries with directories marked', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, 'sub'));
      await writeFile(path.join(cwd, 'a.txt'), '', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('list_dir', { path: '.' }, ctx);
      assert.equal(res.content, 'a.txt\nsub/');
    });
  });

  it('reports empty directories', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('list_dir', { path: '.' }, ctx);
      assert.equal(res.content, '(empty directory)');
    });
  });

  it('errors on missing directories', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('list_dir', { path: 'nope' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /error listing directory/);
    });
  });
});

describe('grep', () => {
  it('finds matches as path:line:content', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'f.txt'), 'one\ntwo\nthree\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'two' }, ctx);
      assert.equal(res.content, 'f.txt:2:two');
    });
  });

  it('applies the include filter', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.ts'), 'needle in ts\n', 'utf8');
      await writeFile(path.join(cwd, 'b.js'), 'needle in js\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'needle', include: '*.ts' }, ctx);
      assert.equal(res.content, 'a.ts:1:needle in ts');
    });
  });

  it('skips node_modules, .git, and dist', async () => {
    await withTempDir(async (cwd) => {
      await mkdir(path.join(cwd, 'node_modules'), { recursive: true });
      await mkdir(path.join(cwd, 'dist'), { recursive: true });
      await writeFile(path.join(cwd, 'node_modules', 'dep.js'), 'needle\n', 'utf8');
      await writeFile(path.join(cwd, 'dist', 'bundle.js'), 'needle\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'needle' }, ctx);
      assert.match(res.content, /no matches/);
    });
  });

  it('skips darts\' own data, and says when something could not be read', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      await mkdir(path.join(cwd, '.darts'));
      await writeFile(path.join(cwd, '.darts', 'session.json'), 'needle');
      await writeFile(path.join(cwd, 'locked.txt'), 'needle', { mode: 0o000 });
      const res = await registry.run('grep', { pattern: 'needle' }, ctx);
      assert.equal(res.content, 'no matches for /needle/\n[1 file(s) or folder(s) could not be read]');
    });
  });

  it('keeps file order when many files match', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const names = Array.from({ length: 100 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`);
      await Promise.all(names.map((n, i) => writeFile(path.join(cwd, n), 'pad\n'.repeat((100 - i) * 50) + 'needle')));
      const res = await registry.run('grep', { pattern: 'needle' }, ctx);
      assert.deepEqual(res.content.split('\n').map((l) => l.split(':')[0]), names);
    });
  });

  it('skips binary files', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'bin.dat'), 'needle\u0000rest\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'needle' }, ctx);
      assert.match(res.content, /no matches/);
    });
  });

  it('reports when nothing matches', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'f.txt'), 'one\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'zzz' }, ctx);
      assert.equal(res.content, 'no matches for /zzz/');
    });
  });

  it('rejects empty patterns and invalid regexes', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const empty = await registry.run('grep', { pattern: '' }, ctx);
      assert.equal(empty.isError, true);
      const bad = await registry.run('grep', { pattern: '([unclosed' }, ctx);
      assert.equal(bad.isError, true);
      assert.match(bad.content, /invalid regex/);
    });
  });

  it('caps at 200 matches', async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 250 }, (_, i) => `match line ${i}`).join('\n');
      await writeFile(path.join(cwd, 'f.txt'), lines, 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'match' }, ctx);
      assert.match(res.content, /truncated at 200 matches/);
      assert.equal(res.content.split('\n').length, 201);
    });
  });

  it('searches a single file path directly', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'f.txt'), 'keep\ndrop\n', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('grep', { pattern: 'keep', path: 'f.txt' }, ctx);
      assert.equal(res.content, 'f.txt:1:keep');
    });
  });
});

describe('bash', () => {
  it('captures stdout and exit code 0', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'echo hi' }, ctx);
      assert.match(res.content, /stdout:\nhi/);
      assert.match(res.content, /exit code: 0/);
      assert.ok(!res.isError);
    });
  });

  it('flags non-zero exits', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'exit 3' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /exit code: 3/);
    });
  });

  it('captures stderr', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'echo oops >&2' }, ctx);
      assert.match(res.content, /stderr:\noops/);
    });
  });

  it('runs in the working directory', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'pwd' }, ctx);
      assert.match(res.content, /darts-test-/);
    });
  });

  it('kills commands that exceed the timeout', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'sleep 5', timeout: 1 }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /killed after 1s timeout/);
    });
  });

  it('rejects empty commands', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: '' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /empty command/);
    });
  });
});

describe('confirmation gate', () => {
  it('auto-approves read-only tools', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'x\n', 'utf8');
      const { ctx, confirm } = makeCtx(cwd);
      await registry.run('read_file', { path: 'a.txt' }, ctx);
      await registry.run('list_dir', { path: '.' }, ctx);
      await registry.run('grep', { pattern: 'x' }, ctx);
      assert.equal(confirm.calls.length, 0);
    });
  });

  it('confirms write_file and runs when approved', async () => {
    await withTempDir(async (cwd) => {
      const { ctx, confirm } = makeCtx(cwd);
      const res = await registry.run('write_file', { path: 'note.txt', content: 'hi' }, ctx);
      assert.equal(confirm.calls.length, 1);
      assert.equal(confirm.calls[0].action, 'write_file');
      assert.ok(!res.isError);
      assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'hi');
    });
  });

  it('declines when the user says no', async () => {
    await withTempDir(async (cwd) => {
      const { ctx, confirm } = makeCtx(cwd, { answer: false });
      const res = await registry.run('write_file', { path: 'note.txt', content: 'hi' }, ctx);
      assert.equal(confirm.calls.length, 1);
      assert.equal(res.content, 'user declined this tool call');
      await assert.rejects(() => readFile(path.join(cwd, 'note.txt'), 'utf8'));
    });
  });

  it('skips confirmation in yolo mode', async () => {
    await withTempDir(async (cwd) => {
      const { ctx, confirm } = makeCtx(cwd, { yolo: true });
      await registry.run('write_file', { path: 'note.txt', content: 'hi' }, ctx);
      assert.equal(confirm.calls.length, 0);
      assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'hi');
    });
  });

  it('shows useful previews', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'old\n', 'utf8');
      const { ctx, confirm } = makeCtx(cwd);
      await registry.run('bash', { command: 'echo hi' }, ctx);
      await registry.run('write_file', { path: 'note.txt', content: 'hello' }, ctx);
      await registry.run('edit_file', { path: 'a.txt', old_string: 'old', new_string: 'new' }, ctx);

      const previews = confirm.calls.map((c) => c.preview);
      assert.ok(previews.includes('$ echo hi'));
      assert.ok(previews.includes('note.txt (5 bytes)'));
      // the edit diff lives on the tool line now; the preview is just the path
      assert.ok(previews.includes('a.txt'));
    });
  });
});

describe('edit_file integrity', () => {
  it('inserts replacement patterns like $& literally', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'price = OLD;', 'utf8');
      const { ctx } = makeCtx(cwd);
      const newString = "'$&-$$5-$1'";
      await registry.run('edit_file', { path: 'a.txt', old_string: 'OLD', new_string: newString }, ctx);
      assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), `price = ${newString};`);
    });
  });

  it('rejects an empty old_string and leaves the file alone', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, 'a.txt'), 'abc', 'utf8');
      const { ctx } = makeCtx(cwd);
      const res = await registry.run(
        'edit_file',
        { path: 'a.txt', old_string: '', new_string: 'X', replace_all: true },
        ctx,
      );
      assert.equal(res.isError, true);
      assert.match(res.content, /old_string is empty/);
      assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), 'abc');
    });
  });
});

describe('bash process handling', () => {
  it('kills the whole process tree on timeout', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const start = Date.now();
      const res = await registry.run('bash', { command: 'sleep 8 | cat', timeout: 1 }, ctx);
      assert.match(res.content, /killed after 1s timeout/);
      assert.ok(Date.now() - start < 4000, 'returned near the timeout');
    });
  });

  it('gives commands an empty stdin instead of hanging', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'cat; echo done', timeout: 3 }, ctx);
      assert.ok(!res.isError, res.content);
      assert.match(res.content, /done/);
    });
  });

  it('returns when the shell exits even if a background process holds the pipes', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const start = Date.now();
      const res = await registry.run('bash', { command: 'sleep 8 & echo started' }, ctx);
      killRunningCommands();
      assert.ok(!res.isError, res.content);
      assert.match(res.content, /started/);
      assert.match(res.content, /background process still running/);
      assert.ok(Date.now() - start < 4000);
    });
  });

  it('stops the command when the turn is cancelled', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      const start = Date.now();
      await registry.run('bash', { command: 'sleep 2; touch late.txt' }, { ...ctx, signal: ac.signal });
      assert.ok(Date.now() - start < 1500);
      await new Promise((r) => setTimeout(r, 2200));
      await assert.rejects(() => readFile(path.join(cwd, 'late.txt')), 'the command really stopped');
    });
  });

  it('saves the whole of long output to a file', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'seq 1 20000' }, ctx);
      const file = /saved to (\S+\.txt)/.exec(res.content)![1];
      const whole = Array.from({ length: 20000 }, (_, i) => `${i + 1}\n`).join('');
      assert.equal(await readFile(path.join(cwd, file), 'utf8'), whole);
      const found = await registry.run('grep', { pattern: '^10007$', path: file }, ctx);
      assert.match(found.content, /:10007:10007$/);
    });
  });

  it('keeps the head and the tail of long output', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('bash', { command: 'echo FIRST; seq 1 20000; echo LAST' }, ctx);
      assert.match(res.content, /FIRST/);
      assert.match(res.content, /LAST/);
      assert.match(res.content, /\[truncated \d+ characters\]/);
      assert.ok(res.content.length < 31_000);
    });
  });
});

describe('glob', () => {
  const setup = async (cwd: string): Promise<void> => {
    await mkdir(path.join(cwd, 'src', 'deep'), { recursive: true });
    await mkdir(path.join(cwd, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(cwd, 'a.ts'), '');
    await writeFile(path.join(cwd, 'src', 'b.ts'), '');
    await writeFile(path.join(cwd, 'src', 'c.js'), '');
    await writeFile(path.join(cwd, 'src', 'deep', 'd.ts'), '');
    await writeFile(path.join(cwd, 'node_modules', 'x', 'e.ts'), '');
  };

  it('matches a bare name pattern at any depth, skipping node_modules', async () => {
    await withTempDir(async (cwd) => {
      await setup(cwd);
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('glob', { pattern: '*.ts' }, ctx);
      assert.equal(res.content, 'a.ts\nsrc/b.ts\nsrc/deep/d.ts');
    });
  });

  it('matches path patterns with * and **', async () => {
    await withTempDir(async (cwd) => {
      await setup(cwd);
      const { ctx } = makeCtx(cwd);
      assert.equal((await registry.run('glob', { pattern: 'src/*.ts' }, ctx)).content, 'src/b.ts');
      assert.equal(
        (await registry.run('glob', { pattern: 'src/**/*.ts' }, ctx)).content,
        'src/b.ts\nsrc/deep/d.ts',
      );
    });
  });

  it('searches under a given path, reporting paths from the working directory', async () => {
    await withTempDir(async (cwd) => {
      await setup(cwd);
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('glob', { pattern: '*.js', path: 'src' }, ctx);
      assert.equal(res.content, 'src/c.js');
    });
  });

  it('says so when nothing matches', async () => {
    await withTempDir(async (cwd) => {
      await setup(cwd);
      const { ctx } = makeCtx(cwd);
      assert.match((await registry.run('glob', { pattern: '*.py' }, ctx)).content, /no files match/);
    });
  });

  it('runs without asking', () => {
    assert.equal(builtinTools.find((t) => t.name === 'glob')?.autoApprove, true);
  });
});

describe('tool icons', () => {
  it('every built-in tool has its own icon', () => {
    const icons = Object.fromEntries(builtinTools.map((t) => [t.name, t.icon]));
    assert.deepEqual(icons, {
      read_file: '📄',
      write_file: '📝',
      edit_file: '✏️',
      list_dir: '📁',
      grep: '🔍',
      bash: '💻',
      glob: '📂',
      web_search: '🌐',
      web_fetch: '🔗',
      computer_use: '👆',
      run_tasks: '🧵',
    });
  });
});
