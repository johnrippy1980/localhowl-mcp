/**
 * The MCP Server Card (SEP-2127, ext-server-card schema v1), served at
 * GET /mcp/server-card. Built from the same identity constants as the
 * server's serverInfo, so the two cannot disagree.
 */

import { createHash } from 'node:crypto';

import { MCP_URL, SERVED_PROTOCOL_VERSIONS, SERVER_DESCRIPTION, SERVER_NAME, SERVER_TITLE, SERVER_VERSION, WEBSITE_URL } from './identity.js';

export const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const CARD_CONTENT_TYPE = 'application/mcp-server-card+json';

export function buildCard() {
  return {
    $schema: CARD_SCHEMA,
    name: SERVER_NAME,
    version: SERVER_VERSION,
    title: SERVER_TITLE,
    description: SERVER_DESCRIPTION,
    websiteUrl: WEBSITE_URL,
    remotes: [{ type: 'streamable-http' as const, url: MCP_URL, supportedProtocolVersions: [...SERVED_PROTOCOL_VERSIONS] }],
  };
}

export const CARD_BODY = `${JSON.stringify(buildCard(), null, 2)}\n`;
export const CARD_ETAG = `"${createHash('sha256').update(CARD_BODY).digest('hex')}"`;

export const CARD_HEADERS: Record<string, string> = {
  'Content-Type': CARD_CONTENT_TYPE,
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Cache-Control': 'public, max-age=3600',
  ETag: CARD_ETAG,
  'X-Robots-Tag': 'noindex',
  'X-Content-Type-Options': 'nosniff',
};

/** True when an If-None-Match header names the card's current ETag (or "*"). */
export function ifNoneMatchHits(header: string | null): boolean {
  if (!header) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t === CARD_ETAG || t === `W/${CARD_ETAG}`;
  });
}

export function cardResponse(method: string, ifNoneMatch: string | null): Response {
  if (method === 'OPTIONS') {
    const { 'Content-Type': _ct, ETag: _etag, ...cors } = CARD_HEADERS;
    return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '86400', Allow: 'GET, HEAD, OPTIONS' } });
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method not allowed\n', {
      status: 405,
      headers: { Allow: 'GET, HEAD, OPTIONS', 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (ifNoneMatchHits(ifNoneMatch)) {
    const { 'Content-Type': _ct, ...headers } = CARD_HEADERS;
    return new Response(null, { status: 304, headers });
  }
  return new Response(method === 'HEAD' ? null : CARD_BODY, { status: 200, headers: CARD_HEADERS });
}
