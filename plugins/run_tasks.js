const MAX_TASKS = 20;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  if (!ctx.runTasks) return { content: 'error: a task cannot start more tasks; do the work here', isError: true };
  const list = Array.isArray(args.tasks) ? args.tasks : [];
  const tasks = list.map((t) => ({
    // shown in the terminal and on screen
    name: String(t?.name ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 24),
    prompt: String(t?.prompt ?? '').trim(),
  }));
  if (tasks.length < 2 || tasks.length > MAX_TASKS) {
    return { content: `error: run_tasks takes 2 to ${MAX_TASKS} tasks; do a single one yourself`, isError: true };
  }
  if (tasks.some((t) => !t.name || !t.prompt)) return { content: 'error: every task needs a name and a prompt', isError: true };
  if (new Set(tasks.map((t) => t.name.toLowerCase())).size < tasks.length) return { content: 'error: every task needs its own name', isError: true };
  const results = await ctx.runTasks(tasks, ctx);
  return {
    content: results.map((r) => `## ${r.name}\n${r.text}`).join('\n\n'),
    isError: results.every((r) => !r.ok),
  };
}

/** @type {ToolDef} */
export default {
  name: 'run_tasks',
  icon: '🧵',
  description: `Do 2 to ${MAX_TASKS} independent things at the same time, each by its own agent with all your tools. Use it whenever the work splits into parts that don't depend on each other: different things (play music while running the tests) or the same thing many times (compare prices on eight sites: eight tasks). In a browser, each task gets a window of its own. Give every one of them its own task, shell work included, instead of doing one first yourself. Not for steps that need each other's results, or that touch the same files or the same app. Returns when all are done, with a report from each.`,
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'One or two words the user sees next to its work, e.g. "music".' },
            prompt: { type: 'string', description: 'The whole task: the agent sees nothing of this conversation.' },
          },
          required: ['name', 'prompt'],
        },
      },
    },
    required: ['tasks'],
  },
  // starting is free: each task still asks before it acts
  autoApprove: true,
  execute,
};
