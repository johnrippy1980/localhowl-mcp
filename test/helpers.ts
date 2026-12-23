import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createApp } from '../src/app.js';
import { loadSnapshot, type Snapshot } from '../src/data.js';
import { WITHHOLD_AFTER_MS } from '../src/identity.js';
import { buildModel, pricingState, redactContactDetails, SOURCE, WITHHELD_LINE, type BuildOptions, type SiteModel } from '../src/model.js';
import { candidateStatements, CASE_STUDIES_SKILL, CONSULTATION_SKILL, MONEY, PRICING_SKILL, TEXT_ID } from '../src/pricing.js';
import { skillBullets } from '../src/site.js';

export const BASE = 'http://localhost/mcp';
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/**
 * LH_REFRESH=1 (npm run test:refresh, used by the automatic snapshot refresh)
 * runs the suite on a copy of the site the snapshot script accepted (exit 0,
 * so the pricing guard passes on it). There a test may assert only:
 * - invariants that hold for any such copy: protocol, transport, the server
 *   card, schemas, no add-on fee in any output at 1 hour, 100 hours and 8
 *   days, get_pricing stating exactly the two approved sentences or nothing,
 *   nothing priced after 7 days, the contact rules, search cost and batch
 *   limits;
 * - expectations computed from the copy under test with the server's
 *   documented rules (the expected* helpers below), also with text planted in
 *   it.
 * Facts about today's copy (counts, ids, texts, top results, which guides are
 * served) run only in the normal suite (it.skipIf(REFRESH)). The pricing
 * guard's exact results are tested on a frozen copy of today's guard inputs
 * (test/fixtures.ts, test/guard.test.ts), never on data/, so they run in both
 * suites; on the copy under test a test asserts only what holds for any copy
 * the snapshot accepts (the guard fails on a planted other amount). A test whose
 * refresh-time assertions once failed on a copy the server handles correctly
 * also runs them on that copy, planted in the copy under test (REVIEW_PLANTS;
 * round-5 review R5-MCP-2).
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

export type Offer = { itemOffered: { name: string; description?: string } };
type CatalogJson = { entries: { type: string; data: { hasOfferCatalog: { itemListElement: Offer[] } } }[] };

/** The JSON-LD service offers in a snapshot's AI catalog (editable in place). */
export function businessServices(s: Snapshot): Offer[] {
  return (s.aiCatalog.json as CatalogJson).entries.find((e) => e.type === 'application/ld+json')!.data.hasOfferCatalog.itemListElement;
}

/**
 * The index of the first catalog service with no amount in its name or
 * description in this copy, so a test can plant text there without meeting a
 * finding of the copy's own (an automatic refresh may bring one).
 */
export function plainServiceIndex(m: SiteModel): number {
  const index = businessServices(m.snapshot).findIndex(({ itemOffered }) =>
    m.textScans.every((t) => t.id !== TEXT_ID.service || !t.where.startsWith(`catalog service "${itemOffered.name}" (`) || t.scan.dollarLines.length === 0),
  );
  if (index < 0) throw new Error('every catalog service in this copy has an amount');
  return index;
}

/**
 * A consultation-guide "say only:" line that quotes price sentences other
 * than this copy's approved ones but keeps its approved amount: the GBP Lite
 * sentence on another term ("6-month" for "12-month"), then the second
 * approved sentence. Built from the copy under test, so it brings no
 * unapproved amount whatever the price is (round-3 review R3-MCP-1).
 */
