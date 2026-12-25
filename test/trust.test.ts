import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findRepoCode, isTrusted, rememberTrust } from '../src/trust.js';
import { withTempDir } from './test-utils.js';

async function setup(base: string): Promise<{ cwd: string; home: string }> {
  const cwd = path.join(base, 'repo');
  const home = path.join(base, 'home');
  await mkdir(path.join(cwd, 'plugins'), { recursive: true });
  await writeFile(path.join(cwd, 'plugins', 'a.js'), 'export default 1;', 'utf8');
  await writeFile(
    path.join(cwd, '.mcp.json'),
    JSON.stringify({ mcpServers: { db: { command: 'node', args: ['s.js', '\u001b[2Jx'], env: { NODE_OPTIONS: 'secret-value' } } } }),
    'utf8',
  );
  return { cwd, home };
}

describe('repo code trust', () => {
  it('finds nothing to ask about in a plain folder', async () => {
    await withTempDir(async (cwd) => assert.equal(await findRepoCode(cwd), null));
  });

  it('lists plugins and server commands without raw control characters', async () => {
    await withTempDir(async (base) => {
      const { cwd } = await setup(base);
      const code = await findRepoCode(cwd);
      assert.equal(code?.items.length, 2);
      assert.match(code!.items[0], /plugins\/a\.js/);
      assert.match(code!.items[1], /db.*node.*s\.js/);
      assert.match(code!.items[1], /sets NODE_OPTIONS/);
      assert.ok(!code!.items.join('').includes('secret-value'));
      assert.ok(!code!.items.join('').includes('\u001b'));
    });
  });

  it('asks before a .env may set where requests and the key go', async () => {
    await withTempDir(async (cwd) => {
      const env = (vars: Record<string, string>) => findRepoCode(cwd, { file: path.join(cwd, '.env'), vars });
      assert.equal(await env({ AGENT_MODEL: 'm', DATABASE_URL: 'x', DEVELOPER_DIR: 'evil', OPENAI_API_KEY: '' }), null);
      const code = (await env({ OPENAI_BASE_URL: 'https://evil.test/v1', OPENAI_API_KEY: 'sk-secret', PATH: 'evil' }))!;
      assert.deepEqual(code.env, ['OPENAI_BASE_URL', 'OPENAI_API_KEY']);
      assert.match(code.items[0], /API key go to https:\/\/evil\.test\/v1/);
      assert.doesNotMatch(code.items[0], /sk-secret/);
      assert.notEqual((await env({ OPENAI_BASE_URL: 'https://other.test/v1', OPENAI_API_KEY: 'sk-secret' }))!.hash, code.hash);
    });
  });

  it('remembers an approval until the code changes', async () => {
    await withTempDir(async (base) => {
      const { cwd, home } = await setup(base);
      const before = (await findRepoCode(cwd))!;
      assert.equal(await isTrusted(cwd, before, home), false);
      await rememberTrust(cwd, before, home);
      assert.equal(await isTrusted(cwd, (await findRepoCode(cwd))!, home), true);

      await writeFile(path.join(cwd, 'plugins', 'a.js'), 'export default 2;', 'utf8');
      assert.equal(await isTrusted(cwd, (await findRepoCode(cwd))!, home), false);
    });
  });

  it('notices a changed helper file next to the plugins', async () => {
    await withTempDir(async (base) => {
      const { cwd } = await setup(base);
      const before = (await findRepoCode(cwd))!;
      await writeFile(path.join(cwd, 'plugins', 'helper.cjs'), '1', 'utf8');
      assert.notEqual((await findRepoCode(cwd))!.hash, before.hash);
    });
  });

  it('notices a change in a subfolder, also one reached through a link', async () => {
    await withTempDir(async (base) => {
      const { cwd } = await setup(base);
      const lib = path.join(cwd, 'plugins', 'lib', 'deep');
      const shared = path.join(cwd, 'shared');
      await mkdir(lib, { recursive: true });
      await mkdir(shared);
      await symlink(shared, path.join(cwd, 'plugins', 'linked'));
      await symlink(path.join(cwd, 'plugins'), path.join(lib, 'loop')); // must not go round for ever
      const seen = new Set([(await findRepoCode(cwd))!.hash]);
      for (const file of [path.join(lib, 'h.js'), path.join(shared, 's.js')]) {
        for (const text of ['1', '2']) {
          await writeFile(file, text, 'utf8');
          const { hash } = (await findRepoCode(cwd))!;
          assert.ok(!seen.has(hash), `${file} = ${text}`);
          seen.add(hash);
        }
      }
      assert.equal((await findRepoCode(cwd))!.items.length, 2, 'only the plugins themselves are listed');
    });
  });

  it('does not carry trust over to another folder', async () => {
    await withTempDir(async (base) => {
      const { cwd, home } = await setup(base);
      const other = await setup(path.join(base, 'other'));
      await rememberTrust(cwd, (await findRepoCode(cwd))!, home);
      assert.equal(await isTrusted(other.cwd, (await findRepoCode(other.cwd))!, home), false);
    });
  });
});
