// Context management: measure the conversation, store repeated output once, and
// shrink the older part when it no longer fits, keeping what was cut on disk.
// Works between turns and in the middle of one.

import type OpenAI from 'openai';
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { createHash } from 'node:crypto';
import { cacheHints } from './cache.js';
import { saveOutput } from './outputs.js';
import type { Settings } from './types.js';

const SUMMARIZE_PROMPT = `You summarize a coding agent's conversation so it can continue from your summary alone. Preserve: the user's goals and constraints, decisions made, files read and changed, command results that matter, what is finished, what remains, and open questions. Be terse.`;
const SUMMARIZE_NOW = `The context is nearly full. Don't continue the task and don't call tools. Instead, summarize the conversation above so that you can go on from the summary alone. Preserve: the user's goals and constraints, decisions made, files read and changed, command results that matter, what is finished, what remains, and open questions. Be terse. Reply with the summary only.`;
const SUMMARY_HEAD = 'Summary of earlier conversation:\n';
const TOOL_TEXT_MAX = 4_000;
// Shorter tool output isn't worth replacing with a note.
const NOTE_WORTH = 1_000;

export interface Conversation {
  summary: string;
  messages: ChatCompletionMessageParam[];
  /** index of the current request, which is always kept word for word */
  promptAt: number;
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

// Messages are never modified once they are in a conversation, so each is
// measured once.
const measured = new WeakMap<object, number>();

export function messageTokens(messages: ChatCompletionMessageParam[]): number {
  let total = 0;
  for (const m of messages) {
    let n = measured.get(m);
    if (n === undefined) measured.set(m, (n = estimateTokens(m)));
    total += n;
  }
  return total;
}

/**
 * How full the context is. The server's own count of the last request is
 * exact, so only what was added since is estimated.
 */
export class ContextMeter {
  private readonly fixed: number;
  private known: { tokens: number; count: number } | null = null;

  constructor(systemPrompt: string, tools: unknown[]) {
    this.fixed = estimateTokens(systemPrompt) + estimateTokens(tools);
  }

  /** `tokens` is the size of the request plus its reply; `messages` includes that reply. */
  report(tokens: number, messages: ChatCompletionMessageParam[]): void {
    // Some servers count only the uncached part, or send zeros.
    const plausible = tokens >= (this.fixed + messageTokens(messages)) / 3;
    this.known = plausible ? { tokens, count: messages.length } : null;
  }

  /** The messages were rewritten: the last count no longer applies. */
  reset(): void {
    this.known = null;
  }

  measure(messages: ChatCompletionMessageParam[], summary = ''): number {
    if (this.known) return this.known.tokens + messageTokens(messages.slice(this.known.count));
    return this.estimate(messages, summary);
  }

