import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolvePath } from './lib/files.js';

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const p = resolvePath(ctx, args.path);
  const content = String(args.content ?? '');
  try {
    await ctx.checkpoint?.(p);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, 'utf8');
  } catch (err) {
    return { content: `error writing file: ${/** @type {Error} */ (err).message}`, isError: true };
  }
  return { content: `wrote ${content.length} bytes to ${String(args.path)}` };
}

/** @type {ToolDef} */
export default {
  name: 'write_file',
  icon: '📝',
  description: 'Write content to a file, creating it if it does not exist or overwriting it.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working directory.' },
      content: { type: 'string', description: 'Full file content.' },
    },
    required: ['path', 'content'],
  },
  execute,
};
