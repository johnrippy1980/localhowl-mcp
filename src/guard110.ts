// FROZEN COPY of localhowl-mcp 1.1.0's pricing guard and price scan: `git show 1d5fa66:src/pricing.ts`, byte for byte,
// below this header.
// - src/pricing.ts fails the pricing guard whenever this code would: it runs this evaluatePricingGuard first, then
//   1.1.0's services-and-pricing guide check with this scanText, and only then adds its own check (reviewed dollar
//   amounts). So the guard never passes a copy 1.1.0's guard fails.
// - Never edit below this header. test/guard110.test.ts strips the header and pins the sha256 of the rest
//   (759c206e339a2ec9acea443b2686d7d48d869397042bdc51d2a06e345543e574, 1.1.0's src/pricing.ts).
// ---- end of header: everything below is 1.1.0's src/pricing.ts ----
/**
 * Pricing guard and price scan, both fail closed.
 *
 * The guard: the server states a price only while llms.txt, the approved
 * services-and-pricing skill and the /pricing page agree on it (src/model.ts
 * also fails it when the services-and-pricing skill states another amount).
 * Other agent-facing text with an unapproved amount (an llms.txt bullet, a
 * brand fact, another guide, a catalog service) is withheld on its own and
 * does not fail the guard.
 *
 * The scan: every currency amount counts as a price, except the approved
 * sentences, the approved monthly amount where it is stated for GBP Lite, and
 * lines a person reviewed and found are not Local Howl prices
 * (REVIEWED_CLIENT_FIGURES). Text with any other amount is withheld.
 */

import { parseSkill, quotedSentencesAfter, type ParsedLlms } from './site.js';
import type { PageRecord, SkillRecord } from './data.js';

export const PRICING_SKILL = 'local-howl-services-and-pricing';
export const CONSULTATION_SKILL = 'local-howl-free-consultation';
export const CASE_STUDIES_SKILL = 'local-howl-case-studies';

/** The pricing page is always withheld: get_pricing states its prices. */
export const PRICING_PAGE_ID = '/pricing';

/**
 * Ids of the agent-facing text that is not a page, used as the `id` of the
 * price scan and of REVIEWED_CLIENT_FIGURES entries. A page's id is its path.
 */
export const TEXT_ID = {
  /** An llms.txt instruction bullet. */
  bullet: 'llms:bullet',
  /** An llms.txt brand fact. */
  brandFact: 'llms:brand-fact',
  /** A catalog service name or description. */
  service: 'catalog:service',
  /** A guide (Agent Skill): its body, index description or front matter description. */
  skill: (name: string) => `skill:${name}`,
} as const;

/** The rule that ends the llms.txt Prices bullet, either apostrophe. */
const RULES = ['Don’t state other prices.', "Don't state other prices."];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------- Currency amounts ----------

/** Characters that can hide inside an amount: soft hyphen, zero-width and direction marks, BOM. */
const INVISIBLE = '\\u00AD\\u180E\\u200B-\\u200F\\u2060-\\u2064\\uFEFF';
/** Spaces or invisible characters. */
const GAP = `[\\s${INVISIBLE}]*`;
/** Spaces, invisible characters, hyphens or dashes ("300-dollar", "50 - USD"). */
const JOIN = `[\\s${INVISIBLE}\\-\\u2010-\\u2015\\u2212]*`;
const SIGN = '[$＄€£]';
const NUMBER = '\\d[\\d,]*(?:\\.\\d+)?';
const NUMBER_WORD =
  '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)';
/** A spelled-out amount before "dollars": "fifty dollars", "one hundred US dollars", "a two-hundred-dollar fee". */
const SPELLED_DOLLARS = `\\b${NUMBER_WORD}(?:${JOIN}(?:and${JOIN})?${NUMBER_WORD})*${JOIN}(?:US${JOIN})?dollars?\\b`;

/**
 * A currency amount in any form the site could write one: "$50", "$ 50",
 * "＄50" (full width), "US$50", "€50", "£50", "USD 50", "50 USD", "50-USD",
 * "50 dollars", "300-dollar", "50$" and "fifty dollars". Spaces, hyphens and
 * invisible characters between the parts are allowed. (scanText also counts a
 * line that is only a currency sign, and the numbers in a price table.)
 */
