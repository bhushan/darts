// Context and cache handling in the loop: the request prefix stays stable,
// repeated output is sent once, and compaction loses nothing for good.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam as Msg } from 'openai/resources/chat/completions';
import { runAgent } from '../src/loop.js';
import { createRegistry } from '../src/registry.js';
import { cacheHints } from '../src/cache.js';
import { compact, dedupe, openConversation, restoreRepeats, ContextMeter } from '../src/compact.js';
import type { ToolDef } from '../src/types.js';
import { makeCtx, makeSettings, withTempDir } from './test-utils.js';

type Reply = { text?: string; calls?: [name: string, args: object][]; usage?: object } | Error;
type Req = { messages: Msg[]; tools?: unknown; tool_choice?: string; stream?: boolean; [k: string]: unknown };

function mock(replies: Reply[], onChunk?: (i: number) => Promise<void>) {
  const requests: Req[] = [];
  const create = async (req: Req) => {
    requests.push(structuredClone(req));
    const r = replies.shift();
    if (!r) throw new Error('script exhausted');
    if (r instanceof Error) throw r;
    if (!req.stream) return { choices: [{ message: { role: 'assistant', content: r.text ?? null } }] };
    return (async function* () {
      if (r.text) yield { choices: [{ delta: { content: r.text } }] };
      for (const [index, [name, args]] of (r.calls ?? []).entries()) {
        yield { choices: [{ delta: { tool_calls: [{ index, id: `c${requests.length}_${index}`, function: { name, arguments: JSON.stringify(args) } }] } }] };
        await onChunk?.(index);
      }
      if (r.usage) yield { choices: [], usage: r.usage };
    })();
  };
  return { client: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

const tool = (name: string, execute: ToolDef['execute'], extra: Partial<ToolDef> = {}): ToolDef => ({
  name, description: name, parameters: { type: 'object', properties: {} }, autoApprove: true, execute, ...extra,
});

const toolText = (messages: Msg[]): string[] => messages.filter((m) => m.role === 'tool').map((m) => String(m.content));

describe('request prefix', () => {
  it('only ever grows within a turn, so the provider cache keeps matching', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const { client, requests } = mock([{ calls: [['t', {}]] }, { calls: [['t', {}]] }, { text: 'done' }]);
      let n = 0;
      await runAgent({ client, settings: ctx.settings, ctx, prompt: 'go', registry: createRegistry([tool('t', async () => ({ content: `r${n++}` }))]) });
      for (let i = 1; i < requests.length; i++) {
        assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
        assert.deepEqual(requests[i].tools, requests[0].tools);
      }
    });
  });

  it('sends cache hints only to endpoints that document them', () => {
    const at = (baseUrl: string, model = 'm') => cacheHints(makeSettings('/some/dir', { baseUrl, model })) as Record<string, unknown>;
    assert.deepEqual(at('http://localhost:11434/v1'), {});
    assert.deepEqual(at('https://openrouter.ai.evil.test/api/v1'), {});
    assert.deepEqual(at('not a url'), {});
    const openai = at('https://api.openai.com/v1');
    assert.deepEqual(Object.keys(openai), ['prompt_cache_key']);
    assert.doesNotMatch(String(openai.prompt_cache_key), /some|dir/, 'the path itself never leaves the machine');
    assert.deepEqual(at('https://api.openai.com/v1'), openai, 'stable across calls');
    assert.equal(at('https://openrouter.ai/api/v1', 'openai/gpt-x').cache_control, undefined);
    assert.deepEqual(at('https://openrouter.ai/api/v1', 'anthropic/claude-x').cache_control, { type: 'ephemeral' });
  });

  it('reports the cached share of the prompt', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const { client } = mock([{ text: 'hi', usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }]);
      const res = await runAgent({ client, settings: ctx.settings, ctx, prompt: 'go', registry: createRegistry() });
      assert.deepEqual(res.usage, { promptTokens: 100, completionTokens: 5, cachedTokens: 80 });
    });
  });
});

