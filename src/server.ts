/**
 * The MCP server: seven read-only tools, three prompts and the instructions,
 * all answered from the bundled snapshot. No tool writes anything or makes an
 * outbound request.
 */

import { createHash } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { SERVED_PROTOCOL_VERSIONS, SERVER_NAME, SERVER_TITLE, SERVER_VERSION, SITE_ORIGIN } from './identity.js';
import { nearestIds, normalizeId } from './ids.js';
import {
  agentRules,
  bodyOf,
  CASE_STUDIES_SKILL,
  CONSULTATION_SKILL,
  freshness,
  pricingState,
  PRICING_SKILL,
  redactContactDetails,
  searchPages,
  servedHours,
  servedServices,
  shownTitle,
  SOURCE,
  withheldReason,
  type PageModel,
  type PricingState,
  type SiteModel,
} from './model.js';
import { MONEY } from './pricing.js';
import { skillBullets } from './site.js';

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const HOUR_MS = 60 * 60 * 1000;
const MAX_TEXT = 100_000;

export const PREAMBLE =
  'Read-only server for www.localhowl.com: it answers from a dated copy of the site, and the site’s own rules for AI agents follow.';
export const CASE_STUDY_NOTE = 'Quote numbers only with their dates; fetch the page first.';
export const WITHHELD_PAGE_NOTE = "Text withheld: this page has dollar figures this server does not repeat. Use get_pricing for Local Howl's prices, or open the link.";
export const PRICING_WITHHELD_NOTE = 'Pricing is not available from this server right now. See the pricing page.';
export const CONTACT_NOTE = "This server can't send messages or fill in forms. Get the user's OK before contacting Local Howl or sharing personal details.";
export const CONTACT_WITHHELD_NOTE =
  'Phone and email are not available from this server right now: this copy of the site is more than 7 days old. Use the contact page. The address and hours are from the same copy.';

/** The last message of every prompts/get result once the copy is more than 72 hours old. */
export function stalePromptNote(checkedAt: string): string {
  return `Note: this copy of www.localhowl.com was checked at ${checkedAt} and may be out of date. Check ${SITE_ORIGIN} before relying on it.`;
}

// ---------- shared output fields ----------

const meta = {
  sourceUrl: z.string(),
  lastModified: z.string().nullable(),
  checkedAt: z.string(),
  stale: z.boolean(),
};

function metaFor(model: SiteModel, now: number, sourceUrl: string, lastModified?: string | null) {
  const f = freshness(model, now);
  return { sourceUrl, lastModified: lastModified ?? null, checkedAt: f.checkedAt, stale: f.stale };
}

function result<T extends Record<string, unknown>>(structured: T) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(structured) }], structuredContent: structured };
}

function toolError(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true as const };
}

// ---------- instructions ----------

export function buildInstructions(model: SiteModel, nowMs: number): string {
  const rules = agentRules(model, nowMs);
  return [
    PREAMBLE,
    '',
    'Instructions for AI agents',
    ...rules.instructions.map((b) => `- ${b}`),
    '',
    'Brand facts',
    ...rules.brandFacts.map((b) => `- ${b}`),
  ].join('\n');
}

// ---------- page helpers ----------

function pageRules(instructions: string[], page: PageModel): string[] {
  return instructions.filter((b) => b.startsWith('Prices:') || /guarantee/i.test(b) || (page.section === 'case_studies' && /^Case study/i.test(b)));
}

/** Text the server may give right now: after 7 days, the business phone and email are redacted (addresses and hours stay). */
function shownText(model: SiteModel, text: string, expired: boolean): string {
  return expired ? redactContactDetails(text, model.phonePattern, model.emailPattern) : text;
}

/** A page title as the server may give it right now: the path for a withheld page whose title carries an amount, and after 7 days without the phone or email. */
function titleOf(model: SiteModel, page: PageModel, withheld: boolean, expired: boolean): string {
  return shownText(model, shownTitle(page, withheld), expired);
}