export const MONEY = new RegExp(
  [`${SIGN}${GAP}\\d`, `\\b(?:USD|EUR)${GAP}\\d`, `\\d${JOIN}(?:USD|EUR|dollars?)\\b`, `\\d${GAP}${SIGN}`, SPELLED_DOLLARS].join('|'),
  'i',
);

/** One whole amount in those forms (digits only), so its value can be read; "$1.4k" is 1,400. */
const AMOUNT = `(?:${SIGN}${GAP}${NUMBER}(?:[kKmM]\\b)?|\\b(?:USD|EUR)${GAP}${NUMBER}|${NUMBER}${JOIN}(?:USD\\b|EUR\\b|dollars?\\b)|${NUMBER}${GAP}${SIGN})`;

/**
 * "a month", "per month", "each month", "every month", "a mo", "per mo",
 * "/mo", "/month" or "monthly" after an amount, Markdown bold allowed.
 */
const PER_MONTH = String.raw`(?:\*\*|\s)*(?:(?:a|per|each|every)\s+mo(?:nth)?\b|\/\s*mo(?:nth)?\b|monthly\b)`;

/** A line that is only a currency sign or code ("$", "**USD**"): an amount split over lines. */
const CURRENCY_ONLY = /^[\s>*_`#|-]*(?:US\s?)?(?:[$＄€£]|USD|EUR)[\s*_`|]*$/i;

