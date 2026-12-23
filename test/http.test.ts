import { describe, expect, it } from 'vitest';

import { MAX_BATCH_MESSAGES, MAX_BODY_BYTES } from '../src/identity.js';
import { app, BASE, initialize, model, REFRESH, rpc } from './helpers.js';

const post = (headers: Record<string, string>, body: NonNullable<RequestInit['body']> = JSON.stringify(initialize('2025-06-18'))) =>
  new Request(BASE, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });

const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });

/** Every JSON-RPC message in an SSE response body. */
const sseMessages = (body: string) =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));

describe('/mcp transport rules', () => {
  it('GET and DELETE get 405', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await app().fetch(new Request(BASE, { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('other methods get 405 too', async () => {
    for (const method of ['PUT', 'PATCH', 'HEAD', 'OPTIONS']) {
      const res = await app().fetch(new Request(BASE, { method }));
      expect(res.status).toBe(405);
    }
  });

  it('/mcp/ is the same endpoint', async () => {
    const res = await app().fetch(new Request('http://localhost/mcp/', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(initialize('2025-06-18')) }));
    expect(res.status).toBe(200);
  });

  it('a request with no Origin passes', async () => {
    expect((await rpc(app(), initialize('2025-06-18'))).status).toBe(200);
  });

  it('a foreign Origin gets 403', async () => {
    for (const origin of ['https://evil.example', 'http://www.localhowl.com', 'https://www.localhowl.com.evil.example', 'null']) {
      const res = await app().fetch(post({ origin }));
      expect(res.status, origin).toBe(403);
    }
  });

  it('the site origins are allowed', async () => {
    for (const origin of ['https://www.localhowl.com', 'https://localhowl.com']) {
      const res = await app().fetch(post({ origin }));
      expect(res.status, origin).toBe(200);
    }
  });

  it('a wrong Host gets 403 and allowed hosts pass', async () => {
    const wrong = new Request('http://evil.example/mcp', post({}));
    expect((await app().fetch(wrong)).status).toBe(403);
    for (const host of ['mcp.localhowl.com', 'localhowl-mcp.vercel.app', 'localhost:3000', '127.0.0.1']) {
      const res = await app().fetch(new Request(`http://${host}/mcp`, post({})));
      expect(res.status, host).toBe(200);
    }
    const preview = await app().fetch(new Request('https://localhowl-mcp-abc123-team.vercel.app/mcp', post({})));
    expect(preview.status).toBe(403);
  });

  it('a body over 64 KiB gets 413 (with Content-Length)', async () => {
    const big = JSON.stringify({ ...initialize('2025-06-18'), pad: 'x'.repeat(MAX_BODY_BYTES) });
    const res = await app().fetch(post({ 'content-length': String(Buffer.byteLength(big)) }, big));
    expect(res.status).toBe(413);
  });

  it('a body over 64 KiB gets 413 (streamed, no Content-Length)', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(16 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 6) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const req = new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: stream,
      // Node's fetch needs duplex for a stream body
      duplex: 'half',
    });
    const res = await app().fetch(req);
    expect(res.status).toBe(413);
  });

  it('a body just under the limit is read normally', async () => {
    // Padding goes in params._meta: a JSON-RPC message with an unknown top-level field is rejected (400) at any size.
    const msg = (pad: string) => {
      const m = initialize('2025-06-18');
      return JSON.stringify({ ...m, params: { ...m.params, _meta: { pad } } });
    };
    const base = msg('');
    const body = msg('x'.repeat(MAX_BODY_BYTES - Buffer.byteLength(base) - 1));
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const res = await app().fetch(post({}, body));
    expect(res.status).toBe(200);
  });
});

describe('JSON-RPC batches', () => {
  const legacy = { 'mcp-protocol-version': '2025-03-26' };

  it(`a batch of more than ${MAX_BATCH_MESSAGES} messages gets 400 -32600`, async () => {
    for (const size of [5, 101]) {
      const res = await app().fetch(post(legacy, JSON.stringify(Array.from({ length: size }, (_, i) => ping(i + 1)))));
      expect(res.status, String(size)).toBe(400);
      expect(res.headers.get('x-robots-tag')).toBe('noindex');
      expect(await res.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'JSON-RPC batches of more than 4 messages are not supported' },
        id: null,
      });
    }
  });

  it('a batch of 2 still works with MCP-Protocol-Version 2025-03-26', async () => {
    const batch = [ping(1), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_pricing', arguments: {} } }];
    const res = await app().fetch(post(legacy, JSON.stringify(batch)));
    expect(res.status).toBe(200);
    const messages = sseMessages(await res.text());
    expect(messages.map((m) => m.id).sort()).toEqual([1, 2]);
    expect(messages.find((m) => m.id === 2).result.structuredContent.available).toBe(true);
  });

  it('a batch of 4 is the largest accepted', async () => {
    const res = await app().fetch(post(legacy, JSON.stringify([ping(1), ping(2), ping(3), ping(4)])));
    expect(res.status).toBe(200);
    expect(sseMessages(await res.text())).toHaveLength(4);
  });

  it('an oversized body still gets 413, batch or not, before it is parsed', async () => {
    const big = JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ ...ping(i + 1), params: { _meta: { pad: 'x'.repeat(MAX_BODY_BYTES / 4) } } })));
    expect(Buffer.byteLength(big)).toBeGreaterThan(MAX_BODY_BYTES);
    expect((await app().fetch(post({ 'content-length': String(Buffer.byteLength(big)) }, big))).status).toBe(413);
    expect((await app().fetch(post({}, big))).status).toBe(413);
  });
});

