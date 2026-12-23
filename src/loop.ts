import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { RunContext, Settings, ToolResult } from './types.js';
import type { ToolRegistry } from './registry.js';
import { BASE_PROMPT } from './prompt.js';
import { compact, estimateTokens, isContextOverflow, openConversation, toHistory, toRequest } from './compact.js';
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
  /** a model call failed; history holds the work done before it */
  error?: string;
  usage?: { promptTokens: number; completionTokens: number };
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

  let canCompact = true;
  // False when nothing could be summarized; the run goes on with what it has.
  const tryCompact = async (budget: number): Promise<boolean> => {
    if (!canCompact) return false;
    try {
      const next = await compact(client, settings.model, convo, budget, { signal, onStart: onCompact });
      if (next) convo = next;
      return next !== null;
    } catch (err) {
      if (signal?.aborted) return false;
      canCompact = false; // don't pay for a failing call on every step
      console.error(`[darts] compaction failed: ${(err as Error).message}`);
      return false;
    }
  };

  const toolSchemas = registry.list().map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  let usageTotal = { promptTokens: 0, completionTokens: 0 };
  let usageSeen = false;

  let overflowed = false;

  for (let turn = 0; turn < settings.maxTurns; turn++) {
    if (estimateTokens(toRequest(convo, systemPrompt)) >= settings.compactAt) {
      await tryCompact(settings.compactAt / 2);
    }
    if (signal?.aborted) {
      return { answer: '', history: interrupted(convo), cancelled: true };
    }

    let content = '';
    const toolCalls: AccToolCall[] = [];
    let callUsage = { promptTokens: 0, completionTokens: 0 };

    try {
      const stream = await client.chat.completions.create(
        {
          model: settings.model,
          messages: toRequest(convo, systemPrompt),
          tools: toolSchemas,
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
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) {
          content += delta.content;
          onDelta?.(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = typeof tc.index === 'number' ? tc.index : toolCalls.length;
          while (toolCalls.length <= idx) {
            toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } });
          }
          const acc = toolCalls[idx];
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.function.name += tc.function.name;
          if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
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
        if (await tryCompact(estimateTokens(convo.messages) / 4)) {
          turn--;
          continue;
        }
      }
      return {
        answer: '',
        history: toHistory(convo),
        error: err instanceof Error ? err.message : String(err),
        usage: usageSeen ? usageTotal : undefined,
      };
    }

    // Replayed arguments must be valid JSON: strict servers parse them again
    // and would reject every later request in the session.
    const parsedArgs = toolCalls.map((call) => parseArgs(call.function.arguments));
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

    if (toolCalls.length === 0) {
      return { answer: content, history: toHistory(convo), usage: usageSeen ? usageTotal : undefined };
    }

    // A run of read-only calls that never ask the user starts all at once;
    // a call that may write or ask splits the run, so it still sees (and
    // is seen by) the calls around it in the order the model gave them.
    // Results are reported and answered in that order either way.
    const runsAlongside = (i: number): boolean => {
      const tool = registry.get(toolCalls[i].function.name);
      return Boolean(parsedArgs[i] && tool?.concurrent && tool.autoApprove);
    };
    const early = new Map<number, Promise<ToolResult>>();
    const startBatch = (from: number): void => {
      for (let j = from; j < toolCalls.length && runsAlongside(j); j++) {
        if (!early.has(j)) early.set(j, registry.run(toolCalls[j].function.name, parsedArgs[j]!, toolCtx));
      }
    };

    for (const [i, call] of toolCalls.entries()) {
      // Every call needs an answer, or the next request is invalid.
      if (signal?.aborted) {
        convo.messages.push({ role: 'tool', tool_call_id: call.id, content: 'not run: cancelled by user' });
        continue;
      }
      const { name } = call.function;
      const args = parsedArgs[i];
      if (runsAlongside(i)) startBatch(i);
      onTool?.(name, args ?? {});
      const result = early.has(i)
        ? await early.get(i)!
        : args
          ? await registry.run(name, args, toolCtx)
          : {
              content: `error: arguments for ${name} are not a valid JSON object; they may have been cut off. Send the call again, in smaller pieces if it is large.`,
            };
      onToolDone?.(name, result);
      convo.messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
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