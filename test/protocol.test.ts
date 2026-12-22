import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';

import { buildCard } from '../src/card.js';
import { SERVED_PROTOCOL_VERSIONS, SERVER_NAME, SERVER_TITLE, SERVER_VERSION } from '../src/identity.js';
import { PREAMBLE } from '../src/server.js';
import { app, client, initialize, rpc, type App } from './helpers.js';

const LEGACY_SERVED = SERVED_PROTOCOL_VERSIONS.filter((v) => v < '2026-07-28');

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

async function served(a: App): Promise<string[]> {
  const out: string[] = [];
  // 2025-era: a version is served when initialize echoes it back.
  const known = new Set<string>([...SUPPORTED_PROTOCOL_VERSIONS, ...SERVED_PROTOCOL_VERSIONS, '2024-11-05', '2024-10-07']);
  for (const v of known) {
    if (v >= '2026-07-28') continue;
    const r = await rpc(a, initialize(v));
    if (r.json?.result?.protocolVersion === v) out.push(v);
  }
  // 2026 era: what server/discover advertises.
  const c = await client(a, 'modern');
  open.push(c);
  out.push(...(c.getDiscoverResult()?.supportedVersions ?? []));
  return out.sort().reverse();
}

describe('initialize (2025-era clients)', () => {
  for (const version of LEGACY_SERVED) {
    it(`echoes ${version} and reports the server`, async () => {
      const r = await rpc(app(), initialize(version));
      expect(r.status).toBe(200);
      const result = r.json.result;
      expect(result.protocolVersion).toBe(version);
      expect(result.serverInfo).toMatchObject({ name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION });
      expect(result.capabilities.tools).toEqual({ listChanged: false });
      expect(result.capabilities.prompts).toEqual({ listChanged: false });
      expect(result.capabilities.resources).toBeUndefined();
      expect(result.instructions.startsWith(PREAMBLE)).toBe(true);
    });
  }

  it('counter-offers 2025-11-25 to a version it does not serve', async () => {
    for (const v of ['2024-11-05', '2024-10-07', '1999-01-01']) {
      const r = await rpc(app(), initialize(v));
      expect(r.json.result.protocolVersion).toBe('2025-11-25');
    }
  });

  it('serves tools/list without a session', async () => {
    const r = await rpc(app(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' });
    expect(r.status).toBe(200);
    expect(r.json.result.tools).toHaveLength(7);
  });
});

describe('server/discover (2026-07-28 clients)', () => {
  it('negotiates 2026-07-28 and lists the tools', async () => {
    const c = await client(app(), 'modern');
    open.push(c);
    expect(c.getProtocolEra()).toBe('modern');
    expect(c.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(c.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: SERVER_VERSION });
    expect(c.getServerCapabilities()).toEqual({ tools: { listChanged: false }, prompts: { listChanged: false } });
    const tools = await c.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(
      ['fetch', 'get_agent_rules', 'get_business_info', 'get_contact_options', 'get_pricing', 'list_pages', 'search'].sort(),
    );
  });

  it('the legacy SDK client connects too', async () => {
    const c = await client(app(), 'legacy');
    open.push(c);
    expect(c.getProtocolEra()).toBe('legacy');
    expect(c.getNegotiatedProtocolVersion()).toBe('2025-11-25');
  });
});

describe('server card versions', () => {
  it('lists exactly the protocol versions the endpoint serves', async () => {
    const card = buildCard();
    const actual = await served(app());
    expect([...card.remotes[0].supportedProtocolVersions].sort().reverse()).toEqual(actual);
    expect(actual).toEqual([...SERVED_PROTOCOL_VERSIONS].sort().reverse());
  });
});
