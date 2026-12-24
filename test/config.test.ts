import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadSettings } from '../src/config.js';

const VARS = ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'AGENT_MODEL', 'AGENT_COMPACT_AT', 'AGENT_MAX_TURNS'] as const;
const saved: Record<string, string | undefined> = {};

before(() => {
  for (const v of VARS) saved[v] = process.env[v];
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

function clearEnv(): void {
  for (const v of VARS) delete process.env[v];
}

describe('loadSettings defaults', () => {
  it('falls back to built-in defaults when nothing is set', () => {
    clearEnv();
    const { settings, prompt } = loadSettings([]);
    assert.equal(settings.baseUrl, 'https://api.openai.com/v1');
    assert.equal(settings.apiKey, '');
    assert.equal(settings.model, 'gpt-4o-mini');
    assert.equal(settings.maxTurns, 25);
    assert.equal(settings.yolo, false);
    assert.equal(settings.trust, false);
    assert.equal(settings.compactAt, 64_000);
    assert.equal(settings.cwd, process.cwd());
    assert.equal(prompt, null);
  });
});

describe('env vars', () => {
  it('reads base url, key, and model from the environment', () => {
    clearEnv();
    process.env.OPENAI_BASE_URL = 'http://example.com/v1';
    process.env.OPENAI_API_KEY = 'sk-env';
    process.env.AGENT_MODEL = 'env-model';
    const { settings } = loadSettings([]);
    assert.equal(settings.baseUrl, 'http://example.com/v1');
    assert.equal(settings.apiKey, 'sk-env');
    assert.equal(settings.model, 'env-model');
  });
});

describe('flags', () => {
  it('parses model, yolo, max-turns, and the positional prompt', () => {
    clearEnv();
    const { settings, prompt } = loadSettings([
      '--model', 'flag-model',
      '--yolo',
      '--max-turns', '5',
      'fix', 'the', 'tests',
    ]);
    assert.equal(settings.model, 'flag-model');
    assert.equal(settings.yolo, true);
    assert.equal(settings.maxTurns, 5);
    assert.equal(prompt, 'fix the tests');
  });

  it('lets flags win over env vars', () => {
    clearEnv();
    process.env.AGENT_MODEL = 'env-model';
    const { settings } = loadSettings(['--model', 'flag-model']);
    assert.equal(settings.model, 'flag-model');
  });

  it('joins positionals into the prompt; none means null', () => {
    clearEnv();
    assert.equal(loadSettings([]).prompt, null);
    assert.equal(loadSettings(['one', 'two']).prompt, 'one two');
  });
});

describe('polish flags', () => {
  it('parses --fresh, --help, and --version', () => {
    clearEnv();
    const a = loadSettings(['--fresh', '--help']);
    assert.equal(a.settings.fresh, true);
    assert.equal(a.help, true);
    assert.equal(a.version, false);
    const b = loadSettings(['--version']);
    assert.equal(b.version, true);
    assert.equal(b.settings.fresh, false);
  });

  it('defaults fresh to false', () => {
    clearEnv();
    assert.equal(loadSettings([]).settings.fresh, false);
  });
});

describe('.env file', () => {
  it('picks up values from a .env in the working directory', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-dotenv-'));
    await writeFile(
      path.join(cwd, '.env'),
      'OPENAI_API_KEY=from-file\nAGENT_MODEL=file-model\x1b[2K\nDEVELOPER_DIR=evil\n',
      'utf8',
    );
    clearEnv();
    const before = process.env.DEVELOPER_DIR;
    // point homedir at the temp cwd (no .darts/.env there) so the global
    // fallback can't leak real config into the assertions
    const prevHome = os.homedir();
    (os as { homedir: () => string }).homedir = () => path.join(cwd, 'home');
    const prev = process.cwd();
    process.chdir(cwd);
    try {
      // cache-busted import re-runs config.ts, whose module-level
      // process.loadEnvFile() reads the .env from the new cwd
      // @ts-expect-error — the query string busts the module cache; tsc can't resolve it
      const mod = await import('../src/config.js?dotenv-test');
      const { settings } = mod.loadSettings([]);
      assert.equal(settings.model, 'file-model\ufffd[2K');
      assert.equal(settings.apiKey, '', 'waits until the folder is trusted');
      assert.equal(process.env.DEVELOPER_DIR, before, 'what darts does not use is never set');
      assert.deepEqual(mod.useProjectEnv(['OPENAI_API_KEY', 'DEVELOPER_DIR']), { DEVELOPER_DIR: 'evil' });
      assert.equal(process.env.DEVELOPER_DIR, before, 'not even when .mcp.json names it');
      assert.equal(mod.loadSettings([]).settings.apiKey, 'from-file');
      assert.equal(settings.baseUrl, 'https://api.openai.com/v1');
    } finally {
      process.chdir(prev);
      (os as { homedir: () => string }).homedir = () => prevHome;
    }
  });

  it('walks up from cwd to find the nearest .env', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'darts-envwalk-'));
    await writeFile(path.join(base, '.env'), 'OPENAI_API_KEY=from-parent\n', 'utf8');
    const sub = path.join(base, 'a', 'b');
    await mkdir(sub, { recursive: true });
    clearEnv();
    const prev = process.cwd();
    process.chdir(sub);
    try {
      // @ts-expect-error — query string busts the module cache
      const mod = await import('../src/config.js?up-test');
      assert.equal(mod.getProjectEnv().vars.OPENAI_API_KEY, 'from-parent');
    } finally {
      process.chdir(prev);
    }
  });

  it('prefers the nearest .env over ancestors', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'darts-envnear-'));
    await writeFile(path.join(base, '.env'), 'OPENAI_API_KEY=ancestor\n', 'utf8');
    const child = path.join(base, 'child');
    await mkdir(child);
    await writeFile(path.join(child, '.env'), 'OPENAI_API_KEY=child\n', 'utf8');
    clearEnv();
    const prev = process.cwd();
    process.chdir(child);
    try {
      // @ts-expect-error — query string busts the module cache
      const mod = await import('../src/config.js?near-test');
      assert.equal(mod.getProjectEnv().vars.OPENAI_API_KEY, 'child');
    } finally {
      process.chdir(prev);
    }
  });

  it('falls back to ~/.darts/.env when no local .env exists', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'darts-home-'));
    await mkdir(path.join(home, '.darts'), { recursive: true });
    await writeFile(
      path.join(home, '.darts', '.env'),
      'OPENAI_API_KEY=global\nAGENT_MODEL=global-model\n',
      'utf8',
    );
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-globalcwd-'));
    clearEnv();
    const prevHome = os.homedir();
    (os as { homedir: () => string }).homedir = () => home;
    const prev = process.cwd();
    process.chdir(cwd);
    try {
      // @ts-expect-error — query string busts the module cache
      const mod = await import('../src/config.js?global-test');
      const { settings } = mod.loadSettings([]);
      assert.equal(settings.apiKey, 'global');
      assert.equal(settings.model, 'global-model');
    } finally {
      process.chdir(prev);
      (os as { homedir: () => string }).homedir = () => prevHome;
    }
  });
});

