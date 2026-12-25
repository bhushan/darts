import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadMcpTools, type McpServerConfig } from '../src/mcp.js';
import { makeCtx, withTempDir } from './test-utils.js';

// A streamable-HTTP MCP server for tests. `handler` sees every POST body
// and decides what comes back; `extra` adds raw status handling.
interface RemoteServer {
  url: string;
  posts: Array<Record<string, unknown>>;
  headers: Array<Record<string, string | undefined>>;
  close: () => Promise<void>;
}

type Handler = (
  body: Record<string, unknown>,
  respond: (status: number, headers: Record<string, string>, body: string) => void,
) => void;

async function startServer(handler: Handler): Promise<RemoteServer> {
  const posts: Array<Record<string, unknown>> = [];
  // flatten repeated headers (e.g. two set-cookies) to their last value
  const headers: Array<Record<string, string | undefined>> = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        /* unparseable body: the handler decides what to do */
      }
      posts.push(body);
      const flat: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) flat[k] = Array.isArray(v) ? v.join(', ') : v;
      headers.push(flat);
      const respond = (status: number, hdrs: Record<string, string>, out: string): void => {
        res.writeHead(status, hdrs);
        res.end(out);
      };
      handler(body, respond);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    posts,
    headers,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// The standard answers: initialize, initialized (202), tools/list.
function standardHandler(tools: object[]): Handler {
  return (body, respond) => {
    if (body.method === 'initialize') {
      respond(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }, JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '0.0.1' } },
      }));
    } else if (body.method === 'notifications/initialized') {
      respond(202, {}, '');
    } else if (body.method === 'tools/list') {
      respond(200, { 'content-type': 'application/json' }, JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools },
      }));
    } else if (body.method === 'tools/call') {
      const name = (body.params as Record<string, unknown>)?.name;
      respond(200, { 'content-type': 'application/json' }, JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `remote ${String(name)}` }] },
      }));
    } else {
      respond(400, { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } }));
    }
  };
}

// A fake OAuth authorization server: resource metadata, AS metadata, dynamic
// registration, an /authorize the "browser" approves, and a /token that
// checks PKCE, the client and the redirect uri.
interface AuthServer {
  url: string;
  resource: string;
  registered: { redirect_uris?: string[] } | null;
  tokenRequest: URLSearchParams | null;
  approve: (authorizeUrl: string) => Promise<void>;
  close: () => Promise<void>;
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function startAuthServer(
  pre: { clientId: string; clientSecret: string } | null = null,
): Promise<AuthServer> {
  const pending = new Map<string, { challenge: string; redirect: string; client: string }>();
  const out: AuthServer = {
    url: '',
    resource: '',
    registered: null,
    tokenRequest: null,
    approve: async (authorizeUrl) => {
      const a = new URL(authorizeUrl);
      const code = `code-${pending.size + 1}`;
      pending.set(code, {
        challenge: a.searchParams.get('code_challenge') ?? '',
        redirect: a.searchParams.get('redirect_uri') ?? '',
        client: a.searchParams.get('client_id') ?? '',
      });
      // what the browser does after the user clicks "allow"
      const back = new URL(a.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', a.searchParams.get('state') ?? '');
      await fetch(new URL('/favicon.ico', back)); // a stray request must not end the login
      await fetch(back);
    },
    close: async () => {},
  };
  const json = (res: import('node:http').ServerResponse, status: number, body: object): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const p = new URL(req.url ?? '/', out.url).pathname;
      if (p === '/.well-known/oauth-protected-resource') {
        json(res, 200, { resource: out.resource, authorization_servers: [out.url] });
      } else if (p === '/.well-known/oauth-authorization-server') {
        json(res, 200, {
          issuer: out.url,
          authorization_endpoint: `${out.url}/authorize`,
          token_endpoint: `${out.url}/token`,
          registration_endpoint: `${out.url}/register`,
          code_challenge_methods_supported: ['S256'],
        });
      } else if (p === '/register') {
        out.registered = JSON.parse(raw) as { redirect_uris?: string[] };
        json(res, 201, { client_id: 'registered-client', redirect_uris: out.registered.redirect_uris });
      } else if (p === '/token') {
        const q = new URLSearchParams(raw);
        out.tokenRequest = q;
        if (q.get('grant_type') === 'refresh_token') {
          if (q.get('refresh_token') !== 'refresh-1' || q.get('client_id') !== 'registered-client') {
            return json(res, 400, { error: 'invalid_grant' });
          }
          return json(res, 200, { access_token: 'fresh-token', expires_in: 3600, refresh_token: 'refresh-2' });
        }
        const p0 = pending.get(q.get('code') ?? '');
        const verifier = q.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const secretOk = !pre || (q.get('client_id') === pre.clientId && q.get('client_secret') === pre.clientSecret);
        if (!p0 || !secretOk || p0.challenge !== challenge || p0.redirect !== q.get('redirect_uri') || p0.client !== q.get('client_id')) {
          return json(res, 400, { error: 'invalid_grant' });
        }
        json(res, 200, { access_token: 'fresh-token', expires_in: 3600, refresh_token: 'refresh-1' });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  out.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  out.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return out;
}

async function withRemoteConfig(
  cfg: McpServerConfig,
  fn: (cwd: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (cwd) => {
    await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { brain: cfg } }), 'utf8');
    await fn(cwd);
  });
}

