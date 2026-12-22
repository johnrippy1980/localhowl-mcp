/**
 * The site model the tools answer from: the parsed snapshot plus everything
 * that depends on the clock (staleness, whether pricing may be stated, which
 * pages are withheld). Built once per snapshot; the clock is read per call.
 */

import MiniSearch from 'minisearch';

import type { PageRecord, SkillRecord, Snapshot } from './data.js';
import { CONTACT_PAGE_URL, LLMS_TXT_URL, PRICING_PAGE_URL, SITE_ORIGIN, STALE_AFTER_MS, WITHHOLD_AFTER_MS } from './identity.js';
import {
  candidateStatements,
  CASE_STUDIES_SKILL,
  CONSULTATION_SKILL,
  evaluatePricingGuard,
  PRICING_PAGE_ID,
  PRICING_SKILL,
  scanPage,
  type PriceScan,
  type PricingGuard,
} from './pricing.js';
import { hoursFromContactBullet, parseLlmsTxt, parseSkill, type ParsedLlms, type ParsedSkill, type SectionId } from './site.js';

export interface PageModel extends PageRecord {
  scan: PriceScan;
}

export interface SkillModel {
  record: SkillRecord;
  parsed: ParsedSkill;
}

export interface BusinessInfo {
  name: string;
  legalName?: string;
  url?: string;
  telephone?: string;
  email?: string;
  address?: string;
  openingHours: string[];
  areaServed: string[];
  sameAs: string[];
  googleBusinessProfile?: string;
  services: { name: string; description?: string }[];
}

export interface SiteModel {
  snapshot: Snapshot;
  llms: ParsedLlms;
  guard: PricingGuard;
  /** Sentences the price scan treats as approved (the skill's "Say exactly"). */
  approvedSentences: string[];
  business: BusinessInfo | null;
  hoursNote?: string;
  skills: Map<string, SkillModel>;
  pages: PageModel[];
  byId: Map<string, PageModel>;
  /** Pages named in the llms.txt instructions (for list_pages section "key"). */
  keyIds: Set<string>;
  checkedAtMs: number;
  search: MiniSearch<SearchDoc>;
}

