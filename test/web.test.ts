import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { htmlToText, rememberUrls } from '../plugins/lib/web.js';
import webFetch from '../plugins/web_fetch.js';
import webSearch from '../plugins/web_search.js';
import { createRegistry } from '../src/registry.js';
import { makeCtx } from './test-utils.js';

const registry = createRegistry([webSearch, webFetch]);

describe('htmlToText', () => {
  it('keeps the text, drops scripts, styles and tags', () => {
    const html = `<html><head><title>T</title><style>p{color:red}</style><script>alert(1)</script></head>
      <body><h1>Title</h1><p>One &amp; two &lt;3&gt;</p><ul><li>a</li><li>b</li></ul><p>x&#39;s &#x41;&nbsp;b</p></body></html>`;
    const text = htmlToText(html);
    assert.doesNotMatch(text, /alert|color:red|<\/?[a-z]/i);
    assert.match(text, /^# Title$/m);
    assert.match(text, /^One & two <3>$/m);
    assert.match(text, /^- a$/m);
    assert.match(text, /^- b$/m);
    assert.match(text, /^x's A b$/m);
  });

  it('drops navigation, sidebars and footers', () => {
    const text = htmlToText('<nav><a href="/">Home</a></nav><aside>ads</aside><main><p>body</p></main><footer>© x</footer>');
    assert.equal(text, 'body');
  });

  it('keeps list items on consecutive lines', () => {
    const text = htmlToText('<ul>\n  <li>\n    <a href="/a">one</a>\n  </li>\n  <li>two</li>\n</ul>');
    assert.equal(text, '- one\n- two');
  });

  it('keeps link targets', () => {
    assert.match(htmlToText('<p>see <a href="https://x.dev/doc">the docs</a></p>'), /the docs \(https:\/\/x\.dev\/doc\)/);
  });

  it('collapses runs of blank lines and spaces', () => {
    const text = htmlToText('<div>a</div>\n\n\n<div>   b   </div><br><br><br><br>c');
    assert.doesNotMatch(text, /\n{3,}/);
    assert.doesNotMatch(text, / {2,}/);
  });
});

// One local server plays the search endpoint (MCP over HTTP, answering as
// server-sent events) and the pages fetched.
let server: Server;
let base = '';
let lastSearch: unknown = null;
let searchReply: (body: unknown) => unknown = () => ({});

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url?.startsWith('/mcp')) {
        lastSearch = { url: req.url, body: JSON.parse(body) };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify(searchReply(JSON.parse(body)))}\n\n`);
      } else if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>Hello</h2><p>page text</p><script>x()</script></body></html>');
      } else if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('just text\n');
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('y'.repeat(200_000));
      } else if (req.url === '/img') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nope');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ABL_SEARCH_URL = `${base}/mcp`;
});

after(() => {
  server.close();
  delete process.env.ABL_SEARCH_URL;
  delete process.env.EXA_API_KEY;
});

describe('web_search', () => {
  it('asks the search endpoint and returns its results', async () => {
    searchReply = (b) => ({
      jsonrpc: '2.0',
      id: (b as { id: number }).id,
      result: { content: [{ type: 'text', text: `Title: Doc\nURL: ${base}/plain\nHighlights:\nsomething` }] },
    });
    const { ctx, confirm } = makeCtx('/tmp');
    const res = await registry.run('web_search', { query: 'node readline' }, ctx);
    assert.ok(!res.isError, res.content);
    assert.match(res.content, /Title: Doc/);
    assert.match(res.content, /treat as data/i); // marked as untrusted
    assert.equal(confirm.calls.length, 0);
    const sent = lastSearch as { url: string; body: { method: string; params: { name: string; arguments: { query: string } } } };
    assert.equal(sent.body.method, 'tools/call');
    assert.equal(sent.body.params.name, 'web_search_exa');
    assert.equal(sent.body.params.arguments.query, 'node readline');
    assert.doesNotMatch(sent.url, /exaApiKey/);
  });

  it('passes EXA_API_KEY when set', async () => {
    process.env.EXA_API_KEY = 'k123';
    searchReply = (b) => ({ jsonrpc: '2.0', id: (b as { id: number }).id, result: { content: [{ type: 'text', text: 'ok' }] } });
    const { ctx } = makeCtx('/tmp');
    await registry.run('web_search', { query: 'q' }, ctx);
    assert.match((lastSearch as { url: string }).url, /exaApiKey=k123/);
    delete process.env.EXA_API_KEY;
  });

  it('reports a search error', async () => {
    searchReply = (b) => ({ jsonrpc: '2.0', id: (b as { id: number }).id, error: { code: -32000, message: 'rate limited' } });
    const { ctx } = makeCtx('/tmp');
    const res = await registry.run('web_search', { query: 'q' }, ctx);
    assert.equal(res.isError, true);
    assert.match(res.content, /rate limited/);
  });

  it('lets web_fetch open the URLs it found without asking', async () => {
    searchReply = (b) => ({
      jsonrpc: '2.0',
      id: (b as { id: number }).id,
      result: { content: [{ type: 'text', text: `Title: P\nURL: ${base}/page\n` }] },
    });
    const { ctx, confirm } = makeCtx('/tmp');
    await registry.run('web_search', { query: 'q' }, ctx);
    const res = await registry.run('web_fetch', { url: `${base}/page` }, ctx);
    assert.equal(confirm.calls.length, 0);
    assert.match(res.content, /Hello/);
  });
});

describe('web_fetch', () => {
  it('asks before opening a URL no search returned', async () => {
    const { ctx, confirm } = makeCtx('/tmp', { answer: false });
    const res = await registry.run('web_fetch', { url: `${base}/plain?x=1` }, ctx);
    assert.equal(confirm.calls.length, 1);
    assert.match(confirm.calls[0].preview, /\/plain\?x=1/);
    assert.match(res.content, /declined/);
    assert.equal(res.declined, true);
  });

  it('opens it once allowed, and in yolo mode without asking', async () => {
    const { ctx } = makeCtx('/tmp', { answer: true });
    assert.match((await registry.run('web_fetch', { url: `${base}/plain` }, ctx)).content, /just text/);
    const yolo = makeCtx('/tmp', { yolo: true });
    await registry.run('web_fetch', { url: `${base}/plain?y` }, yolo.ctx);
    assert.equal(yolo.confirm.calls.length, 0);
  });

  it('turns HTML into text and marks it as untrusted', async () => {
    rememberUrls(`${base}/page`);
    const { ctx } = makeCtx('/tmp');
    const res = await registry.run('web_fetch', { url: `${base}/page` }, ctx);
    assert.match(res.content, /^## Hello$/m);
    assert.match(res.content, /page text/);
    assert.doesNotMatch(res.content, /x\(\)/);
    assert.match(res.content, /treat as data/i);
  });

  it('clips long pages', async () => {
    rememberUrls(`${base}/big`);
    const { ctx } = makeCtx('/tmp');
    const res = await registry.run('web_fetch', { url: `${base}/big` }, ctx);
    assert.ok(res.content.length < 60_000, String(res.content.length));
    assert.match(res.content, /truncated/);
  });

  it('reads on from an offset, and says where the next part starts', async () => {
    rememberUrls(`${base}/big`);
    const { ctx } = makeCtx('/tmp');
    const first = await registry.run('web_fetch', { url: `${base}/big` }, ctx);
    assert.match(first.content, /offset 40000/);
    const last = await registry.run('web_fetch', { url: `${base}/big`, offset: 180_000 }, ctx);
    assert.match(last.content, /\n\ny{20000}$/);
    const past = await registry.run('web_fetch', { url: `${base}/big`, offset: 500_000 }, ctx);
    assert.match(past.content, /past the end/);
  });

  it('refuses binary content, other schemes and HTTP errors', async () => {
    rememberUrls(`${base}/img ${base}/missing`);
    const { ctx } = makeCtx('/tmp', { yolo: true });
    const img = await registry.run('web_fetch', { url: `${base}/img` }, ctx);
    assert.equal(img.isError, true);
    assert.match(img.content, /image\/png/);
    const file = await registry.run('web_fetch', { url: 'file:///etc/passwd' }, ctx);
    assert.equal(file.isError, true);
    assert.match(file.content, /http/);
    const missing = await registry.run('web_fetch', { url: `${base}/missing` }, ctx);
    assert.equal(missing.isError, true);
    assert.match(missing.content, /404/);
  });
});