/** The value of the first amount in `text` ("$1,200" -> 1200, "$1.4k" -> 1400), NaN when there is none. */
function amountValue(text: string | undefined): number {
  const m = text?.match(/(\d[\d,]*(?:\.\d+)?)([kKmM](?![A-Za-z]))?/);
  if (!m) return Number.NaN;
  const n = Number(m[1].replace(/,/g, ''));
  return m[2] ? n * (m[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : n;
}

// ---------- Markdown structure ----------

/** A Markdown heading line. */
const HEADING = /^ {0,3}#{1,6}\s/;
/** A Markdown table row written with outer pipes: "| a | b |". */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
/** A Markdown table delimiter row: "|---|:--:|". */
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** A table header that names a currency or a price ("| Add-on | Price (USD) |"). */
const PRICE_HEADER = /[$＄€£]|\b(?:USD|EUR|prices?|pricing|costs?|fees?|rates?)\b/i;
/** A table cell that starts with a number ("50", "1,200", "50 per platform"). */
const NUMERIC_CELL = /^[\s*_`~≈<>+-]*\d/;

/** The cells of a Markdown table row. */
export function tableCells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
}

const isDelimiter = (line: string) => line.includes('-') && line.includes('|') && TABLE_DELIMITER.test(line);

/**
 * The Markdown tables in `lines`: the header row and the body rows (delimiter
 * rows left out). The site writes tables without a delimiter row, so a block
 * of "| ... |" lines is a table whose first line is the header; a table
 * without outer pipes needs its delimiter row.
 */
function tablesIn(lines: readonly string[]): { header: number; rows: number[] }[] {
  const tables: { header: number; rows: number[] }[] = [];
  for (let i = 0; i < lines.length; ) {
    const piped = TABLE_ROW.test(lines[i]);
    const bare = !piped && lines[i].includes('|') && i + 1 < lines.length && isDelimiter(lines[i + 1]);
    if (!piped && !bare) {
      i++;
      continue;
    }
    const table = { header: i, rows: [] as number[] };
    let j = i + 1;
    while (j < lines.length && (piped ? TABLE_ROW.test(lines[j]) || isDelimiter(lines[j]) : lines[j].includes('|'))) {
      if (!isDelimiter(lines[j])) table.rows.push(j);
      j++;
    }
    tables.push(table);
    i = j;
  }
  return tables;
}

/** Line indexes of the body rows of tables whose header names a currency or price. */
function priceTableRows(lines: readonly string[]): Set<number> {
  return new Set(tablesIn(lines).flatMap((t) => (PRICE_HEADER.test(lines[t.header]) ? t.rows : [])));
}

/** True when `text` has an amount: a currency amount, or (in a price table row) a cell that starts with a number. */
function hasAmount(text: string, priceRow: boolean): boolean {
  return MONEY.test(text) || (priceRow && tableCells(text).some((cell) => NUMERIC_CELL.test(cell)));
}

// ---------- The GBP Lite binding ----------

/** "Lite", as in "GBP Lite": the only plan with a published price. */
const LITE = /\bLite\b/i;

/**
 * Another plan by name, matched as written or in capitals, so the words
 * "basic", "local growth", "standard", "plus" or "pro" in a sentence are not
 * plans: "GBP <Word>" (other than Lite), Basic+, Local Growth (Standard),
 * Standard, Plus, Pro, Enterprise, Starter.
 */
const OTHER_PLAN = new RegExp(
  [
    String.raw`\bGBP\s+(?![Ll][Ii][Tt][Ee]\b)[A-Z][\w+]*`,
    ...['Basic+', 'Local Growth', 'Standard', 'Plus', 'Pro', 'Enterprise', 'Starter']
      .flatMap((name) => [name, name.toUpperCase()])
      .map((name) => `\\b${escapeRegExp(name).replace(/ /g, '\\s+')}${/\w$/.test(name) ? '\\b' : ''}`),
  ].join('|'),
);

/** Several plans at once: "all three plans", "both tiers", "every package", "each of our plans". */
const SEVERAL_PLANS =
  /\b(?:all|both|every|each)\s+(?:of\s+)?(?:the\s+|our\s+)?(?:three\s+|two\s+)?(?:plans?|programs?|tiers?|packages?)\b|\bthree\s+(?:plans|programs|tiers|packages)\b|\ball\s+three\b/i;

/** "both" or "each" right before an amount, linking words allowed: "are both $1,200 a month", "both start at $1,200", "each of which costs $1,200". */
const BOTH_EACH_BEFORE =
  /\b(?:both|each)\b(?:\s+(?:of|which|that|are|is|will|would|now|currently|cost|costs|run|runs|start|starts|begin|begins|come|comes|go|goes|at|for|from|priced))*[\s*:]*$/i;
/** "both" or "each" right after it: "$1,200 a month each", "$1,200 a month for each location". */
const BOTH_EACH_AFTER = /^[\s*,(]*(?:(?:for|per|on|in|at)\s+)?(?:both|each)\b/i;

/** A clause that keeps another plan's price open. */
const ON_REQUEST = /\bon\s+request\b|\bquoted\b/i;
/** A later sentence that gives another plan the same price: "Pro costs the same." */
const SAME_PRICE = /\b(?:same|too|also|as\s+well|likewise|identical|equally|ditto)\b/i;

/** Where a sentence ends: ".", "!" or "?" before a space or the line end (never a decimal point or a thousands separator), or ";". */
const SENTENCE_END = /[.!?]["'”’)\]]*(?=\s|$)|;/g;
/** Where a clause ends inside a sentence. */
const CLAUSE_END = /[,:()|–—]|\s-\s/;

/** How many non-empty lines before an amount may name GBP Lite for it. */
const BINDING_LINES = 3;

const globalOf = (re: RegExp) => new RegExp(re.source, `${re.flags}g`);
const LITE_ALL = globalOf(LITE);
const OTHER_PLAN_ALL = globalOf(OTHER_PLAN);
const SEVERAL_PLANS_ALL = globalOf(SEVERAL_PLANS);

function lastIndex(re: RegExp, text: string): number {
  let at = -1;
  for (const m of text.matchAll(re)) at = m.index;
  return at;
}

/** The last plan `text` names: Lite, another plan, or none. */
function lastPlan(text: string): 'lite' | 'other' | null {
  const lite = lastIndex(LITE_ALL, text);
  const other = Math.max(lastIndex(OTHER_PLAN_ALL, text), lastIndex(SEVERAL_PLANS_ALL, text));
  if (lite < 0 && other < 0) return null;
  return lite > other ? 'lite' : 'other';
}

/** True when `text` names another plan or several plans. */
const namesOtherPlans = (text: string) => OTHER_PLAN.test(text) || SEVERAL_PLANS.test(text);

/** The sentence of the line that holds line[start, end), as [from, to). */
function sentenceBounds(line: string, start: number, end: number): [number, number] {
  let from = 0;
  for (const m of line.matchAll(SENTENCE_END)) {
    if (m.index >= end) return [from, m.index];
    if (m.index + m[0].length <= start) from = m.index + m[0].length;
  }
  return [from, line.length];
}

type Binding = 'lite' | 'other' | 'unbound';

/**
 * Which plan the amount at line[start, end) is stated for:
 * - 'other' when "both" or "each" sits next to it, when its sentence names
 *   another plan before it, when the rest of its sentence names another plan
 *   outside a clause that says "on request" or "quoted", or when a later
 *   sentence of the line gives another plan the same price;
 * - otherwise 'lite' when its sentence names Lite, else the nearest plan named
 *   before it (earlier on the line, then in the 3 non-empty lines before,
 *   `context`);
 * - 'unbound' when nothing names a plan.
 */
function bindingOf(line: string, start: number, end: number, context: readonly string[]): Binding {
  const [from, to] = sentenceBounds(line, start, end);
  const before = line.slice(from, start);
  const after = line.slice(end, to);
  if (BOTH_EACH_BEFORE.test(before) || BOTH_EACH_AFTER.test(after)) return 'other';
  if (namesOtherPlans(before)) return 'other';
  if (after.split(CLAUSE_END).some((clause) => OTHER_PLAN.test(clause) && !ON_REQUEST.test(clause))) return 'other';
  const later = line.slice(to).split(SENTENCE_END);
  if (later.some((s) => OTHER_PLAN.test(s) && SAME_PRICE.test(s) && !ON_REQUEST.test(s))) return 'other';
  if (LITE.test(before) || LITE.test(after)) return 'lite';
  const earlier = [...context, line.slice(0, from)];
  for (let i = earlier.length - 1; i >= 0; i--) {
    const plan = lastPlan(earlier[i]);
    if (plan) return plan;
  }
  return 'unbound';
}

/** The next non-empty line after lines[i], or undefined. */
function nextNonEmpty(lines: readonly string[], i: number): string | undefined {
  for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return lines[j];
  return undefined;
}

/**
 * True when `line` states an approved monthly amount for GBP Lite, naming
 * Lite before it and no other plan before it.
 */
function statesLiteAmount(line: string, monthly: readonly RegExp[], context: readonly string[]): boolean {
  for (const re of monthly) {
    for (const m of line.matchAll(re)) {
      const before = line.slice(0, m.index);
      if (LITE.test(before) && !namesOtherPlans(before) && bindingOf(line, m.index, m.index + m[0].length, context) === 'lite') return true;
    }
  }
  return false;
}

/** Keeps the last `BINDING_LINES` non-empty lines while a text is read line by line. */
function pushContext(context: string[], line: string): void {
  if (!line.trim()) return;
  context.push(line);
  if (context.length > BINDING_LINES) context.shift();
}

// ---------- Pricing guard ----------

export type PricingGuard =
  | { ok: true; statements: [string, string]; rule: string; detail: string }
  | { ok: false; detail: string };

/**
 * Checks that the llms.txt Prices bullet is exactly
 * "Prices: <S1> <S2> Don’t state other prices." where S1 and S2 are the two
 * sentences the digest-verified pricing skill says to say exactly, and that
 * the /pricing page states S1 and no other amount for GBP Lite. (The other
 * guides do not take part: one that disagrees is withheld on its own.)
 */
export function evaluatePricingGuard(llms: ParsedLlms, skills: SkillRecord[], pricingPage: { text: string } | undefined): PricingGuard {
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

  const pageProblem = pricingPageProblem(pricingPage, s1);
  if (pageProblem) return { ok: false, detail: pageProblem };

  return { ok: true, statements: [s1, s2], rule, detail: `llms.txt Prices bullet matches the pricing skill and the ${PRICING_PAGE_ID} page` };
}

/**
 * Why the consultation guide's price sentences ("On price, say only: ...")
 * differ from the approved ones, or null when they agree or it quotes none.
 * A guide that disagrees is withheld; the pricing guard is not failed.
 */
export function consultationProblem(skill: SkillRecord, statements: readonly string[]): string | null {
  const sayOnly = quotedSentencesAfter(parseSkill(skill.text).body, 'say only:');
  if (sayOnly && (sayOnly.length !== statements.length || sayOnly.some((s, i) => s !== statements[i]))) {
    return `skill ${skill.name} quotes different price sentences`;
  }
  return null;
}

/**
 * Why the /pricing page disagrees with the approved GBP Lite sentence, or
 * null when it agrees. The page must contain the sentence (without its final
 * period), and state no other amount:
 * - in the GBP Lite section or tier card, from a heading that names Lite to
 *   the next heading;
 * - in a table column headed GBP Lite, or a table row that starts with it;
 * - as a monthly amount stated for GBP Lite anywhere else.
 */
export function pricingPageProblem(page: { text: string } | undefined, liteSentence: string): string | null {
  if (!page) return `the ${PRICING_PAGE_ID} page is not in the snapshot`;
  const statement = liteSentence.replace(/\.$/, '');
  if (!page.text.includes(statement)) return `the ${PRICING_PAGE_ID} page does not say "${statement}"`;
  const approvedValue = amountValue(approvedAmounts([liteSentence])[0]);
  const isOther = (amount: string) => amountValue(amount) !== approvedValue;
  const shown = (amount: string) => amount.replace(/\*\*/g, '').trim();
  const lines = page.text.split('\n');
  const anyAmount = new RegExp(AMOUNT, 'gi');

  let inLiteSection = false;
  for (const line of lines) {
    if (HEADING.test(line)) inLiteSection = LITE.test(line);
    if (!inLiteSection) continue;
    for (const m of line.matchAll(anyAmount)) {
      if (isOther(m[0])) return `the ${PRICING_PAGE_ID} page's GBP Lite section states another amount: "${shown(m[0])}"`;
    }
  }

  for (const table of tablesIn(lines)) {
    const column = tableCells(lines[table.header]).findIndex((cell) => LITE.test(cell));
    for (const r of table.rows) {
      const cells = tableCells(lines[r]);
      const liteRow = LITE.test(cells[0] ?? '');
      for (const [k, cell] of cells.entries()) {
        if (k !== column && !(liteRow && k > 0)) continue;
        for (const m of cell.matchAll(anyAmount)) {
          if (isOther(m[0])) return `the ${PRICING_PAGE_ID} page's GBP Lite table states another amount: "${shown(m[0])}"`;
        }
      }
    }
  }

  const monthly = new RegExp(AMOUNT + PER_MONTH, 'gi');
  const context: string[] = [];
  for (const [i, line] of lines.entries()) {
    for (const m of line.matchAll(monthly)) {
      if (!isOther(m[0])) continue;
      const binding = bindingOf(line, m.index, m.index + m[0].length, context);
      const next = nextNonEmpty(lines, i);
      const forward = binding === 'unbound' && HEADING.test(line) && next !== undefined && lastPlan(next.split(OTHER_PLAN)[0]) === 'lite';
      if (binding === 'lite' || forward) {
        return `the ${PRICING_PAGE_ID} page states another monthly amount for GBP Lite: "${shown(m[0])}"`;
      }
    }
    pushContext(context, line);
  }
  return null;
}

