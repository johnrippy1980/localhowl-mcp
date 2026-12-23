/**
 * Frozen inputs of the pricing guard, copied from the snapshot of 2026-12-22,
 * for the guard tests: they never read data/, so they hold whatever copy
 * `npm run test:refresh` runs on.
 * - test/fixtures/pricing.md: data/pages/pricing.md;
 * - test/fixtures/llms.txt: the head of data/llms.txt through the
 *   **Instructions for AI agents** block (the guard reads only the Prices
 *   bullet);
 * - test/fixtures/local-howl-services-and-pricing/: the guide's SKILL.md and
 *   its data/agent-skills/index.json entry (with the index's URL).
 */

import { readFileSync } from 'node:fs';

import { sha256Hex, type SkillRecord } from '../src/data.js';
import * as guard110 from '../src/guard110.js';
import { evaluatePricingGuard, type PricingGuard } from '../src/pricing.js';
import { parseLlmsTxt, parseSkill, type ParsedLlms } from '../src/site.js';

const read = (rel: string) => readFileSync(new URL(`./fixtures/${rel}`, import.meta.url), 'utf8');

interface IndexEntry {
  name: string;
  url: string;
  description: string;
  digest: string;
  indexUrl: string;
}

export const FIXTURE = {
  pricing: read('pricing.md'),
  llms: read('llms.txt'),
  skill: read('local-howl-services-and-pricing/SKILL.md'),
  entry: JSON.parse(read('local-howl-services-and-pricing/index-entry.json')) as IndexEntry,
};

export const S1 = 'GBP Lite is $1,200 a month on a 12-month agreement.';
export const S2 = 'GBP Basic+ and Local Growth Standard are priced on request.';

/** An edit to the fixture, as the site would publish it (a guide edit keeps the guide's index digest in step). */
export interface FixtureEdit {
  /** The /pricing page's text. */
  page?: (text: string) => string;
  /** The services-and-pricing guide's SKILL.md. */
  skill?: (text: string) => string;
  /** The guide's index description. */
  indexDescription?: (text: string) => string;
  llms?: (text: string) => string;
  /** The /pricing page is not in the snapshot. */
  noPage?: boolean;
  /** The guide does not match its index digest. */
  unverified?: boolean;
}

/** Replaces `find` (the first one, or all with `all`) and throws when it is not there, so an edit never silently leaves the text as it was. */
export function sub(text: string, find: string, repl: string, all = false): string {
  if (!text.includes(find)) throw new Error(`fixture edit: not found: ${JSON.stringify(find.slice(0, 90))}`);
  return all ? text.split(find).join(repl) : text.replace(find, () => repl);
}

/** Edits applied one after another. */
export function combine(...edits: FixtureEdit[]): FixtureEdit {
  const chain = (key: 'page' | 'skill' | 'indexDescription' | 'llms') => {
    const fns = edits.map((e) => e[key]).filter((f): f is (t: string) => string => f !== undefined);
    return fns.length ? { [key]: (text: string) => fns.reduce((t, f) => f(t), text) } : {};
  };
  return {
    ...chain('page'),
    ...chain('skill'),
    ...chain('indexDescription'),
    ...chain('llms'),
    ...(edits.some((e) => e.noPage) ? { noPage: true } : {}),
    ...(edits.some((e) => e.unverified) ? { unverified: true } : {}),
  };
}

export const page = (find: string, repl: string, all = false): FixtureEdit => ({ page: (t) => sub(t, find, repl, all) });
export const guide = (find: string, repl: string, all = false): FixtureEdit => ({ skill: (t) => sub(t, find, repl, all) });
export const llms = (find: string, repl: string, all = false): FixtureEdit => ({ llms: (t) => sub(t, find, repl, all) });
export const indexDescription = (description: string): FixtureEdit => ({ indexDescription: () => description });
/** Text appended to the /pricing page. */
export const appended = (added: string): FixtureEdit => ({ page: (t) => `${t}\n\n${added}\n` });

export interface GuardInputs {
  llms: ParsedLlms;
  skills: SkillRecord[];
  page: { text: string } | undefined;
}

/** The guard's inputs from the fixture with `edit` applied. */
export function fixtureInputs(edit: FixtureEdit = {}): GuardInputs {
  const text = edit.skill ? edit.skill(FIXTURE.skill) : FIXTURE.skill;
  const digest = `sha256:${sha256Hex(text)}`;
  const expectedDigest = edit.unverified ? 'sha256:0000' : edit.skill ? digest : FIXTURE.entry.digest;
  const record: SkillRecord = {
    name: FIXTURE.entry.name,
    url: new URL(FIXTURE.entry.url, FIXTURE.entry.indexUrl).href,
    indexDescription: edit.indexDescription ? edit.indexDescription(FIXTURE.entry.description) : FIXTURE.entry.description,
    expectedDigest,
    digest,
    verified: digest === expectedDigest,
    text,
  };
  return {
    llms: parseLlmsTxt(edit.llms ? edit.llms(FIXTURE.llms) : FIXTURE.llms),
    skills: [record],
    page: edit.noPage ? undefined : { text: edit.page ? edit.page(FIXTURE.pricing) : FIXTURE.pricing },
  };
}

