/**
 * Pricing guard and price scan. Fail closed: the server states a price only
 * when llms.txt and the approved services-and-pricing skill agree character
 * for character, and it never returns the text of a page that states Local
 * Howl prices or fees in any other words.
 */

import { parseSkill, quotedSentencesAfter, type ParsedLlms } from './site.js';
import type { PageRecord, SkillRecord } from './data.js';

export const PRICING_SKILL = 'local-howl-services-and-pricing';
export const CONSULTATION_SKILL = 'local-howl-free-consultation';
export const CASE_STUDIES_SKILL = 'local-howl-case-studies';

/** The rule that ends the llms.txt Prices bullet, either apostrophe. */
const RULES = ['Don’t state other prices.', "Don't state other prices."];

export type PricingGuard =
  | { ok: true; statements: [string, string]; rule: string; detail: string }
  | { ok: false; detail: string };

/**
 * Checks that the llms.txt Prices bullet is exactly
 * "Prices: <S1> <S2> Don’t state other prices." where S1 and S2 are the two
 * sentences the digest-verified pricing skill says to say exactly, and that
 * the consultation skill (if it restates prices) quotes the same two.
 */
export function evaluatePricingGuard(llms: ParsedLlms, skills: SkillRecord[]): PricingGuard {
  const skill = skills.find((s) => s.name === PRICING_SKILL);
  if (!skill) return { ok: false, detail: `skill ${PRICING_SKILL} is missing` };
  if (!skill.verified) return { ok: false, detail: `skill ${PRICING_SKILL} does not match its index digest` };

  const sayExactly = quotedSentencesAfter(parseSkill(skill.text).body, 'Say exactly:');
  if (!sayExactly || sayExactly.length !== 2) {
    return { ok: false, detail: `skill ${PRICING_SKILL} must quote exactly two sentences after "Say exactly:"` };
  }
  const [s1, s2] = sayExactly as [string, string];

  const priceBullets = llms.instructions.filter((b) => b.startsWith('Prices:'));
  if (priceBullets.length !== 1) return { ok: false, detail: `llms.txt has ${priceBullets.length} Prices bullets, expected 1` };
  const bullet = priceBullets[0];
  const head = `Prices: ${s1} ${s2} `;
  if (!bullet.startsWith(head)) {
    return { ok: false, detail: 'llms.txt Prices bullet does not state the skill sentences character for character' };
  }
  const rule = bullet.slice(head.length);
  if (!RULES.includes(rule)) return { ok: false, detail: `llms.txt Prices bullet ends with an unexpected rule: ${JSON.stringify(rule)}` };

  const consultation = skills.find((s) => s.name === CONSULTATION_SKILL);
  if (consultation) {
    if (!consultation.verified) return { ok: false, detail: `skill ${CONSULTATION_SKILL} does not match its index digest` };
    const sayOnly = quotedSentencesAfter(parseSkill(consultation.text).body, 'say only:');
    if (sayOnly && (sayOnly.length !== 2 || sayOnly[0] !== s1 || sayOnly[1] !== s2)) {
      return { ok: false, detail: `skill ${CONSULTATION_SKILL} quotes different price sentences` };
    }
  }

  return { ok: true, statements: [s1, s2], rule, detail: 'llms.txt Prices bullet matches the pricing skill' };
}

// ---------- Price scan ----------

const MONEY = /\$\s?\d/;

/**
 * Wording that makes a dollar amount read as a Local Howl price or fee:
 * month / mo / fee / per platform / bundle / one-time / agreement, plus the
 * plan names and plain pricing words. "mo" is case-sensitive so "MO"
 * (Missouri) does not match.
 */
export const FEE_WORDING: RegExp[] = [
  /\bmonths?\b/i,
  /\bmonthly\b/i,
  /\/\s?mo\b/i,
  /\bmo\b/,
  /\bfees?\b/i,
  /\bper\s+platform\b/i,
  /\bbundles?\b/i,
  /\bone[-\s]?time\b/i,
  /\bagreements?\b/i,
  /\bGBP\s+(?:Lite|Basic)/i,
  /\bLocal Growth\b/i,
  /\bpackages?\b/i,
  /\bplans?\b/i,
  /\bpric(?:e|es|ed|ing)\b/i,
  /\bstarts?\s+at\b/i,
  /\bdeposit\b/i,
];

