import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { runAgent } from '../src/loop.js';
import { loadBuiltins } from '../src/builtins.js';
import { createRegistry } from '../src/registry.js';
import { makeCtx, makeSettings } from './test-utils.js';

const builtinTools = await loadBuiltins();

interface ScriptedCall {
  id: string;
  name: string;
  args?: unknown;
  rawArgs?: string;
}

interface ScriptedReply {
  content?: string | null;
  toolCalls?: ScriptedCall[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  chunks?: Record<string, unknown>[];
}

interface CapturedRequest {
  model: string;
  messages: ChatCompletionMessageParam[];
  tools?: { type: string; function: { name: string } }[];
  stream?: boolean;
}

function chunkOf(delta: Record<string, unknown>, finish: string | null = null): Record<string, unknown> {
  return { choices: [{ index: 0, delta, finish_reason: finish }] };
}

function autoChunks(reply: ScriptedReply): Record<string, unknown>[] {
  const chunks: Record<string, unknown>[] = [];
  if (reply.content) chunks.push(chunkOf({ role: 'assistant', content: reply.content }));
  for (const [i, tc] of (reply.toolCalls ?? []).entries()) {
    chunks.push(
      chunkOf({
        tool_calls: [
          {
            index: i,
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.rawArgs ?? JSON.stringify(tc.args ?? {}) },
          },
        ],
      }),
    );
  }
  chunks.push(chunkOf({}, reply.toolCalls?.length ? 'tool_calls' : 'stop'));
  if (reply.usage) chunks.push({ choices: [], usage: reply.usage });
  return chunks;
}

function messageFrom(reply: ScriptedReply): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content: reply.content ?? null };
  if (reply.toolCalls?.length) {
    message.tool_calls = reply.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.rawArgs ?? JSON.stringify(tc.args ?? {}) },
    }));
  }
  return message;
}

function mockClient(replies: (ScriptedReply | Error)[]) {
  const requests: CapturedRequest[] = [];
  const queue = [...replies];
  const client = {
    chat: {
      completions: {
        create: async (req: CapturedRequest) => {
          requests.push({ ...req, messages: [...req.messages] });
          const next = queue.shift();
          if (!next) throw new Error('script exhausted');
          if (next instanceof Error) throw next;
          if (req.stream) {
            const chunks = next.chunks ?? autoChunks(next);
            return (async function* () {
              for (const c of chunks) yield c;
            })();
          }
          return {
            choices: [
              { index: 0, message: messageFrom(next), finish_reason: next.toolCalls?.length ? 'tool_calls' : 'stop' },
            ],
          };
        },
      },
    },
  };
  return { client: client as unknown as OpenAI, requests };
}

interface RunDeps {
  result: Awaited<ReturnType<typeof runAgent>>;
  requests: CapturedRequest[];
  confirm: ReturnType<typeof makeCtx>['confirm'];
  deltas: string[];
  toolEvents: string[];
  cwd: string;
}

interface RunOpts {
  yolo?: boolean;
  answer?: boolean;
  maxTurns?: number;
  history?: ChatCompletionMessageParam[];
  signal?: AbortSignal;
}

async function runWith(
  replies: (ScriptedReply | Error)[],
  prompt: string,
  opts: RunOpts,
  check: (deps: RunDeps) => Promise<void> | void,
): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'darts-test-'));
  try {
    const { ctx, confirm } = makeCtx(cwd, opts);
    const settings = opts.maxTurns ? { ...ctx.settings, maxTurns: opts.maxTurns } : ctx.settings;
    const { client, requests } = mockClient(replies);
    const registry = createRegistry(builtinTools);
    const deltas: string[] = [];
    const toolEvents: string[] = [];
    const result = await runAgent({
      client,
      settings,
      ctx,
      prompt,
      registry,
      history: opts.history,
      signal: opts.signal,
      onDelta: (t) => deltas.push(t),
      onTool: (name) => toolEvents.push(`start:${name}`),
      onToolDone: (name, res) => toolEvents.push(`done:${name}${res?.declined ? ':declined' : ''}`),
    });
    await check({ result, requests, confirm, deltas, toolEvents, cwd });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function longHistory(): ChatCompletionMessageParam[] {
  const h: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 16; i++) {
    h.push({ role: 'user', content: `question ${i}: ${'x'.repeat(3000)}` });
    h.push({ role: 'assistant', content: `answer ${i}: ${'x'.repeat(3000)}` });
  }
  return h;
}