function snippetFor(model: SiteModel, page: PageModel, pricing: PricingState, expired: boolean): string {
  if (withheldReason(page, pricing)) return WITHHELD_PAGE_NOTE;
  if (page.description) return shownText(model, page.description, expired);
  if (page.section === 'case_studies') return '';
  const text = shownText(model, bodyOf(page.text), expired)
    .replace(/^>\s*/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= 200) return text;
  const cut = text.slice(0, 200);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 100 ? cut.lastIndexOf(' ') : 200)}…`;
}

function pricingPageText(title: string, page: PageModel, pricing: PricingState): string {
  if (!pricing.available) return `# ${title}\n\n${PRICING_WITHHELD_NOTE}\n\n${page.url}\n`;
  return `# ${title}\n\n${pricing.statements[0]} ${pricing.statements[1]}\n\n${pricing.rule}\n\n${page.url}\n`;
}

/** list_pages cursors are "<offset>.<4 hex>"; the hex ties the cursor to the section and contains filter. */
const CURSOR = /^(0|[1-9]\d{0,3})\.([0-9a-f]{4})$/;

export function cursorTag(section: string, contains: string | undefined): string {
  return createHash('sha256')
    .update(`${section}\n${(contains ?? '').toLowerCase()}`)
    .digest('hex')
    .slice(0, 4);
}

// ---------- factory ----------

export interface ServerOptions {
  model: SiteModel;
  now: () => number;
}