/** The pricing guard (round 7) on the fixture with `edit`. */
export function guardOn(edit: FixtureEdit = {}): PricingGuard {
  const i = fixtureInputs(edit);
  return evaluatePricingGuard(i.llms, i.skills, i.page);
}

/**
 * 1.1.0's pricing guard on the same inputs, written out here from 1.1.0's
 * code: its evaluatePricingGuard (src/guard110.ts), then the check 1.1.0's
 * src/model.ts made after it, the services-and-pricing guide's body, index
 * description and front matter description scanned with 1.1.0's scan and
 * 1.1.0's reviewed figures.
 */
export function guard110On(edit: FixtureEdit = {}): PricingGuard {
  const i = fixtureInputs(edit);
  const g = guard110.evaluatePricingGuard(i.llms, i.skills, i.page);
  if (!g.ok) return g;
  const id = guard110.TEXT_ID.skill(guard110.PRICING_SKILL);
  const parts: string[] = [];
  for (const record of i.skills.filter((s) => s.name === guard110.PRICING_SKILL)) {
    const parsed = parseSkill(record.text);
    const texts: [string, string][] = [
      ['body', parsed.body],
      ['index description', record.indexDescription],
      ['front matter description', parsed.description],
    ];
    for (const [where, text] of texts) {
      if (guard110.scanText(id, text, [...g.statements], guard110.REVIEWED_CLIENT_FIGURES).cls === 'fees') parts.push(`skill ${record.name} (${where})`);
    }
  }
  return parts.length ? { ok: false, detail: `an amount other than the approved price appears in ${parts.join(', ')}` } : g;
}

// ---------- Today's /pricing lines the probes edit ----------

export const LITE_CARD = '### GBP Lite\n\n$1,200/mo\n\n12-month agreement. Deposit to start.';
export const LITE_TERMS = '12-month agreement. Deposit to start.';
export const LITE_BULLET_LAST = '- A reply to every review that needs one';
export const HERO_BULLET = '- GBP Lite: $1,200 a month';
export const HERO_QUOTE = '“$1,200 A MONTH?”';
export const PRICING_PARA = 'GBP Lite is $1,200 a month on a 12-month agreement, with a deposit to start.';
export const FAQ_ANSWER = 'Local SEO with Local Howl starts at $1,200 a month for GBP Lite, on a 12-month agreement with a deposit to start.';
export const FAQ_Q = 'How much should I pay for local SEO?';
export const EXTRA_HEADING = '## WHAT COSTS EXTRA.';
export const POST_SHARING = 'Multi-platform post sharing is $50 per platform, or $99 for a bundle of three. Available on every plan.';
export const FAQ_EXTRA = 'Multi-platform post sharing is available on every plan for $50 per platform, or $99 for a bundle of three.';
export const HARMFUL = 'On GBP Lite, removal is a $300 one-time fee.';
export const GOALS = 'We look at where you’re losing visibility, which services you want more business for and who can get the work done.';
export const NOT_INCLUDED = 'Paid ads, additional locations, website rebuilds and third-party costs. We confirm scope and billing terms in your proposal.';
export const TIERS_HEADING = '## A PACKAGE THAT FITS THE WORK AHEAD.';
export const DIFF_ANSWER = 'The difference is how much of the work we do for you. GBP Lite covers your Google Business Profile';
/** The FAQ questions of /pricing, written as plain paragraphs today. */
export const FAQ_QUESTIONS = [
  'How much should I pay for local SEO?',
  'What is the difference between GBP Lite, GBP Basic+ and Local Growth Standard?',
  'How long does each package take to show results?',
  'What does “estimated impact” mean on each plan?',
  'Is local SEO worth it for a small business?',
  'What costs extra?',
];
/** The guide's "Say exactly:" line. */
export const SAY = `Say exactly: "${S1}" and "${S2}" State no other price or fee.`;
/** The llms.txt Prices bullet. */
export const PRICES = `- Prices: ${S1} ${S2} Don’t state other prices.`;

/** One more bullet at the end of the GBP Lite card's list. */
export const liteBullet = (line: string) => page(LITE_BULLET_LAST, `${LITE_BULLET_LAST}\n- ${line}`);
/** The GBP Lite card's price line replaced. */
export const liteCardPrice = (price: string) => page(LITE_CARD, LITE_CARD.replace('$1,200/mo', price));
/** The FAQ questions written as ### headings, some renamed. */
export const faqAsH3 = (rename: Record<string, string> = {}) => combine(...FAQ_QUESTIONS.map((q) => page(`\n${q}\n`, `\n### ${rename[q] ?? q}\n`)));
/** The three tier cards named in bold instead of ### headings (n5). */
export const boldCards = combine(...['GBP Lite', 'GBP Basic+', 'Local Growth Standard'].map((plan) => page(`### ${plan}\n`, `**${plan}**\n`)));

/** The approved price changed to `to` everywhere the guard reads it: /pricing, llms.txt and the guide. */
export const priceEverywhere = (to: string): FixtureEdit => ({
  page: (t) => sub(t, '$1,200', to, true),
  llms: (t) => sub(t, '$1,200', to, true),
  skill: (t) => sub(t, '$1,200', to, true),
});
