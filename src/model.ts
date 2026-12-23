/**
 * The site model the tools answer from: the parsed snapshot plus everything
 * that depends on the clock (staleness, whether pricing may be stated, which
 * pages are withheld, whether the phone and email may be given). Built once
 * per snapshot; the clock is read per call.
 */

import MiniSearch from 'minisearch';

import type { PageRecord, SkillRecord, Snapshot } from './data.js';
import { CONTACT_PAGE_URL, LLMS_TXT_URL, PRICING_PAGE_URL, SITE_ORIGIN, STALE_AFTER_MS, WITHHOLD_AFTER_MS } from './identity.js';
import {
  candidateStatements,
  CASE_STUDIES_SKILL,
  consultationProblem,
  CONSULTATION_SKILL,
  evaluatePricingGuard,
  hasBareTableNumber,
  mergeScans,
  MONEY,
  onlyApprovedAmounts,
  PRICING_PAGE_ID,
  PRICING_SKILL,
  REVIEWED_CLIENT_FIGURES,
  scanPage,
  scanText,
  TEXT_ID,
  type PriceClass,
  type PriceScan,
  type PricingGuard,
  type ReviewedFigure,
} from './pricing.js';
import {
  hoursFromContactBullet,
  parseLlmsTxt,
  parseSkill,
  phoneDigits,
  phoneNumbersIn,
  type ParsedLlms,
  type ParsedSkill,
  type SectionId,
} from './site.js';

export interface PageModel extends PageRecord {
  scan: PriceScan;
}

export interface SkillModel {
  record: SkillRecord;
  parsed: ParsedSkill;
  /** Price scan of the body (approved sentences removed) and the descriptions. */
  scan: PriceScan;
  /** Why the guide is withheld although its digest matches (the consultation guide quoting other price sentences). */
  problem?: string;
}

/** One piece of agent-facing text that is not a page, and how the price scan read it. */
export interface TextScan {
  /** The price scan and REVIEWED_CLIENT_FIGURES id: llms:bullet, llms:brand-fact, skill:<name> or catalog:service. */
  id: string;
  /** Where the text is, for people: "llms.txt brand fact 13". */
  where: string;
  text: string;
  scan: PriceScan;
  /** The llms.txt Prices bullet: checked by the pricing guard, never a finding. */
  prices?: true;
}

/**
 * Agent-facing text outside the pages that the price scan withholds on its
 * own: it has an amount other than the approved price, or states the approved
 * price where the scan cannot tell it is for GBP Lite alone (see
 * feeLineReason). Never by itself a
 * reason to fail the pricing guard (which reads the services-and-pricing guide
 * with 1.1.0's own scan and the reviewed dollar amounts).
 */
export interface TextFinding {
  id: string;
  where: string;
  /** The fee lines (see PriceScan.feeLines). */
  lines: string[];
}

/** One llms.txt bullet (an instruction or a brand fact) and how the price scan classed it. */
export interface RuleLine {
  text: string;
  cls: PriceClass;
  /** The Prices bullet: checked by the pricing guard, not by the scan. */
  prices?: true;
}

