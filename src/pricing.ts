/**
 * Pricing guard and price scan, both fail closed.
 *
 * The guard decides whether get_pricing may state prices. It is 1.1.0's
 * guard, frozen in src/guard110.ts, plus one check of its own
 * (evaluatePricingGuard). It fails when:
 * - 1.1.0's guard fails (the llms.txt Prices bullet, the services-and-pricing
 *   guide's "Say exactly:" sentences and digest, the /pricing page's GBP Lite
 *   parts);
 * - 1.1.0's services-and-pricing guide check fails: 1.1.0's price scan finds a
 *   fee line in the guide's body, index description or front matter
 *   description;
 * - the /pricing page's own text states a money amount that is not in US
 *   dollars, or whose value is neither the approved price (the amount in S1)
 *   nor one a person reviewed (REVIEWED_PRICING_AMOUNTS); or the guide states a
 *   money amount other than the approved price.
 * So it fails whenever 1.1.0's guard fails. Its own check compares values as a
 * set: a value already allowed may appear any number of times, in any form
 * moneyAmounts reads, and a value that disappears never fails it. moneyAmounts
 * reads a number only with a currency next to it on the same line, and skips
 * digits it cannot read as one number, so a reformatted amount is read with its
 * own value or not at all.
 *
 * The scan: every currency amount counts as a price, except the approved
 * sentences, the approved monthly amount where it is stated for GBP Lite and
 * no other plan, and lines a person reviewed and found are not Local Howl
 * prices (REVIEWED_CLIENT_FIGURES). Text with any other amount is withheld on
 * its own: a page, an llms.txt bullet or brand fact, a guide (the
 * services-and-pricing guide included), a catalog service. This scan never
 * fails the guard (1.1.0's frozen scan does, on the services-and-pricing
 * guide, as it did in 1.1.0).
 */

import * as guard110 from './guard110.js';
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------- Currency amounts ----------

/** Characters that can hide inside an amount: soft hyphen, zero-width and direction marks, BOM. */
const INVISIBLE = '\\u00AD\\u180E\\u200B-\\u200F\\u2060-\\u2064\\uFEFF';
/** Spaces or invisible characters. */
const GAP = `[\\s${INVISIBLE}]*`;
/**
 * Between a currency sign and its number: spaces, invisible characters,
 * Markdown emphasis or <sup>/<sub> tags ("$**50**", "**$**50", "$*50*",
 * "<sup>$</sup>50"; round-5 review R5-MCP-5).
 */
const SIGN_GAP = `(?:[\\s${INVISIBLE}*_~]|<\\/?su[pb]>)*`;
/** Spaces, invisible characters, hyphens or dashes ("300-dollar", "50 - USD"). */
const JOIN = `[\\s${INVISIBLE}\\-\\u2010-\\u2015\\u2212]*`;
/** A currency sign: $, ＄ (full width), €, £, or the HTML entities &#36;, &#x24; and &dollar; (R5-MCP-5). */
const SIGN = '(?:[$＄€£]|&#0*36;|&#[xX]0*24;|&dollar;)';
/** "US" or "U.S." between an amount and "dollars" ("300 US dollars", "300 US-dollar"; R5-MCP-5). */
const US = `(?:U\\.?S\\.?${JOIN})?`;
const NUMBER = '\\d[\\d,]*(?:\\.\\d+)?';
const NUMBER_WORD =
  '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)';
/**
 * A spelled-out amount before "dollars", USD or EUR: "fifty dollars", "one
 * hundred US dollars", "a two-hundred-dollar fee", "fifty USD".
 */
const SPELLED_DOLLARS = `\\b${NUMBER_WORD}(?:${JOIN}(?:and${JOIN})?${NUMBER_WORD})*${JOIN}${US}(?:dollars?|USD|EUR)\\b`;

/**
 * A currency amount in any form the site could write one: "$50", "$ 50",
 * "＄50" (full width), "US$50", "€50", "£50", "USD 50", "50 USD", "50-USD",
 * "50 dollars", "300 US dollars", "300 US-dollar", "300-dollar", "50$",
 * "fifty dollars" and "fifty USD", also with Markdown emphasis or <sup>/<sub>
 * between the sign and the number ("$**50**", "<sup>$</sup>50") and with the
 * sign written &#36; or &dollar;. Spaces, hyphens and invisible characters
 * between the parts are allowed. (scanText also counts a line that is only a
 * currency sign, and the numbers in a price table.)
 */
export const MONEY = new RegExp(
  [`${SIGN}${SIGN_GAP}\\d`, `\\b(?:USD|EUR)${GAP}\\d`, `\\d${JOIN}${US}(?:USD|EUR|dollars?)\\b`, `\\d${SIGN_GAP}${SIGN}`, SPELLED_DOLLARS].join('|'),
  'i',
);

/** One whole amount in those forms (digits only), so its value can be read; "$1.4k" is 1,400. */
const AMOUNT = `(?:${SIGN}${SIGN_GAP}${NUMBER}(?:[kKmM]\\b)?|\\b(?:USD|EUR)${GAP}${NUMBER}|${NUMBER}${JOIN}${US}(?:USD\\b|EUR\\b|dollars?\\b)|${NUMBER}${SIGN_GAP}${SIGN})`;

/**
 * "a month", "per month", "each month", "every month", "a mo", "per mo",
 * "/mo", "/month" or "monthly" after an amount, Markdown bold allowed.
 */
const PER_MONTH = String.raw`(?:\*\*|\s)*(?:(?:a|per|each|every)\s+mo(?:nth)?\b|\/\s*mo(?:nth)?\b|monthly\b)`;

/** A line that is only a currency sign or code ("$", "**USD**", "<sup>$</sup>"): an amount split over lines. */
const CURRENCY_ONLY = /^(?:[\s>*_`#|-]|<\/?su[pb]>)*(?:US\s?)?(?:[$＄€£]|&#0*36;|&#x0*24;|&dollar;|USD|EUR)(?:[\s*_`|]|<\/?su[pb]>)*$/i;