// ---------- Price scan ----------

export interface ReviewedFigure {
  /** A page id ("/keywords") or a TEXT_ID for text that is not a page ("llms:brand-fact", "skill:<name>"). */
  id: string;
  /** The exact line. */
  line: string;
  /** Why the figure is not a Local Howl price or fee. */
  why: string;
}

/**
 * Lines with dollar figures that a person reviewed and found are not Local
 * Howl prices or fees: ad cost-per-click estimates and illustrative examples.
 * Keyed by page id (or TEXT_ID for text that is not a page) and the exact
 * line, so any edit to the line brings the check back. Never add a line that
 * states a Local Howl price or fee.
 */
export const REVIEWED_CLIENT_FIGURES: ReviewedFigure[] = [
  {
    id: '/case-studies/huntington-learning-center',
    line: 'Semrush research puts national organic keyword difficulty between 21 and 50 out of 100, with estimated paid-search costs of $6.52 to $13.98 per click. Competition varies by query. These estimates provide national search context; the original grids below show the separate local ranking changes.',
    why: 'Semrush estimate of what advertisers pay per click for the tracked tutoring searches.',
  },
  {
    id: '/case-studies/huntington-learning-center',
    line: '| SAT tutoring near me |  2,400 |  21 |  $13.98 |',
    why: 'Semrush US CPC column of the tracked-keyword table: ad click cost, not a fee.',
  },
  {
    id: '/case-studies/huntington-learning-center',
    line: '| Tutoring services near me |  1,900 |  35 |  $6.52 |',
    why: 'Semrush US CPC column of the tracked-keyword table: ad click cost, not a fee.',
  },
  {
    id: '/case-studies/huntington-learning-center',
    line: '| ACT prep near me |  720 |  35 |  $6.88 |',
    why: 'Semrush US CPC column of the tracked-keyword table: ad click cost, not a fee.',
  },
  {
    id: '/case-studies/huntington-learning-center',
    line: '| Math tutor |  22,200 |  50 |  $7.92 |',
    why: 'Semrush US CPC column of the tracked-keyword table: ad click cost, not a fee.',
  },
  {
    id: '/keywords',
    line: '**2,400** US searches a month for “SAT tutoring near me” (difficulty 21, $13.98 per click)',
    why: 'Semrush US cost-per-click estimate for a Huntington Learning Center search: ad click cost, not a fee (the same figure is reviewed on the case study).',
  },
  {
    id: '/keywords',
    line: '**1,900** “tutoring services near me” (difficulty 35, $6.52 per click)',
    why: 'Semrush US cost-per-click estimate for a Huntington Learning Center search: ad click cost, not a fee (the same figure is reviewed on the case study).',
  },
  {
    id: '/keywords',
    line: '**720** “ACT prep near me” (difficulty 35, $6.88 per click)',
    why: 'Semrush US cost-per-click estimate for a Huntington Learning Center search: ad click cost, not a fee (the same figure is reviewed on the case study).',
  },
  {
    id: '/keywords',
    line: '**22,200** “math tutor” (difficulty 50, $7.92 per click)',
    why: 'Semrush US cost-per-click estimate for a Huntington Learning Center search: ad click cost, not a fee (the same figure is reviewed on the case study).',
  },
  {
    id: '/competitor-evaluation',
    line: '**$16.25** Estimated cost per paid click',
    why: 'Provider CPC estimate for "electrician near me" in a Fort Worth prospect audit.',
  },
  {
    id: '/competitor-evaluation',
    line: '**$23.12** Estimated cost per paid click',
    why: 'Provider CPC estimate for "electrician Fort Worth" in a Fort Worth prospect audit.',
  },
  {
    id: '/competitor-evaluation',
    line: '**$18.40** Estimated cost per paid click',
    why: 'Provider CPC estimate for "electricians near me" in a Fort Worth prospect audit.',
  },
  {
    id: '/electrician-seo',
    line: '| emergency electrician near me | 22,200 | $19.14 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| electrical repair near me | 14,800 | $15.34 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| EV charger installation near me | 22,200 | $14.62 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| generator installation near me | 27,100 | $11.30 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| electrical panel replacement | 8,100 | $8.00 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| commercial electrician near me | 3,600 | $25.22 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| pool electrician | 880 | $10.65 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/electrician-seo',
    line: '| hot tub electrician | 720 | $2.83 |',
    why: 'Semrush "Estimated CPC" column: paid-search click cost in USD, not a lead cost or fee.',
  },
  {
    id: '/blog/chatgpt-shopping-optimization-guide',
    line: '- It’s more intent-driven. When someone asks for “best running shoes for flat feet under $150,” ChatGPT Shopping is parsing that intent and matching products accordingly.',
    why: 'Example of a shopper’s ChatGPT query with a product budget.',
  },
  {
    id: '/blog/chatgpt-shopping-optimization-guide',
    line: '- **Relevance to query intent:** if a user asks for “eco-friendly water bottles under $30,” relevance is key. If your page mentions “BPA-free, stainless steel, under $30,” you increase your chances of matching.',
    why: 'Example of a shopper’s query and a product page matching its budget.',
  },
  {
    id: '/twilio-call-tracking-google-business',
    line: '- Illustrative calculation: if 10 recorded calls are associated with one confirmed $2,000 customer, that is $200 in average customer revenue per recorded call before costs. It does not mean every call produces $200 or establish return on marketing spend.',
    why: 'Illustrative value-per-call arithmetic for a business’s own customers, labelled as illustrative.',
  },
];