/** A catalog service as it may be served. */
export interface ServiceLine {
  name: string;
  description?: string;
  /** The description states the approved price: left out while pricing is withheld. */
  descriptionStatesPrice?: true;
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
  /** The pricing guard: 1.1.0's guard, its services-and-pricing guide check and the reviewed dollar amounts (see evaluatePricingGuard). */
  guard: PricingGuard;
  /** Sentences the price scan treats as approved (the skill's "Say exactly"). */
  approvedSentences: string[];
  business: BusinessInfo | null;
  hoursNote?: string;
  /** llms.txt instruction bullets with their price class. */
  instructions: RuleLine[];
  /** llms.txt brand facts with their price class. */
  brandFacts: RuleLine[];
  /** Catalog services: a name with an amount leaves the service out, a description with a fee line is dropped. */
  services: ServiceLine[];
  /** Every piece of agent-facing text that is not a page, with its price scan. */
  textScans: TextScan[];
  /** The text outside the pages with fee lines (withheld on its own; the Prices bullet is left to the guard). */
  textFindings: TextFinding[];
  /** The business phone (JSON-LD telephone) as a regex source matching any formatting, or null. */
  phonePattern: string | null;
  /** The business email (JSON-LD email) or any @localhowl.com address, as a regex source. */
  emailPattern: string;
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

// ---------- Contact details ----------

/**
 * What replaces the business phone and emails once the copy is over 7 days
 * old, in every result: page text and titles, search snippets, list_pages
 * descriptions, the guides and their prompt titles and descriptions, the
 * catalog services, the llms.txt bullets and brand facts, and the hours text
 * of the Contact bullet wherever it is served. Address and hours are kept.
 */
export const CONTACT_PLACEHOLDER = `[phone or email withheld; see ${CONTACT_PAGE_URL}]`;

const PHONE_SEPARATORS = '[\\s().\\-\\u2010-\\u2015\\u2212/]{0,3}';
/** Any @localhowl.com address. */
const EMAIL_SOURCE = '[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)*localhowl\\.com\\b';

/** The business email (JSON-LD email, which may be on another domain) or any @localhowl.com address, as a regex source. */
export function emailPatternFor(email: string | undefined): string {
  const address = email?.trim().replace(/^mailto:/i, '');
  if (!address || !address.includes('@')) return EMAIL_SOURCE;
  return `(?:${address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${EMAIL_SOURCE})`;
}

/**
 * A regex source matching a phone number written with any separators,
 * parentheses or a leading +1, from its digits ("+1-856-280-9614" matches
 * "(856) 280-9614", "+1 856 280 9614", "tel:+18562809614", "856.280.9614").
 */
export function phonePatternFor(phone: string): string | null {
  const digits = phoneDigits(phone);
  if (digits.length < 7) return null;
  const body = digits.split('').join(PHONE_SEPARATORS);
  const country = digits.length === 10 ? `(?:(?:\\+\\s?)?1${PHONE_SEPARATORS})?` : '(?:\\+\\s?)?';
  return `(?<!\\d)${country}\\(?${body}(?!\\d)`;
}

/** True when the text has the business phone or email (by default: any @localhowl.com address). */
export function hasContactDetails(text: string, phonePattern: string | null, emailPattern: string = EMAIL_SOURCE): boolean {
  return new RegExp(emailPattern, 'i').test(text) || (phonePattern !== null && new RegExp(phonePattern).test(text));
}

/**
 * Replaces the business phone and email (by default: any @localhowl.com
 * address) with CONTACT_PLACEHOLDER. A Markdown link to one of them (tel:,
 * mailto:) is replaced whole. Addresses and hours are left as they are.
 */
export function redactContactDetails(text: string, phonePattern: string | null, emailPattern: string = EMAIL_SOURCE): string {
  let out = text.replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (link, label: string, href: string) =>
    hasContactDetails(label, phonePattern, emailPattern) || hasContactDetails(href, phonePattern, emailPattern) ? CONTACT_PLACEHOLDER : link,
  );
  out = out.replace(new RegExp(emailPattern, 'gi'), CONTACT_PLACEHOLDER);
  if (phonePattern !== null) out = out.replace(new RegExp(phonePattern, 'g'), CONTACT_PLACEHOLDER);
  return out;
}

// ---------- Build ----------

/** Per-term options: prefix search only for terms of 3+ characters, fuzzy only for 5+; 1- and 2-character terms match exactly. */
const SEARCH_OPTIONS = {
  boost: { title: 3, description: 2 },
  prefix: (term: string) => term.length >= 3,
  fuzzy: (term: string) => (term.length >= 5 ? 0.15 : false),
  combineWith: 'OR' as const,
};

/** Runs of single letters joined by "-", ".", "/" or "&" ("E-E-A-T", "Q&A", "A/B", "U.S."): one word. */
const LETTER_RUN = /(?<![\p{L}\p{M}\p{N}])\p{L}(?:[-./&‐-―]\p{L})+(?![\p{L}\p{M}\p{N}])/gu;

/**
 * The words of a text, for the search index and for queries alike: runs of
 * single letters joined ("E-E-A-T" is "EEAT"), then split on anything that
 * is not a letter or digit.
 */