interface SearchDoc {
  id: string;
  title: string;
  description: string;
  body: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const arr = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

function businessNode(catalog: unknown): Record<string, unknown> | null {
  for (const e of arr((catalog as { entries?: unknown })?.entries)) {
    const entry = e as { type?: string; data?: Record<string, unknown> };
    if (entry.type === 'application/ld+json' && entry.data && typeof entry.data === 'object') return entry.data;
  }
  return null;
}

/** Reads the LocalBusiness JSON-LD node the AI catalog embeds (the same node the site's schema graph prints). */
export function businessFromCatalog(catalog: unknown): BusinessInfo | null {
  const n = businessNode(catalog);
  const name = str(n?.name);
  if (!n || !name) return null;
  const addr = n.address as Record<string, unknown> | undefined;
  const address = addr
    ? [str(addr.streetAddress), str(addr.addressLocality), [str(addr.addressRegion), str(addr.postalCode)].filter(Boolean).join(' '), str(addr.addressCountry)]
        .filter(Boolean)
        .join(', ')
    : undefined;
  const openingHours = arr(n.openingHoursSpecification).flatMap((s) => {
    const spec = s as Record<string, unknown>;
    const days = arr(spec.dayOfWeek)
      .map((d) => String(d).replace(/^.*[/#:]/, ''))
      .join(', ');
    const opens = str(spec.opens)?.replace(/^(\d\d?:\d\d):\d\d$/, '$1');
    const closes = str(spec.closes)?.replace(/^(\d\d?:\d\d):\d\d$/, '$1');
    return opens && closes ? [`${days ? `${days} ` : ''}${opens}-${closes}`] : [];
  });
  const areaServed = arr(n.areaServed)
    .map((a) => (a && typeof a === 'object' ? str((a as Record<string, unknown>).name) : str(a)))
    .filter((x): x is string => Boolean(x));
  const sameAs = arr(n.sameAs).map(str).filter((x): x is string => Boolean(x));
  const catalogNode = n.hasOfferCatalog as Record<string, unknown> | undefined;
  const services = arr(catalogNode?.itemListElement).flatMap((o) => {
    const item = (o as Record<string, unknown>).itemOffered as Record<string, unknown> | undefined;
    const sName = str(item?.name);
    if (!sName) return [];
    const description = str(item?.description);
    return [{ name: sName, ...(description ? { description } : {}) }];
  });
  const info: BusinessInfo = { name, openingHours, areaServed, sameAs, services };
  const legalName = str(n.legalName);
  const url = str(n.url);
  const telephone = str(n.telephone);
  const email = str(n.email)?.replace(/^mailto:/i, '');
  const gbp = str(n.hasMap);
  if (legalName) info.legalName = legalName;
  if (url) info.url = url;
  if (telephone) info.telephone = telephone;
  if (email) info.email = email;
  if (address) info.address = address;
  if (gbp) info.googleBusinessProfile = gbp;
  return info;
}

/** www.localhowl.com page ids named in the llms.txt instruction bullets, plus the home page. */
function keyIdsFrom(instructions: string[], ids: Set<string>): Set<string> {
  const out = new Set<string>();
  if (ids.has('/')) out.add('/');
  for (const m of instructions.join('\n').matchAll(/https:\/\/www\.localhowl\.com(\/[a-z0-9/_.-]*)?/gi)) {
    let path = (m[1] ?? '/').replace(/[.,;)]+$/, '');
    if (path === '/index.md') path = '/';
    if (path.endsWith('.md')) path = path.slice(0, -3);
    if (path.length > 1) path = path.replace(/\/+$/, '');
    if (ids.has(path)) out.add(path);
  }
  return out;
}

/** Markdown body without the "# Title", "> description" and "Canonical:" header lines. */
export function bodyOf(text: string): string {
  return text
    .split('\n')
    .filter((line, i) => !(i < 12 && (line.startsWith('Canonical: ') || (i === 0 && line.startsWith('# ')))))
    .join('\n');
}

export function buildModel(snapshot: Snapshot): SiteModel {
  const llms = parseLlmsTxt(snapshot.llmsTxt.text);
  const guard = evaluatePricingGuard(llms, snapshot.skills);
  const approvedSentences = guard.ok ? [...guard.statements] : candidateStatements(snapshot.skills);

  const skills = new Map<string, SkillModel>();
  for (const record of snapshot.skills) skills.set(record.name, { record, parsed: parseSkill(record.text) });

  const pages: PageModel[] = snapshot.pages.map((p) => ({ ...p, scan: scanPage(p, approvedSentences) }));
  const byId = new Map(pages.map((p) => [p.id, p]));

  const search = new MiniSearch<SearchDoc>({
    fields: ['title', 'description', 'body'],
    storeFields: [],
    searchOptions: { boost: { title: 3, description: 2 }, prefix: true, fuzzy: 0.15, combineWith: 'OR' },
  });
  // Pages that state Local Howl fees are indexed by title only, so a search
  // on a fee never points at the text that states it.
  search.addAll(
    pages.map((p) => {
      const indexable = p.scan.cls !== 'fees' && p.id !== PRICING_PAGE_ID;
      return { id: p.id, title: p.title, description: indexable ? (p.description ?? '') : '', body: indexable ? bodyOf(p.text) : '' };
    }),
  );

  const hoursNote = hoursFromContactBullet(llms.instructions);
  return {
    snapshot,
    llms,
    guard,
    approvedSentences,
    business: businessFromCatalog(snapshot.aiCatalog.json),
    ...(hoursNote ? { hoursNote } : {}),
    skills,
    pages,
    byId,
    keyIds: keyIdsFrom(llms.instructions, new Set(byId.keys())),
    checkedAtMs: Date.parse(snapshot.checked.checkedAt),
    search,
  };
}

// ---------- Clock-dependent state ----------

export interface Freshness {
  checkedAt: string;
  stale: boolean;
  /** Older than 7 days: pricing and contact details are withheld. */
  expired: boolean;
  ageHours: number;
}

export function freshness(model: SiteModel, nowMs: number): Freshness {
  const age = Math.max(0, nowMs - model.checkedAtMs);
  return {
    checkedAt: model.snapshot.checked.checkedAt,
    stale: age > STALE_AFTER_MS,
    expired: age > WITHHOLD_AFTER_MS,
    ageHours: Math.round(age / 360_000) / 10,
  };
}

export type PricingState =
  | { available: true; statements: [string, string]; rule: string }
  | { available: false; reason: 'guard_failed' | 'snapshot_older_than_7_days'; detail: string };

export function pricingState(model: SiteModel, nowMs: number): PricingState {
  if (!model.guard.ok) return { available: false, reason: 'guard_failed', detail: model.guard.detail };
  if (freshness(model, nowMs).expired) return { available: false, reason: 'snapshot_older_than_7_days', detail: 'The copy of the site is more than 7 days old.' };
  return { available: true, statements: model.guard.statements, rule: model.guard.rule };
}

/**
 * Why a page's text is withheld, or null when it may be returned: pages that
 * state Local Howl prices or fees in other words are always withheld, pages
 * that only repeat the approved price are withheld while pricing is.
 */
export function withheldReason(page: PageModel, pricing: PricingState): 'states_prices' | null {
  if (page.id === PRICING_PAGE_ID || page.scan.cls === 'fees') return 'states_prices';
  if (page.scan.cls === 'approved' && !pricing.available) return 'states_prices';
  return null;
}

/** The llms.txt Prices bullet as the server may repeat it right now. */
export const WITHHELD_PRICES_BULLET = `Prices: not available from this server right now. See ${PRICING_PAGE_URL}.`;

/** llms.txt instruction bullets, with the Prices bullet replaced while pricing is withheld. */
export function agentInstructions(model: SiteModel, pricing: PricingState): string[] {
  return model.llms.instructions.map((b) => (b.startsWith('Prices:') && !pricing.available ? WITHHELD_PRICES_BULLET : b));
}

export const SECTION_IDS: SectionId[] = ['pages', 'posts', 'case_studies'];

export const SOURCE = {
  llmsTxt: LLMS_TXT_URL,
  pricingPage: PRICING_PAGE_URL,
  contactPage: CONTACT_PAGE_URL,
  site: `${SITE_ORIGIN}/`,
};

export { CASE_STUDIES_SKILL, CONSULTATION_SKILL, PRICING_SKILL };