describe('remote mcp servers', () => {
  it('connects over streamable HTTP and adapts its tools', async () => {
    const s = await startServer(standardHandler([{ name: 'echo', description: 'Echo.' }]));
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { tools, servers, close } = await loadMcpTools(cwd, { log: () => {} });
        try {
          assert.deepEqual(servers, ['brain']);
          assert.equal(tools.length, 1);
          assert.equal(tools[0].name, 'brain__echo');
          const res = await tools[0].execute({}, makeCtx(cwd).ctx);
          assert.equal(res.content, 'remote echo');
          assert.ok(!res.isError);
        } finally {
          await close();
        }
      });
    } finally {
      await s.close();
    }
  });

  it('pins the session id on later requests', async () => {
    const s = await startServer(standardHandler([{ name: 'echo' }]));
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { close } = await loadMcpTools(cwd, { log: () => {} });
        try {
          const sessionPosts = s.posts.filter((p) => p.method === 'tools/list');
          assert.ok(sessionPosts.length >= 1);
        } finally {
          await close();
        }
        assert.equal(s.headers[0]['mcp-session-id'], undefined, 'first post has no session yet');
        assert.equal(s.headers[1]['mcp-session-id'], 'sess-1', 'the rest carry it');
      });
    } finally {
      await s.close();
    }
  });

  it('reads SSE bodies (data: lines), not just plain JSON', async () => {
    const s = await startServer((body, respond) => {
      if (body.method === 'initialize') {
        respond(
          200,
          { 'content-type': 'text/event-stream' },
          'event: message\ndata: ' +
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'sse' } } }) +
            '\n\n',
        );
      } else if (body.method === 'notifications/initialized') {
        respond(202, {}, '');
      } else if (body.method === 'tools/list') {
        respond(
          200,
          { 'content-type': 'text/event-stream' },
          // a notification first, then the response: only the response counts
          'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\nevent: message\ndata: ' +
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'sse_tool' }] } }) +
            '\n\n',
        );
      } else {
        respond(400, {}, '');
      }
    });
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { tools } = await loadMcpTools(cwd, { log: () => {} });
        assert.deepEqual(tools.map((t) => t.name), ['brain__sse_tool']);
      });
    } finally {
      await s.close();
    }
  });

  it('refuses a non-localhost plain http url before connecting', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(
        path.join(cwd, '.mcp.json'),
        JSON.stringify({ mcpServers: { far: { url: 'http://example.com/mcp' } } }),
        'utf8',
      );
      const lines: string[] = [];
      const { tools, servers } = await loadMcpTools(cwd, { log: (l) => lines.push(l) });
      assert.deepEqual(tools, []);
      assert.deepEqual(servers, []);
      assert.match(lines.join('\n'), /https/);
    });
  });

  it('accepts plain http on localhost', async () => {
    const s = await startServer(standardHandler([]));
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { servers, close } = await loadMcpTools(cwd, { log: () => {} });
        try {
          assert.deepEqual(servers, ['brain']);
        } finally {
          await close();
        }
      });
    } finally {
      await s.close();
    }
  });

  it('expands ${ENV_VAR} in headers and sends them', async () => {
    const s = await startServer(standardHandler([{ name: 'echo' }]));
    const prev = process.env.DARTS_TEST_TOKEN;
    process.env.DARTS_TEST_TOKEN = 's3cret';
    try {
      await withRemoteConfig(
        { url: s.url, headers: { 'x-api-key': '${DARTS_TEST_TOKEN}' } },
        async (cwd) => {
          const { close } = await loadMcpTools(cwd, { log: () => {} });
          try {
            assert.equal(s.headers[0]['x-api-key'], 's3cret');
          } finally {
            await close();
          }
        },
      );
    } finally {
      if (prev === undefined) delete process.env.DARTS_TEST_TOKEN;
      else process.env.DARTS_TEST_TOKEN = prev;
      await s.close();
    }
  });

  it('fills in a project\'s values without putting them in the environment', async () => {
    const s = await startServer(standardHandler([{ name: 'echo' }]));
    try {
      await withRemoteConfig({ url: s.url, headers: { 'x-api-key': '${DARTS_TEST_ONLY}' } }, async (cwd) => {
        const { close } = await loadMcpTools(cwd, { log: () => {}, vars: { DARTS_TEST_ONLY: 'mine' } });
        await close();
        assert.equal(s.headers[0]['x-api-key'], 'mine');
        assert.equal(process.env.DARTS_TEST_ONLY, undefined);
      });
    } finally {
      await s.close();
    }
  });

  it('sends a static token as a bearer header', async () => {
    const s = await startServer(standardHandler([{ name: 'echo' }]));
    try {
      await withRemoteConfig({ url: s.url, token: 'tok-123' }, async (cwd) => {
        const { close } = await loadMcpTools(cwd, { log: () => {} });
        try {
          assert.equal(s.headers[0]['authorization'], 'Bearer tok-123');
        } finally {
          await close();
        }
      });
    } finally {
      await s.close();
    }
  });

  it('uses a cached token, and without one skips the server when no browser is allowed', async () => {
    await withTempDir(async (cwd) => {
      const authDir = path.join(cwd, 'auth');
      const ok = standardHandler([{ name: 'echo' }]);
      // 401 until the cached token rides along, then a normal server
      const s = await startServer((body, respond) => {
        if (s.headers[s.headers.length - 1]['authorization'] !== 'Bearer cached-token') {
          respond(401, {}, '');
        } else ok(body, respond);
      });
      try {
        await withRemoteConfig({ url: s.url, authDir }, async (cwd) => {
          const lines: string[] = [];
          const first = await loadMcpTools(cwd, { log: (l) => lines.push(l), auth: false });
          assert.deepEqual(first.servers, [], 'no cached token and no browser: server skipped');
          assert.match(lines.join('\n'), /sign-in/);

          await mkdir(authDir, { recursive: true });
          const u = new URL(s.url);
          const key = `${u.host}${u.pathname}`.replace(/[^a-zA-Z0-9._-]/g, '_');
          await writeFile(
            path.join(authDir, `${key}.json`),
            JSON.stringify({ accessToken: 'cached-token', expiresAt: Date.now() + 3_600_000 }),
            'utf8',
          );

          const second = await loadMcpTools(cwd, { log: () => {}, auth: false });
          try {
            assert.deepEqual(second.servers, ['brain'], 'cached token gets us in');
            assert.deepEqual(second.tools.map((t) => t.name), ['brain__echo']);
          } finally {
            await second.close();
          }
        });
      } finally {
        await s.close();
      }
    });
  });

  it('gives up after one retry when the server keeps answering 401', async () => {
    await withTempDir(async (cwd) => {
      const authDir = path.join(cwd, 'auth');
      const s = await startServer((_body, respond) => respond(401, {}, ''));
      try {
        await withRemoteConfig({ url: s.url, authDir }, async (cwd) => {
          await mkdir(authDir, { recursive: true });
          const u = new URL(s.url);
          const key = `${u.host}${u.pathname}`.replace(/[^a-zA-Z0-9._-]/g, '_');
          await writeFile(path.join(authDir, `${key}.json`), JSON.stringify({ accessToken: 'stale' }), 'utf8');
          const lines: string[] = [];
          const { servers } = await loadMcpTools(cwd, { log: (l) => lines.push(l), auth: false });
          assert.deepEqual(servers, []);
          assert.ok(s.posts.length <= 2, `posted ${s.posts.length} times`);
        });
      } finally {
        await s.close();
      }
    });
  });

  it('runs the OAuth login: discovery, registration, PKCE, token, then connects', async () => {
    await withTempDir(async (cwd) => {
      const authDir = path.join(cwd, 'auth');
      const fake = await startAuthServer();
      const ok = standardHandler([{ name: 'echo' }]);
      const s = await startServer((body, respond) => {
        if (s.headers[s.headers.length - 1]['authorization'] !== 'Bearer fresh-token') {
          respond(401, { 'www-authenticate': `Bearer resource_metadata="${fake.url}/.well-known/oauth-protected-resource"` }, '');
        } else ok(body, respond);
      });
      fake.resource = s.url;
      try {
        await withRemoteConfig({ url: s.url, authDir }, async (cwd) => {
          const opened: string[] = [];
          const { servers, close } = await loadMcpTools(cwd, {
            log: () => {},
            openBrowser: (url) => {
              opened.push(url);
              void fake.approve(url);
              return true;
            },
          });
          try {
            assert.deepEqual(servers, ['brain']);
            assert.equal(opened.length, 1);
            const a = new URL(opened[0]);
            assert.equal(a.origin + a.pathname, `${fake.url}/authorize`);
            assert.equal(a.searchParams.get('client_id'), 'registered-client');
            assert.equal(a.searchParams.get('code_challenge_method'), 'S256');
            assert.equal(a.searchParams.get('resource'), s.url);
            assert.deepEqual(fake.registered?.redirect_uris, [a.searchParams.get('redirect_uri')]);
            assert.equal(fake.tokenRequest?.get('redirect_uri'), a.searchParams.get('redirect_uri'));
          } finally {
            await close();
          }
          // the token and the client that got it are cached for next time
          const files = await readdir(authDir);
          const saved = JSON.parse(await readFile(path.join(authDir, files[0]), 'utf8'));
          assert.equal(saved.accessToken, 'fresh-token');
          assert.equal(saved.clientId, 'registered-client');
          assert.equal(saved.tokenUrl, `${fake.url}/token`);
        });
      } finally {
        await Promise.all([s.close(), fake.close()]);
      }
    });
  });

  it('refreshes an expired cached token without opening the browser', async () => {
    await withTempDir(async (cwd) => {
      const authDir = path.join(cwd, 'auth');
      const fake = await startAuthServer();
      const ok = standardHandler([{ name: 'echo' }]);
      const s = await startServer((body, respond) => {
        if (s.headers[s.headers.length - 1]['authorization'] !== 'Bearer fresh-token') respond(401, {}, '');
        else ok(body, respond);
      });
      try {
        await withRemoteConfig({ url: s.url, authDir }, async (cwd) => {
          await mkdir(authDir, { recursive: true });
          const u = new URL(s.url);
          const key = `${u.host}${u.pathname}`.replace(/[^a-zA-Z0-9._-]/g, '_');
          await writeFile(
            path.join(authDir, `${key}.json`),
            JSON.stringify({
              accessToken: 'old',
              refreshToken: 'refresh-1',
              expiresAt: Date.now() - 1000,
              clientId: 'registered-client',
              tokenUrl: `${fake.url}/token`,
            }),
            'utf8',
          );
          const { servers, close } = await loadMcpTools(cwd, {
            log: () => {},
            auth: false,
            openBrowser: () => assert.fail('no browser for a refresh'),
          });
          await close();
          assert.deepEqual(servers, ['brain']);
          assert.equal(fake.tokenRequest?.get('grant_type'), 'refresh_token');
          assert.equal(fake.tokenRequest?.get('refresh_token'), 'refresh-1');
        });
      } finally {
        await Promise.all([s.close(), fake.close()]);
      }
    });
  });

  it('asks for the newest protocol and sends the agreed version on later requests', async () => {
    const s = await startServer(standardHandler([{ name: 'echo' }]));
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { close } = await loadMcpTools(cwd, { log: () => {} });
        await close();
        const init = s.posts[0].params as Record<string, unknown>;
        assert.equal(init.protocolVersion, '2025-06-18');
        assert.equal(s.headers[0]['mcp-protocol-version'], undefined, 'not before the handshake');
        // the server answered 2024-11-05; that is what later requests carry
        assert.equal(s.headers[1]['mcp-protocol-version'], '2024-11-05');
      });
    } finally {
      await s.close();
    }
  });

  it('refuses a server that answers with a protocol version darts does not speak', async () => {
    const s = await startServer((body, respond) => {
      respond(200, { 'content-type': 'application/json' }, JSON.stringify({
        jsonrpc: '2.0', id: body.id, result: { protocolVersion: '1999-01-01', serverInfo: { name: 'old' } },
      }));
    });
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const lines: string[] = [];
        const { servers } = await loadMcpTools(cwd, { log: (l) => lines.push(l) });
        assert.deepEqual(servers, []);
        assert.match(lines.join('\n'), /protocol version 1999-01-01/);
      });
    } finally {
      await s.close();
    }
  });

  it('starts a new session when the server forgets the old one (404), and retries the call', async () => {
    let session = 1;
    const ok = standardHandler([{ name: 'echo' }]);
    const s = await startServer((body, respond) => {
      const sid = s.headers[s.headers.length - 1]['mcp-session-id'];
      if (body.method === 'initialize') {
        respond(200, { 'content-type': 'application/json', 'mcp-session-id': `sess-${session}` }, JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'remote' } },
        }));
      } else if (sid !== `sess-${session}`) {
        respond(404, {}, '');
      } else ok(body, respond);
    });
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const { tools, close } = await loadMcpTools(cwd, { log: () => {} });
        try {
          session = 2; // the server restarted and forgot sess-1
          const res = await tools[0].execute({}, makeCtx(cwd).ctx);
          assert.equal(res.content, 'remote echo');
          assert.equal(s.posts.filter((p) => p.method === 'initialize').length, 2);
        } finally {
          await close();
        }
      });
    } finally {
      await s.close();
    }
  });

  it('signs in with a pre-registered client on its fixed callback port', async () => {
    await withTempDir(async (outer) => {
      const authDir = path.join(outer, 'auth');
      const fake = await startAuthServer({ clientId: 'my-client', clientSecret: 'shh' });
      const ok = standardHandler([{ name: 'echo' }]);
      const s = await startServer((body, respond) => {
        if (s.headers[s.headers.length - 1]['authorization'] !== 'Bearer fresh-token') {
          respond(401, { 'www-authenticate': `Bearer resource_metadata="${fake.url}/.well-known/oauth-protected-resource"` }, '');
        } else ok(body, respond);
      });
      fake.resource = s.url;
      const port = await freePort();
      const prev = process.env.DARTS_TEST_SECRET;
      process.env.DARTS_TEST_SECRET = 'shh';
      try {
        await withRemoteConfig(
          { url: s.url, authDir, clientId: 'my-client', clientSecret: '${DARTS_TEST_SECRET}', callbackPort: port },
          async (cwd) => {
            const opened: string[] = [];
            const { servers, close } = await loadMcpTools(cwd, {
              log: () => {},
              openBrowser: (url) => {
                opened.push(url);
                void fake.approve(url);
                return true;
              },
            });
            await close();
            assert.deepEqual(servers, ['brain']);
            assert.equal(fake.registered, null, 'no dynamic registration');
            const a = new URL(opened[0]);
            assert.equal(a.searchParams.get('client_id'), 'my-client');
            assert.equal(a.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/callback`);
            assert.equal(fake.tokenRequest?.get('client_secret'), 'shh');
          },
        );
      } finally {
        if (prev === undefined) delete process.env.DARTS_TEST_SECRET;
        else process.env.DARTS_TEST_SECRET = prev;
        await Promise.all([s.close(), fake.close()]);
      }
    });
  });

  it('merges ~/.darts/.mcp.json with the folder, the folder winning a name clash', async () => {
    const a = await startServer(standardHandler([{ name: 'from_global' }]));
    const b = await startServer(standardHandler([{ name: 'from_folder' }]));
    try {
      await withTempDir(async (home) => {
        await writeFile(
          path.join(home, '.mcp.json'),
          JSON.stringify({ mcpServers: { brain: { url: a.url }, shared: { url: a.url } } }),
          'utf8',
        );
        await withTempDir(async (cwd) => {
          await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { url: b.url } } }), 'utf8');
          const all = await loadMcpTools(cwd, { log: () => {}, globalDir: home });
          await all.close();
          assert.deepEqual(all.servers.sort(), ['brain', 'shared']);
          assert.deepEqual(all.tools.map((t) => t.name).sort(), ['brain__from_global', 'shared__from_folder']);

          // an untrusted folder: its own servers stay off, the global ones load
          const globalOnly = await loadMcpTools(cwd, { log: () => {}, globalDir: home, folder: false });
          await globalOnly.close();
          assert.deepEqual(globalOnly.tools.map((t) => t.name).sort(), ['brain__from_global', 'shared__from_global']);

          // no globalDir: only the folder (tests never read the real home)
          const folderOnly = await loadMcpTools(cwd, { log: () => {} });
          await folderOnly.close();
          assert.deepEqual(folderOnly.servers, ['shared']);
        });
      });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('refuses a redirect to another host', async () => {
    const s = await startServer((body, respond) => {
      if (body.method === 'initialize') {
        respond(307, { location: 'http://elsewhere.example/mcp' }, '');
      } else {
        respond(400, {}, '');
      }
    });
    try {
      await withRemoteConfig({ url: s.url }, async (cwd) => {
        const lines: string[] = [];
        const { servers } = await loadMcpTools(cwd, { log: (l) => lines.push(l) });
        assert.deepEqual(servers, []);
        assert.match(lines.join('\n'), /redirect/);
      });
    } finally {
      await s.close();
    }
  });

  it('reports a server that answers 500', async () => {
    const s = await startServer(() => {});
    const boom = await startServer((body, respond) => {
      respond(500, {}, 'internal');
    });
    try {
      await withRemoteConfig({ url: boom.url }, async (cwd) => {
        const lines: string[] = [];
        const { servers } = await loadMcpTools(cwd, { log: (l) => lines.push(l) });
        assert.deepEqual(servers, []);
        assert.match(lines.join('\n'), /http 500/);
      });
    } finally {
      await Promise.all([s.close(), boom.close()]);
    }
  });
});

describe('answers in an event stream', () => {
  const callWith = async (stream: (id: unknown) => string): Promise<{ content: string; isError?: boolean }> => {
    let res: { content: string; isError?: boolean } | undefined;
    await withTempDir(async (cwd) => {
      const standard = standardHandler([{ name: 't' }]);
      const server = await startServer((body, respond) => {
        if (body.method === 'tools/call') respond(200, { 'content-type': 'text/event-stream' }, stream(body.id));
        else standard(body, respond);
      });
      await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ s: { url: server.url } }), 'utf8');
      const mcp = await loadMcpTools(cwd, { log: () => {}, auth: false });
      try {
        res = await mcp.tools[0].execute({}, makeCtx(cwd).ctx);
      } finally {
        await mcp.close();
        await server.close();
      }
    });
    return res!;
  };
  const progress = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'working' } });
  const answer = (id: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'real answer' }] } });

  for (const [name, nl] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
    it(`finds the answer after a progress message, lines ending in ${name}`, async () => {
      const res = await callWith((id) => [progress, answer(id)].map((m) => `event: message${nl}data: ${m}${nl}${nl}`).join(''));
      assert.equal(res.content, 'real answer');
    });
  }

  it('reports a missing answer as an error, not as an empty result', async () => {
    const res = await callWith(() => `data: ${progress}\n\n`);
    assert.equal(res.isError, true);
    assert.match(res.content, /no answer/);
  });
});
