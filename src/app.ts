/**
 * The HTTP router for mcp.localhowl.com. Only /mcp (and /mcp/),
 * /mcp/server-card and /status.json exist here (the landing page / is a
 * static file). Every other path is a plain 404: never 401 or 403, because
 * Claude.ai connectors start an OAuth flow on a 401.
 */

import { createMcpHandler } from '@modelcontextprotocol/server';

import { cardResponse } from './card.js';
import { ALLOWED_HOSTS, ALLOWED_ORIGINS, MAX_BODY_BYTES, SERVED_PROTOCOL_VERSIONS, SERVER_NAME, SERVER_VERSION } from './identity.js';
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

function jsonRpcError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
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
    return withCommonHeaders(await handler.fetch(request));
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
