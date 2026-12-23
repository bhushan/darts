import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolDef } from '../src/types.js';
import { createRegistry, cleanIcon } from '../src/registry.js';
import { makeCtx, withTempDir } from './test-utils.js';

function stubTool(name: string, extra: Partial<ToolDef> = {}): ToolDef {
  return {
    name,
    description: `stub tool ${name}`,
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: `ran ${name}` };
    },
    ...extra,
  };
}

async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const original = console.error;
  let out = '';
  console.error = (...args: unknown[]) => {
    out += args.map(String).join(' ') + '\n';
  };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return out;
}

async function writePlugin(dir: string, file: string, content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, file), content, 'utf8');
}

describe('registry basics', () => {
  it('registers, gets, and lists tools', () => {
    const registry = createRegistry();
    registry.register(stubTool('alpha'));
    registry.registerAll([stubTool('beta'), stubTool('gamma')]);
    assert.equal(registry.get('alpha')?.name, 'alpha');
    assert.deepEqual(
      registry.list().map((t) => t.name).sort(),
      ['alpha', 'beta', 'gamma'],
    );
  });

  it('fills in a missing parameters schema', () => {
    const registry = createRegistry();
    registry.register({
      name: 'loose',
      description: 'd',
      execute: async () => ({ content: 'x' }),
    } as unknown as ToolDef);
    assert.equal(registry.get('loose')?.parameters.type, 'object');
  });

  it('runs a registered tool', async () => {
    const registry = createRegistry();
    registry.register(stubTool('alpha', { autoApprove: true }));
    const { ctx } = makeCtx(process.cwd());
    const res = await registry.run('alpha', {}, ctx);
    assert.equal(res.content, 'ran alpha');
  });

  it('reports unknown tools', async () => {
    const registry = createRegistry();
    const { ctx } = makeCtx(process.cwd());
    const res = await registry.run('nope', {}, ctx);
    assert.equal(res.isError, true);
    assert.match(res.content, /unknown tool: nope/);
  });
});

describe('confirmation gate', () => {
  it('auto-approves tools marked autoApprove', async () => {
    const registry = createRegistry();
    registry.register(stubTool('auto', { autoApprove: true }));
    const { ctx, confirm } = makeCtx(process.cwd());
    await registry.run('auto', {}, ctx);
    assert.equal(confirm.calls.length, 0);
  });

  it('confirms unmarked tools', async () => {
    const registry = createRegistry();
    registry.register(stubTool('manual'));
    const { ctx, confirm } = makeCtx(process.cwd());
    const res = await registry.run('manual', { a: 1 }, ctx);
    assert.equal(confirm.calls.length, 1);
    assert.equal(res.content, 'ran manual');
  });

  it('declines when confirm returns false', async () => {
    const registry = createRegistry();
    registry.register(stubTool('manual'));
    const { ctx } = makeCtx(process.cwd(), { answer: false });
    const res = await registry.run('manual', {}, ctx);
    assert.equal(res.content, 'user declined this tool call');
    assert.equal(res.declined, true);
  });

  it('skips confirmation in yolo mode', async () => {
    const registry = createRegistry();
    registry.register(stubTool('manual'));
    const { ctx, confirm } = makeCtx(process.cwd(), { yolo: true });
    await registry.run('manual', {}, ctx);
    assert.equal(confirm.calls.length, 0);
  });

  it('previews plugin args as JSON', async () => {
    const registry = createRegistry();
    registry.register(stubTool('manual'));
    const { ctx, confirm } = makeCtx(process.cwd());
    await registry.run('manual', { q: 'hello' }, ctx);
    assert.equal(confirm.calls[0].preview, '{"q":"hello"}');
  });
});

