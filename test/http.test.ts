import { describe, expect, it } from 'vitest';

import { MAX_BODY_BYTES } from '../src/identity.js';
import { app, BASE, initialize, rpc } from './helpers.js';

const post = (headers: Record<string, string>, body: NonNullable<RequestInit['body']> = JSON.stringify(initialize('2025-06-18'))) =>
  new Request(BASE, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });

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
    expect(body).toMatchObject({ name: 'com.localhowl/website', version: '1.0.0', stale: false, pricing: 'available' });
    expect(body.pages.total).toBeGreaterThan(50);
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
