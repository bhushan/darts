import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolvePath, walkFiles } from './lib/files.js';

const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILE_BYTES = 2_000_000;
// Files read at once. Results still come out in file order.
const READ_AHEAD = 32;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

/** @param {string} s @param {number} max */
function clip(s, max) {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** @param {string} glob */
function globToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/**
 * A file's content, or null when it is too big or not a regular file.
 * @param {string} file
 */
async function readSmall(file) {
  const stat = await fs.lstat(file);
  return stat.isFile() && stat.size <= GREP_MAX_FILE_BYTES ? fs.readFile(file) : null;
}

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const pattern = String(args.pattern ?? '');
  if (!pattern) return { content: 'empty pattern', isError: true };

  /** @type {RegExp} */
  let re;
  try {
    re = new RegExp(pattern);
  } catch (err) {
    return { content: `invalid regex: ${/** @type {Error} */ (err).message}`, isError: true };
  }
  // A plain word needs no line-by-line look at files that don't hold it.
  const literal = /[\\^$.*+?()[\]{}|]/.test(pattern) ? null : Buffer.from(pattern);

  const includeRe = typeof args.include === 'string' && args.include ? globToRegex(args.include) : null;
  const root = resolvePath(ctx, args.path);

  /** @type {string[]} */
  const matches = [];
  /** @param {string} full @param {Buffer} content @returns {boolean} true at the match cap */
  const search = (full, content) => {
    if (content.includes(0)) return false; // binary
    if (literal && !content.includes(literal)) return false;
    const lines = content.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      matches.push(`${path.relative(ctx.settings.cwd, full)}:${i + 1}:${clip(lines[i].trim(), 300)}`);
      if (matches.length >= GREP_MAX_MATCHES) return true;
    }
    return false;
  };

  let truncated = false;
  let unreadable = 0;
  try {
    const stat = await fs.stat(root);
    if (stat.isFile()) {
      truncated = search(root, await fs.readFile(root));
    } else if (stat.isDirectory()) {
      await fs.access(root, fs.constants.R_OK);
      /** @type {{ full: string, content: Promise<Buffer | null | undefined> }[]} */
      const ahead = [];
      const next = async () => {
        const file = ahead.shift();
        if (!file) return false;
        const content = await file.content;
        if (content === undefined) unreadable++;
        return content ? search(file.full, content) : false;
      };
      for await (const full of walkFiles(root, { signal: ctx.signal, onSkip: () => unreadable++ })) {
        if (includeRe && !includeRe.test(path.basename(full))) continue;
        ahead.push({ full, content: readSmall(full).catch(() => undefined) });
        if (ahead.length >= READ_AHEAD && (truncated = await next())) break;
      }
      while (!truncated && ahead.length > 0) truncated = await next();
    } else {
      return { content: `not a file or directory: ${String(args.path)}`, isError: true };
    }
  } catch (err) {
    return { content: `error searching: ${/** @type {Error} */ (err).message}`, isError: true };
  }

  let out = matches.length > 0 ? matches.join('\n') : `no matches for /${pattern}/`;
  if (truncated) out += `\n... [truncated at ${GREP_MAX_MATCHES} matches]`;
  if (unreadable > 0) out += `\n[${unreadable} file(s) or folder(s) could not be read]`;
  return { content: out };
}

/** @type {ToolDef} */
export default {
  name: 'grep',
  icon: '🔍',
  description: 'Search file contents with a regex. Skips node_modules, .git, dist and .darts.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Directory or file to search (default: cwd).' },
      include: { type: 'string', description: 'Glob filter for filenames, e.g. "*.ts".' },
    },
    required: ['pattern'],
  },
  autoApprove: true,
  concurrent: true,
  execute,
};