/** The value of the first amount in `text` ("$1,200" -> 1200, "$1.4k" -> 1400), NaN when there is none. HTML entities and tags are not read ("&#36;50" is 50). */
function amountValue(text: string | undefined): number {
  const m = text
    ?.replace(/&#?[0-9a-z]+;/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .match(/(\d[\d,]*(?:\.\d+)?)([kKmM](?![A-Za-z]))?/);
  if (!m) return Number.NaN;
  const n = Number(m[1].replace(/,/g, ''));
  return m[2] ? n * (m[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : n;
}

/** True when an amount is in euros or pounds ("€1,200", "1,200 EUR"). */
const inOtherCurrency = (amount: string) => /[€£]|\bEUR\b/i.test(amount);

/**
 * True when an amount as written is the approved one: the same value, in
 * dollars ("$1,200", "$1,200.00", "1,200 USD", "$1.2k", "1,200 a month"). A
 * spelled-out amount (its value is not read), a euro or pound amount and any
 * other value are not.
 */
function isApprovedAmount(amount: string, approvedValue: number): boolean {
  return !inOtherCurrency(amount) && amountValue(amount) === approvedValue;
}

// ---------- Markdown structure ----------

/** A Markdown heading line. */
const HEADING = /^ {0,3}#{1,6}\s/;

/** A Markdown table row written with outer pipes: "| a | b |". */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
/** A Markdown table delimiter row: "|---|:--:|". */
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** A table header that names a currency or a price ("| Add-on | Price (USD) |", "| Add-on | Amount |", "| Add-on | Charge |"). */
const PRICE_HEADER = /[$＄€£]|&#0*36;|&#x0*24;|&dollar;|\b(?:USD|EUR|prices?|pricing|costs?|fees?|rates?|amounts?|charges?|investments?)\b/i;
/** A table cell that starts with a number ("50", "1,200", "50 per platform"). */
const NUMERIC_CELL = /^[\s*_`~≈<>+-]*\d/;

/** The cells of a Markdown table row. */
export function tableCells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
}

/** Where each cell of a Markdown table row is, as [start, end) offsets in the row (split the way tableCells splits it). */
function cellSpans(row: string): [number, number][] {
  let start = row.search(/\S/);
  let end = row.trimEnd().length;
  if (start < 0) return [[0, row.length]];
  if (row[start] === '|') start++;
  if (end > start && row[end - 1] === '|') end--;
  const spans: [number, number][] = [];
  let from = start;
  for (let i = start; i < end; i++) {
    if (row[i] !== '|') continue;
    spans.push([from, i]);
    from = i + 1;
  }
  spans.push([from, end]);
  return spans;
}

const isDelimiter = (line: string) => line.includes('-') && line.includes('|') && TABLE_DELIMITER.test(line);

interface Table {
  header: number;
  rows: number[];
}

/**
 * The Markdown tables in `lines`: the header row and the body rows (delimiter
 * rows left out). The site writes tables without a delimiter row, so a block
 * of "| ... |" lines is a table whose first line is the header; a table
 * without outer pipes needs its delimiter row.
 */
function tablesIn(lines: readonly string[]): Table[] {
  const tables: Table[] = [];
  for (let i = 0; i < lines.length; ) {
    const piped = TABLE_ROW.test(lines[i]);
    const bare = !piped && lines[i].includes('|') && i + 1 < lines.length && isDelimiter(lines[i + 1]);
    if (!piped && !bare) {
      i++;
      continue;
    }
    const table: Table = { header: i, rows: [] };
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

/** True when `text` has an amount: a currency amount, or (in a price table row) a cell that starts with a number. */
function hasAmount(text: string, priceRow: boolean): boolean {
  return MONEY.test(text) || (priceRow && tableCells(text).some((cell) => NUMERIC_CELL.test(cell)));
}

/** A line as prose, for word checks: Markdown link and image targets removed ("[compare every plan](/pricing)" reads "[compare every plan]"). */
const prose = (text: string) => text.replace(/\]\([^)\s]*\)/g, ']');

// ---------- The GBP Lite binding (price scan) ----------

/**
 * "Lite", as in "GBP Lite": the only plan with a published price. The price
 * scan reads it as written or in capitals, so "our lite audit" is not the
 * plan.
 */
const LITE = /\b(?:Lite|LITE)\b/;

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

/** The plans other than Lite, as a group: "the other two plans", "other tiers", "every other plan". */
const OTHER_PLANS = /\bother\s+(?:two\s+|three\s+)?(?:plans?|programs?|tiers?|packages?)\b/i;

/** "both" or "each" right before an amount, linking words allowed: "are both $1,200 a month", "both start at $1,200", "each of which costs $1,200". */
const BOTH_EACH_BEFORE =
  /\b(?:both|each)\b(?:\s+(?:of|which|that|are|is|will|would|now|currently|cost|costs|run|runs|start|starts|begin|begins|come|comes|go|goes|at|for|from|priced))*[\s*:]*$/i;
/** "both" or "each" right after it: "$1,200 a month each", "$1,200 a month for each location". */
const BOTH_EACH_AFTER = /^[\s*,(]*(?:(?:for|per|on|in|at)\s+)?(?:both|each)\b/i;

/** A clause that keeps another plan's price open. */
const ON_REQUEST = /\bon\s+request\b|\bquoted\b/i;
/**
 * A later sentence that gives another plan the same price: "Pro costs the
 * same.", "Local Growth Standard is too.", "So is GBP Basic+.", "GBP Basic+ is
 * priced identically.", "GBP Basic+ is equal.", "GBP Basic+ is no different.",
 * "Upgrading to GBP Basic+ costs nothing extra." (round-5 review R5-MCP-8).
 */
const SAME_PRICE =
  /\b(?:same|too|also|as\s+well|likewise|identical(?:ly)?|equal(?:ly)?|ditto|no\s+different|so\s+(?:is|are|does|do)|(?:costs?|costing)\s+(?:nothing|no)\s+(?:extra|more))\b/i;
/**
 * Wording that gives several plans ("every plan", "all three plans") the
 * amount's price: "same" ("identical", "equal", "ditto") or a comparison ("as
 * are all three plans", "so is every tier", "like every plan").
 */
const SEVERAL_SAME =
  /\b(?:same|identical|equal(?:ly)?|ditto)\b|\b(?:as|so)\s+(?:is|are|does|do)\s+(?:all|both|every|each|three)\b|\blike\s+(?:all|both|every|each)\b/i;
/** The same price for more than one thing, in the amount's own sentence: "the same price", "same rate", "costs the same". */
const SAME_PRICE_PHRASE = /\bsame\s+(?:prices?|rates?|costs?|fees?|amounts?)\b|\b(?:costs?|priced|runs?)\s+the\s+same\b/i;
/**
 * Same-price wording that is about price, for a sentence before the amount:
 * "the same price" (cost, rate, fee, amount, pricing; "the same monthly
 * price"), "costs the same", "priced the same", "identical price(s)",
 * "equally priced". Not "the same onboarding call" or "the same 12-month
 * agreement".
 */
const SAME_PRICE_BEFORE =
  /\bsame\s+(?:monthly\s+|yearly\s+|annual\s+)?(?:prices?|pricing|costs?|rates?|fees?|amounts?)\b|\b(?:costs?|costing|priced)\s+(?:exactly\s+|just\s+)?the\s+same\b|\bidentical(?:ly)?\s+(?:in\s+)?(?:prices?|priced|pricing|costs?|rates?)\b|\bpriced\s+(?:identically|equally)\b|\bequal(?:ly)?\s+(?:in\s+)?(?:prices?|priced|pricing|costs?)\b/i;
/** Words that price something: "every plan costs that much", "the price of every plan", "all three plans are priced that way". */
const PRICE_WORD = /\b(?:costs?|costing|price[sd]?|pricing|rates?|fees?|charges?|charged|pays?|paying|paid|amounts?|that\s+much)\b/i;
/**
 * Several plans priced, for a later sentence: a price verb after them ("Every
 * plan costs that much.", "All three plans are priced that way."), their
 * price ("the price of every plan", "every plan's price") or "that much".
 * Not a price word elsewhere in the sentence ("Compare all three on the
 * pricing page.").
 */
const SEVERAL_PRICED = new RegExp(
  [
    `(?:${SEVERAL_PLANS.source})[^.;!?]*?\\b(?:costs?|costing|priced|charged?|charges|pays?)\\b`,
    `(?:${SEVERAL_PLANS.source})['’]s\\s+(?:prices?|pricing|costs?|rates?|fees?)\\b`,
    `\\b(?:prices?|costs?|rates?|fees?)\\s+(?:of|for)\\s+(?:${SEVERAL_PLANS.source})`,
    '\\bthat\\s+much\\b',
  ].join('|'),
  'i',
);
/**
 * A verb that says what plans include, not what they cost: "every plan
 * includes a reply to every review", "each plan also starts with keyword
 * research".
 */
const FEATURE_VERB =
  /\b(?:includes?|including|included|gets?|getting|comes?\s+with|coming\s+with|has|have|having|offers?|offered|offering|covers?|covered|covering|(?:starts?|begins?)\s+with|features?|featuring|provides?|provided|providing|contains?|adds?|adding|receives?|tracks?|uses?|needs?|requires?|supports?|keeps?|gives?|delivers?)\b/i;
/** A preposition that ties an amount to the plans after it: "for every plan", "on every plan", "across all three plans", "as with all three plans". */
const TIE_BEFORE = /\b(?:for|on|across|with|in|at|to|under|of|throughout|like)\s+$/i;
/** "too", "also" or "as well". */
const ADDING = /\b(?:too|also|as\s+well|likewise)\b/i;
/** A sentence that is only several plans, a verb like "are" and maybe "too": "All three plans are.", "Every plan, too.", "And every plan too." */
const SEVERAL_ONLY = new RegExp(
  `^[\\s*_]*(?:(?:and|so|but)\\s+)?(?:${SEVERAL_PLANS.source})[\\s,]*(?:(?:is|are|does|do|will|would|can)\\b)?[\\s,]*(?:(?:too|also|as\\s+well|likewise)\\b)?[\\s.!*_]*$`,
  'i',
);
/**
 * "both" with "the same price" or "costs the same", in a sentence that names
 * no plan: "No, both cost the same." (Not "each": "It costs the same each
 * month." is about one plan.)
 */
const bothSamePrice = (text: string) => /\bboth\b/i.test(text) && SAME_PRICE_PHRASE.test(text);

/**
 * Where a sentence ends: ".", "!" or "?" before a space or the line end (never
 * a decimal point or a thousands separator, nor the period of "vs.", "e.g.",
 * "i.e.", "cf.", "approx.", "incl." or "esp."), or ";".
 */
const SENTENCE_END = /(?<!\b(?:vs|VS|Vs|cf|e\.g|i\.e|approx|Approx|incl|Incl|esp|Esp))[.!?]["'”’)\]]*(?=\s|$)|;/g;
/** Where a clause ends inside a sentence. */
const CLAUSE_END = /[,:()|–—]|\s-\s/;

/** How many non-empty lines before an amount may name GBP Lite for it. */
const BINDING_LINES = 3;

const globalOf = (re: RegExp) => new RegExp(re.source, `${re.flags}g`);
const LITE_ALL = globalOf(LITE);
const OTHER_PLAN_ALL = globalOf(OTHER_PLAN);
const SEVERAL_PLANS_ALL = globalOf(SEVERAL_PLANS);
const OTHER_PLANS_ALL = globalOf(OTHER_PLANS);

function lastIndex(re: RegExp, text: string): number {
  let at = -1;
  for (const m of text.matchAll(re)) at = m.index;
  return at;
}

/** The last plan `text` names: Lite, another plan (several plans and "the other plans" included), or none. */
function lastPlan(text: string): 'lite' | 'other' | null {
  const lite = lastIndex(LITE_ALL, text);
  const other = Math.max(lastIndex(OTHER_PLAN_ALL, text), lastIndex(SEVERAL_PLANS_ALL, text), lastIndex(OTHER_PLANS_ALL, text));
  if (lite < 0 && other < 0) return null;
  return lite > other ? 'lite' : 'other';
}

/** True when `text` names another plan, several plans or "the other plans". */
function namesOtherPlans(text: string): boolean {
  return OTHER_PLAN.test(text) || SEVERAL_PLANS.test(text) || OTHER_PLANS.test(text);
}

/** Another plan by name, or "the other plans". */
const another = (text: string) => OTHER_PLAN.test(text) || OTHER_PLANS.test(text);
/** A clause that keeps the price of the plans it names open ("on request", "quoted"). */
const open = (text: string) => ON_REQUEST.test(text);

/** True when a preposition right before several plans ties the amount to them ("$1,200 a month for every plan"). */
function tiedToSeveral(text: string): boolean {
  for (const m of text.matchAll(SEVERAL_PLANS_ALL)) if (TIE_BEFORE.test(text.slice(0, m.index))) return true;
  return false;
}

/**
 * For a clause after the amount, in its sentence: true when it gives the
 * amount to several plans. Several plans take it unless the clause only says
 * what they include (a verb such as "includes", "gets", "comes with", "starts
 * with" and no price word): "as are all three plans", "so is every tier",
 * "like every plan", "for every plan", "across all three plans", "which is
 * what every plan costs", "and every plan too" take it; "and every plan
 * includes a reply to every review" does not.
 */
function severalTakeIt(clause: string): boolean {
  const text = prose(clause);
  if (!SEVERAL_PLANS.test(text)) return false;
  if (SEVERAL_SAME.test(text) || PRICE_WORD.test(text) || tiedToSeveral(text)) return true;
  return !FEATURE_VERB.test(text);
}

/**
 * For a later sentence of the line or the next non-empty line: true when it
 * gives the amount to several plans: "same" or a comparison ("All three plans
 * cost the same.", "So is every plan."), a price verb after the plans or
 * their price ("Every plan costs that much.", "the price of every plan", see
 * SEVERAL_PRICED), only "too", "also" or "as well" without a verb that says
 * what they include ("And every plan too."), or nothing but the plans and
 * "is" or "are" ("All three plans are."). "Every plan also includes review
 * replies.", "Every plan starts with keyword research." and "Compare all
 * three on the pricing page." do not.
 */
function severalTakeItLater(sentence: string): boolean {
  const text = prose(sentence);
  if (!SEVERAL_PLANS.test(text)) return false;
  if (SEVERAL_SAME.test(text) || SEVERAL_PRICED.test(text) || SEVERAL_ONLY.test(text)) return true;
  return ADDING.test(text) && !FEATURE_VERB.test(text);
}

/** "what <plan> costs" in a later sentence: "That is what GBP Pro costs." (R5-MCP-8). */
const WHAT_PLAN_COSTS = new RegExp(String.raw`\b[Ww]hat\s+(?:the\s+)?(?:${OTHER_PLAN.source})(?:\s+(?:plan|tier|package))?\s+(?:costs?|charges?|runs?)\b`);

/** A sentence after the amount's that gives another plan or several plans the same price, outside an "on request" or "quoted" clause. */
const laterTakesIt = (sentence: string) =>
  !open(sentence) && ((another(sentence) && (SAME_PRICE.test(sentence) || WHAT_PLAN_COSTS.test(sentence))) || severalTakeItLater(sentence) || bothSamePrice(sentence));

/** A question that is only another plan's name: "Standard?", "And GBP Basic+?", "What about the Pro plan?" (the "?" is not part of the sentence text). */
const PLAN_QUESTION = new RegExp(
  String.raw`^[\s*_]*(?:(?:[Aa]nd|[Oo]r|[Ww]hat\s+about|[Hh]ow\s+about)\s+)?(?:the\s+)?(?:${OTHER_PLAN.source})(?:\s+(?:plan|tier|package))?[\s*_]*$`,
);
/** An answer with same-price wording right after such a question: "Identical.", "Same price.", "The same.", "Ditto." */
const SAME_ANSWER = /^[\s*_]*(?:identical(?:ly)?|(?:the\s+)?same|ditto|equal(?:ly)?|likewise|no\s+different)\b/i;

/**
 * True when the sentences after the amount give it to another plan: one of
 * them does (laterTakesIt), or a question that is only another plan's name is
 * answered with same-price wording ("Standard? Identical."; R5-MCP-8).
 */
function laterSentencesTakeIt(sentences: readonly Sentence[]): boolean {
  if (sentences.some(({ text }) => laterTakesIt(text))) return true;
  return sentences.some((s, i) => s.question && PLAN_QUESTION.test(s.text) && i + 1 < sentences.length && SAME_ANSWER.test(sentences[i + 1].text));
}

/**
 * A sentence before the amount's that says another plan, "the other plans",
 * several plans or "both" cost the same, in price words (SAME_PRICE_BEFORE),
 * outside an "on request" or "quoted" clause. A question ("Do all three plans
 * cost the same?") does not count: the answer may be no.
 */
const earlierTakesIt = ({ text, question }: Sentence) => {
  const words = prose(text);
  return !question && !open(words) && (another(words) || SEVERAL_PLANS.test(words) || /\bboth\b/i.test(words)) && SAME_PRICE_BEFORE.test(words);
};

/** The sentence of the line that holds line[start, end), as [from, to). */
function sentenceBounds(line: string, start: number, end: number): [number, number] {
  let from = 0;
  for (const m of line.matchAll(SENTENCE_END)) {
    if (m.index >= end) return [from, m.index];
    if (m.index + m[0].length <= start) from = m.index + m[0].length;
  }
  return [from, line.length];
}

interface Sentence {
  text: string;
  /** It ends with "?". */
  question: boolean;
}

/** The sentences of `text` (see SENTENCE_END), each with whether it is a question. */
function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  let from = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    out.push({ text: text.slice(from, m.index), question: m[0].startsWith('?') });
    from = m.index + m[0].length;
  }
  out.push({ text: text.slice(from), question: false });
  return out;
}

type Binding = 'lite' | 'other' | 'unbound';

/**
 * Which plan the amount at line[start, end) is stated for (price scan):
 * - 'other' when "both" or "each" sits next to it; when its sentence names
 *   another plan, several plans or "the other plans" before it; when the rest
 *   of its sentence names another plan or "the other plans" outside a clause
 *   that says "on request" or "quoted", or has a clause that gives it to
 *   several plans (severalTakeIt); when its sentence says "the same price";
 *   when a sentence later on the line or on the next non-empty line gives
 *   another plan or "the other plans" the same price (same, also, too, as
 *   well) or gives it to several plans (severalTakeItLater), outside an "on
 *   request" or "quoted" clause; when a sentence earlier on the line or on
 *   the previous non-empty line, other than a question, says another plan,
 *   "the other plans", several plans or "both" cost the same in price words
 *   ("GBP Basic+ costs the same as GBP Lite.", "No, both cost the same.");
 *   or when the nearest heading in the 3 non-empty lines before names another
 *   plan by name, outside an "on request" or "quoted" clause, and not Lite;
 * - otherwise 'lite' when its sentence names Lite, else the nearest plan named
 *   before it (earlier on the line, then in the 3 non-empty lines before,
 *   `context`);
 * - 'unbound' when nothing names a plan.
 */
function bindingOf(line: string, start: number, end: number, context: readonly string[], next?: string): Binding {
  const [from, to] = sentenceBounds(line, start, end);
  const before = line.slice(from, start);
  const after = line.slice(end, to);
  if (BOTH_EACH_BEFORE.test(before) || BOTH_EACH_AFTER.test(after)) return 'other';
  if (namesOtherPlans(before)) return 'other';
  if (after.split(CLAUSE_END).some((clause) => !open(clause) && (another(clause) || severalTakeIt(clause)))) return 'other';
  if (SAME_PRICE_PHRASE.test(before) || SAME_PRICE_PHRASE.test(after)) return 'other';
  if (laterSentencesTakeIt(sentencesOf(line.slice(to)))) return 'other';
  if (next !== undefined && laterSentencesTakeIt(sentencesOf(next))) return 'other';
  if (sentencesOf(line.slice(0, from)).some(earlierTakesIt)) return 'other';
  const previous = context.at(-1);
  if (previous !== undefined && sentencesOf(previous).some(earlierTakesIt)) return 'other';
  const heading = context.findLast((l) => HEADING.test(l));
  if (heading !== undefined && !LITE.test(heading) && heading.split(CLAUSE_END).some((clause) => OTHER_PLAN.test(clause) && !open(clause))) return 'other';
  if (LITE.test(before) || LITE.test(after)) return 'lite';
  const earlier = [...context, line.slice(0, from)];
  for (let i = earlier.length - 1; i >= 0; i--) {
    const plan = lastPlan(earlier[i]);
    if (plan) return plan;
  }
  return 'unbound';
}

/**
 * Which plan an amount in a Markdown table row is stated for (price scan).
 * The amount's cell is read as a sentence first ("both", "each", another
 * plan, the same price, a same-price line after the row). Then the amount is
 * bound to its column header and to its row's first cell: it is stated for
 * GBP Lite only when one of them names Lite and neither names another plan.
 * (An amount in the row's first cell, or in the header row, is its own row or
 * column label: its cell's sentence may name Lite.)
 */
function tableBinding(row: string, start: number, end: number, header: readonly string[] | null, next: string | undefined): Binding {
  const spans = cellSpans(row);
  const k = spans.findIndex(([a, b]) => start >= a && end <= b);
  if (k < 0) return 'other';
  const [a, b] = spans[k];
  const own = bindingOf(row.slice(a, b), start - a, end - a, [], next);
  if (own === 'other') return 'other';
  const labels: string[] = [];
  if (header && header[k] !== undefined) labels.push(header[k]);
  if (k > 0) labels.push(row.slice(spans[0][0], spans[0][1]));
  if (labels.some((label) => namesOtherPlans(label))) return 'other';
  if (labels.some((label) => LITE.test(label))) return 'lite';
  return (k === 0 || header === null) && own === 'lite' ? 'lite' : 'unbound';
}

/** The index of the next non-empty line after lines[i], or undefined. */
function nextNonEmptyIndex(lines: readonly string[], i: number): number | undefined {
  for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) return j;
  return undefined;
}

/** The next non-empty line after lines[i], or undefined. */
function nextNonEmpty(lines: readonly string[], i: number): string | undefined {
  const j = nextNonEmptyIndex(lines, i);
  return j === undefined ? undefined : lines[j];
}

/**
 * True when `line` states an approved monthly amount for GBP Lite, naming
 * Lite before it and no other plan before it (`bind` gives the amount's
 * binding).
 */
function statesLiteAmount(line: string, monthly: readonly RegExp[], bind: (start: number, end: number) => Binding): boolean {
  for (const re of monthly) {
    for (const m of line.matchAll(re)) {
      const before = line.slice(0, m.index);
      if (LITE.test(before) && !namesOtherPlans(before) && bind(m.index, m.index + m[0].length) === 'lite') return true;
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

// ---------- Money amounts (pricing guard: reviewed dollar amounts) ----------

/**
 * The currencies moneyAmounts reads: US dollars ($, ＄, US$, $US; USD,
 * dollars or ¢ after a number), euros (€; EUR or euros after a number) and
 * pounds (£ only: on this site "GBP" is Google Business Profile, so "12 GBP
 * posts a month" is a count).
 */
export type Currency = 'USD' | 'EUR' | 'GBP';

/** A money amount moneyAmounts found. */
export interface MoneyAmount {
  /** As written, in the text moneyAmounts reads (entities decoded; emphasis, inline tags and link targets removed; spaces as one space): "$1,350", "1,350 US dollars", "twelve hundred dollars". */
  raw: string;
  currency: Currency;
  /** In units of the currency ("$1.2k" is 1200, "$1 200" 1200, "50¢" 0.5). Never NaN: digits that do not form one number ("$1,20,0", "$1,2000") are not read. */
  value: number;
  /** The line of the text it starts on, from 1. */
  line: number;
}

/** Named HTML entities moneyAmounts decodes (case ignored). Any numeric entity is decoded too. */
const NAMED_ENTITIES: Record<string, string> = {
  dollar: '$',
  amp: '&',
  nbsp: ' ',
  euro: '€',
  pound: '£',
  cent: '¢',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  ndash: '\u2013',
  mdash: '\u2014',
  minus: '\u2212',
  hyphen: '\u2010',
  dash: '\u2010',
  shy: '',
  zwj: '',
  zwnj: '',
  lrm: '',
  rlm: '',
  nobreak: '',
  thinsp: ' ',
  ensp: ' ',
  emsp: ' ',
  hairsp: ' ',
  numsp: ' ',
  puncsp: ' ',
  mediumspace: ' ',
  ast: '*',
  lowbar: '_',
};

/** An HTML entity: "&#36;", "&#x24;", "&dollar;". */
const ENTITY = /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,12});/g;

function decodeEntity(entity: string, body: string): string {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X';
    const cp = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    // A line break written as an entity stays on its line, so line numbers are the text's own.
    if (cp === 10 || cp === 13) return ' ';
    return cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? entity : String.fromCodePoint(cp);
  }
  return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
}

/** Soft hyphen, zero-width and direction marks, BOM: removed. */
const INVISIBLES = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
/** Tab, no-break space and the other Unicode spaces: read as a space. */
const SPACES = /[\t\f\v\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;
/** A line break tag ("<br>", "<br />"): a break (HARD_BREAK). */
const BREAK_TAG = /<br[ \t]{0,20}\/?>/gi;
/** What a line break tag becomes: a break no amount is read across, which is not a line of its own (line numbers stay the text's own). */
const HARD_BREAK = ' ';
/** A word break opportunity ("<wbr>"): removed, so "$1,<wbr>200" is $1,200. */
const WBR_TAG = /<wbr[ \t]{0,20}\/?>/gi;
/** A simple inline tag, opening (attributes allowed) or closing: "<sup>", "</sup>", "<span class=\"x\">", "<strong>". Read as a space, so superscript cents or a footnote stay apart ("$1,200<sup>00</sup>" is $1,200). */
const INLINE_TAG = /<\/?(?:sup|sub|span|strong|b|em|i|u|small|big|mark|s|strike|del|ins|abbr|code|data|font|q|cite|dfn|kbd|samp|var|time|bdi|bdo)\b[^<>\n]{0,200}>/gi;
/** A Markdown link or image target: "[5.0 on Google](https://...)" reads "[5.0 on Google]". */
const LINK_TARGET = /\]\([^()\s]{0,2000}\)/g;
/** A bare or angle-bracketed URL. */
const BARE_URL = /<?\bhttps?:\/\/[^\s<>()[\]]{1,2000}>?/gi;
/** Markdown emphasis markers: runs of *, _ and ~. */
const EMPHASIS = /[*_~]+/g;

/**
 * The text moneyAmounts reads, with the same lines: HTML entities decoded
 * (twice, so "&amp;#36;" is "$" too), invisible characters and word break tags
 * removed, spaces read as one space, line break tags read as a break that is
 * not a line (HARD_BREAK), inline tags read as a space, Markdown link targets,
 * URLs and emphasis markers removed, a full-width comma read as a comma. Each
 * step is one regex pass whose every match is bounded, so it runs in linear
 * time.
 */
function moneyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(ENTITY, decodeEntity)
    .replace(ENTITY, decodeEntity)
    .replace(INVISIBLES, '')
    .replace(SPACES, ' ')
    .replace(WBR_TAG, '')
    .replace(BREAK_TAG, HARD_BREAK)
    .replace(INLINE_TAG, ' ')
    .replace(LINK_TARGET, ']')
    .replace(BARE_URL, ' ')
    .replace(EMPHASIS, '')
    .replace(/，/g, ',')
    .replace(/ {2,}/g, ' ');
}

