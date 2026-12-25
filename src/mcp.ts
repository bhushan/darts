// MCP (Model Context Protocol) client: connects to servers listed in
// .mcp.json, fetches their tools, and adapts each one into a ToolDef so
// the registry and agent loop treat them like any other tool.
//
// Two transports, both speaking JSON-RPC (protocol 2025-06-18, falling back to 2025-03-26 or 2024-11-05
// spec) — no SDK dependency, keeping src/ framework-free:
//   - stdio: a child process, talking over its stdin/stdout.
//   - remote (streamable HTTP): a `url` entry, POSTing each message and
//     reading responses (and server-initiated notifications) off the
//     response stream.
//
// Security: a remote server must be https or loopback http; the host is
// pinned for the whole connection (a redirect to another host fails);
// static headers support ${ENV_VAR} expansion so tokens stay out of
// .mcp.json, and a 401 triggers one OAuth 2.1 login in the browser with
// tokens cached in ~/.darts/mcp-auth/.
//
// Lifecycle: children are unref'd so a server that forgets to exit can't
// hold the parent's event loop hostage, every request carries a timeout so
// a silent server can't stall the agent, and close() shuts every server
// down cleanly at the end of a run.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openBrowser } from './browser.js';
import type { RunContext, ToolDef, ToolResult } from './types.js';


export interface McpServerConfig {
  /** spawn this executable (stdio transport) */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** connect here over streamable HTTP (remote transport); takes precedence */
  url?: string;
  /** extra request headers; values may reference ${ENV_VAR} (expanded) */
  headers?: Record<string, string>;
  /** static bearer token (same rules: https/loopback, ${ENV_VAR} allowed) */
  token?: string;
  /** where cached OAuth tokens live; default ~/.darts/mcp-auth */
  authDir?: string;
  /** a client registered with the server ahead of time (skips dynamic
   *  registration); its secret may reference ${ENV_VAR} */
  clientId?: string;
  clientSecret?: string;
  /** fixed loopback port for the sign-in redirect, for a pre-registered
   *  http://127.0.0.1:<port>/callback; default a free port */
  callbackPort?: number;
}

export type McpConfig = Record<string, McpServerConfig>;

export interface McpOptions {
  /** values for ${NAME} in headers and tokens, before the environment's */
  vars?: Record<string, string>;
  /** timeout for the handshake and tools/list, in ms (default 10s) */
  connectMs?: number;
  /** timeout for tools/call, in ms (default 120s, like the bash tool) */
  callMs?: number;
  /** where per-server status lines go; defaults to console.error */
  log?: (line: string) => void;
  /** may a 401 open the browser to sign in? default true. Cached and
   *  refreshed tokens are used either way. */
  auth?: boolean;
  /** how the sign-in page is opened; tests swap in a fake browser */
  openBrowser?: (url: string) => boolean;
  /** also load <globalDir>/.mcp.json (the CLI passes ~/.darts); the
   *  folder's entry wins a name clash. Unset: folder only. */
  globalDir?: string;
  /** load the folder's own .mcp.json; false for an untrusted folder */
  folder?: boolean;
}

const PROTOCOL_VERSION = '2025-06-18';
/** what darts can speak; a server may answer with any of these */
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const CLIENT_INFO = { name: 'darts', version: (createRequire(import.meta.url)('../package.json') as { version: string }).version };
const DEFAULT_CONNECT_MS = 10_000;
const DEFAULT_CALL_MS = 120_000;
const CLOSE_GRACE_MS = 1_500;

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface ToolsListResult {
  tools?: McpTool[];
  nextCursor?: string;
}

// ---- .mcp.json loading ----