/**
 * Lines on the site that were reviewed by hand and state a client's result,
 * not a Local Howl price, even though they match the fee wording. Keyed by
 * page id and the exact line, so any edit to the line brings the check back.
 */
export const REVIEWED_CLIENT_FIGURES: { id: string; line: string; why: string }[] = [];

export type PriceClass = 'fees' | 'approved' | 'none';

export interface PriceScan {
  /** Every line with a dollar amount. */
  dollarLines: string[];
  /** Lines that state a price or fee other than the approved sentences. */
  feeLines: string[];
  /** Lines that carry an approved price amount and nothing that reads as another price. */
  approvedLines: string[];
  cls: PriceClass;
}

/** Dollar amounts ("$1,200") that appear in the approved sentences. */
export function approvedAmounts(statements: readonly string[]): string[] {
  return statements.flatMap((s) => [...s.matchAll(/\$\s?[\d,]+(?:\.\d+)?/g)].map((m) => m[0]));
}

/**
 * Scans text line by line. A line is a fee line when, after removing the
 * approved sentences and every approved amount stated per month ("$1,200 a
 * month", "$1,200/mo", "$1,200 per month"), it still has a dollar amount next
 * to fee wording. A line that only carries an approved amount is an approved
 * line. An approved amount without "a month" stays in, so it can still make a
 * line a fee line.
 */
export function scanText(id: string, text: string, approved: readonly string[], extraLines: string[] = []): PriceScan {
  const amounts = approvedAmounts(approved);
  const dollarLines: string[] = [];
  const feeLines: string[] = [];
  const approvedLines: string[] = [];
  const monthly = amounts.map(
    (a) => new RegExp(`${a.replace(/[.*+?^${}()|[\]\\$]/g, '\\$&')}(?:\\*\\*|\\s)*(?:(?:a|per)\\s+month\\b|\\/\\s*mo(?:nth)?\\b|monthly\\b)`, 'gi'),
  );
  const lines = [...text.split('\n'), ...extraLines];
  for (const line of lines) {
    if (!MONEY.test(line)) continue;
    dollarLines.push(line);
    let rest = line;
    for (const s of approved) rest = rest.split(s).join(' ');
    for (const re of monthly) rest = rest.replace(re, ' ');
    const reviewed = REVIEWED_CLIENT_FIGURES.some((r) => r.id === id && r.line === line);
    if (MONEY.test(rest) && FEE_WORDING.some((re) => re.test(rest)) && !reviewed) {
      feeLines.push(line);
    } else if (amounts.some((a) => line.includes(a))) {
      approvedLines.push(line);
    }
  }
  const cls: PriceClass = feeLines.length ? 'fees' : approvedLines.length ? 'approved' : 'none';
  return { dollarLines, feeLines, approvedLines, cls };
}

/** The pricing page is always withheld: get_pricing states its prices. */
export const PRICING_PAGE_ID = '/pricing';

export function scanPage(page: PageRecord, approved: readonly string[]): PriceScan {
  const extra = page.description ? [page.description] : [];
  const scan = scanText(page.id, page.text, approved, extra);
  if (page.id === PRICING_PAGE_ID && scan.cls !== 'fees') return { ...scan, cls: 'fees' };
  return scan;
}

/**
 * The sentences the pricing skill quotes after "Say exactly:", used to tell
 * approved price lines from other price lines. Used even when the guard
 * fails: a failed guard withholds both kinds, so this only decides which
 * label a withheld line gets.
 */
export function candidateStatements(skills: SkillRecord[]): string[] {
  const skill = skills.find((s) => s.name === PRICING_SKILL);
  if (!skill) return [];
  return quotedSentencesAfter(parseSkill(skill.text).body, 'Say exactly:') ?? [];
}
