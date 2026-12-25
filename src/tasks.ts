// Several tasks at once: each is an agent of its own, with its own
// conversation, name and colour. The colour marks its lines in the terminal
// and its pointer on the screen, so the user can tell who is doing what.

import type OpenAI from 'openai';
import { runAgent } from './loop.js';
import type { AgentResult } from './loop.js';
import { NO_ANSWERS } from './prompt.js';
import type { ToolRegistry } from './registry.js';
import type { RunContext, Settings, TaskInfo, TaskRunner } from './types.js';

/** royal blue: the main agent's own */
export const MAIN_COLOR = '#4169E1';
/** The first ones are the easiest to tell apart; most runs need only those. */
export const TASK_COLORS = [
  '#10B981', '#F97316', '#EC4899', '#9B5DE5', '#06B6D4', '#EAB308', // green, orange, pink, violet, cyan, gold
  '#EF4444', '#84CC16', '#D946EF', '#14B8A6', '#B45309', '#FB7185', // red, lime, magenta, teal, brown, salmon
  '#38BDF8', '#A3A3A3', '#C084FC', '#4D7C0F', '#BE123C', '#FDBA74', // sky, grey, lilac, olive, crimson, peach
  '#0F766E', '#86EFAC', // pine, mint
];

export type TaskEvent =
  | { kind: 'tool'; task: TaskInfo; name: string; args: Record<string, unknown> }
  | { kind: 'end'; task: TaskInfo; ok: boolean; text: string };

/** A name keeps its colour for the whole session where it can. */
export class TaskColors {
  private known = new Map<string, string>();

  /** A colour per name, all different (up to as many as there are colours). */
  of(names: string[]): string[] {
    const taken = new Set<string>();
    const picked = names.map((name) => {
      const color = this.known.get(name);
      if (!color || taken.has(color)) return undefined;
      taken.add(color);
      return color;
    });
    const used = new Set(this.known.values());
    return picked.map((color, i) => {
      if (color) return color;
      const free = TASK_COLORS.filter((c) => !taken.has(c));
      const next = free.find((c) => !used.has(c)) ?? free[0] ?? TASK_COLORS[i % TASK_COLORS.length];
      taken.add(next);
      this.known.set(names[i], next);
      return next;
    });
  }
}

export function paint(hex: string, text: string, on: boolean): string {
  if (!on) return text;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

export interface TaskRunnerDeps {
  client: OpenAI;
  settings: Settings;
  registry: ToolRegistry;
  /** the main agent's, so the provider's cache covers the tasks too */
  systemPrompt: string;
  colors: TaskColors;
  onEvent: (event: TaskEvent) => void;
  onUsage: (usage: NonNullable<AgentResult['usage']>) => void;
}

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const { settings, registry, systemPrompt, colors, onUsage } = deps;
  // twenty agents calling at once can hit a provider's rate limit: wait and
  // retry for longer than a single one would
  const client = deps.client.withOptions?.({ maxRetries: 6 }) ?? deps.client;

  return async (tasks, ctx) => {
    const { signal } = ctx;
    const onEvent = (event: TaskEvent): void => {
      if (!signal?.aborted) deps.onEvent(event);
    };
    const palette = colors.of(tasks.map((t) => t.name));

    return Promise.all(
      tasks.map(async ({ name, prompt }, i) => {
        const task: TaskInfo = { name, color: palette[i] };
        const others = tasks.filter((t) => t.name !== name).map((t) => `- ${t.name}: ${t.prompt}`);
        const taskCtx: RunContext = {
          ...ctx,
          task,
          runTasks: undefined, // one level is enough
          confirm: (action, preview) => ctx.confirm(`${name} · ${action}`, preview),
        };
        let ok = false;
        let text: string;
        try {
          const result = await runAgent({
            client,
            settings,
            ctx: taskCtx,
            registry,
            systemPrompt,
            signal,
            prompt: `${prompt}\n\n[You are the task "${name}", running at the same time as the tasks below. Do only your own, and stay out of the files and windows they use. Close a browser window you opened with press cmd+w, unless the user needs to see it. ${NO_ANSWERS} End with a short report; its first line is one plain sentence with the result.]\n${others.join('\n')}`,
            onTool: (tool, args) => onEvent({ kind: 'tool', task, name: tool, args }),
          });
          if (result.usage) onUsage(result.usage);
          ok = !result.error && !result.stopped && !result.cancelled && !result.cutOff;
          if (result.error) text = `failed: ${result.error}`;
          else text = result.cancelled ? 'cancelled' : result.answer;
          if (result.cutOff) text += '\n[cut off: the model reached its output limit]';
        } catch (err) {
          text = `failed: ${(err as Error).message}`;
        }
        onEvent({ kind: 'end', task, ok, text });
        return { name, ok, text };
      }),
    );
  };
}
