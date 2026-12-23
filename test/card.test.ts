import { readFileSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import { buildCard, CARD_BODY, CARD_ETAG } from '../src/card.js';
import { MCP_URL, SERVED_PROTOCOL_VERSIONS, SERVER_NAME, SERVER_VERSION } from '../src/identity.js';
import { app } from './helpers.js';

const CARD = 'http://localhost/mcp/server-card';

describe('server card', () => {
  it('serves the card with the SEP-2127 headers', async () => {
    const res = await app().fetch(new Request(CARD));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/mcp-server-card+json');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-methods')).toBe('GET');
    expect(res.headers.get('access-control-allow-headers')).toBe('Content-Type, If-None-Match');
    expect(res.headers.get('access-control-expose-headers')).toBe('ETag');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(res.headers.get('etag')).toBe(CARD_ETAG);
    const body = await res.text();
    expect(body).toBe(CARD_BODY);
    expect(JSON.parse(body)).toEqual(buildCard());
  });

  it('answers a matching If-None-Match with 304 and no body', async () => {
    for (const tag of [CARD_ETAG, `W/${CARD_ETAG}`, `"other", ${CARD_ETAG}`, '*']) {
      const res = await app().fetch(new Request(CARD, { headers: { 'if-none-match': tag } }));
      expect(res.status, tag).toBe(304);
      expect(res.headers.get('etag')).toBe(CARD_ETAG);
      expect(await res.text()).toBe('');
    }
    const miss = await app().fetch(new Request(CARD, { headers: { 'if-none-match': '"stale"' } }));
    expect(miss.status).toBe(200);
  });

  it('supports HEAD and OPTIONS, rejects other methods', async () => {
    const head = await app().fetch(new Request(CARD, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/mcp-server-card+json');
    expect(await head.text()).toBe('');
    const options = await app().fetch(new Request(CARD, { method: 'OPTIONS' }));
    expect(options.status).toBe(204);
    expect(options.headers.get('access-control-allow-origin')).toBe('*');
    expect(options.headers.get('access-control-allow-methods')).toBe('GET');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await app().fetch(new Request(CARD, { method }))).status, method).toBe(405);
    }
  });

  it('rejects a wrong Host with 403', async () => {
    const res = await app().fetch(new Request('http://evil.example/mcp/server-card'));
    expect(res.status).toBe(403);
  });

  it('validates against the ext-server-card schema', () => {
    const schema = JSON.parse(readFileSync(new URL('./schemas/server-card.schema.json', import.meta.url), 'utf8'));
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    ajv.addSchema(schema, 'server-card.schema.json');
    const validate = ajv.getSchema('server-card.schema.json#/$defs/ServerCard')!;
    const card = buildCard();
    expect(validate(card), ajv.errorsText(validate.errors)).toBe(true);
    // The schema really is strict about the rules we rely on.
    expect(validate({ ...card, name: 'no-slash' })).toBe(false);
    expect(validate({ ...card, description: 'x'.repeat(101) })).toBe(false);
    expect(validate({ ...card, $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server-card.schema.json' })).toBe(false);
  });

  it('is version 1.2.0, like serverInfo and status.json (prompt results gained the stale note in 1.2.0)', () => {
    expect(SERVER_VERSION).toBe('1.2.0');
    expect(buildCard().version).toBe('1.2.0');
    expect(CARD_BODY).toContain('"version": "1.2.0"');
  });

  it('matches the serverInfo and endpoint', () => {
    const card = buildCard();
    expect(card.name).toBe(SERVER_NAME);
    expect(card.version).toBe(SERVER_VERSION);
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.remotes).toEqual([{ type: 'streamable-http', url: MCP_URL, supportedProtocolVersions: [...SERVED_PROTOCOL_VERSIONS] }]);
  });
});
