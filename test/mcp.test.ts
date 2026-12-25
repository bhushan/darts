import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadMcpConfig, loadMcpTools } from '../src/mcp.js';
import { makeCtx, withTempDir } from './test-utils.js';

interface ServerScriptOpts {
  /** ignore every request and never answer */
  silent?: boolean;
  /** answer initialize and tools/list, but leave tools/call unanswered */
  noCall?: boolean;
  /** write the server's pid to this file so the test can watch it die */
  pidFile?: string;
}

// A tiny MCP server over stdio: answers initialize, tools/list, and
// tools/call for whatever tools the script defines.
function serverScript(
  tools: { name: string; description?: string; inputSchema?: object }[],
  opts: ServerScriptOpts = {},
): string {
  const pid = opts.pidFile
    ? `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(opts.pidFile)}, String(process.pid));\n`
    : '';
  if (opts.silent) return `${pid}process.stdin.resume();\nprocess.stdin.on('data', () => {});\n`;
  const callBranch = opts.noCall
    ? '    }'
    : `    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      if (name === 'boom') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'kaboom' }], isError: true } });
      } else if (name === 'echo') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo: ' + JSON.stringify(msg.params?.arguments ?? {}) }] } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown tool: ' + name } });
      }
    }`;
  return `
${pid}let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-server', version: '0.0.1' },
      }});
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: ${JSON.stringify(tools)} } });
${callBranch}
  }
});
`;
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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('a server that sends requests of its own', () => {
  it('gets its ping answered, and does not mix it up with the answer to a call', async () => {
    await withTempDir(async (cwd) => {
      // the ping has the id of our own call, and the call waits for the pong
      await writeFile(path.join(cwd, 'server.mjs'), `
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let call;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: '2025-06-18' } });
  else if (m.method === 'tools/list') send({ id: m.id, result: { tools: [{ name: 't' }] } });
  else if (m.method === 'tools/call') { call = m.id; send({ id: m.id, method: 'ping' }); send({ id: 'r1', method: 'roots/list' }); }
  else if (m.id === 'r1') send({ id: call, result: { content: [{ type: 'text', text: 'real answer, roots: ' + m.error?.code }] } });
  else if (call !== undefined && m.id === call && !m.result) process.exit(1);
});
`, 'utf8');
      await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ s: { command: process.execPath, args: [path.join(cwd, 'server.mjs')] } }), 'utf8');
      const { ctx } = makeCtx(cwd);
      const mcp = await loadMcpTools(cwd, { log: () => {}, callMs: 5000 });
      try {
        const res = await mcp.tools[0].execute({}, ctx);
        assert.equal(res.content, 'real answer, roots: -32601');
      } finally {
        await mcp.close();
      }
    });
  });
});

describe('loadMcpConfig', () => {
  it('parses .mcp.json', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: 'node', args: ['server.js'] } }),
        'utf8',
      );
      const config = await loadMcpConfig(cwd);
      assert.deepEqual(config, { mine: { command: 'node', args: ['server.js'] } });
    });
  });

  it('returns null when the file is missing or invalid', async () => {
    await withTempDir(async (cwd) => {
      assert.equal(await loadMcpConfig(cwd), null);
      await writeFile(path.join(cwd, '.mcp.json'), '{{{', 'utf8');
      assert.equal(await loadMcpConfig(cwd), null);
    });
  });
});

