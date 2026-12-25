import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { RunContext, Settings, ToolResult } from './types.js';
import type { ToolRegistry } from './registry.js';
import { BASE_PROMPT } from './prompt.js';
import { cacheHints } from './cache.js';
import { explainError } from './server.js';
import { ContextMeter, compact, dedupe, isContextOverflow, messageTokens, openConversation, toHistory, toRequest } from './compact.js';
import type { Conversation } from './compact.js';

interface AccToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface AgentOptions {
  client: OpenAI;
  settings: Settings;
  ctx: RunContext;
  prompt: string;
  registry: ToolRegistry;
  history?: ChatCompletionMessageParam[];
  onDelta?: (text: string) => void;
  onTool?: (name: string, args: Record<string, unknown>) => void;
  /** fired after a tool call's result is in hand */
  onToolDone?: (name: string, result: ToolResult) => void;
  /** a summary of older messages is about to be made */
  onCompact?: () => void;
  systemPrompt?: string;
  signal?: AbortSignal;
}

export interface AgentResult {
  answer: string;
  /** conversation for the next turn, excluding the system prompt */
  history: ChatCompletionMessageParam[];
  cancelled?: boolean;
  /** the turn cap ended the run before the model finished */
  stopped?: boolean;
  /** the answer stops where the model hit its output limit */
  cutOff?: boolean;
  /** a model call failed; history holds the work done before it */
  error?: string;
  /** cachedTokens: the part of promptTokens the provider served from its cache */
  usage?: { promptTokens: number; completionTokens: number; cachedTokens: number };
}