describe('malformed bodies keep the errors they had before the batch check', () => {
  const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  // Recorded from the server before the batch check was added (same status, code and message).
  const cases: [string, Record<string, string>, NonNullable<RequestInit['body']>, number, number, string][] = [
    ['invalid JSON', json, '{not json', 400, -32700, 'Parse error: Invalid JSON'],
    ['empty body', json, '', 400, -32700, 'Parse error: Invalid JSON'],
    ['truncated JSON', json, '{"jsonrpc":"2.0","id":1,"method":"tools/list"', 400, -32700, 'Parse error: Invalid JSON'],
    ['invalid UTF-8', json, new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), 400, -32700, 'Parse error: Invalid JSON'],
    // 30 KiB of bytes that decode to 90 KiB of text: still judged on the bytes received, as before.
    ['30 KiB of invalid UTF-8', json, new Uint8Array(30 * 1024).fill(0xff), 400, -32700, 'Parse error: Invalid JSON'],
    ['empty batch', json, '[]', 400, -32600, 'Bad Request: empty JSON-RPC batch'],
    ['empty object', json, '{}', 400, -32600, 'Bad Request: the request body is not a valid JSON-RPC message'],
    ['a string', json, '"hello"', 400, -32600, 'Bad Request: the request body is not a valid JSON-RPC message'],
    ['null', json, 'null', 400, -32600, 'Bad Request: the request body is not a valid JSON-RPC message'],
    ['a batch of numbers', json, '[1,2]', 400, -32600, 'Bad Request: JSON-RPC batch contains an invalid message'],
    ['invalid JSON without Accept', { 'content-type': 'application/json' }, '{not json', 406, -32000, 'Not Acceptable: Client must accept both application/json and text/event-stream'],
    ['JSON sent as text/plain', { ...json, 'content-type': 'text/plain' }, JSON.stringify(ping(1)), 415, -32000, 'Unsupported Media Type: Content-Type must be application/json'],
    [
      'initialize batched with another message',
      json,
      JSON.stringify([initialize('2025-03-26'), ping(2)]),
      400,
      -32600,
      'Invalid Request: Only one initialization request is allowed',
    ],
  ];
  for (const [label, headers, body, status, code, message] of cases) {
    it(label, async () => {
      const res = await app().fetch(new Request(BASE, { method: 'POST', headers, body }));
      expect(res.status).toBe(status);
      expect(((await res.json()) as any).error).toEqual({ code, message });
    });
  }

  it('a body whose stream fails gets 400 -32700', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    // Node's fetch needs duplex for a stream body
    const res = await app().fetch(new Request(BASE, { method: 'POST', headers: json, body: stream, duplex: 'half' } as RequestInit));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toEqual({ code: -32700, message: 'Parse error: the request body could not be read' });
  });

  it('a JSON body with a byte-order mark is still served', async () => {
    const res = await app().fetch(post({ 'mcp-protocol-version': '2025-06-18' }, `\uFEFF${JSON.stringify(ping(1))}`));
    expect(res.status).toBe(200);
    expect(sseMessages(await res.text())).toEqual([{ result: {}, jsonrpc: '2.0', id: 1 }]);
  });
});

describe('everything else is a plain 404', () => {
  const paths = [
    '/',
    '/api/index',
    '/mcp/x',
    '/mcp/server-card/',
    '/sse',
    '/robots.txt',
    '/llms-full.txt',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
    '/.well-known/mcp/server-card.json',
    '/register',
    '/authorize',
    '/token',
  ];
  for (const path of paths) {
    it(`${path} -> 404`, async () => {
      for (const method of ['GET', 'POST']) {
        const res = await app().fetch(new Request(`http://localhost${path}`, { method, ...(method === 'POST' ? { body: '{}' } : {}) }));
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(res.headers.get('www-authenticate')).toBeNull();
        expect(await res.text()).toBe('Not found\n');
      }
    });
  }

  it('an unknown path on a wrong host is still 404, not 403', async () => {
    const res = await app().fetch(new Request('http://evil.example/.well-known/oauth-protected-resource'));
    expect(res.status).toBe(404);
  });
});

describe('/status.json', () => {
  it('reports the snapshot age and pricing state', async () => {
    const res = await app().fetch(new Request('http://localhost/status.json'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ name: 'com.localhowl/website', version: '1.2.0', stale: false, pricing: 'available' });
    // The copy under test's own count (today: 107).
    expect(body.pages.total).toBe(model().pages.length);
  });

  it.skipIf(REFRESH)('reports today’s five withheld pages', async () => {
    const body = (await (await app().fetch(new Request('http://localhost/status.json'))).json()) as any;
    expect(body).toMatchObject({ withheldPages: 5, pages: { total: 107, pages: 67, posts: 13, case_studies: 27 } });
  });

  it('shows stale and withheld for an old snapshot', async () => {
    const res = await app(undefined, 8 * 24 * 60 * 60 * 1000).fetch(new Request('http://localhost/status.json'));
    const body = await res.json();
    expect(body).toMatchObject({ stale: true, pricing: 'withheld', pricingReason: 'snapshot_older_than_7_days' });
  });

  it('rejects POST with 405 and a wrong host with 403', async () => {
    expect((await app().fetch(new Request('http://localhost/status.json', { method: 'POST' }))).status).toBe(405);
    expect((await app().fetch(new Request('http://evil.example/status.json'))).status).toBe(403);
  });
});