describe('an answer cut off at the output limit', () => {
  it('is reported as cut off', async () => {
    const chunks = [chunkOf({ content: 'The fix is to' }), chunkOf({}, 'length')];
    await runWith([{ chunks }], 'hi', {}, ({ result }) => {
      assert.equal(result.answer, 'The fix is to');
      assert.equal(result.cutOff, true);
    });
  });

  it('is not claimed for a finished answer', async () => {
    await runWith([{ content: 'done' }], 'hi', {}, ({ result }) => assert.ok(!result.cutOff));
  });
});

describe('runAgent basics', () => {
  it('returns the final answer when the model stops calling tools', async () => {
    await runWith([{ content: 'all done' }], 'do the thing', {}, async ({ result }) => {
      assert.equal(result.answer, 'all done');
      assert.deepEqual(
        result.history.map((m) => m.role),
        ['user', 'assistant'],
      );
      assert.equal(result.history[0].role, 'user');
    });
  });

  it('keeps the system prompt out of the returned history', async () => {
    await runWith([{ content: 'ok' }], 'hi', {}, async ({ result }) => {
      assert.ok(!result.history.some((m) => m.role === 'system'));
    });
  });

  it('sends the system prompt on every call', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'list_dir', args: { path: '.' } }] },
        { content: 'done' },
      ],
      'go',
      {},
      async ({ requests }) => {
        assert.equal(requests.length, 2);
        for (const req of requests) {
          assert.equal(req.messages[0].role, 'system');
          const sys = req.messages[0] as { content: string | null };
          assert.match(String(sys.content), /coding agent/);
        }
      },
    );
  });

  it('passes every built-in tool schema to the model', async () => {
    await runWith([{ content: 'ok' }], 'hi', {}, async ({ requests }) => {
      const names = (requests[0].tools ?? []).map((t) => t.function.name).sort();
      assert.deepEqual(names, ['bash', 'computer_use', 'edit_file', 'glob', 'grep', 'list_dir', 'read_file', 'run_tasks', 'web_fetch', 'web_search', 'write_file']);
      assert.ok((requests[0].tools ?? []).every((t) => t.type === 'function'));
      assert.equal(requests[0].stream, true);
    });
  });
});

describe('streaming', () => {
  it('emits content deltas through onDelta', async () => {
    await runWith([{ content: 'Hello world' }], 'hi', {}, async ({ deltas, result }) => {
      assert.deepEqual(deltas, ['Hello world']);
      assert.equal(result.answer, 'Hello world');
    });
  });

  it('reports tool starts and completions in order', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'a', name: 'list_dir', args: { path: '.' } }] },
        { content: null, toolCalls: [{ id: 'b', name: 'list_dir', args: { path: '.' } }] },
        { content: 'done' },
      ],
      'go',
      {},
      async ({ toolEvents, result }) => {
        assert.deepEqual(toolEvents, [
          'start:list_dir',
          'done:list_dir',
          'start:list_dir',
          'done:list_dir',
        ]);
        assert.equal(result.answer, 'done');
      },
    );
  });

  it('reassembles fragmented content deltas', async () => {
    await runWith(
      [
        {
          chunks: [
            chunkOf({ role: 'assistant', content: 'Hel' }),
            chunkOf({ content: 'lo ' }),
            chunkOf({ content: 'world' }),
            chunkOf({}, 'stop'),
          ],
        },
      ],
      'hi',
      {},
      async ({ deltas, result }) => {
        assert.deepEqual(deltas, ['Hel', 'lo ', 'world']);
        assert.equal(result.answer, 'Hello world');
      },
    );
  });

  it('reassembles fragmented tool calls', async () => {
    await runWith(
      [
        {
          chunks: [
            chunkOf({
              tool_calls: [
                { index: 0, id: 'f1', type: 'function', function: { name: 'write_file', arguments: '{"pa' } },
              ],
            }),
            chunkOf({ tool_calls: [{ index: 0, function: { arguments: 'th":"note.txt", "content":' } }] }),
            chunkOf({ tool_calls: [{ index: 0, function: { arguments: '"fragmented"}' } }] }),
            chunkOf({}, 'tool_calls'),
          ],
        },
        { content: 'done' },
      ],
      'write',
      {},
      async ({ requests, cwd }) => {
        assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'fragmented');
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.match(toolMsg.content, /^wrote 10 bytes/);
      },
    );
  });

  it('accumulates usage across calls', async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 5 };
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'list_dir', args: { path: '.' } }], usage },
        { content: 'done', usage },
      ],
      'go',
      {},
      async ({ result }) => {
        assert.deepEqual(result.usage, { promptTokens: 20, completionTokens: 10, cachedTokens: 0 });
      },
    );
  });

  it('omits usage when the endpoint reports none', async () => {
    await runWith([{ content: 'ok' }], 'hi', {}, async ({ result }) => {
      assert.equal(result.usage, undefined);
    });
  });
});