export function otherSayOnly(m: SiteModel): string {
  const [lite = '', second = ''] = m.approvedSentences;
  const changed = /\b12-month\b/.test(lite) ? lite.replace(/\b12-month\b/, '6-month') : `${lite.replace(/\.?$/, '')}, for one location.`;
  return `say only: "${changed}" and "${second}"`;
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

// ---------- Expectations computed from the copy under test (the server's documented rules) ----------

/** Older than 7 days: pricing, the phone and the email are withheld. */
const expiredAt = (ageMs: number) => ageMs > WITHHOLD_AFTER_MS;
/** Text as the server gives it at `ageMs`: after 7 days the copy's phone and email replaced. */
const shownAt = (m: SiteModel, text: string, ageMs: number) => (expiredAt(ageMs) ? redactContactDetails(text, m.phonePattern, m.emailPattern) : text);
/** Whether get_pricing states prices at `ageMs` (the guard passes and the copy is at most 7 days old). */
export const pricingAvailable = (m: SiteModel, ageMs: number) => pricingState(m, m.checkedAtMs + ageMs).available;

/**
 * A guide's prompt text (the first message of prompts/get) as the README's
 * rules give it: "not available" when the guide does not match its index
 * digest, has a fee line or quotes other price sentences; the "states prices"
 * text when it states the approved price while pricing is withheld; else its
 * body, with the phone and email replaced after 7 days.
 */
export function expectedGuideText(m: SiteModel, name: string, ageMs: number): string {
  const skill = m.skills.get(name);
  if (!skill || !skill.record.verified || skill.scan.cls === 'fees' || skill.problem) {
    return `This guide is not available from this server right now. Read it at ${skill?.record.url ?? SOURCE.llmsTxt}.`;
  }
  if (skill.scan.cls === 'approved' && !pricingAvailable(m, ageMs)) {
    return `This guide states prices, and pricing is not available from this server right now. Read it at ${skill.record.url}, or see ${SOURCE.pricingPage}.`;
  }
  return shownAt(m, skill.parsed.body, ageMs);
}

/** A prompt's title and description in prompts/list: the guide's title and description, the fallback where one carries an amount, the phone and email replaced after 7 days. */
export function expectedPromptMeta(m: SiteModel, name: string, fallback: string, ageMs: number): { title: string; description: string } {
  const skill = m.skills.get(name);
  const title = skill?.parsed.title || fallback;
  const description = skill?.record.indexDescription || skill?.parsed.description || fallback;
  return { title: shownAt(m, MONEY.test(title) ? fallback : title, ageMs), description: shownAt(m, MONEY.test(description) ? fallback : description, ageMs) };
}

/** get_business_info services: a description that states the approved price only while pricing is available (a fee line drops it at model build), the phone and email replaced after 7 days. */
export function expectedServices(m: SiteModel, ageMs: number): { name: string; description?: string }[] {
  const available = pricingAvailable(m, ageMs);
  return m.services.map((s) => ({
    name: shownAt(m, s.name, ageMs),
    ...(s.description && (available || !s.descriptionStatesPrice) ? { description: shownAt(m, s.description, ageMs) } : {}),
  }));
}

/** get_contact_options consultation bullets: none from a guide the server withholds; while pricing is withheld, bullets with an amount are left out; the phone and email replaced after 7 days. */
export function expectedConsultation(m: SiteModel, ageMs: number): string[] | undefined {
  const skill = m.skills.get(CONSULTATION_SKILL);
  if (!skill || !skill.record.verified || skill.scan.cls === 'fees' || skill.problem) return undefined;
  const available = pricingAvailable(m, ageMs);
  return skillBullets(skill.parsed, 'What the consultation is')
    .filter((b) => available || !MONEY.test(b))
    .map((b) => shownAt(m, b, ageMs));
}

/** An llms.txt instruction bullet as get_agent_rules gives it up to 7 days: replaced when it has a fee line, or states the approved price while pricing is withheld. */
export function expectedBullet(m: SiteModel, startsWith: string, ageMs: number): string | undefined {
  const line = m.instructions.find((l) => l.text.startsWith(startsWith));
  if (!line) return undefined;
  if (line.prices) return line.text;
  return line.cls === 'fees' || (line.cls === 'approved' && !pricingAvailable(m, ageMs)) ? WITHHELD_LINE : line.text;
}

// ---------- The round-5 review's copies, planted in the copy under test ----------

const appendLine = (text: string, line: string) => `${text.replace(/\n*$/, '')}\n${line}\n`;
const skillIn = (s: Snapshot, name: string) => s.skills.find((k) => k.name === name);
/** The GBP Lite sentence the copy's services-and-pricing guide says to say exactly. */
const liteSentence = (s: Snapshot) => candidateStatements(s.skills)[0] ?? 'GBP Lite is $1,200 a month on a 12-month agreement.';

/** Appends `addition` to the first bullet under a guide's "## <heading>" (adds the section when there is none). */
function addToFirstBullet(text: string, heading: string, addition: string): string {
  const lines = text.split('\n');
  const h = lines.findIndex((l) => l.trim() === `## ${heading}`);
  const b = h < 0 ? -1 : lines.findIndex((l, i) => i > h && (l.startsWith('- ') || l.startsWith('## ')));
  if (b > h && lines[b].startsWith('- ')) lines[b] = `${lines[b]} ${addition}`;
  else lines.push('', `## ${heading}`, `- ${addition}`);
  return lines.join('\n');
}

/**
 * The copies of the site the round-5 review ran through the refresh workflow
 * where test:refresh failed although the server handled them as designed
 * (R5-MCP-2), as edits to the copy under test (as the site would publish them:
 * a guide edit keeps its index digest in step).
 */
export const REVIEW_PLANTS = {
  /** n8: the case-studies guide quotes a dollar figure of its own, so the server withholds that guide. */
  n8(s: Snapshot): void {
    const skill = skillIn(s, CASE_STUDIES_SKILL);
    if (skill) {
      skill.text = appendLine(
        skill.text,
        '- Huntington Learning Center: Semrush puts paid-search costs for the tracked tutoring searches at $6.52 to $13.98 per click (estimates, not results). Source: /case-studies/huntington-learning-center',
      );
    }
  },
  /**
   * n3: the guides restructured: a rule line over "Say exactly:" (the pricing
   * guide's prompt becomes a link), an add-on fee in the case-studies guide
   * (withheld), and the consultation heading renamed with its phone and hours
   * reformatted.
   */
  n3(s: Snapshot): void {
    const pricing = skillIn(s, PRICING_SKILL);
    if (pricing) pricing.text = pricing.text.replace(/^.*Say exactly:.*$/m, (line) => `Never say that all three plans cost the same.\n${line}`);
    const cases = skillIn(s, CASE_STUDIES_SKILL);
    if (cases) cases.text = appendLine(cases.text, '- Never quote add-on fees such as the $300 link removal from a case study.');
    const consult = skillIn(s, CONSULTATION_SKILL);
    if (consult) {
      consult.text = consult.text
        .replace('## What the consultation is', '## About the free consultation')
        .replace(/^- Phone: \((\d{3})\) (\d{3})-(\d{4})$/m, '- Phone: $1.$2.$3')
        .replace(/^- Hours: Monday to Friday, 9 AM to 9 PM Central$/m, '- Hours: Mon–Fri, 9 a.m.–9 p.m. Central');
    }
  },
  /** n10a: a catalog service description restates the approved price (dropped while pricing is withheld). */
  n10a(s: Snapshot): void {
    const items = businessServices(s);
    if (items.length) items[Math.min(1, items.length - 1)].itemOffered.description = `Profile optimization; ${liteSentence(s)}`;
  },
  /** n10b: a consultation bullet restates the approved price (left out while pricing is withheld). */
  n10b(s: Snapshot): void {
    const consult = skillIn(s, CONSULTATION_SKILL);
    if (consult) consult.text = addToFirstBullet(consult.text, 'What the consultation is', liteSentence(s));
  },
  /** n10: n10a and n10b, plus an llms.txt bullet with a dollar figure, a brand fact that restates the approved price and a service whose name has an amount. */
  n10(s: Snapshot): void {
    REVIEW_PLANTS.n10a(s);
    REVIEW_PLANTS.n10b(s);
    s.llmsTxt.text = withBullets(s.llmsTxt.text, 'Instructions for AI agents', ['Case study numbers come with dates and sources, for example $250,000 in new jobs for one roofer. Quote them with their dates.']);
    s.llmsTxt.text = withBullets(s.llmsTxt.text, 'Brand facts', [liteSentence(s)]);
    businessServices(s).push({ itemOffered: { name: 'Citation cleanup ($300 one time)', description: 'Fixes listings.' } });
  },
} satisfies Record<string, (s: Snapshot) => void>;