describe('early tool start', () => {
  it('starts a finished read-only call while the reply is still streaming', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const log: string[] = [];
      const { client } = mock([{ calls: [['read', {}], ['read', {}]] }, { text: 'done' }], async (i) => {
        await new Promise((r) => setTimeout(r, 5));
        log.push(`chunk${i}`);
      });
      const read = tool('read', async () => (log.push('read'), { content: 'x' }), { concurrent: true });
      await runAgent({ client, settings: ctx.settings, ctx, prompt: 'go', registry: createRegistry([read]) });
      assert.deepEqual(log, ['chunk0', 'read', 'chunk1', 'read']);
    });
  });

  it('never starts one early past a call that may write', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const log: string[] = [];
      const { client } = mock([{ calls: [['write', {}], ['read', {}], ['read', {}]] }, { text: 'done' }], async (i) => {
        log.push(`chunk${i}`);
      });
      const registry = createRegistry([
        tool('read', async () => (log.push('read'), { content: 'x' }), { concurrent: true }),
        tool('write', async () => (log.push('write'), { content: 'w' })),
      ]);
      await runAgent({ client, settings: ctx.settings, ctx, prompt: 'go', registry });
      assert.deepEqual(log, ['chunk0', 'chunk1', 'chunk2', 'write', 'read', 'read']);
    });
  });
});

describe('repeated output', () => {
  const big = 'line of a file\n'.repeat(200);

  it('is sent once; the repeat points at the first copy', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const { client, requests } = mock([{ calls: [['t', {}]] }, { calls: [['t', {}]] }, { text: 'done' }]);
      await runAgent({ client, settings: ctx.settings, ctx, prompt: 'go', registry: createRegistry([tool('t', async () => ({ content: big }))]) });
      const [first, second] = toolText(requests[2].messages);
      assert.equal(first, big);
      assert.match(second, /identical/i);
      assert.ok(second.length < 300);
    });
  });

  it('leaves short and changed output alone', () => {
    const messages: Msg[] = [{ role: 'tool', tool_call_id: 'a', content: big }, { role: 'tool', tool_call_id: 'b', content: 'ok' }];
    assert.equal(dedupe(messages, 'ok'), 'ok');
    assert.equal(dedupe(messages, big + 'x'), big + 'x');
  });

  it('gets its content back when the first copy is dropped', () => {
    const all: Msg[] = [{ role: 'tool', tool_call_id: 'a', content: big }];
    const ref = dedupe(all, big);
    all.push({ role: 'tool', tool_call_id: 'b', content: ref }, { role: 'tool', tool_call_id: 'c', content: ref });
    assert.deepEqual(toolText(restoreRepeats(all, all)), [big, ref, ref], 'first copy kept: nothing to do');
    assert.deepEqual(toolText(restoreRepeats(all.slice(1), all)), [big, ref], 'only the first pointer is filled in');
  });
});

