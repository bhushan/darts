import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type OpenAI from 'openai';
import { MAIN_COLOR, TASK_COLORS, TaskColors, createTaskRunner, paint } from '../src/tasks.js';
import type { TaskEvent } from '../src/tasks.js';
import { createRegistry } from '../src/registry.js';
import { NO_ANSWERS } from '../src/prompt.js';
import type { RunContext, ToolDef } from '../src/types.js';
import runTasks from '../plugins/run_tasks.js';
import { makeCtx } from './test-utils.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Every task calls the `probe` tool once, then answers with its own prompt.
function mockClient(fail = '', prompts: string[] = []): OpenAI {
  const create = async (req: { messages: { role: string; content: string }[] }) => {
    const prompt = req.messages.find((m) => m.role === 'user')!.content;
    prompts.push(prompt);
    if (fail && prompt.startsWith(fail)) throw new Error('model is down');
    const delta = req.messages.some((m) => m.role === 'tool')
      ? { content: `did: ${prompt.split('\n')[0]}` }
      : { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'probe', arguments: '{}' } }] };
    return (async function* () {
      yield { choices: [{ index: 0, delta }] };
      yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    })();
  };
  return { chat: { completions: { create } } } as unknown as OpenAI;
}

function setup(opts: { fail?: string; probe?: (ctx: RunContext) => Promise<void>; answer?: boolean; autoApprove?: boolean } = {}) {
  const seen: RunContext[] = [];
  const probe: ToolDef = {
    name: 'probe', description: 'x', parameters: { type: 'object', properties: {} }, autoApprove: opts.autoApprove ?? true,
    execute: async (_args, c) => { seen.push(c); await opts.probe?.(c); return { content: 'ok' }; },
  };
  const { ctx, confirm } = makeCtx('/tmp', { answer: opts.answer });
  const events: TaskEvent[] = [];
  const prompts: string[] = [];
  let tokens = 0;
  const runner = createTaskRunner({
    client: mockClient(opts.fail, prompts), settings: ctx.settings, registry: createRegistry([probe]), systemPrompt: 'sys',
    colors: new TaskColors(), onEvent: (e) => events.push(e), onUsage: (u) => { tokens += u.promptTokens + u.completionTokens; },
  });
  const run = (args: Record<string, unknown>, signal?: AbortSignal) => runTasks.execute(args, { ...ctx, signal, runTasks: runner });
  return { run, seen, events, prompts, confirm, ctx, tokens: () => tokens };
}

const two = { tasks: [{ name: 'music', prompt: 'play a song' }, { name: 'tests', prompt: 'run the tests' }] };

describe('a task whose report is cut off', () => {
  it('counts as failed and says so', async () => {
    const create = async () => (async function* () {
      yield { choices: [{ index: 0, delta: { content: 'Half a rep' }, finish_reason: 'length' }] };
    })();
    const { ctx } = makeCtx('/tmp', {});
    const events: TaskEvent[] = [];
    const runner = createTaskRunner({
      client: { chat: { completions: { create } } } as unknown as OpenAI, settings: ctx.settings, registry: createRegistry([]),
      systemPrompt: 'sys', colors: new TaskColors(), onEvent: (e) => events.push(e), onUsage: () => {},
    });
    const [result] = await runner([{ name: 'a', prompt: 'x' }], ctx);
    assert.equal(result.ok, false);
    assert.match(result.text, /Half a rep[\s\S]*cut off/);
  });
});

describe('run_tasks', () => {
  it('runs the tasks at the same time and returns every answer', async () => {
    let running = 0;
    let most = 0;
    const t = setup({ probe: async () => { most = Math.max(most, ++running); await sleep(30); running--; } });
    const res = await t.run(two);
    assert.equal(most, 2);
    assert.match(res.content, /## music\ndid: play a song/);
    assert.match(res.content, /## tests\ndid: run the tests/);
    assert.equal(t.tokens(), 60, 'both calls of both tasks are counted');
  });

  it('tells every task that nobody can answer its questions', async () => {
    const t = setup();
    await t.run(two);
    assert.ok(t.prompts.length > 0);
    assert.ok(t.prompts.every((p) => p.includes(NO_ANSWERS)));
  });

  it('gives each task its own name and colour, never the main agent\'s', async () => {
    const t = setup();
    await t.run(two);
    const tasks = t.seen.map((c) => c.task!);
    assert.deepEqual(tasks.map((x) => x.name).sort(), ['music', 'tests']);
    assert.notEqual(tasks[0].color, tasks[1].color);
    assert.ok(!TASK_COLORS.includes(MAIN_COLOR));
  });

  it('runs twenty at once', async () => {
    let running = 0;
    let most = 0;
    const t = setup({ probe: async () => { most = Math.max(most, ++running); await sleep(30); running--; } });
    await t.run({ tasks: Array.from({ length: 20 }, (_, i) => ({ name: `t${i}`, prompt: 'x' })) });
    assert.equal(most, 20);
    assert.equal(new Set(t.seen.map((c) => c.task!.color)).size, 20);
  });

  it('says who is asking', async () => {
    const t = setup({ autoApprove: false });
    await t.run(two);
    assert.deepEqual(t.confirm.calls.map((c) => c.action).sort(), ['music · probe', 'tests · probe']);
  });

  it('keeps the others going when one fails', async () => {
    const t = setup({ fail: 'play a song' });
    const res = await t.run(two);
    assert.match(res.content, /## music\nfailed: model is down/);
    assert.match(res.content, /## tests\ndid: run the tests/);
    assert.ok(!res.isError);
    assert.deepEqual(t.events.filter((e) => e.kind === 'end').map((e) => [e.task.name, e.ok]).sort(), [['music', false], ['tests', true]]);
  });

  it('does not let a task start more tasks', async () => {
    const t = setup();
    await t.run(two);
    assert.ok(t.seen.every((c) => c.runTasks === undefined));
    assert.equal((await runTasks.execute(two, t.ctx)).isError, true);
  });

  it('stops every task when the turn is cancelled, and reports nothing after', async () => {
    const ac = new AbortController();
    const t = setup({ probe: async () => { ac.abort(); } });
    const res = await t.run(two, ac.signal);
    assert.match(res.content, /cancelled/);
    assert.equal(t.events.filter((e) => e.kind === 'end').length, 0);
  });

  it('refuses one task, too many, and two with the same name', async () => {
    const t = setup();
    const task = (name: string) => ({ name, prompt: 'x' });
    for (const tasks of [[task('a')], Array.from({ length: 21 }, (_, i) => task(`t${i}`)), [task('A'), task('a ')], 'x', [task(''), task('b')]]) {
      assert.equal((await t.run({ tasks })).isError, true, JSON.stringify(tasks));
    }
    assert.equal(t.seen.length, 0);
  });
});

describe('task colours', () => {
  it('stay with a name for the whole session', () => {
    const c = new TaskColors();
    const music = c.of(['music', 'tests'])[0];
    assert.equal(c.of(['mail', 'music'])[1], music);
  });

  it('never repeat within one run', () => {
    const c = new TaskColors();
    c.of(['a', 'b', 'c', 'd']);
    const next = c.of(['a', ...Array.from({ length: 19 }, (_, i) => `n${i}`)]);
    assert.equal(new Set(next).size, 20);
  });

  it('paint text only when colour is on', () => {
    assert.equal(paint('#10B981', 'x', true), '\x1b[38;2;16;185;129mx\x1b[39m');
    assert.equal(paint('#10B981', 'x', false), 'x');
  });
});
