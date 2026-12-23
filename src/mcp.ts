// MCP (Model Context Protocol) client: connects to servers listed in
// .mcp.json, fetches their tools over stdio, and adapts each one into a
// ToolDef so the registry and agent loop treat them like any other tool.
//
// The protocol is implemented directly with newline-delimited JSON over the
// child's stdin/stdout (2024-11-05 spec) — no SDK dependency, keeping
// src/ framework-free.
//
// Lifecycle: children are unref'd so a server that forgets to exit can't
// hold the parent's event loop hostage, every request carries a timeout so
// a silent server can't stall the agent, and close() shuts every server
// down cleanly at the end of a run.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunContext, ToolDef, ToolResult } from './types.js';

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type McpConfig = Record<string, McpServerConfig>;

export interface McpOptions {
  /** timeout for the handshake and tools/list, in ms (default 10s) */
  connectMs?: number;
  /** timeout for tools/call, in ms (default 120s, like the bash tool) */
  callMs?: number;
  /** where per-server status lines go; defaults to console.error */
  log?: (line: string) => void;
}

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'darts', version: '0.0.1' };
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
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not for us (stray output) — skip
      }
      const p = msg.id != null ? this.pending.get(msg.id) : undefined;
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

function adaptTool(serverName: string, tool: McpTool, conn: McpConnection, callMs: number): ToolDef {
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
  conn: McpConnection;
  tools: McpTool[];
}

async function connectServer(
  name: string,
  config: McpServerConfig,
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
    const init = (await conn.request(
      'initialize',
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      connectMs,
    )) as { serverInfo?: { name?: string } };

    conn.notify('notifications/initialized');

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
  } catch (err) {
    // A server that failed to introduce itself is not coming back.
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

/**
 * Read .mcp.json (if present), connect to every server over stdio, and
 * return its tools adapted as ToolDefs. A server that fails to start,
 * answer, or introduce itself is skipped with a logged warning — the
 * agent still runs.
 */
export async function loadMcpTools(cwd: string, opts: McpOptions = {}): Promise<McpLoadResult> {
  const connectMs = opts.connectMs ?? DEFAULT_CONNECT_MS;
  const callMs = opts.callMs ?? DEFAULT_CALL_MS;
  const log = opts.log ?? ((line: string) => console.error(`[darts] ${line}`));
  const config = await loadMcpConfig(cwd);
  if (!config) return { tools: [], servers: [], close: async () => {} };

  const tools: ToolDef[] = [];
  const servers: string[] = [];
  const conns: McpConnection[] = [];

  for (const [name, cfg] of Object.entries(config)) {
    if (typeof cfg?.command !== 'string' || !cfg.command) {
      log(`mcp "${name}": missing command, skipped`);
      continue;
    }
    log(`mcp ${name}: connecting...`);
    try {
      const { conn, tools: rawTools } = await connectServer(name, cfg, connectMs, log);
      conns.push(conn);
      for (const t of rawTools) tools.push(adaptTool(name, t, conn, callMs));
      servers.push(name);
      log(`mcp ${name}: ${rawTools.length} tool(s)`);
    } catch (err) {
      log(`mcp ${name}: ${(err as Error).message}`);
    }
  }

  const close = async (): Promise<void> => {
    for (const conn of conns) await conn.kill();
    conns.length = 0;
  };

  return { tools, servers, close };
}