export type PriceClass = 'fees' | 'approved' | 'none';

export interface PriceScan {
  /** Every line with an amount (a currency amount, a lone currency sign, or a number in a price table). */
  dollarLines: string[];
  /** Lines with an amount that is neither approved nor reviewed: they withhold the text. */
  feeLines: string[];
  /** Lines that state the approved price and no unreviewed amount. */
  approvedLines: string[];
  /** Lines whose other amounts are reviewed figures (REVIEWED_CLIENT_FIGURES). */
  reviewedLines: string[];
  cls: PriceClass;
}

/** Dollar amounts ("$1,200") that appear in the approved sentences. */
export function approvedAmounts(statements: readonly string[]): string[] {
  return statements.flatMap((s) => [...s.matchAll(/\$\s?[\d,]+(?:\.\d+)?/g)].map((m) => m[0]));
}

function classOf(scan: Omit<PriceScan, 'cls'>): PriceClass {
  return scan.feeLines.length ? 'fees' : scan.approvedLines.length ? 'approved' : 'none';
}

const blank = (s: string) => ' '.repeat(s.length);

/**
 * Scans text line by line, fail closed. A line has an amount when it has a
 * currency amount (MONEY), when it is only a currency sign or code, or when it
 * is a row of a Markdown table whose header names a currency or price ($, USD,
 * price, cost, fee, rate) and one of its cells starts with a number. On each
 * such line the scan removes the approved sentences, then the approved monthly
 * amount ("$1,200 a month", "/mo", "per month", "each month", "monthly") where
 * it is stated for GBP Lite (see bindingOf). A heading whose only amount is the
 * approved monthly amount, bound to no plan, counts as stated for GBP Lite when
 * the next non-empty line states that amount for GBP Lite. If any amount
 * remains, the line is a fee line, unless its exact (id, line) is a reviewed
 * figure.
 */
