import { promises as fs } from 'node:fs';
import { resolvePath } from './lib/files.js';

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const p = resolvePath(ctx, args.path);
  const oldStr = String(args.old_string ?? '');
  const newStr = String(args.new_string ?? '');
  const replaceAll = args.replace_all === true;
  if (!oldStr) {
    return { content: 'old_string is empty; use write_file to create or replace a file', isError: true };
  }

  let bytes;
  try {
    bytes = await fs.readFile(p);
  } catch (err) {
    return { content: `error reading file: ${/** @type {Error} */ (err).message}`, isError: true };
  }

  let content;
  try {
    // ignoreBOM keeps a byte order mark in the text, so it is written back
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { content: `${String(args.path)} is not UTF-8 text, and editing it here would damage it. Change it with a command that keeps its bytes.`, isError: true };
  }

  if (!content.includes(oldStr)) {
    return { content: `old_string not found in ${String(args.path)}`, isError: true };
  }
  const count = content.split(oldStr).length - 1;
  if (count > 1 && !replaceAll) {
    return {
      content: `old_string appears ${count} times in ${String(args.path)}; pass replace_all or make it more specific`,
      isError: true,
    };
  }

  // split/join, not String.replace: that would expand $& and $1 in new_string.
  const updated = content.split(oldStr).join(newStr);
  try {
    await ctx.checkpoint?.(p);
    await fs.writeFile(p, updated, 'utf8');
  } catch (err) {
    return { content: `error writing file: ${/** @type {Error} */ (err).message}`, isError: true };
  }
  return { content: `replaced ${replaceAll ? count : 1} occurrence(s) in ${String(args.path)}` };
}

/** @type {ToolDef} */
export default {
  name: 'edit_file',
  icon: '✏️',
  description:
    'Replace an exact string in a file. old_string must match uniquely unless replace_all is true.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working directory.' },
      old_string: { type: 'string', description: 'Exact text to replace.' },
      new_string: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  execute,
};
