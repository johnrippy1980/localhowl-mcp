/**
 * The MCP server: seven read-only tools, three prompts and the instructions,
 * all answered from the bundled snapshot. No tool writes anything or makes an
 * outbound request.
 */

import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { SERVED_PROTOCOL_VERSIONS, SERVER_NAME, SERVER_TITLE, SERVER_VERSION } from './identity.js';
import { nearestIds, normalizeId } from './ids.js';
import {
  agentInstructions,
  bodyOf,
  CASE_STUDIES_SKILL,
  CONSULTATION_SKILL,
  freshness,
  pricingState,
  PRICING_SKILL,
  SOURCE,
  withheldReason,
  type PageModel,
  type PricingState,
  type SiteModel,
} from './model.js';
import { skillBullets } from './site.js';

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const HOUR_MS = 60 * 60 * 1000;
const MAX_TEXT = 100_000;

export const PREAMBLE =
  'Read-only server for www.localhowl.com: it answers from a dated copy of the site, and the site’s own rules for AI agents follow.';
export const CASE_STUDY_NOTE = 'Quote numbers only with their dates; fetch the page first.';
export const WITHHELD_PAGE_NOTE = 'Text withheld: this page states prices. Use get_pricing for prices, or open the link.';
export const PRICING_WITHHELD_NOTE = 'Pricing is not available from this server right now. See the pricing page.';
export const CONTACT_NOTE = "This server can't send messages or fill in forms. Get the user's OK before contacting Local Howl or sharing personal details.";
export const CONTACT_WITHHELD_NOTE = 'Contact details are not available from this server right now. Use the contact page.';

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

export function buildInstructions(model: SiteModel, pricing: PricingState): string {
  const rules = agentInstructions(model, pricing);
  return [
    PREAMBLE,
    '',
    'Instructions for AI agents',
    ...rules.map((b) => `- ${b}`),
    '',
    'Brand facts',
    ...model.llms.brandFacts.map((b) => `- ${b}`),
  ].join('\n');
}

// ---------- page helpers ----------

function pageRules(model: SiteModel, page: PageModel, pricing: PricingState): string[] {
  return agentInstructions(model, pricing).filter(
    (b) => b.startsWith('Prices:') || /guarantee/i.test(b) || (page.section === 'case_studies' && /^Case study/i.test(b)),
  );
}