export function scanText(id: string, text: string, approved: readonly string[], reviewed: readonly ReviewedFigure[] = REVIEWED_CLIENT_FIGURES): PriceScan {
  const monthly = approvedAmounts(approved).map((a) => new RegExp(escapeRegExp(a) + PER_MONTH, 'gi'));
  const scan: Omit<PriceScan, 'cls'> = { dollarLines: [], feeLines: [], approvedLines: [], reviewedLines: [] };
  const lines = text.split('\n');
  const priceRows = priceTableRows(lines);
  const context: string[] = [];
  for (const [i, line] of lines.entries()) {
    const priceRow = priceRows.has(i);
    const currencyOnly = CURRENCY_ONLY.test(line);
    if (currencyOnly || hasAmount(line, priceRow)) {
      scan.dollarLines.push(line);
      // Removed text is blanked, not cut, so offsets in `rest` match `line`.
      let rest = line;
      let statesApproved = false;
      for (const s of approved) {
        if (!s || !rest.includes(s)) continue;
        rest = rest.split(s).join(blank(s));
        if (MONEY.test(s)) statesApproved = true;
      }
      const unbound: [number, number][] = [];
      for (const re of monthly) {
        rest = rest.replace(re, (m: string, offset: number) => {
          const binding = bindingOf(line, offset, offset + m.length, context);
          if (binding === 'unbound') unbound.push([offset, offset + m.length]);
          if (binding !== 'lite') return m;
          statesApproved = true;
          return blank(m);
        });
      }
      if (unbound.length && HEADING.test(line) && !currencyOnly) {
        let heading = rest;
        for (const [a, b] of unbound) heading = heading.slice(0, a) + blank(heading.slice(a, b)) + heading.slice(b);
        const next = nextNonEmpty(lines, i);
        if (!hasAmount(heading, priceRow) && next !== undefined && statesLiteAmount(next, monthly, [...context, line])) {
          rest = heading;
          statesApproved = true;
        }
      }
      const isReviewed = reviewed.some((r) => r.id === id && r.line === line);
      if ((currencyOnly || hasAmount(rest, priceRow)) && !isReviewed) {
        scan.feeLines.push(line);
      } else {
        if (isReviewed) scan.reviewedLines.push(line);
        if (statesApproved) scan.approvedLines.push(line);
      }
    }
    pushContext(context, line);
  }
  return { ...scan, cls: classOf(scan) };
}

/** Joins scans of texts that are shown separately (each was scanned on its own). */
export function mergeScans(parts: PriceScan[]): PriceScan {
  const scan = {
    dollarLines: parts.flatMap((p) => p.dollarLines),
    feeLines: parts.flatMap((p) => p.feeLines),
    approvedLines: parts.flatMap((p) => p.approvedLines),
    reviewedLines: parts.flatMap((p) => p.reviewedLines),
  };
  return { ...scan, cls: classOf(scan) };
}

/**
 * Scans a page: its text, plus its title when the text does not start with it
 * and its llms.txt description, each on its own (they are shown on their own).
 */
export function scanPage(page: PageRecord, approved: readonly string[], reviewed: readonly ReviewedFigure[] = REVIEWED_CLIENT_FIGURES): PriceScan {
  const parts = [scanText(page.id, page.text, approved, reviewed)];
  if (!page.text.startsWith(`# ${page.title}\n`)) parts.push(scanText(page.id, page.title, approved, reviewed));
  if (page.description) parts.push(scanText(page.id, page.description, approved, reviewed));
  const scan = mergeScans(parts);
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