export async function loadMcpConfig(cwd: string): Promise<McpConfig | null> {
  try {
    const raw = await readFile(path.join(cwd, '.mcp.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    // Most clients nest servers under mcpServers; a bare map works too.
    const { mcpServers } = parsed as { mcpServers?: unknown };
    if (typeof mcpServers === 'object' && mcpServers !== null) return mcpServers as McpConfig;
    return parsed as McpConfig;
  } catch {
    return null;
  }
}

// ---- stdio JSON-RPC transport ----

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

class McpConnection {
  private nextId = 1;
  private buffer = '';
  private pending = new Map<number, PendingCall>();
  private exited = false;

  constructor(private child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    // Unread stderr fills its pipe and blocks the server; writing to a dead
    // server emits an error that would crash darts. 'close' reports both cases.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', (err) => this.failAll(err));
    child.on('close', () => {
      this.exited = true;
      this.failAll(new Error('server closed the connection'));
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: JsonRpcResponse & { method?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not for us (stray output) — skip
      }
      if (msg?.method !== undefined) {
        // the server's own request or notification: its ids are not ours
        if (msg.id != null) {
          this.send({ jsonrpc: '2.0', id: msg.id, ...(msg.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'not supported' } }) });
        }
        continue;
      }
      const p = msg?.id != null ? this.pending.get(msg.id) : undefined;
      if (!p) continue;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result ?? {});
    }
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private send(msg: unknown): void {
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs: number = DEFAULT_CALL_MS): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error('server closed the connection'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(id)) {
                reject(new Error(`timed out after ${timeoutMs}ms`));
              }
            }, timeoutMs)
          : null;
      this.pending.set(id, {
        resolve: (result) => {
          if (timer) clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** Close stdin, let the server exit on its own, then SIGKILL stragglers. */
  kill(): Promise<void> {
    return new Promise((resolve) => {
      if (this.exited) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => this.child.kill('SIGKILL'), CLOSE_GRACE_MS);
      this.child.once('close', done);
      this.child.stdin.end();
    });
  }
}

// ---- remote (streamable HTTP) transport ----

/**
 * A streamable-HTTP session: every message is POSTed to `url`, and the
 * response stream is read until it is complete (the body is either one
 * JSON object or an SSE event stream; servers may also push notifications
 * onto the same stream). One session id pins this connection. A cached
 * OAuth token rides along from the first request; a 401 refreshes it or
 * runs the browser login, then retries exactly once.
 */
class RemoteConnection {
  private nextId = 1;
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private initParams: Record<string, unknown> | null = null;
  private tokens: TokenSet | null = null;
  private loadedTokens = false;

  constructor(
    private readonly name: string,
    private readonly cfg: McpServerConfig,
    private readonly url: URL,
    private readonly timeoutMs: number,
    private readonly log: (line: string) => void,
    private readonly allowAuth: boolean,
    private readonly open: (url: string) => boolean,
  ) {}

  /** a pre-registered client's secret comes from the config (never
   *  written to the token cache); a registered one's from the cache */
  private clientSecret(stored: TokenSet | null): string | undefined {
    if (this.cfg.clientId) return this.cfg.clientSecret ? expandEnv(this.cfg.clientSecret) || undefined : undefined;
    return stored?.clientSecret;
  }

  private get tokenFile(): string {
    return tokenFile(this.cfg, this.url);
  }

  private baseHeaders(): Record<string, string> {
    const headers = expandHeaders(this.cfg);
    const token = this.cfg.token ? expandEnv(this.cfg.token) : this.tokens?.accessToken;
    if (token) headers['authorization'] = `Bearer ${token}`;
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    return headers;
  }

  /** POST one message; resolves with its JSON-RPC response (or null for a
   *  202 ack), consuming and parsing the response stream. */
  private async post(
    body: Record<string, unknown>,
    timeoutMs: number,
    retried: { auth?: boolean; session?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    if (!this.loadedTokens) {
      this.loadedTokens = true;
      const stored = await readTokens(this.tokenFile);
      if (stored && isFresh(stored)) this.tokens = stored;
    }
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { ...this.baseHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual', // a redirect must not carry the token anywhere
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      throw new Error(`redirect to ${loc ?? '?'} refused; put the final url in .mcp.json`);
    }
    if (res.status === 401) {
      await res.body?.cancel();
      if (retried.auth) throw new Error('still unauthorized after signing in (401)');
      if (this.cfg.token) throw new Error('token rejected (401)');
      await this.signIn(res.headers.get('www-authenticate'));
      return this.post(body, timeoutMs, { ...retried, auth: true });
    }
    if (res.status === 404 && this.sessionId) {
      // the server forgot our session (it restarted, or it expired):
      // introduce ourselves again and retry this message once
      await res.body?.cancel();
      if (retried.session || !this.initParams) throw new Error('session expired (404)');
      await this.reinitialize(timeoutMs);
      return this.post(body, timeoutMs, { ...retried, session: true });
    }
    if (!res.ok) throw new Error(`http ${res.status}`);
    if (res.status === 202) return null;

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    return parseMessageStream(await res.text());
  }

  /**
   * Get a usable token after a 401: a cached one we haven't tried yet, else
   * a refresh, else the browser login (only when allowed).
   */
  private async signIn(challenge: string | null): Promise<void> {
    const rejected = this.tokens?.accessToken;
    const stored = await readTokens(this.tokenFile);
    if (stored && isFresh(stored) && stored.accessToken !== rejected) {
      this.tokens = stored;
      return;
    }
    if (stored?.refreshToken && stored.tokenUrl && stored.clientId) {
      try {
        const fresh = await postToken(stored.tokenUrl, {
          grant_type: 'refresh_token',
          refresh_token: stored.refreshToken,
          client_id: stored.clientId,
          ...(this.clientSecret(stored) ? { client_secret: this.clientSecret(stored)! } : {}),
          ...(stored.resource ? { resource: stored.resource } : {}),
        });
        this.tokens = { ...stored, ...fresh, refreshToken: fresh.refreshToken ?? stored.refreshToken };
        await writeTokens(this.tokenFile, this.tokens);
        this.log(`mcp ${this.name}: refreshed token`);
        return;
      } catch {
        this.log(`mcp ${this.name}: token refresh failed`);
      }
    }
    if (!this.allowAuth) throw new Error('needs sign-in; run darts in a terminal to log in');
    const meta = await discoverAuth(this.url, challenge);
    if (!meta) throw new Error('asked for auth but publishes no OAuth metadata');
    if (!meta.registerUrl && !this.cfg.clientId) {
      throw new Error('offers no client registration; set clientId (and callbackPort) in .mcp.json');
    }
    this.log(`mcp ${this.name}: opening the browser to sign in...`);
    const preset = this.cfg.clientId
      ? { clientId: this.cfg.clientId, ...(this.clientSecret(null) ? { clientSecret: this.clientSecret(null)! } : {}) }
      : null;
    const tokens = await oneAtATime(() => browserLogin(meta, this.open, LOGIN_TIMEOUT_MS, preset, this.cfg.callbackPort));
    if (!tokens) throw new Error('sign-in did not complete');
    this.tokens = tokens;
    await writeTokens(this.tokenFile, tokens);
    this.log(`mcp ${this.name}: signed in`);
  }

  private async reinitialize(timeoutMs: number): Promise<void> {
    this.sessionId = null;
    this.protocolVersion = null;
    const init = await this.post(
      { jsonrpc: '2.0', id: this.nextId++, method: 'initialize', params: this.initParams ?? {} },
      timeoutMs,
      { session: true },
    );
    const version = (init?.result as { protocolVersion?: string } | undefined)?.protocolVersion;
    if (init?.error || !version || !SUPPORTED_VERSIONS.includes(version)) {
      throw new Error('session expired (404) and the server would not start a new one');
    }
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, timeoutMs, { session: true });
    this.protocolVersion = version;
    this.log(`mcp ${this.name}: started a new session`);
  }

  agreed(version: string): void {
    this.protocolVersion = version;
  }

  async request(method: string, params: Record<string, unknown> = {}, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (method === 'initialize') this.initParams = params;
    const result = await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params }, timeoutMs);
    if (result === null) throw new Error('the server sent no answer');
    if (result.error) {
      const e = result.error as { code?: number; message?: string };
      throw new Error(e.message ?? `rpc error ${e.code ?? '?'}`);
    }
    return result.result ?? {};
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, params }, this.timeoutMs);
  }

  /** End the session: a DELETE tells the server it can forget us. */
  async kill(): Promise<void> {
    if (!this.sessionId) return;
    const headers = this.baseHeaders();
    this.sessionId = null;
    try {
      const res = await fetch(this.url, { method: 'DELETE', headers, signal: AbortSignal.timeout(CLOSE_GRACE_MS), redirect: 'manual' });
      await res.body?.cancel();
    } catch {
      /* the server may not support DELETE (405) or be gone; either is fine */
    }
  }
}