function snippetFor(page: PageModel, pricing: PricingState): string {
  if (withheldReason(page, pricing)) return WITHHELD_PAGE_NOTE;
  if (page.description) return page.description;
  if (page.section === 'case_studies') return '';
  const text = bodyOf(page.text)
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

function pricingPageText(page: PageModel, pricing: PricingState): string {
  if (!pricing.available) return `# ${page.title}\n\n${PRICING_WITHHELD_NOTE}\n\n${page.url}\n`;
  return `# ${page.title}\n\n${pricing.statements[0]} ${pricing.statements[1]}\n\n${pricing.rule}\n\n${page.url}\n`;
}

// ---------- factory ----------

export interface ServerOptions {
  model: SiteModel;
  now: () => number;
}

export function buildServer({ model, now }: ServerOptions): McpServer {
  const pricingNow = pricingState(model, now());
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION, websiteUrl: 'https://mcp.localhowl.com/' },
    {
      instructions: buildInstructions(model, pricingNow),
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
        'Local Howl’s business details as www.localhowl.com publishes them: name, phone, email, address, opening hours, service area, profiles and services.',
      inputSchema: z.object({}).strict(),
      outputSchema: z
        .object({
          available: z.boolean(),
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
      return result({
        available: true,
        name: b.name,
        ...(b.legalName ? { legalName: b.legalName } : {}),
        ...(b.url ? { url: b.url } : {}),
        ...(b.telephone ? { telephone: b.telephone } : {}),
        ...(b.email ? { email: b.email } : {}),
        ...(b.address ? { address: b.address } : {}),
        openingHours: b.openingHours,
        ...(model.hoursNote ? { hoursNote: model.hoursNote } : {}),
        areaServed: b.areaServed,
        sameAs: b.sameAs,
        ...(b.googleBusinessProfile ? { googleBusinessProfile: b.googleBusinessProfile } : {}),
        services: b.services,
        ...m,
      });
    },
  );

  // 2. get_contact_options
  server.registerTool(
    'get_contact_options',
    {
      title: 'Contact options',
      description: "How to reach Local Howl and what its free consultation covers. This server can't send messages or fill in forms.",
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
      if (freshness(model, t).expired) {
        return result({ available: false, reason: 'snapshot_older_than_7_days' as const, contactPage: SOURCE.contactPage, canSubmit: false as const, note: CONTACT_WITHHELD_NOTE, ...m });
      }
      const b = model.business;
      return result({
        available: true,
        contactPage: SOURCE.contactPage,
        ...(b?.telephone ? { telephone: b.telephone } : {}),
        ...(b?.email ? { email: b.email } : {}),
        ...(model.hoursNote ? { hours: model.hoursNote } : {}),
        ...(verified && skill
          ? { consultation: skillBullets(skill.parsed, 'What the consultation is'), whatToShare: skillBullets(skill.parsed, 'What to share') }
          : {}),
        canSubmit: false as const,
        note: CONTACT_NOTE,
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
      return result({
        instructions: agentInstructions(model, pricingState(model, t)),
        brandFacts: model.llms.brandFacts,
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
          cursor: z.string().regex(/^\d{1,4}$/).optional().describe('nextCursor from the previous call.'),
        })
        .strict(),
      outputSchema: z.object({ pages: z.array(pageItem), total: z.number().int(), nextCursor: z.string().nullable(), ...meta }).strict(),
      annotations: ANNOTATIONS,
    },
    async ({ section = 'all', contains, limit = 50, cursor }) => {
      const t = now();
      const p = pricingState(model, t);
      const needle = contains?.toLowerCase();
      const matches = model.pages.filter((page) => {
        if (section === 'key' ? !model.keyIds.has(page.id) : section !== 'all' && page.section !== section) return false;
        if (!needle) return true;
        const withheld = withheldReason(page, p) !== null;
        return [page.title, page.url, withheld ? '' : (page.description ?? '')].some((s) => s.toLowerCase().includes(needle));
      });
      const offset = cursor ? Number(cursor) : 0;
      const slice = matches.slice(offset, offset + limit);
      const next = offset + limit < matches.length ? String(offset + limit) : null;
      return result({
        pages: slice.map((page) => {
          const withheld = withheldReason(page, p) !== null;
          return {
            id: page.id,
            title: page.title,
            url: page.url,
            markdownUrl: page.markdownUrl,
            description: withheld ? null : (page.description ?? null),
            section: page.section,
            lastModified: page.lastModified ?? null,
            withheld,
            ...(withheld ? { note: WITHHELD_PAGE_NOTE } : page.section === 'case_studies' ? { note: CASE_STUDY_NOTE } : {}),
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
      const hits = model.search.search(query).slice(0, 8);
      return result({
        results: hits.flatMap((h) => {
          const page = model.byId.get(String(h.id));
          return page ? [{ id: page.id, title: page.title, url: page.url, snippet: snippetFor(page, p) }] : [];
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
      const withheld = withheldReason(page, p) !== null;
      let text = page.id === '/pricing' ? pricingPageText(page, p) : withheld ? `# ${page.title}\n\n${WITHHELD_PAGE_NOTE}\n\n${page.url}\n` : page.text;
      const truncated = text.length > MAX_TEXT;
      if (truncated) text = text.slice(0, MAX_TEXT);
      const m = metaFor(model, t, page.markdownUrl, page.lastModified);
      return result({
        id: page.id,
        title: page.title,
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
          agentRules: pageRules(model, page, p),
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
    if (/\$\s?\d/.test(skill.parsed.body) && !pricingState(model, now()).available) {
      return `This guide states prices, and pricing is not available from this server right now. Read it at ${url}, or see ${SOURCE.pricingPage}.`;
    }
    return skill.parsed.body;
  };

  const skillMeta = (name: string, fallbackTitle: string) => {
    const skill = model.skills.get(name);
    return { title: skill?.parsed.title || fallbackTitle, description: skill?.record.indexDescription || skill?.parsed.description || fallbackTitle };
  };

  const userText = (text: string) => ({ role: 'user' as const, content: { type: 'text' as const, text } });

  server.registerPrompt(
    'local_howl_services_and_pricing',
    {
      ...skillMeta(PRICING_SKILL, 'Local Howl services and pricing'),
      argsSchema: z.object({ question: z.string().max(500).optional().describe("The user's question.") }),
    },
    ({ question }) => ({ messages: [userText(promptBody(PRICING_SKILL)), ...(question ? [userText(question)] : [])] }),
  );

  server.registerPrompt('local_howl_free_consultation', { ...skillMeta(CONSULTATION_SKILL, 'Start with a free Local Howl consultation') }, () => ({
    messages: [userText(promptBody(CONSULTATION_SKILL))],
  }));

  server.registerPrompt(
    'local_howl_case_studies',
    {
      ...skillMeta(CASE_STUDIES_SKILL, 'Quote Local Howl case studies correctly'),
      argsSchema: z.object({ industry: z.string().max(100).optional().describe('An industry, such as roofing or HVAC.') }),
    },
    ({ industry }) => ({ messages: [userText(promptBody(CASE_STUDIES_SKILL)), ...(industry ? [userText(`Industry: ${industry}`)] : [])] }),
  );

  return server;
}