/** The next digit. */
const DIGIT = /\d/g;
/**
 * A number with its thousands grouped by spaces or apostrophes ("1 200",
 * "1'200", "1’200", "12 345 678"; every space is one space here) and an
 * optional decimal part ("1 200,00", "1 200.50"): one to three digits, then
 * groups of exactly three, all with the same separator. Sticky.
 */
const GROUPED_NUMBER = /\d{1,3}([ '’])\d{3}(?!\d)(?:\1\d{3}(?!\d))*(?:[.,]\d{1,2}(?!\d))?/y;
/** Digits, commas and periods that start and end with a digit ("1,200", "1.200,00", "1,20,0"). Sticky. It cannot end in a separator, so it runs in linear time. */
const PLAIN_NUMBER = /\d+(?:[.,]\d+)*/y;

/**
 * The number that starts at t[start] (a digit), with where it ends and its
 * value (NaN when its digits are not one number): a grouped number
 * (GROUPED_NUMBER) when there is one, else the digits, commas and periods
 * there (PLAIN_NUMBER, numberValue).
 */
function readNumber(t: string, start: number): { end: number; value: number } {
  GROUPED_NUMBER.lastIndex = start;
  const grouped = GROUPED_NUMBER.exec(t);
  if (grouped) {
    // Only the decimal part has a comma or a period.
    const [whole, decimals] = grouped[0].split(/[.,]/);
    return { end: start + grouped[0].length, value: Number(`${whole.replace(/[ '’]/g, '')}.${decimals ?? '0'}`) };
  }
  PLAIN_NUMBER.lastIndex = start;
  const digits = PLAIN_NUMBER.exec(t)?.[0] ?? t[start];
  return { end: start + digits.length, value: numberValue(digits) };
}

/** A number as written in US style: "1,200", "1200", "1,200.00", "1.2". */
const NUMBER_SHAPE = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
/** A number as written in European style: periods for thousands ("1.200", "1.200,00"), or a decimal comma ("50,00"). */
const EUROPEAN_THOUSANDS = /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d{1,2})?$/;
const EUROPEAN_DECIMAL = /^\d+,\d{2}$/;

/**
 * The value of a number as written: European thousands first ("1.200" is
 * 1,200, "1.200,00" too), then a decimal comma ("50,00" is 50), then US style
 * ("1,200.50"); NaN for anything else ("1,20,0", "1,2000").
 */
function numberValue(digits: string): number {
  if (EUROPEAN_THOUSANDS.test(digits)) return Number(digits.replace(/\./g, '').replace(',', '.'));
  if (EUROPEAN_DECIMAL.test(digits)) return Number(digits.replace(',', '.'));
  return NUMBER_SHAPE.test(digits) ? Number(digits.replace(/,/g, '')) : Number.NaN;
}
/**
 * A k right after a number or after one space ("$1.2k", "$1.2 K"), not the
 * start of a word ("$5 kits"). An m is not read as millions: "$1,200m" may
 * mean a month.
 */
const SUFFIX = / ?[kK](?![\p{L}\p{N}])/uy;
/** A scale word after a number: "$1.2 million", "12 hundred dollars", "$1.2 grand". */
const SCALE_AFTER = /[ -]?(hundred|thousand|million|billion|grand)(?![\p{L}\p{N}])/iuy;
const SCALES: Record<string, number> = { hundred: 100, thousand: 1_000, million: 1_000_000, billion: 1_000_000_000, grand: 1_000 };
/** What may join a number and a currency word or code after it: spaces, hyphens and dashes ("300-dollar", "50 - USD"). */
const JOIN_CHAR = /[ \-\u2010-\u2015\u2212]/;
/**
 * A currency code or word right after a number (sticky, read at one position),
 * with its currency, the factor of its unit, and whether it is a code that may
 * stand before a number ("US$99", "USD 99", "EUR 50"): such a code with a
 * number after it on its line belongs to that number, not to the one before it
 * ("Bundle of 3 — US$99" is not $3), as a sign does (signsNextAmount).
 */
const TRAILING: [RegExp, Currency, number, boolean][] = [
  [/(?:U\.S\.D\.|USD)(?![\p{L}\p{N}])/iuy, 'USD', 1, true],
  [/US\$/iy, 'USD', 1, true],
  [/(?:(?:US|U\.S\.|United States)[ \-\u2010-\u2015\u2212]{0,3})?dollars?(?![\p{L}\p{N}])/iuy, 'USD', 1, false],
  [/EUR(?![\p{L}\p{N}])/iuy, 'EUR', 1, true],
  [/euros?(?![\p{L}\p{N}])/iuy, 'EUR', 1, false],
];
const SIGN_CURRENCY: Record<string, Currency> = { $: 'USD', '＄': 'USD', '€': 'EUR', '£': 'GBP' };

const isAsciiLetter = (c: string | undefined) => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

/** True when t[i] is a currency sign with a number after it on its line (spaces between): the sign of the next amount, not one after the previous. */
function signsNextAmount(t: string, i: number): boolean {
  let j = i + 1;
  while (j < t.length && t[j] === ' ') j++;
  return isDigit(t[j]);
}

/**
 * The currency sign that ends at t[i], before a number, with where it starts:
 * "$", "US$", "U.S.$", "$US", "＄", "€", "£". A code before a number ("USD
 * 1,200") is not read: in "billed in USD 12 months at a time" the number is a
 * count.
 */
function leadingSign(t: string, i: number): { currency: Currency; start: number } | null {
  const sign = SIGN_CURRENCY[t[i]];
  if (sign) {
    const us = /(?:^|[^A-Za-z])(US|U\.S\.)$/.exec(t.slice(Math.max(0, i - 5), i));
    return { currency: sign, start: us ? i - us[1].length : i };
  }
  if ((t[i] === 'S' || t[i] === 's') && (t[i - 1] === 'U' || t[i - 1] === 'u') && (t[i - 2] === '$' || t[i - 2] === '＄')) return { currency: 'USD', start: i - 2 };
  return null;
}

/** The currency after a number, at t[j] (spaces, hyphens and dashes already skipped): a sign or a code not followed by a number on its line, or a currency word. */
function trailingCurrency(t: string, j: number): { currency: Currency; factor: number; end: number } | null {
  const sign = SIGN_CURRENCY[t[j]];
  if (sign) return signsNextAmount(t, j) ? null : { currency: sign, factor: 1, end: j + 1 };
  if (t[j] === '¢') return { currency: 'USD', factor: 0.01, end: j + 1 };
  if (!isAsciiLetter(t[j])) return null;
  for (const [re, currency, factor, leads] of TRAILING) {
    re.lastIndex = j;
    if (re.test(t)) return leads && signsNextAmount(t, re.lastIndex - 1) ? null : { currency, factor, end: re.lastIndex };
  }
  return null;
}

const SMALL_NUMBERS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const BIG_SCALES: Record<string, number> = { thousand: 1_000, million: 1_000_000, billion: 1_000_000_000 };
const isNumberWord = (w: string) => w in SMALL_NUMBERS || w in TENS || w === 'hundred' || w in BIG_SCALES;

/**
 * The value of spelled-out number words ("twelve hundred" 1200, "ninety nine"
 * 99, "one thousand two hundred" 1200, "three hundred and fifty" 350,
 * "thousand" 1000), or NaN when they are not one number in English word order
 * ("two fifty", "one two"). Each word is read once.
 */
function spelledValue(words: readonly string[]): number {
  let i = 0;
  const small = (): number | null => {
    const w = words[i] ?? '';
    if (w in SMALL_NUMBERS) {
      i++;
      return SMALL_NUMBERS[w];
    }
    if (!(w in TENS)) return null;
    i++;
    const unit = SMALL_NUMBERS[words[i] ?? ''];
    if (unit !== undefined && unit >= 1 && unit <= 9) {
      i++;
      return TENS[w] + unit;
    }
    return TENS[w];
  };
  /** A number below 10,000: "fifty", "twelve hundred", "three hundred and fifty", "hundred". */
  const group = (): number | null => {
    const s = small();
    if (words[i] !== 'hundred') return s;
    i++;
    const base = (s ?? 1) * 100;
    if (words[i] === 'and') {
      i++;
      const rest = small();
      return rest === null ? Number.NaN : base + rest;
    }
    return base + (small() ?? 0);
  };
  let total = 0;
  let lastScale = Number.POSITIVE_INFINITY;
  while (i < words.length) {
    const g = group();
    const scale = BIG_SCALES[words[i] ?? ''];
    if (scale !== undefined) {
      if (scale >= lastScale || Number.isNaN(g)) return Number.NaN;
      total += (g ?? 1) * scale;
      lastScale = scale;
      i++;
      if (words[i] === 'and') i++;
      continue;
    }
    if (g === null || Number.isNaN(g)) return Number.NaN;
    return i === words.length ? total + g : Number.NaN;
  }
  return total;
}

/** A currency word or code a spelled-out amount may come before ("fifty dollars", "fifty USD", "fifty euros"). */
const SPELLED_CURRENCY = /\b(?:dollars?|usd|eur|euros?)\b/gi;
/** "US", "U.S." or "United States" right before "dollars" ("three hundred US dollars"). */
const US_BEFORE_DOLLARS = /(?:^|[^A-Za-z])(?:US|U\.S\.|United States)[ \-\u2010-\u2015\u2212]{0,3}$/i;

interface Found {
  at: number;
  end: number;
  currency: Currency;
  value: number;
}

/**
 * The money amounts in `text`, in order, each with its currency and value. It
 * reads, after normalizing a copy of the text (moneyText), on one line only:
 * - a number with a currency sign before it ($, ＄, €, £, US$, U.S.$, $US;
 *   spaces between), or a currency after it (USD, EUR, U.S.D., US$, dollars,
 *   US dollars, U.S. dollars, United States dollars, euros, ¢; spaces,
 *   hyphens or dashes between: "300-dollar"). A sign or code with a number
 *   after it on its line belongs to that number, not to the one before it
 *   ("Bundle of 3 — US$99" is $99, not $3). A code before a number is not read
 *   ("USD 1,200": in "billed in USD 12 months" the number is a count), nor
 *   "GBP" (Google Business Profile here), nor the word "cents" ("our two
 *   cents"). Thousands separators
 *   (commas, periods, spaces, apostrophes: "$1 200" is 1,200), decimals, a k
 *   ("$1.2k" and "$1.2 k" are 1,200) and a scale word ("$1.2 million", "$1.2
 *   grand") are read, in US or European style (readNumber, numberValue).
 *   Digits that are not one number are not read ("$1,20,0", "$1,2000");
 * - spelled-out number words before dollars, USD, EUR or euros (zero to
 *   nineteen, the tens, hundred, thousand, million, billion, with hyphens and
 *   "and": "twelve hundred dollars" is 1,200, "ninety-nine USD" 99). Words it
 *   cannot read as one number are not read ("two fifty dollars", "one point
 *   two thousand dollars"), nor a scale word alone ("the million-dollar
 *   question", "a hundred dollars").
 * A number with no currency next to it on its line is never read, so counts
 * are not amounts, and nothing is read across a line break or a line break
 * tag ("$" / "1,200" is not read). Every step reads each character a bounded
 * number of times: linear time on any input.
 */
export function moneyAmounts(text: string): MoneyAmount[] {
  const t = moneyText(text);
  const found: Found[] = [];

  for (let pos = 0; ; ) {
    DIGIT.lastIndex = pos;
    const digit = DIGIT.exec(t);
    if (!digit) break;
    const start = digit.index;
    let { end, value } = readNumber(t, start);
    pos = end;
    SUFFIX.lastIndex = end;
    SCALE_AFTER.lastIndex = end;
    const suffix = SUFFIX.exec(t);
    const scale = suffix ? null : SCALE_AFTER.exec(t);
    if (suffix) {
      value *= 1_000;
      end = SUFFIX.lastIndex;
    } else if (scale) {
      value *= SCALES[scale[1].toLowerCase()];
      end = SCALE_AFTER.lastIndex;
    }
    if (Number.isNaN(value)) continue;
    // Back over spaces only: a currency is read on the number's own line.
    let i = start - 1;
    while (i >= 0 && t[i] === ' ') i--;
    const lead = i >= 0 ? leadingSign(t, i) : null;
    let j = end;
    while (j < t.length && JOIN_CHAR.test(t[j])) j++;
    const trail = trailingCurrency(t, j);
    if (lead) found.push({ at: lead.start, end: trail && trail.currency === lead.currency && trail.factor === 1 ? trail.end : end, currency: lead.currency, value });
    if (trail && (!lead || trail.currency !== lead.currency || trail.factor !== 1)) {
      found.push({ at: lead ? lead.start : start, end: trail.end, currency: trail.currency, value: value * trail.factor });
    }
  }

  for (const m of t.matchAll(SPELLED_CURRENCY)) {
    const word = m[0].toLowerCase();
    // A code with a number after it on its line belongs to that number ("Bundle of three — USD 99"), as above.
    if ((word === 'usd' || word === 'eur') && signsNextAmount(t, m.index + m[0].length - 1)) continue;
    let k = m.index;
    if (word.startsWith('dollar')) {
      const us = US_BEFORE_DOLLARS.exec(t.slice(Math.max(0, k - 20), k));
      if (us) k -= us[0].length - (/^[A-Za-z]/.test(us[0]) ? 0 : 1);
    }
    // The number words before it, read back to front, with where each starts, and the word that ends them.
    const words: [string, number][] = [];
    let before = '';
    for (;;) {
      let p = k - 1;
      while (p >= 0 && JOIN_CHAR.test(t[p])) p--;
      // A comma may follow thousand, million or billion: "one thousand, two hundred dollars".
      const comma = t[p] === ',' && words.length > 0;
      if (comma) {
        p--;
        while (p >= 0 && JOIN_CHAR.test(t[p])) p--;
      }
      if (!isAsciiLetter(t[p])) break;
      let q = p;
      while (q >= 0 && p - q < 10 && isAsciiLetter(t[q])) q--;
      if (isAsciiLetter(t[q])) break;
      const w = t.slice(q + 1, p + 1).toLowerCase();
      if (comma && !(w in BIG_SCALES)) break;
      if (!isNumberWord(w) && !(w === 'and' && words.length > 0)) {
        before = w;
        break;
      }
      words.push([w, q + 1]);
      k = q + 1;
    }
    words.reverse();
    // A leading "and" is not part of the number.
    const first = words.findIndex(([w]) => w !== 'and');
    // "one point two thousand dollars" is not read: a decimal in words is beyond this reader.
    if (first < 0 || before === 'point') continue;
    const run = words.slice(first);
    // A scale word alone is mostly an idiom ("the million-dollar question", "a hundred-dollar idea"): not read.
    if (run.length === 1 && (run[0][0] === 'hundred' || run[0][0] in BIG_SCALES)) continue;
    // "12 hundred dollars" is read with its digits (above).
    let p = run[0][1] - 1;
    while (p >= 0 && JOIN_CHAR.test(t[p])) p--;
    if (isDigit(t[p])) continue;
    const value = spelledValue(run.map(([w]) => w));
    if (Number.isNaN(value)) continue;
    const currency: Currency = word === 'eur' || word.startsWith('euro') ? 'EUR' : 'USD';
    found.push({ at: run[0][1], end: m.index + m[0].length, currency, value });
  }

  found.sort((a, b) => a.at - b.at);
  const breaks: number[] = [];
  for (let p = t.indexOf('\n'); p >= 0; p = t.indexOf('\n', p + 1)) breaks.push(p);
  let b = 0;
  return found.map((f) => {
    while (b < breaks.length && breaks[b] < f.at) b++;
    return { raw: t.slice(f.at, f.end).replace(/\s+/g, ' '), currency: f.currency, value: f.value, line: b + 1 };
  });
}

// ---------- Pricing guard ----------

export type PricingGuard =
  | { ok: true; statements: [string, string]; rule: string; detail: string }
  | { ok: false; detail: string };

/** A dollar amount a person reviewed for the /pricing page. */
export interface ReviewedAmount {
  /** The value in US dollars. */
  value: number;
  /** The approved GBP Lite price: the guard reads the amount in S1 in its place. */
  approved: boolean;
  /** What it is, and why it may appear on /pricing. */
  why: string;
}

/**
 * The dollar amounts a person reviewed for the /pricing page (US dollars). The
 * pricing guard passes only while every money amount in the page's own text
 * is in US dollars and has one of these values, where the approved entry
 * stands for the GBP Lite price: the guard reads the amount in S1 in its
 * place. So when the approved price changes everywhere at once (S1, the
 * llms.txt Prices bullet, every amount of it on /pricing), the guard passes
 * and serves the new price, and an old price left behind on /pricing fails it.
 * - Never add a GBP Lite price here: the approved entry is the only one, and
 *   its value comes from S1.
 * - A person must check a new value before it is added: once listed, the
 *   value may appear anywhere on /pricing, any number of times, for anything.
 */
export const REVIEWED_PRICING_AMOUNTS: readonly ReviewedAmount[] = [
  { value: 1200, approved: true, why: 'GBP Lite monthly price (S1); replaced by the S1 value when S1 changes' },
  { value: 50, approved: false, why: 'Multi-platform post sharing, per platform (add-on, never stated by the server)' },
  { value: 99, approved: false, why: 'Multi-platform post sharing, bundle of three platforms (add-on, never stated by the server)' },
  { value: 300, approved: false, why: 'GBP Lite harmful link removal, one time (add-on, never stated by the server)' },
];

/**
 * 1.1.0's services-and-pricing guide check, as 1.1.0's src/model.ts ran it
 * after its guard passed: the guide's body, index description and front
 * matter description, each scanned with 1.1.0's price scan
 * (guard110.scanText), the approved sentences and the reviewed figures. The
 * parts with a fee line, named as 1.1.0 named them.
 */
function guide110FeeParts(skills: readonly SkillRecord[], statements: readonly string[], reviewed: readonly ReviewedFigure[]): string[] {
  const id = TEXT_ID.skill(PRICING_SKILL);
  const parts: string[] = [];
  for (const record of skills) {
    if (record.name !== PRICING_SKILL) continue;
    const parsed = parseSkill(record.text);
    for (const [where, text] of [
      ['body', parsed.body],
      ['index description', record.indexDescription],
      ['front matter description', parsed.description],
    ] as const) {
      if (guard110.scanText(id, text, statements, reviewed).cls === 'fees') parts.push(`skill ${record.name} (${where})`);
    }
  }
  return parts;
}

/** A value to the cent, so "$1,200.00" is 1,200. */
const cents = (value: number) => Math.round(value * 100);

/**
 * The guard's own check, or null when it passes. `a` is the value of the
 * first money amount in S1 (moneyAmounts).
 * - Every money amount in the /pricing page's own text (never its llms.txt
 *   description) is in US dollars, with value `a` or the value of a reviewed
 *   amount other than the approved one (REVIEWED_PRICING_AMOUNTS).
 * - Every money amount in the services-and-pricing guide (body, front matter
 *   description, index description) is in US dollars, with value `a`.
 * Values are a set: one already allowed may appear any number of times, and
 * one that disappears never fails it.
 */
function reviewedAmountsProblem(skills: readonly SkillRecord[], pricingPage: { text: string } | undefined, s1: string): string | null {
  const a = moneyAmounts(s1)[0]?.value;
  const approved = a !== undefined && Number.isFinite(a) ? [cents(a)] : [];
  const allowed = new Set([...approved, ...REVIEWED_PRICING_AMOUNTS.filter((r) => !r.approved).map((r) => cents(r.value))]);
  const where = 'REVIEWED_PRICING_AMOUNTS in src/pricing.ts';
  for (const amount of moneyAmounts(pricingPage?.text ?? '')) {
    const at = `the ${PRICING_PAGE_ID} page states "${amount.raw}" (line ${amount.line})`;
    if (amount.currency !== 'USD') return `${at}, an amount that is not in US dollars (${where} lists dollar amounts only)`;
    if (!allowed.has(cents(amount.value))) return `${at}, a dollar amount that is neither the approved price nor a reviewed amount (${where})`;
  }
  for (const record of skills) {
    if (record.name !== PRICING_SKILL) continue;
    const parsed = parseSkill(record.text);
    for (const [part, text] of [
      ['body', parsed.body],
      ['front matter description', parsed.description],
      ['index description', record.indexDescription],
    ] as const) {
      for (const amount of moneyAmounts(text)) {
        if (amount.currency !== 'USD' || !approved.includes(cents(amount.value))) {
          return `skill ${record.name} (${part}) states an amount other than the approved price: "${amount.raw}" (the guide may state only the approved price; ${where} does not apply to it)`;
        }
      }
    }
  }
  return null;
}

/**
 * The pricing guard:
 * 1. 1.1.0's guard, frozen in src/guard110.ts. When it fails, its result is
 *    returned unchanged.
 * 2. 1.1.0's services-and-pricing guide check (guide110FeeParts), with
 *    1.1.0's detail.
 * 3. Reviewed dollar amounts on /pricing and in the guide
 *    (reviewedAmountsProblem).
 * 4. Otherwise 1.1.0's result: the two sentences, the rule and its detail.
 * So it fails whenever 1.1.0's guard fails. Step 3 reads amounts as a set of
 * values, so a wording-only edit (amounts reworded, reformatted, moved or
 * restated) never fails it; a new dollar value anywhere on /pricing or in the
 * guide does, until a person adds it to REVIEWED_PRICING_AMOUNTS.
 */
export function evaluatePricingGuard(
  llms: ParsedLlms,
  skills: SkillRecord[],
  pricingPage: { text: string } | undefined,
  reviewed: readonly ReviewedFigure[] = REVIEWED_CLIENT_FIGURES,
): PricingGuard {
  const g = guard110.evaluatePricingGuard(llms, skills, pricingPage);
  if (!g.ok) return g;
  const inGuide = guide110FeeParts(skills, g.statements, reviewed);
  if (inGuide.length) return { ok: false, detail: `an amount other than the approved price appears in ${inGuide.join(', ')}` };
  const problem = reviewedAmountsProblem(skills, pricingPage, g.statements[0]);
  if (problem) return { ok: false, detail: problem };
  return g;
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

const ANY_AMOUNT = new RegExp(AMOUNT, 'gi');
const ANY_SPELLED_DOLLARS = new RegExp(SPELLED_DOLLARS, 'gi');
/** A spelled-out amount needs one of these words, so the (slower) spelled-out pattern only runs on text that has one. */
const CURRENCY_WORD = /dollar|usd|eur/i;

/** The spelled-out dollar amounts in `text` ("fifty dollars", "fifty USD"). */
const spelledAmounts = (text: string) => (CURRENCY_WORD.test(text) ? [...text.matchAll(ANY_SPELLED_DOLLARS)] : []);

/** Currency amounts (value read) and spelled-out dollar amounts (value never read, so never the approved one). */
function signedAmounts(text: string): string[] {
  return [...text.matchAll(ANY_AMOUNT), ...spelledAmounts(text)].map((m) => m[0]);
}

/**
 * True when every amount in `line` is the approved one (the first dollar
 * amount of the approved sentences) and it has at least one: a fee line like
 * that is withheld because the scan cannot tell it states the price for GBP
 * Lite alone, not because it has another amount. Used for the wording of
 * warnings only.
 */
export function onlyApprovedAmounts(line: string, statements: readonly string[]): boolean {
  const approvedValue = amountValue(approvedAmounts(statements)[0]);
  if (CURRENCY_ONLY.test(line)) return false;
  const amounts = signedAmounts(line);
  return amounts.length > 0 && amounts.every((a) => isApprovedAmount(a, approvedValue));
}

/**
 * True when `line` has a table cell that starts with a number and has no
 * currency amount ("| GBP Lite | $1,200 | 50 |"): in a price table the scan
 * reads that number as an amount, so a row whose only currency amount is the
 * approved price can be a fee line because of it. Used for the wording of
 * warnings only.
 */
export function hasBareTableNumber(line: string): boolean {
  return line.includes('|') && tableCells(line).some((cell) => NUMERIC_CELL.test(cell) && !MONEY.test(cell));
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
 * it is stated for GBP Lite and no other plan (see bindingOf; in a table row,
 * tableBinding). A heading whose only amount is the approved monthly amount,
 * bound to no plan, counts as stated for GBP Lite when the next non-empty line
 * states that amount for GBP Lite. If any amount remains, the line is a fee
 * line, unless its exact (id, line) is a reviewed figure.
 */
export function scanText(id: string, text: string, approved: readonly string[], reviewed: readonly ReviewedFigure[] = REVIEWED_CLIENT_FIGURES): PriceScan {
  const monthly = approvedAmounts(approved).map((a) => new RegExp(escapeRegExp(a) + PER_MONTH, 'gi'));
  const scan: Omit<PriceScan, 'cls'> = { dollarLines: [], feeLines: [], approvedLines: [], reviewedLines: [] };
  const lines = text.split('\n');
  const tables = tablesIn(lines);
  const priceRows = new Set(tables.flatMap((t) => (PRICE_HEADER.test(lines[t.header]) ? t.rows : [])));
  /** Table row index -> the cells of its table's header row (null for the header row itself). */
  const headers = new Map<number, string[] | null>();
  for (const t of tables) {
    headers.set(t.header, null);
    for (const r of t.rows) headers.set(r, tableCells(lines[t.header]));
  }
  /** Which plan the amount at lines[i][start, end) is stated for. */
  const bindAt = (i: number, start: number, end: number, context: readonly string[]): Binding => {
    const next = nextNonEmpty(lines, i);
    const header = headers.get(i);
    return header !== undefined ? tableBinding(lines[i], start, end, header, next) : bindingOf(lines[i], start, end, context, next);
  };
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
        if (!s) continue;
        // An approved sentence with an amount is not removed where the binding gives that amount to another plan as
        // well: another plan before it in the same sentence, a same-price sentence after it, another plan's table column.
        const amount = MONEY.test(s) ? monthly.map((re) => new RegExp(re.source, 'i').exec(s)).find((m) => m !== null) : undefined;
        for (let at = rest.indexOf(s); at >= 0; at = rest.indexOf(s, at + s.length)) {
          if (amount && bindAt(i, at + amount.index, at + amount.index + amount[0].length, context) === 'other') continue;
          rest = rest.slice(0, at) + blank(s) + rest.slice(at + s.length);
          if (MONEY.test(s)) statesApproved = true;
        }
      }
      const unbound: [number, number][] = [];
      for (const re of monthly) {
        rest = rest.replace(re, (m: string, offset: number) => {
          const binding = bindAt(i, offset, offset + m.length, context);
          if (binding === 'unbound') unbound.push([offset, offset + m.length]);
          if (binding !== 'lite') return m;
          statesApproved = true;
          return blank(m);
        });
      }
      if (unbound.length && HEADING.test(line) && !currencyOnly) {
        let heading = rest;
        for (const [a, b] of unbound) heading = heading.slice(0, a) + blank(heading.slice(a, b)) + heading.slice(b);
        const j = nextNonEmptyIndex(lines, i);
        const below = [...context, line];
        if (!hasAmount(heading, priceRow) && j !== undefined && statesLiteAmount(lines[j], monthly, (start, end) => bindAt(j, start, end, below))) {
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
