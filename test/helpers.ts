import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createApp } from '../src/app.js';
import { loadSnapshot, type Snapshot } from '../src/data.js';
import { buildModel, type BuildOptions, type SiteModel } from '../src/model.js';

export const BASE = 'http://localhost/mcp';
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/**
 * LH_REFRESH=1 (npm run test:refresh, used by the automatic snapshot refresh):
 * skips only the assertions pinned to today's copy of the site (exact page
 * counts, withheld-page lists, reviewed lines, specific pages, texts and top
 * results). Every invariant still runs.
 */
export const REFRESH = process.env.LH_REFRESH === '1';

let cached: Snapshot | null = null;

/** The committed snapshot in data/ (loaded once). */
export function snapshot(): Snapshot {
  cached ??= loadSnapshot();
  return cached;
}

/** A deep copy of the committed snapshot, changed by `edit`. */
export function editedSnapshot(edit: (s: Snapshot) => void): Snapshot {
  const copy = structuredClone(snapshot());
  edit(copy);
  return copy;
}

export function model(s: Snapshot = snapshot(), options?: BuildOptions): SiteModel {
  return buildModel(s, options);
}

/** Adds bullets at the top of an llms.txt block ("Instructions for AI agents" or "Brand facts"). */
export function withBullets(llms: string, block: 'Instructions for AI agents' | 'Brand facts', bullets: string[]): string {
  const re = new RegExp(`^\\*\\*${block}\\*\\*[ \\t]*$`, 'mi');
  if (!re.test(llms)) throw new Error(`llms.txt has no **${block}** block`);
  return llms.replace(re, (head) => `${head}\n\n${bullets.map((b) => `- ${b}`).join('\n')}`);
}

/** A regex matching any of the strings as written. */
export function anyOf(...strings: string[]): RegExp {
  return new RegExp(strings.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
}

/** An app whose clock reads checkedAt + `ageMs`. */
export function app(m: SiteModel = model(), ageMs = HOUR) {
  const at = Date.parse(m.snapshot.checked.checkedAt) + ageMs;
  return createApp({ model: m, now: () => at });
}

export type App = ReturnType<typeof createApp>;

export interface RpcReply {
  status: number;
  headers: Headers;
  body: string;
  json: any;
}

/** One JSON-RPC POST, parsed from JSON or a single-event SSE body. */
export async function rpc(a: App, message: unknown, headers: Record<string, string> = {}): Promise<RpcReply> {
  const res = await a.fetch(
    new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(message),
    }),
  );
  const body = await res.text();
  let json: any = null;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('text/event-stream')) {
    const data = body
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => l.slice(6));
    json = data.length ? JSON.parse(data[data.length - 1]) : null;
  } else if (body) {
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, body, json };
}

export function initialize(protocolVersion: string, id = 1) {
  return { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'vitest', version: '1.0.0' } } };
}

/** A real SDK client served in process by the app (no socket). */
export async function client(a: App, mode: 'legacy' | 'modern' = 'modern'): Promise<Client> {
  const c = new Client(
    { name: 'vitest', version: '1.0.0' },
    mode === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await c.connect(new StreamableHTTPClientTransport(new URL(BASE), { fetch: (url, init) => a.fetch(new Request(url, init)) }));
  return c;
}

/** Calls a tool and returns its structuredContent, failing on isError. */
export async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };
  if (res.isError) throw new Error(`${name} returned isError: ${res.content?.map((c) => c.text).join(' ')}`);
  return res.structuredContent;
}

/** Calls a tool and returns the whole result (for isError cases). */
export async function callRaw(c: Client, name: string, args: Record<string, unknown> = {}) {
  return (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
}