describe('cancellation', () => {
  it('returns cancelled immediately for a pre-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await runWith([{ content: 'never reached' }], 'hi', { signal: ac.signal }, async ({ result, requests }) => {
      assert.equal(result.cancelled, true);
      assert.equal(result.answer, '');
      assert.equal(requests.length, 0);
    });
  });

  it('cancels when an aborted stream ends quietly instead of throwing', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-test-'));
    try {
      const { ctx } = makeCtx(cwd, { yolo: true });
      const ac = new AbortController();
      const client = {
        chat: {
          completions: {
            create: async (_req: unknown, opts?: { signal?: AbortSignal }) =>
              (async function* () {
                yield chunkOf({ role: 'assistant', content: 'partial answer' });
                await new Promise<void>((resolve) => {
                  if (opts?.signal?.aborted) resolve();
                  else opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
                });
                // some SDK and server paths just stop yielding after an abort
              })(),
          },
        },
      } as unknown as OpenAI;
      const promise = runAgent({
        client,
        settings: makeSettings(cwd),
        ctx,
        prompt: 'long question',
        registry: createRegistry(builtinTools),
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 30));
      ac.abort();
      const result = await promise;
      assert.equal(result.cancelled, true);
      assert.equal(result.answer, '');
      // the partial answer stays, marked, so the next message can steer it
      assert.deepEqual(result.history, [
        { role: 'user', content: 'long question' },
        { role: 'assistant', content: 'partial answer\n\n[interrupted by the user]' },
      ]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('cancels mid-stream, keeping the question and the marked partial answer', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-test-'));
    try {
      const { ctx } = makeCtx(cwd, { yolo: true });
      const ac = new AbortController();
      let createCalls = 0;
      const client = {
        chat: {
          completions: {
            create: async (_req: unknown, opts?: { signal?: AbortSignal }) => {
              createCalls++;
              return (async function* () {
                yield chunkOf({ role: 'assistant', content: 'partial answer' });
                await new Promise<void>((resolve) => {
                  if (opts?.signal?.aborted) resolve();
                  else opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
                });
                const err = new Error('Request was aborted');
                err.name = 'AbortError';
                throw err;
              })();
            },
          },
        },
      } as unknown as OpenAI;
      const registry = createRegistry(builtinTools);
      const promise = runAgent({
        client,
        settings: makeSettings(cwd),
        ctx,
        prompt: 'long question',
        registry,
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 30));
      ac.abort();
      const result = await promise;
      assert.equal(result.cancelled, true);
      assert.equal(result.answer, '');
      assert.deepEqual(result.history, [
        { role: 'user', content: 'long question' },
        { role: 'assistant', content: 'partial answer\n\n[interrupted by the user]' },
      ]);
      assert.equal(createCalls, 1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('context compaction', () => {
  it('summarizes old turns when history is large', async () => {
    await runWith(
      [{ content: 'Summary text.' }, { content: 'continuing' }],
      'next question',
      { history: longHistory() },
      async ({ result, requests }) => {
        // first call: the summarizer, on top of the prefix the provider
        // already cached: same system prompt, tools and older messages
        assert.equal(requests[0].stream, undefined);
        assert.deepEqual(requests[0].tools, requests[1].tools);
        assert.match(String(requests[0].messages[0].content), /coding agent/);
        assert.match(String(requests[0].messages[1].content), /^question 0:/);
        assert.match(String(requests[0].messages.at(-1)?.content), /summarize/i);

        // history becomes [summary, recent turns, new user turn, final answer]
        const { history } = result;
        assert.equal(history[0].role, 'system');
        assert.match(String(history[0].content), /^Summary of earlier conversation:\nSummary text\./);
        assert.equal(history[1].role, 'user');
        assert.match(String(history.at(-3)?.content), /^answer 15:/);
        assert.equal(history.at(-2)?.content, 'next question');
        assert.ok(history.length < 20);

        // the turn call carries the summary inside the one leading system
        // message; some chat templates reject a second one
        assert.equal(requests[1].stream, true);
        assert.deepEqual(requests[1].messages.filter((m) => m.role === 'system').length, 1);
        assert.match(String(requests[1].messages[0].content), /coding agent[\s\S]*Summary text\./);
      },
    );
  });

  it('leaves small histories untouched', async () => {
    await runWith(
      [{ content: 'ok' }],
      'hi',
      { history: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'hello' }] },
      async ({ requests, result }) => {
        assert.equal(requests.length, 1);
        assert.equal(requests[0].stream, true);
        assert.equal(result.history.length, 4);
      },
    );
  });

  it('falls back to full history when summarizing fails', async () => {
    const original = console.error;
    let stderr = '';
    console.error = (...args: unknown[]) => {
      stderr += args.map(String).join(' ') + '\n';
    };
    try {
      await runWith(
        [new Error('boom'), { content: 'ok' }],
        'next question',
        { history: longHistory() },
        async ({ result, requests }) => {
          assert.equal(requests.length, 2);
          assert.equal(result.history.length, 34); // unchanged long history + user turn + final answer
          assert.equal(result.history[0].role, 'user');
        },
      );
    } finally {
      console.error = original;
    }
    assert.match(stderr, /compaction failed: boom/);
  });
});

describe('runAgent tool loop', () => {
  it('feeds tool results back into the conversation', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'w1', name: 'write_file', args: { path: 'note.txt', content: 'hello' } }] },
        { content: 'wrote it' },
      ],
      'write a note',
      {},
      async ({ result, requests, cwd }) => {
        assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'hello');
        const second = requests[1].messages;
        assert.deepEqual(
          second.map((m) => m.role),
          ['system', 'user', 'assistant', 'tool'],
        );
        const toolMsg = second[3] as { tool_call_id: string; content: string };
        assert.equal(toolMsg.tool_call_id, 'w1');
        assert.match(toolMsg.content, /^wrote 5 bytes/);
        assert.equal(result.history.at(-1)?.role, 'assistant');
      },
    );
  });

  it('handles multiple tool calls in one message', async () => {
    await runWith(
      [
        {
          content: null,
          toolCalls: [
            { id: 'a', name: 'list_dir', args: { path: '.' } },
            { id: 'b', name: 'grep', args: { pattern: 'x' } },
          ],
        },
        { content: 'done' },
      ],
      'look around',
      {},
      async ({ requests }) => {
        const toolMsgs = requests[1].messages.filter((m) => m.role === 'tool');
        assert.deepEqual(
          toolMsgs.map((m) => (m as { tool_call_id: string }).tool_call_id),
          ['a', 'b'],
        );
      },
    );
  });

  it('recovers from malformed tool arguments', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'm1', name: 'read_file', rawArgs: '{oops' }] },
        { content: 'ok' },
      ],
      'read something',
      {},
      async ({ requests }) => {
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.match(toolMsg.content, /^error/);
      },
    );
  });

  it('reports unknown tools as recoverable errors', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'u1', name: 'teleport', args: {} }] },
        { content: 'ok' },
      ],
      'go',
      {},
      async ({ requests }) => {
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.match(toolMsg.content, /unknown tool: teleport/);
      },
    );
  });

  it('feeds tool errors back so the model can retry', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'e1', name: 'read_file', args: { path: 'missing.txt' } }] },
        { content: 'handled it' },
      ],
      'read',
      {},
      async ({ requests }) => {
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.match(toolMsg.content, /error reading file/);
      },
    );
  });

  it('stops at the max-turns cap', async () => {
    const endless: ScriptedReply = {
      content: null,
      toolCalls: [{ id: 'x', name: 'list_dir', args: { path: '.' } }],
    };
    await runWith(Array(10).fill(endless), 'loop forever', { maxTurns: 3 }, async ({ result, requests }) => {
      assert.equal(requests.length, 3);
      assert.match(result.answer, /stopped: reached max of 3 turns/);
    });
  });
});

