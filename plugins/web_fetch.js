import { UNTRUSTED, failure, htmlToText, knownUrls, normalize, timeoutSignal } from './lib/web.js';

const FETCH_MAX_BYTES = 5_000_000;
const FETCH_MAX_CHARS = 40_000;

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-javascript|ld\+json|xhtml\+xml|rss\+xml|atom\+xml)|[^;]*\+(xml|json))/i;

/** @param {Response} res */
async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), clipped: false };
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  let clipped = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= FETCH_MAX_BYTES) {
      clipped = true;
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c.subarray(0, Math.min(c.length, size - at)), at);
    at += c.length;
  }
  return { bytes, clipped };
}

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const raw = String(args.url ?? '').trim();
  const url = normalize(raw);
  if (!url || !/^https?:$/.test(new URL(url).protocol)) {
    return { content: `error: web_fetch takes an http or https URL, got "${raw}"`, isError: true };
  }
  if (!knownUrls.has(url) && !ctx.settings.yolo) {
    const ok = await ctx.confirm('web_fetch', `${url} (not from a search result)`);
    if (!ok) return { content: 'user declined this tool call', declined: true };
    knownUrls.add(url);
  }
  let res;
  try {
    res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; darts coding agent)',
        accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
      redirect: 'follow',
      signal: timeoutSignal(ctx),
    });
  } catch (err) {
    return failure(err, 'fetch');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { content: `error: HTTP ${res.status} ${res.statusText} for ${url}`, isError: true };
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type && !TEXTUAL.test(type)) {
    await res.body?.cancel().catch(() => {});
    return { content: `error: cannot read ${type} content from ${url}`, isError: true };
  }
  let text;
  let clipped;
  try {
    const got = await readCapped(res);
    clipped = got.clipped;
    text = new TextDecoder().decode(got.bytes);
  } catch (err) {
    return failure(err, 'fetch');
  }
  if (type === 'text/html' || type === 'application/xhtml+xml' || (!type && /<html|<body/i.test(text))) {
    text = htmlToText(text);
  }
  const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
  const total = text.length;
  if (offset > 0 && offset >= total) {
    return { content: `offset ${offset} is past the end of the page (${total} characters)`, isError: true };
  }
  text = text.slice(offset);
  if (text.length > FETCH_MAX_CHARS) {
    const next = offset + FETCH_MAX_CHARS;
    text = `${text.slice(0, FETCH_MAX_CHARS)}\n... [truncated: ${total - next} more characters; call again with offset ${next}]`;
  } else if (clipped) {
    text += '\n... [truncated: page larger than 5 MB]';
  }
  const final = res.url && res.url !== url ? ` (redirected to ${res.url})` : '';
  return { content: `[${url}${final}, ${UNTRUSTED}]\n\n${text}` };
}

/** @type {ToolDef} */
export default {
  name: 'web_fetch',
  icon: '🔗',
  description:
    'Fetch a web page (http or https) and return its text; HTML is converted to readable text. URLs from web_search open without asking; others need the user to approve.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The URL to fetch.' },
      offset: { type: 'number', description: 'Character offset to start from, to read past a truncated part.' },
    },
    required: ['url'],
  },
  // asks for itself, only for URLs no search returned
  autoApprove: true,
  execute,
};