describe('compaction', () => {
  const settings = (cwd: string) => makeSettings(cwd);
  const request = { system: 'SYS', tools: [{ type: 'function' as const, function: { name: 't' } }] };
  const step = (id: string, content: string): Msg[] => [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content },
  ];

  it('first clears old tool output, without a model call, keeping a copy on disk', async () => {
    await withTempDir(async (cwd) => {
      const convo = openConversation([], 'go');
      const old = 'OLD'.repeat(10_000);
      convo.messages.push(...step('a', old), ...step('b', 'recent'));
      const { client, requests } = mock([]);
      const next = await compact(client, settings(cwd), convo, request, 4_000);
      assert.equal(requests.length, 0);
      const [cleared, recent] = toolText(next!.messages);
      assert.equal(recent, 'recent');
      const file = /\.darts\/outputs\/\S+\.txt/.exec(cleared)?.[0];
      assert.ok(file, cleared);
      assert.equal(await readFile(path.join(cwd, file), 'utf8'), old);
      assert.equal(await readFile(path.join(cwd, '.darts/outputs/.gitignore'), 'utf8'), '*\n');
      assert.equal(toolText(convo.messages)[0], old, 'the original conversation is not modified');
    });
  });

  it('summarizes on top of the cached prefix and saves what it replaced', async () => {
    await withTempDir(async (cwd) => {
      const history: Msg[] = [];
      for (let i = 0; i < 8; i++) history.push({ role: 'user', content: `q${i} ${'x'.repeat(4000)}` }, { role: 'assistant', content: `a${i}` });
      const convo = openConversation(history, 'now');
      const { client, requests } = mock([{ text: 'SUM' }]);
      const next = await compact(client, settings(cwd), convo, request, 3_000);
      const sent = requests[0];
      assert.equal(sent.messages[0].content, 'SYS');
      assert.deepEqual(sent.messages.slice(1, -1), convo.messages.slice(0, sent.messages.length - 2));
      assert.match(String(sent.messages.at(-1)?.content), /summarize/i);
      assert.deepEqual(sent.tools, request.tools);
      assert.equal(sent.tool_choice, 'none');
      assert.match(next!.summary, /^SUM/);
      const file = /\.darts\/outputs\/\S+\.txt/.exec(next!.summary)![0];
      assert.match(await readFile(path.join(cwd, file), 'utf8'), /q0 x{4000}/);
    });
  });

  it('falls back to a plain transcript when the server rejects that request', async () => {
    await withTempDir(async (cwd) => {
      const history: Msg[] = [{ role: 'user', content: 'x'.repeat(40_000) }, { role: 'assistant', content: 'a' }];
      const { client, requests } = mock([Object.assign(new Error('bad tool_choice'), { status: 400 }), { text: 'SUM' }]);
      const next = await compact(client, settings(cwd), openConversation(history, 'now'), request, 1_000);
      assert.match(next!.summary, /^SUM/);
      assert.equal(requests[1].tools, undefined);
      assert.equal(requests[1].messages.length, 2);
    });
  });
});

describe('ContextMeter', () => {
  it('trusts the server count and only estimates what came after', () => {
    const meter = new ContextMeter('s'.repeat(4000), []);
    const messages: Msg[] = [{ role: 'user', content: 'u'.repeat(4000) }];
    assert.ok(meter.measure(messages) > 1900);
    meter.report(1500, messages);
    assert.equal(meter.measure(messages), 1500);
    messages.push({ role: 'user', content: 'v'.repeat(4000) });
    assert.ok(meter.measure(messages) > 2500);
  });

  it('ignores a count that cannot be the whole prompt', () => {
    const meter = new ContextMeter('s'.repeat(40_000), []);
    meter.report(12, []);
    assert.ok(meter.measure([]) > 9000);
  });
});

describe('oversized results', () => {
  it('are cut in context and kept whole on disk, for any tool', async () => {
    await withTempDir(async (cwd) => {
      const { ctx } = makeCtx(cwd);
      const huge = `START${'z'.repeat(300_000)}END`;
      const res = await createRegistry([tool('mcp__x', async () => ({ content: huge }))]).run('mcp__x', {}, ctx);
      assert.ok(res.content.length < 65_000);
      assert.match(res.content, /^START/);
      assert.match(res.content, /END/);
      const file = /\.darts\/outputs\/\S+\.txt/.exec(res.content)![0];
      assert.equal(await readFile(path.join(cwd, file), 'utf8'), huge);
    });
  });

  it('come back whole when they cannot be saved', async () => {
    await withTempDir(async (cwd) => {
      await writeFile(path.join(cwd, '.darts'), 'a file in the way');
      const { ctx } = makeCtx(cwd);
      const huge = 'z'.repeat(300_000);
      const res = await createRegistry([tool('t', async () => ({ content: huge }))]).run('t', {}, ctx);
      assert.equal(res.content, huge);
    });
  });
});