/**
 * Parse one response body: either a JSON-RPC object/array, or an SSE event
 * stream. Returns the first response whose id we can match (notifications
 * are delivered but not waited on), or null when there is nothing to wait
 * for (a bare notification or an empty stream).
 */
function parseMessageStream(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return (parsed[0] as Record<string, unknown>) ?? null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  // SSE: collect `data:` lines into events separated by blank lines
  let last: Record<string, unknown> | null = null;
  const flush = (data: string): void => {
    if (!data) return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    // a response, not a notification: it carries an id
    if ('id' in msg && ('result' in msg || 'error' in msg)) last = msg;
  };
  let data = '';
  for (const line of trimmed.split(/\r\n|\n|\r/)) {
    if (line === '') {
      flush(data);
      data = '';
    } else if (line.startsWith('data:')) {
      data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '');
    }
  }
  flush(data);
  return last;
}

// ---- result rendering ----

function renderContent(content: unknown): string {
  if (!Array.isArray(content)) return String(content ?? '');
  const parts: string[] = [];
  for (const block of content as Record<string, unknown>[]) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image' || block.type === 'audio') {
      parts.push(`[${block.type} attachment]`);
    } else if (block.type === 'resource') {
      const res = block.resource as Record<string, unknown> | undefined;
      if (res && typeof res.text === 'string') parts.push(res.text);
      else parts.push(`[resource ${String(res?.uri ?? '?')}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  return parts.join('\n') || '(empty result)';
}

// ---- tool adaptation ----

function prefixName(serverName: string, toolName: string): string {
  const server = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const tool = toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${server}__${tool}`;
}

function adaptTool(
  serverName: string,
  tool: McpTool,
  conn: { request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown> },
  callMs: number,
): ToolDef {
  return {
    name: prefixName(serverName, tool.name),
    icon: '🔌',
    description: tool.description ?? `MCP tool ${tool.name} (server: ${serverName})`,
    parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    async execute(args: Record<string, unknown>, _ctx: RunContext): Promise<ToolResult> {
      try {
        const result = (await conn.request(
          'tools/call',
          { name: tool.name, arguments: args },
          callMs,
        )) as { content?: unknown; isError?: boolean };
        return {
          content: renderContent(result.content),
          ...(result.isError ? { isError: true } : {}),
        };
      } catch (err) {
        return { content: `MCP error: ${(err as Error).message}`, isError: true };
      }
    },
  };
}

// ---- handshake + tool fetch ----

interface ConnectedServer {
  conn: RemoteConn;
  tools: McpTool[];
}

interface RemoteConn {
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void> | void;
  kill(): Promise<void>;
  /** the protocol version both sides settled on */
  agreed?(version: string): void;
}

/** Connect and introduce: initialize, notify, then walk the tool list. */
async function handshake(
  name: string,
  conn: RemoteConn,
  connectMs: number,
  log: (line: string) => void,
): Promise<{ conn: RemoteConn; tools: McpTool[] }> {
  const init = (await conn.request(
    'initialize',
    { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    connectMs,
  )) as { protocolVersion?: string; serverInfo?: { name?: string } };
  const version = init?.protocolVersion ?? '2024-11-05';
  if (!SUPPORTED_VERSIONS.includes(version)) {
    throw new Error(`speaks protocol version ${version}; darts supports ${SUPPORTED_VERSIONS.join(', ')}`);
  }
  conn.agreed?.(version);

  await conn.notify('notifications/initialized');

  // The server's own name is reported in case of tool-name collisions.
  const info = init?.serverInfo?.name;
  if (info && info !== name) {
    log(`mcp ${name}: identifies as "${info}"`);
  }

  const tools: McpTool[] = [];
  let cursor: string | undefined;
  do {
    const result = (await conn.request('tools/list', cursor ? { cursor } : {}, connectMs)) as ToolsListResult;
    tools.push(...(result.tools ?? []));
    cursor = result.nextCursor;
  } while (cursor);

  return { conn, tools };
}

async function connectServer(
  name: string,
  config: McpServerConfig & { command: string },
  connectMs: number,
  log: (line: string) => void,
): Promise<ConnectedServer> {
  const child = spawn(config.command, config.args ?? [], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...config.env },
  });
  // A server that stays alive after its tools are done must not keep the
  // parent's event loop running (this is what made `npm test` hang).
  child.unref();
  const conn = new McpConnection(child);

  try {
    return await handshake(name, conn, connectMs, log);
  } catch (err) {
    // A server that failed to introduce itself is not coming back.
    await conn.kill();
    throw err;
  }
}

