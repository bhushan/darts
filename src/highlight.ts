import type { Palette } from './ui.js';

// Terminal syntax highlighting for fenced code blocks, with no dependencies.
// A small stateful scanner colors keywords, strings, numbers and comments;
// multi-line constructs (block comments, template literals, docstrings)
// carry state across lines. A diff renderer colors git-diff conventions.

export type CodeRenderer = (line: string) => string;

const JS_KEYWORDS = new Set(
  ('const let var function return if else for while do class import export from new this extends ' +
    'interface type enum implements async await try catch finally throw typeof instanceof in of ' +
    'switch case break continue default null undefined true false void delete super static get ' +
    'set readonly as').split(' '),
);

const KEYWORDS: Record<string, Set<string>> = {
  js: JS_KEYWORDS,
  ts: JS_KEYWORDS,
  python: new Set(
    ('def return if elif else for while class import from as with try except finally raise lambda ' +
      'pass break continue global nonlocal yield async await None True False and or not in is del ' +
      'assert match case').split(' '),
  ),
  bash: new Set(
    ('if then else elif fi for while until do done case esac function return in select time coproc ' +
      'break continue local export readonly set shift trap').split(' '),
  ),
  go: new Set(
    ('func return if else for range switch case default break continue go defer chan select map ' +
      'struct interface package import type var const nil true false fallthrough goto string int ' +
      'int64 float64 bool byte rune error').split(' '),
  ),
  rust: new Set(
    ('fn let mut const static enum struct impl trait pub use mod match if else for while loop ' +
      'return break continue self Self super crate where as dyn ref move unsafe async await Some ' +
      'None Ok Err true false').split(' '),
  ),
  java: new Set(
    ('public private protected class interface enum extends implements import package static final ' +
      'void int long double float boolean char String if else for while do switch case break ' +
      'continue return new this super throw throws try catch finally abstract synchronized').split(' '),
  ),
  c: new Set(
    ('int char float double void struct union enum typedef static const unsigned signed long short ' +
      'if else for while do switch case break continue return sizeof goto').split(' '),
  ),
  cpp: new Set(
    ('int char float double void struct union enum typedef static const unsigned signed long short ' +
      'if else for while do switch case break continue return sizeof goto class template namespace ' +
      'using auto new delete public private protected virtual override friend inline').split(' '),
  ),
  ruby: new Set(
    ('def end class module if elsif else unless while until for in do return yield begin rescue ' +
      'ensure raise require attr_accessor puts nil true false self and or not').split(' '),
  ),
  json: new Set('true false null'.split(' ')),
  yaml: new Set('true false null yes no on off'.split(' ')),
};

const ALIASES: Record<string, string> = {
  javascript: 'js',
  typescript: 'ts',
  tsx: 'ts',
  jsx: 'js',
  py: 'python',
  python3: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  ksh: 'bash',
  console: 'bash',
  golang: 'go',
  rs: 'rust',
  'c++': 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  yml: 'yaml',
};

// Languages whose line comments start with //; everything else with #.
const SLASH_COMMENTS = new Set(['js', 'ts', 'go', 'rust', 'java', 'c', 'cpp']);
const BLOCK_COMMENTS = new Set(['js', 'ts', 'go', 'rust', 'java', 'c', 'cpp']);

const DIFF_LANGS = new Set(['diff', 'git', 'patch']);

// Does this first line mark the block as a git diff? Used for untagged
// fences: a `diff --git`/`index`/`---`/`+++`/`@@` header or a bare +/- line.
export function looksLikeDiff(line: string): boolean {
  return /^(diff --git\b|index\s+[0-9a-f]|---\s|\+\+\+\s|@@|[-+])/.test(line);
}

// Git-diff coloring: additions green, removals red, hunk headers cyan, the
// file headers and index line dim, the `diff --git` line bold.
function diffRenderer(p: Palette): CodeRenderer {
  return (line: string): string => {
    if (/^diff --git\b/.test(line)) return p.bold(line);
    if (/^(index\s+[0-9a-f]|---\s|\+\+\+\s)/.test(line)) return p.dim(line);
    if (/^@@/.test(line)) return p.cyan(line);
    if (line.startsWith('+')) return p.green(line);
    if (line.startsWith('-')) return p.red(line);
    return line;
  };
}