// null when the arguments aren't a JSON object, e.g. cut off mid-string.
function parseArgs(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const INTERRUPTED = '[interrupted by the user]';

// A stopped turn stays in the conversation, ending on an assistant message
// that says it was cut off: the user's next message ("no, the other file")
// can then refer to it, and roles still alternate.
function interrupted(convo: Conversation, partial = ''): ChatCompletionMessageParam[] {
  convo.messages.push({ role: 'assistant', content: partial ? `${partial}\n\n${INTERRUPTED}` : INTERRUPTED });
  return toHistory(convo);
}

export async function runAgent(opts: AgentOptions): Promise<AgentResult> {
  const { client, settings, ctx, prompt, registry, history = [], signal } = opts;
  const { onDelta, onTool, onToolDone, onCompact, systemPrompt = BASE_PROMPT } = opts;

  if (signal?.aborted) {
    return { answer: '', history, cancelled: true };
  }

  const toolCtx: RunContext = { ...ctx, signal };
  let convo = openConversation(history, prompt);

  const toolSchemas = registry.list().map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  const hints = cacheHints(settings);
  const meter = new ContextMeter(systemPrompt, toolSchemas);

  let canCompact = true;
  // False when nothing could be shrunk; the run goes on with what it has.
  const tryCompact = async (budget: number, overflowed = false): Promise<boolean> => {
    if (!canCompact) return false;
    try {
      const request = { system: systemPrompt, tools: toolSchemas };
      const next = await compact(client, settings, convo, request, budget, { signal, onStart: onCompact, overflowed });
      if (next) {
        convo = next;
        meter.reset();
      }
      return next !== null;
    } catch (err) {
      if (signal?.aborted) return false;
      canCompact = false; // don't pay for a failing call on every step
      console.error(`[darts] compaction failed: ${(err as Error).message}`);
      return false;
    }
  };

  const usageTotal = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  let usageSeen = false;

  let overflowed = false;

  for (let turn = 0; turn < settings.maxTurns; turn++) {
    const size = meter.measure(convo.messages, convo.summary);
    if (size >= settings.compactAt) {
      // compact() works in estimated tokens: shrink its budget when the
      // server counts more than the estimate (dense or non-Latin text).
      const ratio = Math.min(1, meter.estimate(convo.messages, convo.summary) / size);
      await tryCompact((settings.compactAt / 2) * ratio);
    }
    if (signal?.aborted) {
      return { answer: '', history: interrupted(convo), cancelled: true };
    }

    let content = '';
    let cutOff = false;
    const toolCalls: AccToolCall[] = [];
    const callUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };

    // A run of read-only calls that never ask the user starts all at once,
    // each as soon as its arguments are complete, even while the rest of the
    // reply is still streaming. A call that may write or ask splits the run,
    // so it still sees (and is seen by) the calls around it in the order the
    // model gave them. Results are reported and answered in that order.
    let parsedArgs: (Record<string, unknown> | null)[] = []; // set once the reply is complete
    const early = new Map<number, { args: string; result: Promise<ToolResult> }>();
    const startRun = (from: number, end: number): void => {
      for (let j = from; j < end; j++) {
        if (early.has(j)) continue;
        const { name, arguments: raw } = toolCalls[j].function;
        const args = j in parsedArgs ? parsedArgs[j] : parseArgs(raw);
        const tool = registry.get(name);
        if (!args || !tool?.concurrent || !tool.autoApprove) return;
        early.set(j, { args: raw, result: registry.run(name, args, toolCtx) });
      }
    };

    try {
      const stream = await client.chat.completions.create(
        {
          model: settings.model,
          messages: toRequest(convo, systemPrompt),
          tools: toolSchemas,
          ...hints,
          stream: true,
          stream_options: { include_usage: true },
        },
        signal ? { signal } : undefined,
      );
      for await (const chunk of stream) {
        if (chunk.usage) {
          usageSeen = true;
          callUsage.promptTokens += chunk.usage.prompt_tokens ?? 0;
          callUsage.completionTokens += chunk.usage.completion_tokens ?? 0;
          callUsage.cachedTokens += chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        }
        if (chunk.choices?.[0]?.finish_reason === 'length') cutOff = true;
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) {
          content += delta.content;
          onDelta?.(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = typeof tc.index === 'number' ? tc.index : toolCalls.length;
          const isNew = idx >= toolCalls.length;
          while (toolCalls.length <= idx) {
            toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } });
          }
          const acc = toolCalls[idx];
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.function.name += tc.function.name;
          if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
          if (isNew && !signal?.aborted) startRun(0, idx); // the calls before it are complete
        }
      }
      // An aborted stream can end without throwing; its partial answer must
      // not pass for a finished one.
      if (signal?.aborted) {
        return { answer: '', history: interrupted(convo, content), cancelled: true };
      }
    } catch (err) {
      if (signal?.aborted || (err as Error).name === 'AbortError') {
        return { answer: '', history: interrupted(convo, content), cancelled: true };
      }
      // The model's real limit is below compactAt: shrink once and try again.
      if (!overflowed && !content && isContextOverflow(err)) {
        overflowed = true;
        if (await tryCompact(messageTokens(convo.messages) / 4, true)) {
          turn--;
          continue;
        }
      }
      return {
        answer: '',
        history: toHistory(convo),
        error: explainError(err),
        usage: usageSeen ? usageTotal : undefined,
      };
    }

    // A server that interleaves calls may add to one after it was started.
    for (const [i, { args }] of early) {
      if (toolCalls[i].function.arguments !== args) early.delete(i);
    }

    // Replayed arguments must be valid JSON: strict servers parse them again
    // and would reject every later request in the session.
    parsedArgs = toolCalls.map((call) => parseArgs(call.function.arguments));
    toolCalls.forEach((call, i) => {
      if (!parsedArgs[i] || !call.function.arguments.trim()) call.function.arguments = '{}';
    });

    const msg: ChatCompletionMessageParam =
      toolCalls.length > 0
        ? { role: 'assistant', content: content || null, tool_calls: toolCalls }
        : { role: 'assistant', content };
    overflowed = false;
    convo.messages.push(msg);
    usageTotal.promptTokens += callUsage.promptTokens;
    usageTotal.completionTokens += callUsage.completionTokens;
    usageTotal.cachedTokens += callUsage.cachedTokens;
    meter.report(callUsage.promptTokens + callUsage.completionTokens, convo.messages);

    if (toolCalls.length === 0) {
      return { answer: content, history: toHistory(convo), cutOff, usage: usageSeen ? usageTotal : undefined };
    }

    for (const [i, call] of toolCalls.entries()) {
      // Every call needs an answer, or the next request is invalid.
      if (signal?.aborted) {
        convo.messages.push({ role: 'tool', tool_call_id: call.id, content: 'not run: cancelled by user' });
        continue;
      }
      const { name } = call.function;
      const args = parsedArgs[i];
      startRun(i, toolCalls.length);
      onTool?.(name, args ?? {});
      const started = early.get(i);
      const result = started
        ? await started.result
        : args
          ? await registry.run(name, args, toolCtx)
          : {
              content: `error: arguments for ${name} are not a valid JSON object; they may have been cut off. Send the call again, in smaller pieces if it is large.`,
            };
      onToolDone?.(name, result);
      convo.messages.push({ role: 'tool', tool_call_id: call.id, content: dedupe(convo.messages, result.content) });
    }
  }

  if (signal?.aborted) {
    return { answer: '', history: interrupted(convo), cancelled: true };
  }

  return {
    stopped: true,
    answer: `(stopped: reached max of ${settings.maxTurns} turns)`,
    history: toHistory(convo),
    usage: usageSeen ? usageTotal : undefined,
  };
}