async function connectRemote(
  name: string,
  config: McpServerConfig,
  url: URL,
  connectMs: number,
  log: (line: string) => void,
  allowAuth: boolean,
  open: (url: string) => boolean,
): Promise<ConnectedServer> {
  const conn = new RemoteConnection(name, config, url, connectMs, log, allowAuth, open);
  try {
    return await handshake(name, conn, connectMs, log);
  } catch (err) {
    await conn.kill();
    throw err;
  }
}

export interface McpLoadResult {
  tools: ToolDef[];
  servers: string[];
  /** shut every server down; safe to call more than once */
  close: () => Promise<void>;
}

// ---- url safety, header expansion ----

function isSafeUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  // plain http only to the machine you are on: a token on the wire to
  // anywhere else is a token in someone else's packet capture.
  return (
    u.protocol === 'http:' &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1')
  );
}

/** From a trusted project's .env. Kept out of process.env, which child processes inherit. */
let projectVars: Record<string, string> = {};

/** Expand ${VAR} references in a header value (or token) from the env. */
function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => projectVars[name] ?? process.env[name] ?? '');
}

function expandHeaders(cfg: McpServerConfig): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json, text/event-stream' };
  for (const [k, v] of Object.entries(cfg.headers ?? {})) {
    if (/^[\w-]+$/.test(k)) headers[k] = expandEnv(String(v));
  }
  return headers;
}

