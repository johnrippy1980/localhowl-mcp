/**
 * One source of truth for who this server is. The MCP serverInfo, the server
 * card and status.json all read from here, so they cannot drift apart.
 */

export const SERVER_NAME = 'com.localhowl/website';
export const SERVER_TITLE = 'Local Howl website';
/** Bump only when the tools, prompts or their shapes change. */
export const SERVER_VERSION = '1.1.0';

/** Card description: at most 100 characters (ext-server-card schema). */
export const SERVER_DESCRIPTION = 'Read-only facts, pages and dated case studies from www.localhowl.com, a local SEO agency.';

export const PUBLIC_ORIGIN = 'https://mcp.localhowl.com';
export const MCP_URL = `${PUBLIC_ORIGIN}/mcp`;
export const CARD_URL = `${PUBLIC_ORIGIN}/mcp/server-card`;
export const WEBSITE_URL = `${PUBLIC_ORIGIN}/`;

export const SITE_ORIGIN = 'https://www.localhowl.com';
export const SITE_HOST = 'www.localhowl.com';
export const LLMS_TXT_URL = `${SITE_ORIGIN}/llms.txt`;
export const AI_CATALOG_URL = `${SITE_ORIGIN}/.well-known/ai-catalog.json`;
export const SKILLS_INDEX_URL = `${SITE_ORIGIN}/.well-known/agent-skills/index.json`;
export const PRICING_PAGE_URL = `${SITE_ORIGIN}/pricing`;
export const CONTACT_PAGE_URL = `${SITE_ORIGIN}/contact`;

/**
 * Protocol revisions this endpoint serves. 2025-era clients negotiate with
 * `initialize` (the server echoes any of the 2025 entries and counter-offers
 * the first one otherwise); 2026-07-28 clients use `server/discover`. The
 * server card lists exactly this array, and a test checks the endpoint
 * really serves every entry and nothing else.
 */
export const SERVED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** Host header allowlist (port-agnostic). Anything else gets 403 on known paths. */
export const ALLOWED_HOSTS = ['mcp.localhowl.com', 'localhowl-mcp.vercel.app', 'localhost', '127.0.0.1'];

/** Browser origins allowed to POST to /mcp. Requests without Origin pass. */
export const ALLOWED_ORIGINS = ['https://www.localhowl.com', 'https://localhowl.com'];

/** Largest accepted POST body on /mcp. */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Largest JSON-RPC batch accepted on /mcp. MCP dropped batching in 2025-06-18;
 * 2025-03-26 clients may still send small batches.
 */
export const MAX_BATCH_MESSAGES = 4;

/** Results are marked stale after this. */
export const STALE_AFTER_MS = 72 * 60 * 60 * 1000;
/** After this, pricing, the phone and the email are withheld (links only); the address and hours stay. */
export const WITHHOLD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export const SNAPSHOT_USER_AGENT = 'LocalHowl-MCP-Snapshot/1.0 (+https://mcp.localhowl.com/)';