describe('loadPlugins', () => {
  it('loads single and array default exports', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(
        dir,
        'alpha.ts',
        `export default { name: 'alpha_tool', description: 'a', async execute() { return { content: 'alpha ran' }; } };\n`,
      );
      await writePlugin(
        dir,
        'beta.ts',
        `export default [\n` +
          `  { name: 'beta_one', description: 'b1', async execute() { return { content: 'b1' }; } },\n` +
          `  { name: 'beta_two', description: 'b2', async execute() { return { content: 'b2' }; } },\n` +
          `];\n`,
      );
      const registry = createRegistry();
      const loaded = await registry.loadPlugins(dir);
      assert.deepEqual(
        loaded.map((t) => t.name).sort(),
        ['alpha_tool', 'beta_one', 'beta_two'],
      );
      assert.equal(registry.get('alpha_tool')?.description, 'a');
    });
  });

  it('ignores files that are not plugins', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(dir, 'notes.txt', 'hello');
      await writePlugin(dir, 'data.json', '{}');
      await writePlugin(
        dir,
        'real.ts',
        `export default { name: 'real_tool', description: 'r', async execute() { return { content: 'r' }; } };\n`,
      );
      const registry = createRegistry();
      const loaded = await registry.loadPlugins(dir);
      assert.deepEqual(loaded.map((t) => t.name), ['real_tool']);
    });
  });

  it('returns empty when the plugins directory is missing', async () => {
    await withTempDir(async (cwd) => {
      const registry = createRegistry();
      const loaded = await registry.loadPlugins(path.join(cwd, 'nope'));
      assert.deepEqual(loaded, []);
    });
  });

  it('skips invalid exports with a warning', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(dir, 'stringy.ts', `export default 'not a tool';\n`);
      await writePlugin(
        dir,
        'fine.ts',
        `export default { name: 'fine_tool', description: 'f', async execute() { return { content: 'f' }; } };\n`,
      );
      const registry = createRegistry();
      const stderr = await captureStderr(async () => {
        const loaded = await registry.loadPlugins(dir);
        assert.deepEqual(loaded.map((t) => t.name), ['fine_tool']);
      });
      assert.match(stderr, /stringy\.ts/);
      assert.match(stderr, /not a tool/);
    });
  });

  it('skips broken imports with a warning', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(dir, 'broken.ts', `export default {{{;\n`);
      await writePlugin(
        dir,
        'fine.ts',
        `export default { name: 'fine_tool', description: 'f', async execute() { return { content: 'f' }; } };\n`,
      );
      const registry = createRegistry();
      const stderr = await captureStderr(async () => {
        const loaded = await registry.loadPlugins(dir);
        assert.deepEqual(loaded.map((t) => t.name), ['fine_tool']);
      });
      assert.match(stderr, /broken\.ts/);
    });
  });

  it('lets a plugin override a built-in by name', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(
        dir,
        'override.ts',
        `export default { name: 'alpha', description: 'replacement', async execute() { return { content: 'replaced' }; } };\n`,
      );
      const registry = createRegistry([stubTool('alpha')]);
      const stderr = await captureStderr(async () => {
        await registry.loadPlugins(dir);
      });
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('alpha', {}, ctx);
      assert.equal(res.content, 'replaced');
      assert.match(stderr, /overrides/);
    });
  });

  it('loads plugins in sorted order (later wins on name clashes)', async () => {
    await withTempDir(async (cwd) => {
      const dir = path.join(cwd, 'plugins');
      await writePlugin(
        dir,
        'a-first.ts',
        `export default { name: 'dup', description: 'a', async execute() { return { content: 'a ran' }; } };\n`,
      );
      await writePlugin(
        dir,
        'b-second.ts',
        `export default { name: 'dup', description: 'b', async execute() { return { content: 'b ran' }; } };\n`,
      );
      const registry = createRegistry();
      await captureStderr(async () => {
        await registry.loadPlugins(dir);
      });
      const { ctx } = makeCtx(cwd);
      const res = await registry.run('dup', {}, ctx);
      assert.equal(res.content, 'b ran');
    });
  });
});

describe('run error containment', () => {
  it('turns a throwing tool into an error result', async () => {
    await withTempDir(async (cwd) => {
      const reg = createRegistry([
        stubTool('boom', {
          autoApprove: true,
          async execute() {
            throw new Error('kaput');
          },
        }),
      ]);
      const res = await reg.run('boom', {}, makeCtx(cwd).ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /boom failed: kaput/);
    });
  });

  it('rejects missing required arguments before asking or running', async () => {
    await withTempDir(async (cwd) => {
      let ran = false;
      const reg = createRegistry([
        stubTool('put', {
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, content: { type: 'string' } },
            required: ['path', 'content'],
          },
          async execute() {
            ran = true;
            return { content: 'ok' };
          },
        }),
      ]);
      const { ctx, confirm } = makeCtx(cwd);
      const res = await reg.run('put', { path: 'a' }, ctx);
      assert.equal(res.isError, true);
      assert.match(res.content, /missing required argument.*content/);
      assert.equal(confirm.calls.length, 0);
      assert.equal(ran, false);
    });
  });

  it('stops waiting for any tool once the turn is cancelled', async () => {
    await withTempDir(async (cwd) => {
      const reg = createRegistry([
        stubTool('hang', { autoApprove: true, execute: () => new Promise(() => {}) }),
      ]);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const res = await reg.run('hang', {}, { ...makeCtx(cwd).ctx, signal: ac.signal });
      assert.equal(res.isError, true);
      assert.match(res.content, /cancelled by user/);
    });
  });
});

describe('tool icons from plugins', () => {
  it('keeps a plugin\'s icon', async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        path.join(dir, 'clock.mjs'),
        "export default { name: 'now', description: 'time', icon: '🕐', async execute() { return { content: 'x' }; } };",
      );
      const registry = createRegistry();
      await registry.loadPlugins(dir);
      assert.equal(registry.get('now')?.icon, '🕐');
    });
  });

  it('cleans icons: no control characters or escapes, at most a few characters', () => {
    assert.equal(cleanIcon('🕐'), '🕐');
    assert.equal(cleanIcon('✏️'), '✏️');
    assert.equal(cleanIcon('\x1b[2J\x1b[31m★'), '★');
    assert.equal(cleanIcon('abcdefgh'), 'abcd');
    assert.equal(cleanIcon('a\nb'), 'ab');
    assert.equal(cleanIcon('\x07'), undefined);
    assert.equal(cleanIcon(42), undefined);
    assert.equal(cleanIcon(''), undefined);
  });

  it('drops a bad icon instead of the tool', () => {
    const registry = createRegistry();
    registry.register(stubTool('t', { icon: '\x1b\x07' as string }));
    assert.ok(registry.get('t'));
    assert.equal(registry.get('t')?.icon, undefined);
  });
});