// ---- OAuth 2.1 (browser login for remote servers that ask for it) ----
// Follows the MCP authorization spec: protected resource metadata (RFC 9728)
// names the authorization server, whose metadata (RFC 8414) names the
// endpoints; dynamic client registration (RFC 7591); PKCE S256; the
// resource indicator (RFC 8707) on authorize and token requests.

const LOGIN_TIMEOUT_MS = 5 * 60_000;

// Servers connect in parallel, but the user signs in to one at a time (and
// two servers may ask for the same callback port).
let lastLogin: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(login: () => Promise<T>): Promise<T> {
  const mine = lastLogin.then(login, login);
  lastLogin = mine.catch(() => {});
  return mine;
}
const AUTH_FETCH_MS = 10_000;

interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms when the access token stops working (from expires_in) */
  expiresAt?: number;
  /** what a refresh needs, saved with the token */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  resource?: string;
}

const isFresh = (t: TokenSet): boolean =>
  t.expiresAt === undefined || Date.now() < t.expiresAt - 60_000;

function tokenFile(cfg: McpServerConfig, url: URL): string {
  const dir = cfg.authDir ?? path.join(os.homedir(), '.darts', 'mcp-auth');
  // one file per server endpoint: the host keeps two workspaces apart.
  const key = `${url.host}${url.pathname}`.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(dir, `${key}.json`);
}

async function readTokens(file: string): Promise<TokenSet | null> {
  try {
    const t: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof t === 'object' && t !== null && typeof (t as TokenSet).accessToken === 'string') {
      return t as TokenSet;
    }
  } catch {
    /* not logged in yet */
  }
  return null;
}

async function writeTokens(file: string, tokens: TokenSet): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
}

interface AuthMeta {
  resource: string;
  authorizeUrl: string;
  tokenUrl: string;
  registerUrl?: string;
  scopes?: string;
}

