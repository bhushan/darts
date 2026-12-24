import { UNTRUSTED, failure, rememberUrls, timeoutSignal } from './lib/web.js';

// Asks Exa's hosted search (the MCP endpoint OpenCode uses): free without a
// key, with higher limits when EXA_API_KEY is set. Only the query leaves the
// machine.
const SEARCH_URL = 'https://mcp.exa.ai/mcp';

/** @typedef {import('../src/types.js').ToolDef} ToolDef */

// The endpoint answers as server-sent events or as plain JSON.
/**
 * @param {string} body
 * @returns {{ result?: { content?: { text?: string }[], isError?: boolean }, error?: { message?: string } }}
 */
function parseRpc(body) {
  const data = body
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  return JSON.parse(data.length > 0 ? data[data.length - 1] : body);
}

/** @type {ToolDef['execute']} */
async function execute(args, ctx) {
  const query = String(args.query ?? '').trim();
  if (!query) return { content: 'error: empty query', isError: true };
  const count = typeof args.count === 'number' ? Math.min(10, Math.max(1, Math.round(args.count))) : 5;
  const url = new URL(process.env.ABL_SEARCH_URL || SEARCH_URL);
  if (process.env.EXA_API_KEY) url.searchParams.set('exaApiKey', process.env.EXA_API_KEY);
  let body;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'web_search_exa', arguments: { query, numResults: count } },
      }),
      signal: timeoutSignal(ctx),
    });
    body = await res.text();
    if (!res.ok) return { content: `error: search failed: HTTP ${res.status} ${body.slice(0, 300)}`, isError: true };
  } catch (err) {
    return failure(err, 'search');
  }
  let reply;
  try {
    reply = parseRpc(body);
  } catch {
    return { content: `error: search failed: unreadable reply: ${body.slice(0, 300)}`, isError: true };
  }
  if (reply.error) return { content: `error: search failed: ${reply.error.message ?? 'unknown error'}`, isError: true };
  const text = (reply.result?.content ?? []).map((c) => c.text ?? '').join('\n').trim();
  if (reply.result?.isError) return { content: `error: search failed: ${text}`, isError: true };
  if (!text) return { content: 'no results' };
  rememberUrls(text);
  return { content: `[search results, ${UNTRUSTED}]\n\n${text}` };
}

/** @type {ToolDef} */
export default {
  name: 'web_search',
  icon: '🌐',
  description:
    'Search the web. Returns the top results with titles, URLs and key passages. Describe the page you want in natural language rather than bare keywords.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for.' },
      count: { type: 'number', description: 'Number of results, 1 to 10 (default 5).' },
    },
    required: ['query'],
  },
  autoApprove: true,
  concurrent: true,
  execute,
};