export function searchTokens(text: string): string[] {
  return text
    .replace(LETTER_RUN, (run) => run.replace(/[^\p{L}]/gu, ''))
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

export interface BuildOptions {
  /** The reviewed figures the price scan honours (default REVIEWED_CLIENT_FIGURES). */
  reviewed?: readonly ReviewedFigure[];
}

export function buildModel(snapshot: Snapshot, options: BuildOptions = {}): SiteModel {
  const reviewed = options.reviewed ?? REVIEWED_CLIENT_FIGURES;
  const llms = parseLlmsTxt(snapshot.llmsTxt.text);
  // 1.1.0's guard plus the reviewed dollar amounts: the price scan below never fails it.
  const guard = evaluatePricingGuard(
    llms,
    snapshot.skills,
    snapshot.pages.find((p) => p.id === PRICING_PAGE_ID),
    reviewed,
  );
  const approvedSentences = guard.ok ? [...guard.statements] : candidateStatements(snapshot.skills);

  // Fail-closed scan of the agent-facing text that is not a page. A fee line
  // withholds only that bullet, fact, guide (the services-and-pricing guide
  // included: its prompt becomes a link) or service description.
  const textScans: TextScan[] = [];
  const scanned = (id: string, where: string, text: string, prices = false): PriceScan => {
    const scan = scanText(id, text, approvedSentences, reviewed);
    textScans.push({ id, where, text, scan, ...(prices ? { prices: true as const } : {}) });
    return scan;
  };
  const ruleLines = (bullets: string[], id: string, label: string): RuleLine[] =>
    bullets.map((text, i) => {
      const prices = id === TEXT_ID.bullet && text.startsWith('Prices:');
      const { cls } = scanned(id, `llms.txt ${label} ${i + 1}${prices ? ' (Prices bullet)' : ''}`, text, prices);
      return prices ? { text, cls: 'none', prices: true } : { text, cls };
    });
  const instructions = ruleLines(llms.instructions, TEXT_ID.bullet, 'instruction');
  const brandFacts = ruleLines(llms.brandFacts, TEXT_ID.brandFact, 'brand fact');

  const skills = new Map<string, SkillModel>();
  for (const record of snapshot.skills) {
    const parsed = parseSkill(record.text);
    const id = TEXT_ID.skill(record.name);
    const scan = mergeScans([
      scanned(id, `skill ${record.name} (body)`, parsed.body),
      scanned(id, `skill ${record.name} (index description)`, record.indexDescription),
      scanned(id, `skill ${record.name} (front matter description)`, parsed.description),
    ]);
    const problem = record.name === CONSULTATION_SKILL ? consultationProblem(record, approvedSentences) : null;
    skills.set(record.name, { record, parsed, scan, ...(problem ? { problem } : {}) });
  }

  const business = businessFromCatalog(snapshot.aiCatalog.json);
  const services: ServiceLine[] = [];
  for (const s of business?.services ?? []) {
    // A service whose name carries an amount is left out.
    if (scanned(TEXT_ID.service, `catalog service "${s.name}" (name)`, s.name).dollarLines.length) continue;
    const cls = s.description ? scanned(TEXT_ID.service, `catalog service "${s.name}" (description)`, s.description).cls : 'none';
    services.push({
      name: s.name,
      ...(s.description && cls !== 'fees' ? { description: s.description } : {}),
      ...(cls === 'approved' ? { descriptionStatesPrice: true as const } : {}),
    });
  }

  const textFindings: TextFinding[] = textScans
    .filter((t) => !t.prices && t.scan.cls === 'fees')
    .map((t) => ({ id: t.id, where: t.where, lines: t.scan.feeLines }));

  const pages: PageModel[] = snapshot.pages.map((p) => ({ ...p, scan: scanPage(p, approvedSentences, reviewed) }));
  const byId = new Map(pages.map((p) => [p.id, p]));

  const search = new MiniSearch<SearchDoc>({
    fields: ['title', 'description', 'body'],
    storeFields: [],
    tokenize: searchTokens,
    searchOptions: SEARCH_OPTIONS,
  });
  // Pages that state other prices are indexed by title only (a neutral title
  // when it carries an amount), so a search never points at that text.
  search.addAll(
    pages.map((p) => {
      const indexable = p.scan.cls !== 'fees' && p.id !== PRICING_PAGE_ID;
      return {
        id: p.id,
        title: indexable ? p.title : shownTitle(p, true),
        description: indexable ? (p.description ?? '') : '',
        body: indexable ? bodyOf(p.text) : '',
      };
    }),
  );

  const hours = hoursFromContactBullet(llms.instructions);
  const hoursNote = hours && !MONEY.test(hours) ? hours : undefined;
  const contactBullet = llms.instructions.find((b) => b.startsWith('Contact:')) ?? '';
  const phone = business?.telephone ?? phoneNumbersIn(contactBullet)[0];
  return {
    snapshot,
    llms,
    guard,
    approvedSentences,
    business,
    ...(hoursNote ? { hoursNote } : {}),
    instructions,
    brandFacts,
    services,
    textScans,
    textFindings,
    phonePattern: phone ? phonePatternFor(phone) : null,
    emailPattern: emailPatternFor(business?.email),
    skills,
    pages,
    byId,
    keyIds: keyIdsFrom(llms.instructions, new Set(byId.keys())),
    checkedAtMs: Date.parse(snapshot.checked.checkedAt),
    search,
  };
}

/**
 * Why the price scan withholds a fee line, for people:
 * - it has an amount other than the approved price;
 * - or its only currency amount is the approved price and it is a table row
 *   with another number ("| GBP Lite | $1,200 | 50 |"): in a price table the
 *   scan reads that number as an amount, so the wording names the row, not
 *   one cause (the number, or the price's column);
 * - or its only amount is the approved price, stated where the scan cannot
 *   tell it is for GBP Lite alone (another plan, several plans or same-price
 *   wording next to it).
 */
export function feeLineReason(line: string, approvedSentences: readonly string[]): string {
  if (!onlyApprovedAmounts(line, approvedSentences)) return 'has an amount other than the approved price';
  return hasBareTableNumber(line)
    ? 'is a table row with the approved price and another number, and the price scan does not clear the row'
    : 'states the approved price where the price scan cannot tell it is for GBP Lite alone';
}

/**
 * One warning per fee line in text that is not a page. The snapshot script
 * prints them and, when the pricing guard passes, still exits 0: the server
 * withholds that text itself. (The guard does not read these lines; it reads
 * the services-and-pricing guide with 1.1.0's scan and its own check.)
 */
export function textFindingWarnings(model: SiteModel): string[] {
  return model.textFindings.flatMap((f) =>
    f.lines.map((line) => `warning: ${f.where} [${f.id}] ${feeLineReason(line, model.approvedSentences)}; the server withholds it: ${line.replace(/\s+/g, ' ').trim()}`),
  );
}

/**
 * One warning per guide the server withholds for a reason other than an
 * amount: a guide that does not match its index digest, and the consultation
 * guide quoting price sentences other than the approved ones. The snapshot
 * script prints them and still exits 0: the server withholds that guide (and,
 * for the consultation guide, its get_contact_options bullets) itself.
 */
export function guideWarnings(model: SiteModel): string[] {
  const out: string[] = [];
  for (const [name, skill] of model.skills) {
    const id = TEXT_ID.skill(name);
    if (!skill.record.verified) {
      out.push(`warning: skill ${name} [${id}] does not match its index digest (${skill.record.digest}, index ${skill.record.expectedDigest}); the server withholds the guide`);
    }
    if (skill.problem) out.push(`warning: ${skill.problem} [${id}]; the server withholds the guide`);
  }
  return out;
}

/**
 * Every line a REVIEWED_CLIENT_FIGURES entry with this id could match today:
 * the page's text, title and description lines for a page id, or the lines
 * of the text that is not a page (TEXT_ID). Empty for an unknown id.
 */
export function reviewableLines(model: SiteModel, id: string): string[] {
  const page = model.byId.get(id);
  if (page) return [...page.text.split('\n'), page.title, ...(page.description ?? '').split('\n')];
  return model.textScans.filter((t) => t.id === id).flatMap((t) => t.text.split('\n'));
}

// ---------- Search ----------

/** Most distinct terms a search query keeps. */
export const MAX_QUERY_TERMS = 24;

/**
 * Search terms from a query: lowercase, runs of single letters joined
 * ("e-e-a-t" is "eeat", "q&a" is "qa"), split on anything that is not a
 * letter or digit, duplicates dropped, at most 24. 1- and 2-character terms
 * stay, as exact matches only.
 */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  for (const t of searchTokens(query.toLowerCase())) {
    if (terms.includes(t)) continue;
    terms.push(t);
    if (terms.length === MAX_QUERY_TERMS) break;
  }
  return terms;
}