  /** The same without the server's count. */
  estimate(messages: ChatCompletionMessageParam[], summary = ''): number {
    return this.fixed + estimateTokens(summary) + messageTokens(messages);
  }
}

// ---- repeated output ----
// Reading an unchanged file again, or rerunning a command that prints the
// same, adds a pointer to the first copy instead of a second one. Pointers
// name the content by hash, so compaction can put it back.

const REPEAT = /^\[identical to the output of an earlier tool call in this conversation, ref ([0-9a-f]{16}): /;

function refOf(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function toolText(m: ChatCompletionMessageParam): string | null {
  return m.role === 'tool' && typeof m.content === 'string' ? m.content : null;
}

/** The text to store for a tool result, given the messages before it. */
export function dedupe(messages: ChatCompletionMessageParam[], content: string): string {
  if (content.length < NOTE_WORTH || !messages.some((m) => toolText(m) === content)) return content;
  const start = content.slice(0, 80).replace(/\s+/g, ' ').trim();
  return `[identical to the output of an earlier tool call in this conversation, ref ${refOf(content)}: nothing changed since. It starts with: ${start}]`;
}

/** `kept`, with content put back where its first copy is only in `all`. */
export function restoreRepeats(
  kept: ChatCompletionMessageParam[],
  all: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  if (!kept.some((m) => REPEAT.test(toolText(m) ?? ''))) return kept;
  const originals = new Map<string, string>();
  for (const m of all) {
    const text = toolText(m);
    if (text && text.length >= NOTE_WORTH) originals.set(refOf(text), text);
  }
  const present = new Set<string>();
  return kept.map((m) => {
    const text = toolText(m);
    if (text === null) return m;
    const ref = REPEAT.exec(text)?.[1];
    if (!ref) {
      if (text.length >= NOTE_WORTH) present.add(refOf(text));
      return m;
    }
    const original = originals.get(ref);
    if (present.has(ref) || original === undefined) return m;
    present.add(ref);
    return { ...m, content: original } as ChatCompletionMessageParam;
  });
}

export function isContextOverflow(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /context[ _-]?(length|window|size)|maximum context|prompt is too long|too many (input )?tokens/i.test(text);
}

/** Saved history keeps its summary as a leading system message. */
export function openConversation(history: ChatCompletionMessageParam[], prompt: string): Conversation {
  const first = history[0];
  let summary = '';
  let rest = history;
  if (first?.role === 'system' && typeof first.content === 'string') {
    summary = first.content.startsWith(SUMMARY_HEAD) ? first.content.slice(SUMMARY_HEAD.length) : first.content;
    rest = history.slice(1);
  }
  return { summary, messages: [...rest, { role: 'user', content: prompt }], promptAt: rest.length };
}

export function toHistory(convo: Conversation): ChatCompletionMessageParam[] {
  if (!convo.summary) return convo.messages;
  return [{ role: 'system', content: SUMMARY_HEAD + convo.summary }, ...convo.messages];
}

// One system message only: some chat templates reject a second one.
export function toRequest(convo: Conversation, systemPrompt: string): ChatCompletionMessageParam[] {
  const content = convo.summary
    ? `${systemPrompt}\n\n# Summary of the conversation so far\n${convo.summary}`
    : systemPrompt;
  return [{ role: 'system', content }, ...convo.messages];
}

function shorten(text: string): string {
  if (text.length <= TOOL_TEXT_MAX) return text;
  const half = TOOL_TEXT_MAX / 2;
  return `${text.slice(0, half)}\n[... ${text.length - TOOL_TEXT_MAX} characters left out ...]\n${text.slice(-half)}`;
}

// Plain text, not replayed messages: tool calls are invalid in a request
// without tools, and full tool output might not fit the summarizer either.
function transcript(convo: Conversation, end: number, clip: (text: string) => string = shorten): string {
  const parts = convo.summary ? [`[earlier summary]\n${convo.summary}`] : [];
  for (const m of convo.messages.slice(0, end)) {
    const text = typeof m.content === 'string' ? m.content : m.content ? JSON.stringify(m.content) : '';
    if (text) parts.push(`[${m.role}]\n${m.role === 'tool' ? clip(text) : text}`);
    if (m.role === 'assistant') {
      for (const call of m.tool_calls ?? []) {
        if (call.type !== 'function') continue;
        parts.push(`[tool call] ${call.function.name} ${clip(call.function.arguments)}`);
      }
    }
  }
  return parts.join('\n\n');
}

// Keep as many recent messages as fit the budget, and always the latest step.
// A tool result is never separated from the call it answers.
function findCut(convo: Conversation, budget: number): number {
  const { messages, promptAt } = convo;
  let cut = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    used += messageTokens([messages[i]]);
    if (cut < messages.length && used > budget) break;
    if (messages[i].role !== 'tool') cut = i;
  }
  // Before the current request, start on a user message.
  while (cut < promptAt && messages[cut].role !== 'user') cut++;
  return cut;
}

// The cheap step: replace long tool output before `cut` with a note naming a
// saved copy. No model call, and what was said and done stays word for word.
async function clearOldOutput(cwd: string, convo: Conversation, cut: number): Promise<Conversation> {
  const { messages } = convo;
  const older = await Promise.all(
    restoreRepeats(messages.slice(0, cut), messages).map(async (m) => {
      const text = toolText(m);
      if (text === null) return m;
      let note: string;
      if (REPEAT.test(text)) {
        note = '[output cleared to free up context; it was the same as that of an earlier call, also cleared]';
      } else {
        const file = text.length >= NOTE_WORTH ? await saveOutput(cwd, text) : null;
        if (!file) return m;
        note = `[output cleared to free up context: ${text.length} characters, saved to ${file}. Read or grep that file if you need it again.]`;
      }
      return { ...m, content: note } as ChatCompletionMessageParam;
    }),
  );
  return { ...convo, messages: [...older, ...restoreRepeats(messages.slice(cut), messages)] };
}

/** What every request of the run starts with. */
export interface RequestShape {
  system: string;
  tools: ChatCompletionTool[];
}

/**
 * Shrinks the conversation, or returns null when nothing in it is older than
 * the latest step. Clearing old tool output comes first; a summary only when
 * that isn't enough. Throws if the model fails.
 */
export async function compact(
  client: OpenAI,
  settings: Settings,
  convo: Conversation,
  request: RequestShape,
  budget: number,
  opts: { signal?: AbortSignal; onStart?: () => void; overflowed?: boolean } = {},
): Promise<Conversation | null> {
  const { messages, promptAt } = convo;
  const cut = findCut(convo, budget);
  const midTurn = cut > promptAt;
  // Mid-turn, the request itself is kept, so it doesn't count as older.
  if ((midTurn ? cut - 1 : cut) <= 0) return null;

  // Only with real room gained: every rewrite costs the cached prefix.
  const cleared = await clearOldOutput(settings.cwd, convo, cut);
  const left = estimateTokens(cleared.summary) + messageTokens(cleared.messages);
  if (left <= Math.min(budget * 1.25, messageTokens(messages) * 0.6)) return cleared;

  opts.onStart?.();
  const ask = async (body: Pick<ChatCompletionCreateParamsNonStreaming, 'messages' | 'tools' | 'tool_choice'>): Promise<string> => {
    const response = await client.chat.completions.create(
      { model: settings.model, ...body },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    return response.choices[0]?.message?.content?.trim() ?? '';
  };

  let summary = '';
  // First on top of the request the model just answered: the provider's
  // cache covers nearly all of it, and the model sees tool output in full.
  // Not after an overflow: that request is already too long.
  if (!opts.overflowed) {
    try {
      summary = await ask({
        messages: [
          ...toRequest({ ...convo, messages: messages.slice(0, cut) }, request.system),
          { role: 'user', content: SUMMARIZE_NOW },
        ],
        ...(request.tools.length > 0 ? { tools: request.tools, tool_choice: 'none' as const } : {}),
        ...cacheHints(settings),
      });
    } catch (err) {
      const { status } = err as { status?: number };
      const refused = status === 400 || status === 422 || isContextOverflow(err);
      if (opts.signal?.aborted || !refused) throw err;
    }
  }
  // Otherwise as plain text, with long output shortened.
  summary ||= await ask({
    messages: [
      { role: 'system', content: SUMMARIZE_PROMPT },
      { role: 'user', content: `Summarize this conversation:\n\n${transcript(convo, cut)}` },
    ],
  });
  if (!summary) throw new Error('the model returned an empty summary');

  const file = await saveOutput(settings.cwd, transcript(convo, cut, (text) => text));
  if (file) {
    summary += `\n\n[The summarized messages are saved in full in ${file}. Grep or read that file if a detail is missing here.]`;
  }
  const recent = restoreRepeats(messages.slice(cut), messages);
  return midTurn
    ? { summary, messages: [messages[promptAt], ...recent], promptAt: 0 }
    : { summary, messages: recent, promptAt: promptAt - cut };
}
