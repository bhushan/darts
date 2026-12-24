import path from 'node:path';
import { resolvePath, walkFiles } from './lib/files.js';

const GLOB_MAX_RESULTS = 500;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

// A glob over paths: ** spans folders, * and ? stay inside one.
/** @param {string} glob */
function pathGlobToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Pattern without a slash: matched against file names at any depth.
/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const pattern = String(args.pattern ?? '').replace(/^\.\//, '');
  if (!pattern) return { content: 'error: empty pattern', isError: true };
  const root = resolvePath(ctx, args.path);
  const byName = !pattern.includes('/');
  const re = pathGlobToRegex(pattern);
  const found = [];
  let more = false;
  for await (const full of walkFiles(root, { signal: ctx.signal })) {
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (!re.test(byName ? path.basename(full) : rel)) continue;
    if (found.length >= GLOB_MAX_RESULTS) {
      more = true;
      break;
    }
    found.push(path.relative(ctx.settings.cwd, full).split(path.sep).join('/'));
  }
  if (found.length === 0) return { content: `no files match ${pattern}` };
  found.sort();
  return { content: found.join('\n') + (more ? `\n... [more than ${GLOB_MAX_RESULTS} matches; narrow the pattern]` : '') };
}

/** @type {ToolDef} */
export default {
  name: 'glob',
  icon: '📂',
  description:
    'Find files by name. "*.ts" matches names at any depth; patterns with a slash match paths, e.g. "src/**/*.test.ts". Skips node_modules, .git, dist and .darts.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern.' },
      path: { type: 'string', description: 'Directory to search (default: cwd).' },
    },
    required: ['pattern'],
  },
  autoApprove: true,
  concurrent: true,
  execute,
};