// The keyword/string/number/comment scanner. State (block comments, template
// literals, triple-quoted strings) lives in the closure and carries across
// lines, so one renderer is bound to one code block.
function makeScanner(lang: string, p: Palette): CodeRenderer {
  const keywords = KEYWORDS[lang] ?? new Set<string>();
  const lineComment = SLASH_COMMENTS.has(lang) ? '//' : lang === 'json' ? null : '#';
  const hasBlockComments = BLOCK_COMMENTS.has(lang);
  const isPython = lang === 'python';

  let inBlockComment = false;
  let inTriple: string | null = null;
  let inTemplate = false;

  return (line: string): string => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      // --- states carried from previous lines ---
      if (inBlockComment) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          out += p.italic(p.dim(line.slice(i)));
          i = line.length;
          break;
        }
        out += p.italic(p.dim(line.slice(i, end + 2)));
        inBlockComment = false;
        i = end + 2;
        continue;
      }
      if (inTriple) {
        const end = line.indexOf(inTriple, i);
        if (end === -1) {
          out += p.green(line.slice(i));
          i = line.length;
          break;
        }
        out += p.green(line.slice(i, end + inTriple.length));
        i = end + inTriple.length;
        inTriple = null;
        continue;
      }
      if (inTemplate) {
        const end = line.indexOf('`', i);
        if (end === -1) {
          out += p.green(line.slice(i));
          i = line.length;
          break;
        }
        out += p.green(line.slice(i, end + 1));
        inTemplate = false;
        i = end + 1;
        continue;
      }

      const ch = line[i];

      // --- line comment ---
      if (lineComment && line.startsWith(lineComment, i)) {
        out += p.italic(p.dim(line.slice(i)));
        i = line.length;
        break;
      }

      // --- block comment (C-like) ---
      if (hasBlockComments && line.startsWith('/*', i)) {
        const end = line.indexOf('*/', i + 2);
        if (end === -1) {
          out += p.italic(p.dim(line.slice(i)));
          inBlockComment = true;
          i = line.length;
          break;
        }
        out += p.italic(p.dim(line.slice(i, end + 2)));
        i = end + 2;
        continue;
      }

      // --- triple-quoted string (python docstrings) ---
      if (isPython && (ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), i)) {
        const q = ch.repeat(3);
        const end = line.indexOf(q, i + 3);
        if (end === -1) {
          out += p.green(line.slice(i));
          inTriple = q;
          i = line.length;
          break;
        }
        out += p.green(line.slice(i, end + 3));
        i = end + 3;
        continue;
      }

      // --- single-line string ---
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < line.length) {
          if (line[j] === '\\') j += 2;
          else if (line[j] === ch) {
            j++;
            break;
          } else j++;
        }
        out += p.green(line.slice(i, j));
        i = j;
        continue;
      }

      // --- template literal (js), may span lines ---
      if (ch === '`') {
        const end = line.indexOf('`', i + 1);
        if (end === -1) {
          out += p.green(line.slice(i));
          inTemplate = true;
          i = line.length;
          break;
        }
        out += p.green(line.slice(i, end + 1));
        i = end + 1;
        continue;
      }

      // --- number ---
      if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(line[i - 1]))) {
        const m = /^(0x[0-9a-fA-F]+|\d+(\.\d+)?)/.exec(line.slice(i));
        if (m) {
          out += p.yellow(m[0]);
          i += m[0].length;
          continue;
        }
      }

      // --- identifier / keyword ---
      if (/[A-Za-z_$]/.test(ch)) {
        const m = /^[A-Za-z_$][\w$]*/.exec(line.slice(i))!;
        out += keywords.has(m[0]) ? p.magenta(m[0]) : m[0];
        i += m[0].length;
        continue;
      }

      out += ch;
      i++;
    }
    return out;
  };
}

// Build the renderer for a fenced block. The language is the fence's info
// string (lowercased); '' (untagged) decides on the first line: diff output
// goes to the diff renderer, anything else gets structural highlighting.
export function makeHighlighter(lang: string, p: Palette): CodeRenderer {
  if (DIFF_LANGS.has(lang)) return diffRenderer(p);
  if (lang === '') {
    let inner: CodeRenderer | null = null;
    return (line: string): string => {
      if (!inner) inner = looksLikeDiff(line) ? diffRenderer(p) : makeScanner('', p);
      return inner(line);
    };
  }
  return makeScanner(ALIASES[lang] ?? lang, p);
}