describe('runAgent confirmation gate', () => {
  it('declines a write when confirm returns false', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'write_file', args: { path: 'note.txt', content: 'hi' } }] },
        { content: 'understood' },
      ],
      'write',
      { answer: false },
      async ({ result, requests, cwd, toolEvents }) => {
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.equal(toolMsg.content, 'user declined this tool call');
        assert.deepEqual(toolEvents, ['start:write_file', 'done:write_file:declined']);
        await assert.rejects(() => readFile(path.join(cwd, 'note.txt'), 'utf8'));
        assert.equal(result.answer, 'understood');
      },
    );
  });

  it('does not confirm in yolo mode', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'c1', name: 'write_file', args: { path: 'note.txt', content: 'hi' } }] },
        { content: 'ok' },
      ],
      'write',
      { yolo: true },
      async ({ confirm, cwd }) => {
        assert.equal(confirm.calls.length, 0);
        assert.equal(await readFile(path.join(cwd, 'note.txt'), 'utf8'), 'hi');
      },
    );
  });
});

describe('runAgent resilience', () => {
  it('reports malformed arguments without running the tool or poisoning history', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'm1', name: 'list_dir', rawArgs: '{"path": "sr' }] },
        { content: 'ok' },
      ],
      'list',
      {},
      async ({ requests }) => {
        const toolMsg = requests[1].messages.find((m) => m.role === 'tool') as { content: string };
        assert.match(toolMsg.content, /^error: arguments for list_dir are not a valid JSON object/);
        // strict servers parse the replayed arguments, so they must be JSON
        const asst = requests[1].messages.find((m) => m.role === 'assistant') as {
          tool_calls: { function: { arguments: string } }[];
        };
        assert.equal(asst.tool_calls[0].function.arguments, '{}');
      },
    );
  });

  it('returns the work done so far when a model call fails', async () => {
    await runWith(
      [
        { content: null, toolCalls: [{ id: 'a', name: 'list_dir', args: { path: '.' } }] },
        new Error('503 overloaded'),
      ],
      'go',
      {},
      async ({ result }) => {
        assert.match(result.error ?? '', /503 overloaded/);
        assert.deepEqual(result.history.map((m) => m.role), ['user', 'assistant', 'tool']);
      },
    );
  });

  it('flags a run stopped by the turn cap', async () => {
    await runWith(
      [{ content: null, toolCalls: [{ id: 'a', name: 'list_dir', args: { path: '.' } }] }],
      'go',
      { maxTurns: 1 },
      async ({ result }) => assert.equal(result.stopped, true),
    );
  });

  it('skips remaining tool calls after a cancel but answers every one', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-test-'));
    try {
      const { ctx } = makeCtx(cwd, { yolo: true });
      const ac = new AbortController();
      const { client } = mockClient([
        {
          chunks: [
            chunkOf({
              tool_calls: [
                { index: 0, id: 'a', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } },
                {
                  index: 1,
                  id: 'b',
                  type: 'function',
                  function: { name: 'write_file', arguments: '{"path":"b.txt","content":"x"}' },
                },
              ],
            }),
          ],
        },
      ]);
      const result = await runAgent({
        client,
        settings: ctx.settings,
        ctx,
        prompt: 'go',
        registry: createRegistry(builtinTools),
        signal: ac.signal,
        onToolDone: () => ac.abort(),
      });
      assert.equal(result.cancelled, true);
      await assert.rejects(() => readFile(path.join(cwd, 'b.txt')));
      assert.deepEqual(
        result.history.filter((m) => m.role === 'tool').map((m) => (m as { tool_call_id: string }).tool_call_id),
        ['a', 'b'],
      );
      // ends on an assistant turn, so the user's next message alternates
      assert.deepEqual(result.history.at(-1), { role: 'assistant', content: '[interrupted by the user]' });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('compaction inside a turn', () => {
  const big = 'y'.repeat(30_000); // ~7.5k tokens per tool result, limit 16k
  const bigCall = (id: string): ScriptedReply => ({
    content: null,
    toolCalls: [{ id, name: 'bash', args: { command: `printf '%s' ${big}` } }],
  });

  it('summarizes earlier steps and keeps the request and the latest step', async () => {
    await runWith(
      [bigCall('t1'), bigCall('t2'), { content: 'PROGRESS' }, { content: 'done' }],
      'the original request',
      { yolo: true },
      async ({ result, requests }) => {
        assert.equal(result.answer, 'done');
        assert.equal(requests[2].stream, undefined, 'the third call is the summary');
        const last = requests[3].messages;
        assert.match(String(last[0].content), /PROGRESS/);
        assert.deepEqual(last.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
        assert.equal(last[1].content, 'the original request');
        assert.equal((last[3] as { tool_call_id: string }).tool_call_id, 't2');
        assert.deepEqual(result.history.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant']);
      },
    );
  });

  it('does not summarize when only the latest step is large', async () => {
    await runWith(
      [
        {
          content: null,
          toolCalls: [{ id: 'a', name: 'bash', args: { command: `: ${big}${big}${big}` } }],
        },
        { content: 'done' },
      ],
      'go',
      { yolo: true },
      async ({ result, requests }) => {
        assert.equal(requests.length, 2);
        assert.equal(result.answer, 'done');
      },
    );
  });

  it('compacts and retries once when the model says the context is too long', async () => {
    const overflow = () => new Error("400 This model's maximum context length is 4096 tokens");
    const step = (id: string): ScriptedReply => ({
      content: null,
      toolCalls: [{ id, name: 'list_dir', args: { path: '.' } }],
    });
    await runWith(
      [step('a'), step('b'), overflow(), { content: 'SHORT' }, { content: 'done' }],
      'go',
      {},
      async ({ result }) => assert.equal(result.answer, 'done'),
    );
    await runWith(
      [step('a'), step('b'), overflow(), { content: 'SHORT' }, overflow()],
      'go',
      {},
      async ({ result }) => assert.match(result.error ?? '', /maximum context length/),
    );
  });

  it('gives up on summaries after one failure in a run', async () => {
    const original = console.error;
    console.error = () => {};
    try {
      await runWith(
        [bigCall('t1'), bigCall('t2'), new Error('down'), bigCall('t3'), { content: 'done' }],
        'go',
        { yolo: true },
        async ({ result, requests }) => {
          assert.equal(result.answer, 'done');
          assert.equal(requests.length, 5);
        },
      );
    } finally {
      console.error = original;
    }
  });
});

describe('concurrent tools', () => {
  // Two tools that take 150ms each and log when they start and end.
  function slowTools(log: string[], concurrent: boolean) {
    const make = (name: string): import('../src/types.js').ToolDef => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      autoApprove: true,
      concurrent,
      execute: async () => {
        log.push(`begin:${name}`);
        await new Promise((r) => setTimeout(r, 150));
        log.push(`end:${name}`);
        return { content: `${name} result` };
      },
    });
    return [make('slow_a'), make('slow_b')];
  }

  async function run(
    concurrent: boolean,
    extra: import('../src/types.js').ToolDef[] = [],
    calls?: ScriptedCall[],
    log: string[] = [],
  ) {
    const cwd = await mkdtemp(path.join(tmpdir(), 'darts-test-'));
    try {
      const events: string[] = [];
      const registry = createRegistry([...slowTools(log, concurrent), ...extra]);
      const { client, requests } = mockClient([
        { content: null, toolCalls: calls ?? [{ id: 'a', name: 'slow_a' }, { id: 'b', name: 'slow_b' }] },
        { content: 'done' },
      ]);
      const { ctx } = makeCtx(cwd);
      const started = Date.now();
      const result = await runAgent({
        client,
        settings: ctx.settings,
        ctx,
        prompt: 'go',
        registry,
        onTool: (name) => events.push(`start:${name}`),
        onToolDone: (name) => events.push(`done:${name}`),
      });
      return { log, events, result, requests, elapsed: Date.now() - started };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  it('runs a batch of read-only calls at the same time', async () => {
    const { log, elapsed } = await run(true);
    assert.deepEqual(log.slice(0, 2), ['begin:slow_a', 'begin:slow_b'], 'both start before either ends');
    assert.ok(elapsed < 280, `took ${elapsed}ms`);
  });

  it('still reports and answers the calls in order', async () => {
    const { events, requests, result } = await run(true);
    assert.deepEqual(events, ['start:slow_a', 'done:slow_a', 'start:slow_b', 'done:slow_b']);
    const toolMsgs = requests[1].messages.filter((m) => m.role === 'tool');
    assert.deepEqual(
      toolMsgs.map((m) => [m.tool_call_id, m.content]),
      [['a', 'slow_a result'], ['b', 'slow_b result']],
    );
    assert.equal(result.answer, 'done');
  });

  it('runs tools that are not marked concurrent one after another', async () => {
    const { log } = await run(false);
    assert.deepEqual(log, ['begin:slow_a', 'end:slow_a', 'begin:slow_b', 'end:slow_b']);
  });

  it('never starts a read-only call before an earlier call that may write has finished', async () => {
    const log: string[] = [];
    const writer: import('../src/types.js').ToolDef = {
      name: 'writer',
      description: 'writes',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        await new Promise((r) => setTimeout(r, 50));
        log.push('writer');
        return { content: 'wrote' };
      },
    };
    await run(true, [writer], [
      { id: 'a', name: 'slow_a' },
      { id: 'w', name: 'writer' },
      { id: 'b', name: 'slow_b' },
    ], log);
    assert.deepEqual(log, ['begin:slow_a', 'end:slow_a', 'writer', 'begin:slow_b', 'end:slow_b']);
  });
});
