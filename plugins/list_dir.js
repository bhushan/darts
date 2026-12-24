import { promises as fs } from 'node:fs';
import { resolvePath } from './lib/files.js';

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const p = resolvePath(ctx, args.path);
  try {
    const entries = await fs.readdir(p, { withFileTypes: true });
    const names = entries
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => a.localeCompare(b));
    return { content: names.length ? names.join('\n') : '(empty directory)' };
  } catch (err) {
    return { content: `error listing directory: ${/** @type {Error} */ (err).message}`, isError: true };
  }
}

/** @type {ToolDef} */
export default {
  name: 'list_dir',
  icon: '📁',
  description: 'List entries of a directory, sorted.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory path, relative to the working directory.' },
    },
    required: ['path'],
  },
  autoApprove: true,
  concurrent: true,
  execute,
};