async function getJson(url: string): Promise<Record<string, unknown> | null> {
  if (!isSafeUrl(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(AUTH_FETCH_MS), redirect: 'manual' });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const j: unknown = await res.json();
    return typeof j === 'object' && j !== null && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Where to sign in, from the 401's challenge and the published metadata. */
async function discoverAuth(server: URL, challenge: string | null): Promise<AuthMeta | null> {
  const param = (name: string): string | undefined =>
    challenge?.match(new RegExp(`${name}="([^"]+)"`))?.[1];
  const resource = `${server.origin}${server.pathname}`;

  // 1. protected resource metadata: from the challenge, else well-known
  let issuer: string | undefined;
  const prmUrl =
    param('resource_metadata') ?? `${server.origin}/.well-known/oauth-protected-resource${server.pathname}`;
  const prm = (await getJson(new URL(prmUrl, server).toString())) ??
    (await getJson(`${server.origin}/.well-known/oauth-protected-resource`));
  const servers = prm?.authorization_servers;
  if (Array.isArray(servers)) issuer = str(servers[0]);
  // 2025-03-26 servers: the MCP server's origin is the authorization server
  issuer ??= server.origin;

  // 2. authorization server metadata (RFC 8414, then OpenID discovery)
  const iss = new URL(issuer);
  const tail = iss.pathname === '/' ? '' : iss.pathname.replace(/\/+$/, '');
  let meta: Record<string, unknown> | null = null;
  for (const candidate of [
    `${iss.origin}/.well-known/oauth-authorization-server${tail}`,
    `${iss.origin}/.well-known/openid-configuration${tail}`,
    `${iss.origin}${tail}/.well-known/openid-configuration`,
  ]) {
    meta = await getJson(candidate);
    if (meta) break;
  }
  // last resort per the 2025-03-26 spec: default paths on the issuer
  const authorizeUrl = str(meta?.authorization_endpoint) ?? (meta ? undefined : `${iss.origin}/authorize`);
  const tokenUrl = str(meta?.token_endpoint) ?? (meta ? undefined : `${iss.origin}/token`);
  const registerUrl = str(meta?.registration_endpoint) ?? (meta ? undefined : `${iss.origin}/register`);
  if (!authorizeUrl || !tokenUrl || !isSafeUrl(authorizeUrl) || !isSafeUrl(tokenUrl)) return null;
  if (!meta && !prm && !challenge) return null; // nothing says this server speaks OAuth

  const scopes = param('scope') ??
    (Array.isArray(prm?.scopes_supported) ? (prm.scopes_supported as unknown[]).filter((x) => typeof x === 'string').join(' ') : undefined);
  return {
    resource: str(prm?.resource) ?? resource,
    authorizeUrl,
    tokenUrl,
    ...(registerUrl && isSafeUrl(registerUrl) ? { registerUrl } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

/** RFC 7591 dynamic client registration for this login's redirect uri. */
async function registerClient(
  registerUrl: string,
  redirectUri: string,
): Promise<{ clientId: string; clientSecret?: string } | null> {
  try {
    const res = await fetch(registerUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'darts',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(AUTH_FETCH_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const c = (await res.json()) as Record<string, unknown>;
    if (typeof c.client_id !== 'string') return null;
    return { clientId: c.client_id, ...(typeof c.client_secret === 'string' ? { clientSecret: c.client_secret } : {}) };
  } catch {
    return null;
  }
}

/** One token exchange, used for the auth code (with PKCE) and for refresh. */
async function postToken(tokenUrl: string, params: Record<string, string>): Promise<TokenSet> {
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(AUTH_FETCH_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`token endpoint returned ${res.status}`);
  }
  const t = (await res.json()) as Record<string, unknown>;
  if (typeof t.access_token !== 'string') throw new Error('no access_token in response');
  const expiresIn = typeof t.expires_in === 'number' ? t.expires_in : undefined;
  return {
    accessToken: t.access_token,
    ...(typeof t.refresh_token === 'string' ? { refreshToken: t.refresh_token } : {}),
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
  };
}

/**
 * Catch the redirect on an ephemeral loopback port, register a client for
 * that exact redirect uri, open the authorize URL in the browser, and
 * exchange the code (with PKCE). Resolves with the token set (carrying
 * what a later refresh needs), or null when the user doesn't finish.
 */
async function browserLogin(
  meta: AuthMeta,
  open: (url: string) => boolean,
  timeoutMs: number,
  preset: { clientId: string; clientSecret?: string } | null = null,
  port = 0,
): Promise<TokenSet | null> {
  const state = randomBytes(16).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let settle: (code: string | null) => void = () => {};
  const gotCode = new Promise<string | null>((resolve) => {
    settle = resolve;
  });
  const server = createHttpServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const page = (status: number, text: string): void => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${text}\nYou can close this tab and go back to the terminal.`);
    };
    if (u.pathname !== '/callback') {
      res.writeHead(404);
      res.end();
      return; // favicon and friends: not ours to judge
    }
    if (u.searchParams.get('state') !== state) {
      page(400, 'Sign-in failed: state mismatch.');
      return; // a forged or stale callback; keep waiting for the real one
    }
    const code = u.searchParams.get('code');
    if (!code) {
      page(400, `Sign-in failed: ${u.searchParams.get('error') ?? 'no code'}.`);
      settle(null);
      return;
    }
    page(200, 'Signed in to darts.');
    settle(code);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  const timer = setTimeout(() => settle(null), timeoutMs);
  try {
    const client = preset ?? (meta.registerUrl ? await registerClient(meta.registerUrl, redirectUri) : null);
    if (!client) return null;

    const authorize = new URL(meta.authorizeUrl);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', client.clientId);
    authorize.searchParams.set('redirect_uri', redirectUri);
    authorize.searchParams.set('code_challenge', challenge);
    authorize.searchParams.set('code_challenge_method', 'S256');
    authorize.searchParams.set('state', state);
    authorize.searchParams.set('resource', meta.resource);
    if (meta.scopes) authorize.searchParams.set('scope', meta.scopes);
    if (!open(authorize.toString())) return null;

    const code = await gotCode;
    if (!code) return null;
    const tokens = await postToken(meta.tokenUrl, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      code_verifier: verifier,
      resource: meta.resource,
    });
    // a pre-registered secret stays in .mcp.json / the env, not the cache
    const saved = preset ? { clientId: preset.clientId } : client;
    return { ...tokens, tokenUrl: meta.tokenUrl, ...saved, resource: meta.resource };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections?.();
    server.close();
  }
}

/**
 * Read .mcp.json (if present), connect to every server — over stdio when
 * it has a command, over streamable HTTP when it has a url — and return
 * its tools adapted as ToolDefs. A server that fails to start, answer, or
 * introduce itself is skipped with a logged warning — the agent still runs.
 */
export async function loadMcpTools(cwd: string, opts: McpOptions = {}): Promise<McpLoadResult> {
  projectVars = opts.vars ?? {};
  const connectMs = opts.connectMs ?? DEFAULT_CONNECT_MS;
  const callMs = opts.callMs ?? DEFAULT_CALL_MS;
  const log = opts.log ?? ((line: string) => console.error(`[darts] ${line}`));
  const allowAuth = opts.auth !== false;
  const open = opts.openBrowser ?? openBrowser;
  // the user's own servers, then the folder's (which wins a name clash)
  const global = opts.globalDir ? await loadMcpConfig(opts.globalDir) : null;
  const local = opts.folder === false ? null : await loadMcpConfig(cwd);
  const config = global || local ? { ...global, ...local } : null;
  if (!config) return { tools: [], servers: [], close: async () => {} };

  type Conn = { request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>; kill(): Promise<void> };
  const connect = async (name: string, cfg: McpServerConfig): Promise<{ name: string; conn: Conn; rawTools: McpTool[] } | null> => {
    const remote = typeof cfg?.url === 'string' && cfg.url !== '' ? cfg.url : null;
    if (remote !== null && !isSafeUrl(remote)) {
      log(`mcp "${name}": url must be https (or http on localhost), skipped`);
      return null;
    }
    if (remote === null && (typeof cfg?.command !== 'string' || !cfg.command)) {
      log(`mcp "${name}": missing command, skipped`);
      return null;
    }
    log(`mcp ${name}: connecting...`);
    try {
      const { conn, tools: rawTools } =
        remote !== null
          ? await connectRemote(name, cfg, new URL(remote), connectMs, log, allowAuth, open)
          : await connectServer(name, cfg as McpServerConfig & { command: string }, connectMs, log);
      log(`mcp ${name}: ${rawTools.length} tool(s)`);
      return { name, conn, rawTools };
    } catch (err) {
      log(`mcp ${name}: ${(err as Error).message}`);
      return null;
    }
  };

  // All at once, but listed in config order whoever answers first: the tool
  // list leads every request, so its order decides whether the cache matches.
  const connected = (await Promise.all(Object.entries(config).map(([name, cfg]) => connect(name, cfg)))).filter((c) => c !== null);
  const tools = connected.flatMap(({ name, conn, rawTools }) => rawTools.map((t) => adaptTool(name, t, conn, callMs)));
  const servers = connected.map((c) => c.name);
  const close = async (): Promise<void> => {
    await Promise.all(connected.splice(0).map((c) => c.conn.kill()));
  };

  return { tools, servers, close };
}