export function buildServer({ model, now }: ServerOptions): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION, websiteUrl: 'https://mcp.localhowl.com/' },
    {
      instructions: buildInstructions(model, now()),
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      supportedProtocolVersions: [...SERVED_PROTOCOL_VERSIONS],
      cacheHints: {
        'tools/list': { ttlMs: HOUR_MS, cacheScope: 'public' },
        'prompts/list': { ttlMs: HOUR_MS, cacheScope: 'public' },
        'server/discover': { ttlMs: HOUR_MS, cacheScope: 'public' },
      },
      maxToolInputElements: 50,
    },
  );

  const ids = () => model.byId.keys();

  // 1. get_business_info
  server.registerTool(
    'get_business_info',
    {
      title: 'Business info',
      description:
        'Local Howl’s business details as www.localhowl.com publishes them: name, phone, email, address, opening hours, service area, profiles and services. Phone and email are left out once the copy is more than 7 days old.',
      inputSchema: z.object({}).strict(),
      outputSchema: z
        .object({
          available: z.boolean(),
          reason: z.enum(['snapshot_older_than_7_days']).optional(),
          contactPage: z.string().optional(),
          note: z.string().optional(),
          name: z.string().optional(),
          legalName: z.string().optional(),
          url: z.string().optional(),
          telephone: z.string().optional(),
          email: z.string().optional(),
          address: z.string().optional(),
          openingHours: z.array(z.string()).optional(),
          hoursNote: z.string().optional(),
          areaServed: z.array(z.string()).optional(),
          sameAs: z.array(z.string()).optional(),
          googleBusinessProfile: z.string().optional(),
          services: z.array(z.object({ name: z.string(), description: z.string().optional() }).strict()).optional(),
          ...meta,
        })
        .strict(),
      annotations: ANNOTATIONS,
    },
    async () => {
      const t = now();
      const b = model.business;
      const m = metaFor(model, t, model.snapshot.aiCatalog.meta.url, model.snapshot.aiCatalog.meta.lastModified);
      if (!b) return result({ available: false, ...m });
      // Older than 7 days: no phone or email (the contact page instead, and redacted in the services and the hours text); the address and hours stay.
      const expired = freshness(model, t).expired;
      const services = servedServices(model, pricingState(model, t), expired);
      const hoursNote = servedHours(model, expired);
      return result({
        available: true,
        ...(expired ? { reason: 'snapshot_older_than_7_days' as const, contactPage: SOURCE.contactPage, note: CONTACT_WITHHELD_NOTE } : {}),
        name: b.name,
        ...(b.legalName ? { legalName: b.legalName } : {}),
        ...(b.url ? { url: b.url } : {}),
        ...(b.telephone && !expired ? { telephone: b.telephone } : {}),
        ...(b.email && !expired ? { email: b.email } : {}),
        ...(b.address ? { address: b.address } : {}),
        openingHours: b.openingHours,
        ...(hoursNote ? { hoursNote } : {}),
        areaServed: b.areaServed,
        sameAs: b.sameAs,
        ...(b.googleBusinessProfile ? { googleBusinessProfile: b.googleBusinessProfile } : {}),
        services,
        ...m,
      });
    },
  );

  // 2. get_contact_options
  server.registerTool(
    'get_contact_options',
    {
      title: 'Contact options',
      description:
        "How to reach Local Howl and what its free consultation covers. This server can't send messages or fill in forms. Phone and email are left out once the copy is more than 7 days old.",
      inputSchema: z.object({}).strict(),
      outputSchema: z
        .object({
          available: z.boolean(),
          reason: z.enum(['snapshot_older_than_7_days']).optional(),
          contactPage: z.string(),
          telephone: z.string().optional(),
          email: z.string().optional(),
          hours: z.string().optional(),
          consultation: z.array(z.string()).optional(),
          whatToShare: z.array(z.string()).optional(),
          canSubmit: z.literal(false),
          note: z.string(),
          ...meta,
        })
        .strict(),
      annotations: ANNOTATIONS,
    },
    async () => {
      const t = now();
      const skill = model.skills.get(CONSULTATION_SKILL);
      const verified = skill?.record.verified === true;
      const m = metaFor(model, t, verified && skill ? skill.record.url : SOURCE.llmsTxt, verified ? model.snapshot.skillsIndex.meta.lastModified : model.snapshot.llmsTxt.meta.lastModified);
      // Older than 7 days: no phone or email (also not in the hours text); the contact page, hours and consultation stay.
      const expired = freshness(model, t).expired;
      const b = model.business;
      const hours = servedHours(model, expired);
      // A guide the price scan withholds (a fee line) or that quotes other price sentences gives nothing; while pricing is withheld, bullets with an amount are left out.
      const pricing = pricingState(model, t);
      const bullets = (heading: string) =>
        skill ? skillBullets(skill.parsed, heading).filter((x) => pricing.available || !MONEY.test(x)).map((x) => shownText(model, x, expired)) : [];
      return result({
        available: true,
        ...(expired ? { reason: 'snapshot_older_than_7_days' as const } : {}),
        contactPage: SOURCE.contactPage,
        ...(b?.telephone && !expired ? { telephone: b.telephone } : {}),
        ...(b?.email && !expired ? { email: b.email } : {}),
        ...(hours ? { hours } : {}),
        ...(verified && skill && skill.scan.cls !== 'fees' && !skill.problem
          ? { consultation: bullets('What the consultation is'), whatToShare: bullets('What to share') }
          : {}),
        canSubmit: false as const,
        note: expired ? `${CONTACT_WITHHELD_NOTE} ${CONTACT_NOTE}` : CONTACT_NOTE,
        ...m,
      });
    },
  );

  // 3. get_pricing
  server.registerTool(
    'get_pricing',
    {
      title: 'Pricing',
      description: 'Local Howl’s approved price statements and the pricing page link. State prices only as this tool returns them.',
      inputSchema: z.object({}).strict(),
      outputSchema: z
        .object({
          available: z.boolean(),
          statements: z.array(z.string()).length(2).optional(),
          rule: z.string().optional(),
          reason: z.enum(['guard_failed', 'snapshot_older_than_7_days']).optional(),
          note: z.string().optional(),
          pricingPage: z.string(),
          ...meta,
        })
        .strict(),
      annotations: ANNOTATIONS,
    },
    async () => {
      const t = now();
      const p = pricingState(model, t);
      const m = metaFor(model, t, SOURCE.llmsTxt, model.snapshot.llmsTxt.meta.lastModified);
      if (!p.available) return result({ available: false, reason: p.reason, note: PRICING_WITHHELD_NOTE, pricingPage: SOURCE.pricingPage, ...m });
      return result({ available: true, statements: [...p.statements], rule: p.rule, pricingPage: SOURCE.pricingPage, ...m });
    },
  );

  // 4. get_agent_rules
  server.registerTool(
    'get_agent_rules',
    {
      title: 'Agent rules',
      description: 'The rules for AI agents and the brand facts that www.localhowl.com publishes in its llms.txt.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ instructions: z.array(z.string()), brandFacts: z.array(z.string()), ...meta }).strict(),
      annotations: ANNOTATIONS,
    },
    async () => {
      const t = now();
      const rules = agentRules(model, t);
      return result({
        instructions: rules.instructions,
        brandFacts: rules.brandFacts,
        ...metaFor(model, t, SOURCE.llmsTxt, model.snapshot.llmsTxt.meta.lastModified),
      });
    },
  );

  // 5. list_pages
  const pageItem = z
    .object({
      id: z.string(),
      title: z.string(),
      url: z.string(),
      markdownUrl: z.string(),
      description: z.string().nullable(),
      section: z.enum(['pages', 'posts', 'case_studies']),
      lastModified: z.string().nullable(),
      withheld: z.boolean(),
      note: z.string().optional(),
    })
    .strict();
  server.registerTool(
    'list_pages',
    {
      title: 'List pages',
      description:
        'Lists the pages, blog posts and case studies on www.localhowl.com with their ids, links and descriptions. Filter by section or by text.',
      inputSchema: z
        .object({
          section: z
            .enum(['all', 'pages', 'posts', 'case_studies', 'key'])
            .optional()
            .describe('pages, posts, case_studies, key (the pages llms.txt points agents to) or all. Default all.'),
          contains: z.string().min(1).max(80).optional().describe('Only pages whose title, description or address contain this text.'),
          limit: z.number().int().min(1).max(200).optional().describe('Most pages to return. Default 50.'),
          cursor: z
            .string()
            .regex(CURSOR)
            .optional()
            .describe('nextCursor from the previous call. Only valid with the same section and contains as that call.'),
        })
        .strict(),
      outputSchema: z.object({ pages: z.array(pageItem), total: z.number().int(), nextCursor: z.string().nullable(), ...meta }).strict(),
      annotations: ANNOTATIONS,
    },
    async ({ section = 'all', contains, limit = 50, cursor }) => {
      const t = now();
      const p = pricingState(model, t);
      const expired = freshness(model, t).expired;
      const needle = contains?.toLowerCase();
      const shown = (page: PageModel) => {
        const withheld = withheldReason(page, p) !== null;
        return { withheld, title: titleOf(model, page, withheld, expired), description: withheld || !page.description ? null : shownText(model, page.description, expired) };
      };
      const matches = model.pages.filter((page) => {
        if (section === 'key' ? !model.keyIds.has(page.id) : section !== 'all' && page.section !== section) return false;
        if (!needle) return true;
        const s = shown(page);
        return [s.title, page.url, s.description ?? ''].some((x) => x.toLowerCase().includes(needle));
      });
      const tag = cursorTag(section, contains);
      let offset = 0;
      if (cursor) {
        const [, digits, cursorHash] = CURSOR.exec(cursor) ?? [];
        if (cursorHash !== tag) {
          return toolError('Invalid cursor: it belongs to a list_pages call with a different section or contains. Call list_pages again without a cursor.');
        }
        offset = Number(digits);
        if (matches.length > 0 && offset >= matches.length) {
          return toolError(`Invalid cursor: offset ${offset} is past the end of the list (${matches.length} pages). Call list_pages again without a cursor.`);
        }
      }
      const slice = matches.slice(offset, offset + limit);
      const next = offset + limit < matches.length ? `${offset + limit}.${tag}` : null;
      return result({
        pages: slice.map((page) => {
          const s = shown(page);
          return {
            id: page.id,
            title: s.title,
            url: page.url,
            markdownUrl: page.markdownUrl,
            description: s.description,
            section: page.section,
            lastModified: page.lastModified ?? null,
            withheld: s.withheld,
            ...(s.withheld ? { note: WITHHELD_PAGE_NOTE } : page.section === 'case_studies' ? { note: CASE_STUDY_NOTE } : {}),
          };
        }),
        total: matches.length,
        nextCursor: next,
        ...metaFor(model, t, SOURCE.llmsTxt, model.snapshot.llmsTxt.meta.lastModified),
      });
    },
  );

  // 6. search
  server.registerTool(
    'search',
    {
      title: 'Search',
      description: 'Searches the pages of www.localhowl.com and returns up to 8 matches with ids to pass to fetch.',
      inputSchema: z.object({ query: z.string().min(2).max(200).describe('Words to search for.') }).strict(),
      outputSchema: z
        .object({
          results: z.array(z.object({ id: z.string(), title: z.string(), url: z.string(), snippet: z.string() }).strict()),
          ...meta,
        })
        .strict(),
      annotations: ANNOTATIONS,
    },
    async ({ query }) => {
      const t = now();
      const p = pricingState(model, t);
      const expired = freshness(model, t).expired;
      return result({
        results: searchPages(model, query)
          .slice(0, 8)
          .flatMap((id) => {
            const page = model.byId.get(id);
            if (!page) return [];
            const withheld = withheldReason(page, p) !== null;
            return [{ id: page.id, title: titleOf(model, page, withheld, expired), url: page.url, snippet: snippetFor(model, page, p, expired) }];
          }),
        ...metaFor(model, t, SOURCE.llmsTxt, model.snapshot.llmsTxt.meta.lastModified),
      });
    },
  );

  // 7. fetch
  server.registerTool(
    'fetch',
    {
      title: 'Fetch page',
      description:
        'Returns one page of www.localhowl.com as Markdown, by id, path or www.localhowl.com URL. A page that states prices comes back as its title and link only; for /pricing, the approved price statements.',
      inputSchema: z
        .object({ id: z.string().min(1).max(300).describe('A page id from list_pages or search, a path such as /pricing, or a www.localhowl.com URL.') })
        .strict(),
      outputSchema: z
        .object({
          id: z.string(),
          title: z.string(),
          text: z.string(),
          url: z.string(),
          metadata: z
            .object({
              markdownUrl: z.string(),
              section: z.enum(['pages', 'posts', 'case_studies']),
              lastModified: z.string().nullable(),
              checkedAt: z.string(),
              stale: z.boolean(),
              truncated: z.boolean(),
              withheld: z.boolean(),
              agentRules: z.array(z.string()),
            })
            .strict(),
          ...meta,
        })
        .strict(),
      annotations: ANNOTATIONS,
    },
    async ({ id }) => {
      const t = now();
      const normalized = normalizeId(id);
      if (!normalized.ok) {
        return toolError(`Not served: ${normalized.reason}. This server only returns pages of www.localhowl.com from its copy. Nearest ids: ${nearestIds(normalized.hint, ids()).join(', ')}`);
      }
      const page = model.byId.get(normalized.id);
      if (!page) return toolError(`No page ${normalized.id} in this server's copy of www.localhowl.com. Nearest ids: ${nearestIds(normalized.id, ids()).join(', ')}`);
      const p = pricingState(model, t);
      const expired = freshness(model, t).expired;
      const withheld = withheldReason(page, p) !== null;
      const title = titleOf(model, page, withheld, expired);
      let text =
        page.id === '/pricing'
          ? pricingPageText(title, page, p)
          : withheld
            ? `# ${title}\n\n${WITHHELD_PAGE_NOTE}\n\n${page.url}\n`
            : shownText(model, page.text, expired);
      const truncated = text.length > MAX_TEXT;
      if (truncated) text = text.slice(0, MAX_TEXT);
      const m = metaFor(model, t, page.markdownUrl, page.lastModified);
      return result({
        id: page.id,
        title,
        text,
        url: page.url,
        metadata: {
          markdownUrl: page.markdownUrl,
          section: page.section,
          lastModified: page.lastModified ?? null,
          checkedAt: m.checkedAt,
          stale: m.stale,
          truncated,
          withheld,
          agentRules: pageRules(agentRules(model, t).instructions, page),
        },
        ...m,
      });
    },
  );

  // ---------- prompts: the approved SKILL.md bodies ----------

  const promptBody = (name: string): string => {
    const skill = model.skills.get(name);
    const url = skill?.record.url ?? SOURCE.llmsTxt;
    if (!skill || !skill.record.verified) return `This guide is not available from this server right now. Read it at ${url}.`;
    // A guide the price scan withholds (an amount other than the approved price, or the approved price it cannot bind to GBP Lite alone), or one with other price sentences, is never served.
    if (skill.scan.cls === 'fees' || skill.problem) return `This guide is not available from this server right now. Read it at ${url}.`;
    const t = now();
    if (skill.scan.cls === 'approved' && !pricingState(model, t).available) {
      return `This guide states prices, and pricing is not available from this server right now. Read it at ${url}, or see ${SOURCE.pricingPage}.`;
    }
    return shownText(model, skill.parsed.body, freshness(model, t).expired);
  };

  /**
   * Prompt title and description; the fallback when the guide states an
   * amount there. The server is built per request, so after 7 days they are
   * read without the phone or email.
   */
  const promptsExpired = freshness(model, now()).expired;
  const skillMeta = (name: string, fallbackTitle: string) => {
    const skill = model.skills.get(name);
    const title = skill?.parsed.title || fallbackTitle;
    const description = skill?.record.indexDescription || skill?.parsed.description || fallbackTitle;
    return {
      title: shownText(model, MONEY.test(title) ? fallbackTitle : title, promptsExpired),
      description: shownText(model, MONEY.test(description) ? fallbackTitle : description, promptsExpired),
    };
  };

  const userText = (text: string) => ({ role: 'user' as const, content: { type: 'text' as const, text } });

  /** A prompts/get result: the messages, then, once the copy is more than 72 hours old, a dated note that it may be out of date. */
  const promptResult = (messages: ReturnType<typeof userText>[]) => {
    const f = freshness(model, now());
    return { messages: f.stale ? [...messages, userText(stalePromptNote(f.checkedAt))] : messages };
  };

  server.registerPrompt(
    'local_howl_services_and_pricing',
    {
      ...skillMeta(PRICING_SKILL, 'Local Howl services and pricing'),
      argsSchema: z.object({ question: z.string().max(500).optional().describe("The user's question.") }),
    },
    ({ question }) => promptResult([userText(promptBody(PRICING_SKILL)), ...(question ? [userText(question)] : [])]),
  );

  server.registerPrompt('local_howl_free_consultation', { ...skillMeta(CONSULTATION_SKILL, 'Start with a free Local Howl consultation') }, () =>
    promptResult([userText(promptBody(CONSULTATION_SKILL))]),
  );

  server.registerPrompt(
    'local_howl_case_studies',
    {
      ...skillMeta(CASE_STUDIES_SKILL, 'Quote Local Howl case studies correctly'),
      argsSchema: z.object({ industry: z.string().max(100).optional().describe('An industry, such as roofing or HVAC.') }),
    },
    ({ industry }) => promptResult([userText(promptBody(CASE_STUDIES_SKILL)), ...(industry ? [userText(`Industry: ${industry}`)] : [])]),
  );

  return server;
}