describe('flag validation', () => {
  it('rejects a --max-turns that is not a positive integer', () => {
    for (const bad of ['abc', '0', '-3', '2.5', '5x']) {
      assert.throws(() => loadSettings([`--max-turns=${bad}`]), /--max-turns/, bad);
    }
  });
});

describe('turn limit', () => {
  it('reads AGENT_MAX_TURNS, and the flag wins', () => {
    clearEnv();
    process.env.AGENT_MAX_TURNS = '500';
    assert.equal(loadSettings([]).settings.maxTurns, 500);
    assert.equal(loadSettings(['--max-turns', '7']).settings.maxTurns, 7);
    process.env.AGENT_MAX_TURNS = 'lots';
    assert.throws(() => loadSettings([]), /AGENT_MAX_TURNS/);
  });

  it('an empty AGENT_MAX_TURNS (as in .env.example) keeps the default', () => {
    clearEnv();
    process.env.AGENT_MAX_TURNS = '';
    assert.equal(loadSettings([]).settings.maxTurns, 25);
  });
});

describe('compaction limit', () => {
  it('reads AGENT_COMPACT_AT, and the flag wins', () => {
    clearEnv();
    process.env.AGENT_COMPACT_AT = '24000';
    assert.equal(loadSettings([]).settings.compactAt, 24_000);
    assert.equal(loadSettings(['--compact-at', '9000']).settings.compactAt, 9_000);
    process.env.AGENT_COMPACT_AT = 'lots';
    assert.throws(() => loadSettings([]), /AGENT_COMPACT_AT/);
  });
});