describe('loadMcpTools', () => {
  it('connects to a server and adapts its tools', async () => {
    await withTempDir(async (cwd) => {
      const script = path.join(cwd, 'server.mjs');
      await writeFile(
        script,
        serverScript([
          { name: 'echo', description: 'Echo the args back.', inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] } },
        ]),
        'utf8',
      );
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );

      let loaded!: Awaited<ReturnType<typeof loadMcpTools>>;
      await captureStderr(async () => {
        loaded = await loadMcpTools(cwd);
      });
      const { tools, servers, close } = loaded;
      try {
        assert.deepEqual(servers, ['mine']);
        assert.equal(tools.length, 1);
        assert.equal(tools[0].icon, '🔌');
        assert.equal(tools[0].name, 'mine__echo');
        assert.equal(tools[0].description, 'Echo the args back.');
        assert.deepEqual(tools[0].parameters, {
          type: 'object',
          properties: { msg: { type: 'string' } },
          required: ['msg'],
        });

        const res = await tools[0].execute({ msg: 'hi' }, makeCtx(cwd).ctx);
        assert.match(res.content, /echo: .*msg/);
        assert.ok(!res.isError);
      } finally {
        await close();
      }
    });
  });

  it('propagates tool-level isError', async () => {
    await withTempDir(async (cwd) => {
      const script = path.join(cwd, 'server.mjs');
      await writeFile(script, serverScript([{ name: 'boom' }]), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );

      let loaded!: Awaited<ReturnType<typeof loadMcpTools>>;
      await captureStderr(async () => {
        loaded = await loadMcpTools(cwd);
      });
      const { tools, close } = loaded;
      try {
        const res = await tools[0].execute({}, makeCtx(cwd).ctx);
        assert.equal(res.content, 'kaboom');
        assert.equal(res.isError, true);
      } finally {
        await close();
      }
    });
  });

  it('skips servers with no command or a bad command', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({
          nocommand: {},
          broken: { command: 'definitely-not-a-real-command-xyz' },
        }),
        'utf8',
      );
      const stderr = await captureStderr(async () => {
        const { tools, servers } = await loadMcpTools(cwd);
        assert.deepEqual(tools, []);
        assert.deepEqual(servers, []);
      });
      assert.match(stderr, /nocommand/);
      assert.match(stderr, /broken/);
    });
  });

  it('skips a server that never answers and kills it', async () => {
    await withTempDir(async (cwd) => {
      const pidFile = path.join(cwd, 'pid');
      const script = path.join(cwd, 'server.mjs');
      await writeFile(script, serverScript([], { silent: true, pidFile }), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ slow: { command: process.execPath, args: [script] } }),
        'utf8',
      );

      let loaded!: Awaited<ReturnType<typeof loadMcpTools>>;
      const stderr = await captureStderr(async () => {
        loaded = await loadMcpTools(cwd, { connectMs: 500 });
        assert.deepEqual(loaded.tools, []);
        assert.deepEqual(loaded.servers, []);
      });
      const { close } = loaded;
      await close();
      assert.match(stderr, /slow/);
      assert.match(stderr, /timed out/);
      const pid = Number(await readFile(pidFile, 'utf8'));
      assert.ok(pid > 0);
      assert.equal(isAlive(pid), false, 'timed-out server should be killed');
    });
  });

  it('close() shuts a live server down', async () => {
    await withTempDir(async (cwd) => {
      const pidFile = path.join(cwd, 'pid');
      const script = path.join(cwd, 'server.mjs');
      await writeFile(script, serverScript([{ name: 'echo' }], { pidFile }), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );

      let loaded!: Awaited<ReturnType<typeof loadMcpTools>>;
      await captureStderr(async () => {
        loaded = await loadMcpTools(cwd);
      });
      const { close } = loaded;
      assert.equal(isAlive(Number(await readFile(pidFile, 'utf8'))), true);
      await close();
      assert.equal(isAlive(Number(await readFile(pidFile, 'utf8'))), false);
    });
  });

  it('times out a hung tools/call', async () => {
    await withTempDir(async (cwd) => {
      const script = path.join(cwd, 'server.mjs');
      await writeFile(script, serverScript([{ name: 'echo' }], { noCall: true }), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );

      let loaded!: Awaited<ReturnType<typeof loadMcpTools>>;
      await captureStderr(async () => {
        loaded = await loadMcpTools(cwd, { callMs: 300 });
      });
      const { tools, close } = loaded;
      try {
        const res = await tools[0].execute({ msg: 'hi' }, makeCtx(cwd).ctx);
        assert.equal(res.isError, true);
        assert.match(res.content, /timed out/);
      } finally {
        await close();
      }
    });
  });

  it('returns nothing when there is no .mcp.json', async () => {
    await withTempDir(async (cwd) => {
      const { tools, servers } = await loadMcpTools(cwd);
      assert.deepEqual(tools, []);
      assert.deepEqual(servers, []);
    });
  });
});

describe('mcp robustness', () => {
  it('accepts the standard mcpServers wrapper', async () => {
    await withTempDir(async (cwd) => {
      const servers = { mine: { command: 'node', args: ['server.js'] } };
      await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: servers }), 'utf8');
      assert.deepEqual(await loadMcpConfig(cwd), servers);
    });
  });

  it('is not blocked by a server that logs heavily to stderr', async () => {
    await withTempDir(async (cwd) => {
      const script = path.join(cwd, 'server.mjs');
      // a sync write larger than the pipe buffer blocks until someone reads it
      const noisy = `import { writeSync } from 'node:fs';
const chunk = 'x'.repeat(1024);
for (let i = 0; i < 512; i++) writeSync(2, chunk);
`;
      await writeFile(script, noisy + serverScript([{ name: 'echo' }]), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );
      const { servers, close } = await loadMcpTools(cwd, { connectMs: 3000, log: () => {} });
      await close();
      assert.deepEqual(servers, ['mine']);
    });
  });

  it('fails a call at once when the server has died', async () => {
    await withTempDir(async (cwd) => {
      const script = path.join(cwd, 'server.mjs');
      const pidFile = path.join(cwd, 'pid');
      await writeFile(script, serverScript([{ name: 'echo' }], { pidFile }), 'utf8');
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mine: { command: process.execPath, args: [script] } }),
        'utf8',
      );
      const { tools, close } = await loadMcpTools(cwd, { callMs: 5000, log: () => {} });
      process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL');
      await new Promise((r) => setTimeout(r, 200));
      const start = Date.now();
      const res = await tools[0].execute({}, makeCtx(cwd).ctx);
      await close();
      assert.equal(res.isError, true);
      assert.match(res.content, /closed the connection/);
      assert.ok(Date.now() - start < 1000);
    });
  });
});

describe('several servers', () => {
  it('connect at the same time, and list their tools in config order', async () => {
    await withTempDir(async (cwd) => {
      const slow = (ms: number, name: string) => `await new Promise((r) => setTimeout(r, ${ms}));\n${serverScript([{ name }])}`;
      await writeFile(path.join(cwd, 'a.mjs'), slow(600, 'one'));
      await writeFile(path.join(cwd, 'b.mjs'), slow(0, 'two'));
      const entry = (file: string) => ({ command: process.execPath, args: [path.join(cwd, file)] });
      await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ a: entry('a.mjs'), b: entry('b.mjs') }));
      const log: string[] = [];
      const res = await loadMcpTools(cwd, { log: (l) => log.push(l) });
      await res.close();
      assert.deepEqual(res.tools.map((t) => t.name), ['a__one', 'b__two']);
      assert.ok(log.indexOf('mcp b: 1 tool(s)') < log.indexOf('mcp a: 1 tool(s)'), log.join('\n'));
    });
  });
});
