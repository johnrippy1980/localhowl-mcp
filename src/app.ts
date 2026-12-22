/**
 * The HTTP router for mcp.localhowl.com. Only /mcp (and /mcp/),
 * /mcp/server-card and /status.json exist here (the landing page / is a
 * static file). Every other path is a plain 404: never 401 or 403, because
 * Claude.ai connectors start an OAuth flow on a 401.
 */

import { createMcpHandler, isJsonContentType } from '@modelcontextprotocol/server';

import { cardResponse } from './card.js';
import {
  ALLOWED_HOSTS,
  ALLOWED_ORIGINS,
  MAX_BATCH_MESSAGES,
  MAX_BODY_BYTES,
  SERVED_PROTOCOL_VERSIONS,
  SERVER_NAME,
  SERVER_VERSION,
} from './identity.js';
import { freshness, pricingState, withheldReason, type SiteModel } from './model.js';
import { buildServer } from './server.js';

const COMMON_HEADERS = { 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' };

/** SDK diagnostics: keep warnings, minus the expected note that responseMode 'json' drops mid-call notifications. */
const quietLogger = {
  warn: (...args: unknown[]) => {
    if (!args.some((a) => typeof a === 'string' && a.includes("responseMode: 'json'"))) console.warn(...args);
  },
};

export function notFound(): Response {
  return new Response('Not found\n', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...COMMON_HEADERS },
  });
}

function jsonRpcError(status: number, message: string, extra: Record<string, string> = {}, code = -32000): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'Content-Type': 'application/json', ...COMMON_HEADERS, ...extra },
  });
}

/**
 * The request's host name, port removed: the Host header when the runtime
 * passes one, otherwise the host in the request URL (Web Request objects built
 * in process carry no Host header).
 */
export function requestHost(request: Request): string | null {
  let raw = request.headers.get('host');
  if (!raw) {
    try {
      raw = new URL(request.url).host;
    } catch {
      return null;
    }
  }
  const v6 = raw.match(/^\[([^\]]+)\](?::\d+)?$/);
  return (v6 ? v6[1] : raw.replace(/:\d+$/, '')).toLowerCase() || null;
}

/** 403 for a host outside ALLOWED_HOSTS (DNS rebinding guard), else null. */
function badHostResponse(request: Request): Response | null {
  const host = requestHost(request);
  if (host && ALLOWED_HOSTS.includes(host)) return null;
  return jsonRpcError(403, host ? 'Invalid Host header' : 'Missing Host header');
}

/**
 * Reads a request body once, up to `max` bytes: null when a declared
 * Content-Length or the bytes received go over it (the read stops there).
 * Stream failures propagate.
 */
export async function readBody(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length')) > max) return null;
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

function withCommonHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(COMMON_HEADERS)) if (!headers.has(k)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export interface AppOptions {
  model: SiteModel;
  now?: () => number;
}

export function createApp({ model, now = Date.now }: AppOptions) {
  const handler = createMcpHandler(() => buildServer({ model, now }), {
    legacy: 'stateless',
    responseMode: 'json',
    maxRequestBodySize: MAX_BODY_BYTES,
    logger: quietLogger,
    onerror: () => {},
  });

  async function mcp(request: Request): Promise<Response> {
    if (request.method === 'POST') {
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
        return jsonRpcError(413, `Request body over ${MAX_BODY_BYTES} bytes`);
      }
    }
    const badHost = badHostResponse(request);
    if (badHost) return badHost;
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== '' && !ALLOWED_ORIGINS.includes(origin)) return jsonRpcError(403, 'Origin not allowed');
    if (request.method !== 'POST') return jsonRpcError(405, 'Method not allowed. Send MCP requests with POST.', { Allow: 'POST' });
    // The SDK answers a POST that is not application/json with 415 before reading its body.
    if (!isJsonContentType(request.headers.get('content-type'))) return withCommonHeaders(await handler.fetch(request));

    // Read the body once, under the same 64 KiB cap for a declared Content-Length and a streamed body.
    let body: Uint8Array | null;
    try {
      body = await readBody(request, MAX_BODY_BYTES);
    } catch {
      return jsonRpcError(400, 'Parse error: the request body could not be read', {}, -32700);
    }
    if (body === null) return jsonRpcError(413, `Request body over ${MAX_BODY_BYTES} bytes`);
    // Decoded as the SDK decodes it (UTF-8, a byte-order mark dropped).
    const text = new TextDecoder().decode(body);
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    // Each batched message runs a tool, so one small POST could cost many calls: cap batches.
    if (Array.isArray(parsed) && parsed.length > MAX_BATCH_MESSAGES) {
      return jsonRpcError(400, `JSON-RPC batches of more than ${MAX_BATCH_MESSAGES} messages are not supported`, {}, -32600);
    }
    if (parsed !== undefined) return withCommonHeaders(await handler.fetch(request, { parsedBody: parsed }));
    // Empty or not JSON: give the SDK the same bytes, so it answers exactly as it did before this check.
    return withCommonHeaders(await handler.fetch(new Request(request.url, { method: request.method, headers: request.headers, body })));
  }

  function status(method: string): Response {
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed\n', { status: 405, headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', ...COMMON_HEADERS } });
    }
    const t = now();
    const f = freshness(model, t);
    const p = pricingState(model, t);
    const counts = { total: model.pages.length, pages: 0, posts: 0, case_studies: 0 };
    for (const page of model.pages) counts[page.section]++;
    const body = {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      checkedAt: f.checkedAt,
      ageHours: f.ageHours,
      stale: f.stale,
      pricing: p.available ? 'available' : 'withheld',
      ...(p.available ? {} : { pricingReason: p.reason }),
      pages: counts,
      withheldPages: model.pages.filter((page) => withheldReason(page, p)).length,
      protocolVersions: [...SERVED_PROTOCOL_VERSIONS],
    };
    return new Response(method === 'HEAD' ? null : `${JSON.stringify(body, null, 2)}\n`, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*', ...COMMON_HEADERS },
    });
  }

  async function fetch(request: Request): Promise<Response> {
    let path: string;
    try {
      path = new URL(request.url).pathname;
    } catch {
      return notFound();
    }
    if (path === '/mcp' || path === '/mcp/') return mcp(request);
    if (path === '/mcp/server-card' || path === '/status.json') {
      const badHost = badHostResponse(request);
      if (badHost) return badHost;
      return path === '/status.json' ? status(request.method) : cardResponse(request.method, request.headers.get('if-none-match'));
    }
    return notFound();
  }

  return { fetch, close: () => handler.close() };
}
