import { promises as fs } from 'node:fs';
import { resolvePath, truncateOutput } from './lib/files.js';

// One read stays well inside the default compaction budget: about 12k tokens.
const READ_MAX_LINES = 2_000;
const READ_MAX_CHARS = 50_000;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const p = resolvePath(ctx, args.path);
  let content;
  try {
    content = await fs.readFile(p, 'utf8');
  } catch (err) {
    return { content: `error reading file: ${/** @type {Error} */ (err).message}`, isError: true };
  }
  const lines = content.split('\n');
  const offset = typeof args.offset === 'number' ? Math.max(1, Math.floor(args.offset)) : 1;
  const asked = typeof args.limit === 'number' ? Math.max(0, Math.floor(args.limit)) : READ_MAX_LINES;
  const limit = Math.min(asked, READ_MAX_LINES);
  const slice = lines.slice(offset - 1, offset - 1 + limit);

  // Cut at a line boundary near the cap, so the next read starts on a whole line.
  let chars = 0;
  let kept = 0;
  while (kept < slice.length && chars + slice[kept].length + 1 <= READ_MAX_CHARS) {
    chars += slice[kept].length + 1;
    kept++;
  }
  if (kept === 0 && slice.length > 0) {
    // a single line over the cap: show its start
    return { content: truncateOutput(slice[0], READ_MAX_CHARS) + `\n[line ${offset} is too long to show whole]` };
  }
  const shown = slice.slice(0, kept);
  const last = offset + kept - 1;
  // a trailing newline ends the last line; it doesn't start another
  const total = content.endsWith('\n') ? lines.length - 1 : lines.length;
  // The note appears only when our caps, not the model's own limit, stopped
  // the read before the end; a whole file comes back exactly as on disk.
  const capped = kept < slice.length || typeof args.limit !== 'number' || asked > READ_MAX_LINES;
  if (!capped || last >= total) return { content: shown.join('\n') };
  return {
    content: `${shown.join('\n')}\n[lines ${offset}-${last} of ${total}; read on with offset=${last + 1}]`,
  };
}

/** @type {ToolDef} */
export default {
  name: 'read_file',
  icon: '📄',
  description: `Read a file. Returns at most ${READ_MAX_LINES} lines (about ${READ_MAX_CHARS / 1000} KB) per call; a note at the end gives the offset to read on from.`,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working directory.' },
      offset: { type: 'number', description: '1-indexed first line to return.' },
      limit: { type: 'number', description: 'Maximum number of lines to return.' },
    },
    required: ['path'],
  },
  autoApprove: true,
  concurrent: true,
  execute,
};