/** Page ids matching the query, best first; none when no term is left. */
export function searchPages(model: SiteModel, query: string): string[] {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  return model.search.search(terms.join(' '), SEARCH_OPTIONS).map((h) => String(h.id));
}

// ---------- Clock-dependent state ----------

export interface Freshness {
  checkedAt: string;
  stale: boolean;
  /** Older than 7 days: pricing, the phone and the email are withheld. */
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

/** The page title to show: a withheld page whose title carries an amount shows its path instead. */
export function shownTitle(page: PageModel, withheld: boolean): string {
  return withheld && MONEY.test(page.title) ? page.id : page.title;
}

/** The llms.txt Prices bullet as the server may repeat it right now. */
export const WITHHELD_PRICES_BULLET = `Prices: not available from this server right now. See ${PRICING_PAGE_URL}.`;

/** Replaces an llms.txt bullet or brand fact that states an amount the server may not repeat. */
export const WITHHELD_LINE = `Not available from this server right now. See ${LLMS_TXT_URL}.`;

/**
 * The llms.txt Contact bullet once the copy is more than 7 days old: the
 * contact page and the hours (as servedHours gives them), without the phone or
 * email.
 */
export function contactWithheldBullet(hours: string | undefined): string {
  return `Contact: ${CONTACT_PAGE_URL}${hours ? `, ${hours}` : ''} (phone and email withheld: this copy of the site is more than 7 days old).`;
}

/**
 * The opening hours from the llms.txt Contact bullet (hoursFromContactBullet:
 * only the hours, found anywhere in it) as the server may give them right
 * now: once the copy is more than 7 days old (`expired`), with the business
 * phone and email replaced in case the hours text carries one.
 */
export function servedHours(model: SiteModel, expired: boolean): string | undefined {
  return model.hoursNote && expired ? redactContactDetails(model.hoursNote, model.phonePattern, model.emailPattern) : model.hoursNote;
}

export interface AgentRules {
  instructions: string[];
  brandFacts: string[];
}

/**
 * The llms.txt instruction bullets and brand facts as the server may repeat
 * them right now: the Prices bullet replaced while pricing is withheld, a
 * bullet with a fee line always replaced (one with the approved price while
 * pricing is withheld), and after 7 days the Contact bullet rebuilt from the
 * contact page and the hours (as servedHours gives them), and the business
 * phone and email replaced in every other bullet and brand fact (addresses
 * and hours stay).
 */
export function agentRules(model: SiteModel, nowMs: number): AgentRules {
  const pricing = pricingState(model, nowMs);
  const expired = freshness(model, nowMs).expired;
  const serve = (line: RuleLine): string => {
    let text = line.text;
    if (line.prices) {
      if (!pricing.available) text = WITHHELD_PRICES_BULLET;
    } else if (line.cls === 'fees' || (line.cls === 'approved' && !pricing.available)) {
      text = WITHHELD_LINE;
    }
    if (expired) {
      text = text.startsWith('Contact:') ? contactWithheldBullet(servedHours(model, true)) : redactContactDetails(text, model.phonePattern, model.emailPattern);
    }
    return text;
  };
  return { instructions: model.instructions.map(serve), brandFacts: model.brandFacts.map(serve) };
}

/**
 * Catalog services as the server may give them right now: a description that
 * states the approved price only while pricing is available, and once the
 * copy is more than 7 days old (`expired`) the business phone and email
 * replaced in names and descriptions.
 */
export function servedServices(model: SiteModel, pricing: PricingState, expired = false): { name: string; description?: string }[] {
  const shown = (text: string) => (expired ? redactContactDetails(text, model.phonePattern, model.emailPattern) : text);
  return model.services.map((s) => ({
    name: shown(s.name),
    ...(s.description && (pricing.available || !s.descriptionStatesPrice) ? { description: shown(s.description) } : {}),
  }));
}

export const SECTION_IDS: SectionId[] = ['pages', 'posts', 'case_studies'];

export const SOURCE = {
  llmsTxt: LLMS_TXT_URL,
  pricingPage: PRICING_PAGE_URL,
  contactPage: CONTACT_PAGE_URL,
  site: `${SITE_ORIGIN}/`,
};

export { CASE_STUDIES_SKILL, CONSULTATION_SKILL, PRICING_SKILL };
