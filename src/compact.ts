// Context compaction: summarize the older part of a conversation so the rest
// fits the model. Works between turns and in the middle of one.

import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

const SUMMARIZE_PROMPT = `You summarize a coding agent's conversation so it can continue from your summary alone. Preserve: the user's goals and constraints, decisions made, files read and changed, command results that matter, what is finished, what remains, and open questions. Be terse.`;
const SUMMARY_HEAD = 'Summary of earlier conversation:\n';
const TOOL_TEXT_MAX = 4_000;

export interface Conversation {
  summary: string;
  messages: ChatCompletionMessageParam[];
  /** index of the current request, which is always kept word for word */
  promptAt: number;
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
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
function transcript(convo: Conversation, end: number): string {
  const parts = convo.summary ? [`[earlier summary]\n${convo.summary}`] : [];
  for (const m of convo.messages.slice(0, end)) {
    const text = typeof m.content === 'string' ? m.content : m.content ? JSON.stringify(m.content) : '';
    if (text) parts.push(`[${m.role}]\n${m.role === 'tool' ? shorten(text) : text}`);
    if (m.role === 'assistant') {
      for (const call of m.tool_calls ?? []) {
        if (call.type !== 'function') continue;
        parts.push(`[tool call] ${call.function.name} ${shorten(call.function.arguments)}`);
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
    used += estimateTokens(messages[i]);
    if (cut < messages.length && used > budget) break;
    if (messages[i].role !== 'tool') cut = i;
  }
  // Before the current request, start on a user message.
  while (cut < promptAt && messages[cut].role !== 'user') cut++;
  return cut;
}

/** Null when there is nothing older to summarize. Throws if the model fails. */
export async function compact(
  client: OpenAI,
  model: string,
  convo: Conversation,
  budget: number,
  opts: { signal?: AbortSignal; onStart?: () => void } = {},
): Promise<Conversation | null> {
  const { messages, promptAt } = convo;
  const cut = findCut(convo, budget);
  const midTurn = cut > promptAt;
  // Mid-turn, the request itself is kept, so it doesn't count as older.
  if ((midTurn ? cut - 1 : cut) <= 0) return null;

  opts.onStart?.();
  const response = await client.chat.completions.create(
    {
      model,
      messages: [
        { role: 'system', content: SUMMARIZE_PROMPT },
        { role: 'user', content: `Summarize this conversation:\n\n${transcript(convo, cut)}` },
      ],
    },
    opts.signal ? { signal: opts.signal } : undefined,
  );
  const summary = response.choices[0]?.message?.content?.trim();
  if (!summary) throw new Error('the model returned an empty summary');
  return midTurn
    ? { summary, messages: [messages[promptAt], ...messages.slice(cut)], promptAt: 0 }
    : { summary, messages: messages.slice(cut), promptAt: promptAt - cut };
}
