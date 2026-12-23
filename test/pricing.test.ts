import { afterEach, describe, expect, it } from 'vitest';

import { pricingState, reviewableLines, withheldReason } from '../src/model.js';
import { approvedAmounts, evaluatePricingGuard, MONEY, PRICING_PAGE_ID, PRICING_SKILL, REVIEWED_CLIENT_FIGURES, scanText, TEXT_ID } from '../src/pricing.js';
import { WITHHELD_PAGE_NOTE } from '../src/server.js';
import { FIXTURE, fixtureInputs, S1, S2 } from './fixtures.js';
import { app, call, client, editedSnapshot, HOUR, model, REFRESH } from './helpers.js';

const APPROVED = [S1, S2];
const scan = (text: string, id = '/probe') => scanText(id, text, APPROVED);

/**
 * The pages served as title + link only on today's snapshot, and why each one
 * is. /dallas-seo is served again (its heading binds forward to the GBP Lite
 * line under it) and /keywords is served (its four Semrush CPC lines are
 * reviewed figures).
 */
const WITHHELD_TODAY = [
  '/blog/multi-location-seo-strategy', // a planning scenario in dollars
  '/gbp-roi', // made-up ROI math with other amounts
  '/pricing', // always: the add-on fees
  '/terms', // the $100 liability cap
  '/track-local-traffic-with-utm-tags', // illustrative value-per-visit math
];

/** The pages with reviewed figures, served on today's snapshot. */
const REVIEWED_PAGES = [
  '/case-studies/huntington-learning-center',
  '/competitor-evaluation',
  '/electrician-seo',
  '/keywords',
  '/blog/chatgpt-shopping-optimization-guide',
  '/twilio-call-tracking-google-business',
];

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

async function connect(m = model(), ageMs = HOUR) {
  const c = await client(app(m, ageMs), 'modern');
  open.push(c);
  return c;
}

describe('fail-closed price scan', () => {
  it.each([
    ['$', 'Post sharing is $50 per platform.'],
    ['$ and a space', 'Post sharing is $ 50 per platform.'],
    ['full-width ＄', 'Post sharing is ＄50 per platform.'],
    ['US$', 'Post sharing is US$50 per platform.'],
    ['USD before', 'Post sharing is USD 50 per platform.'],
    ['USD after', 'Post sharing: 50 USD per platform.'],
    ['dollars', 'Removal is 300 dollars, one time.'],
    ['$ after the number', 'Post sharing is 50$ per platform.'],
    ['a hyphen before "dollar"', 'On GBP Lite, removal is a 300-dollar one-time fee.'],
    ['a hyphen before "dollar" (add-on)', 'Post sharing is a 50-dollar add-on per platform.'],
    ['a hyphen before USD', 'Post sharing is a 50-USD add-on.'],
    ['spaces and a hyphen before USD', 'Post sharing: 50 - USD per platform.'],
    ['a spelled-out amount', 'Post sharing costs fifty dollars per platform.'],
    ['a spelled-out amount with US', 'Our liability is capped at one hundred US dollars.'],
    ['a spelled-out hyphenated amount', 'A twenty-five-dollar fee applies.'],
    ['€', 'Post sharing is €50 per platform.'],
    ['£', 'Post sharing is £50 per platform.'],
    ['a soft hyphen after $', `Removal is a $${String.fromCharCode(0xad)}300 one-time fee.`],
    ['a zero-width space after $', `Removal is a $${String.fromCharCode(0x200b)}300 one-time fee.`],
  ])('catches an amount written with %s', (_form, line) => {
    expect(scan(line).feeLines).toEqual([line]);
  });

  it.each([
    ['digits and "US dollars"', 'Harmful link removal is a one-time fee of 300 US dollars.'],
    ['digits and "US-dollar"', 'Harmful link removal is a 300 US-dollar one-time fee.'],
    ['digits and "U.S. dollars"', 'Harmful link removal is 300 U.S. dollars, one time.'],
    ['a spelled-out number before USD', 'Post sharing is fifty USD per platform.'],
    ['a spelled-out number before EUR', 'Post sharing is fifty EUR per platform.'],
    ['a bold number', 'Post sharing is $**50** per platform.'],
    ['a bold sign', 'Post sharing is **$**50 per platform.'],
    ['an italic number', 'Post sharing is $*50* per platform.'],
    ['a sign in <sup>', 'Post sharing is <sup>$</sup>50 per platform.'],
    ['a sign in <sub>', 'Post sharing is <sub>$</sub>50 per platform.'],
    ['&#36;', 'Post sharing is &#36;50 per platform.'],
    ['&#x24;', 'Post sharing is &#x24;50 per platform.'],
    ['&dollar;', 'Post sharing is &dollar;50 per platform.'],
  ])('catches an amount written with %s (round-5 review R5-MCP-5)', (_form, line) => {
    expect(scan(line).feeLines).toEqual([line]);
  });

  it('a line that is only a currency sign or code is a fee line', () => {
    for (const sign of ['$', '**$**', 'USD', '  ＄  ', '€', '- $', '<sup>$</sup>', '&#36;', '&dollar;']) expect(scan(sign).feeLines, sign).toEqual([sign]);
    expect(scan('Harmful link removal\n\n$\n\n300\n\none-time')).toMatchObject({ cls: 'fees', feeLines: ['$'] });
  });

  it('every number in a table whose header names a currency or price is an amount', () => {
    const withDelimiter = '| Add-on | Price (USD) |\n|---|---|\n| Multi-platform post sharing | 50 per platform |\n| Bundle of three platforms | 99 |';
    expect(scan(withDelimiter).feeLines).toEqual(['| Multi-platform post sharing | 50 per platform |', '| Bundle of three platforms | 99 |']);
    // As the site writes tables: no delimiter row, the first row is the header.
    for (const header of ['| Service | Cost |', '| Item | Fee |', '| Plan | Rate |', '| Plan | $ |', '| Option | Pricing |', '| Add-on | USD |', '| Add-on | Amount |', '| Add-on | Charge |', '| Add-on | Investment |']) {
      expect(scan(`${header}\n| Link removal | 300 |`).feeLines, header).toEqual(['| Link removal | 300 |']);
    }
    // Without outer pipes the delimiter row marks the table.
    expect(scan('Add-on | Price\n--- | ---\nPost sharing | 50').feeLines).toEqual(['Post sharing | 50']);
    // A table whose header names no price: its numbers are not amounts.
    expect(scan('| Keyword | Monthly searches |\n| roofer near me | 2,400 |')).toMatchObject({ cls: 'none', dollarLines: [] });
    // The approved monthly amount stated for GBP Lite in a price table is still approved, but not without its $.
    expect(scan('| Plan | Price |\n| GBP Lite | $1,200 a month |').cls).toBe('approved');
    expect(scan('| Plan | Price |\n| GBP Lite | 1,200 a month |').cls).toBe('fees');
  });

  it.each([
    'Post sharing to other platforms costs $50 for each platform, or $99 for three.',
    '| Post sharing | $50 each | $99 for three |',
    '$300, once.',
    'Harmful-link cleanup is an extra $300 charge on GBP Lite.',
    'Each additional location adds $400.',
    'Basic+ is $24,000 a year.',
    'GBP Basic+ is about $2k.',
  ])('any amount left is a fee line, whatever the wording: %s', (line) => {
    expect(scan(line).cls).toBe('fees');
  });

  it('a line with the approved price and another amount is a fee line (no "approved" escape)', () => {
    for (const line of [`${S1} Setup: $500.`, 'Lite runs $1,200 a month; link cleanup costs $300 once.']) {
      const r = scan(line);
      expect(r.feeLines, line).toEqual([line]);
      expect(r.approvedLines, line).toEqual([]);
    }
  });

  it.each([
    S1,
    '[GBP Lite](/pricing) is **$1,200 a month** on a 12-month agreement, with a deposit to start.',
    'GBP Lite is $1,200/mo on a 12-month agreement.',
    'The current published GBP Lite plan is $1,200 per month on a 12-month agreement.',
    'GBP Lite is $1,200 monthly on a 12-month agreement.',
    'Local SEO starts at $1,200 a month for GBP Lite.',
    'We offer three programs: GBP Lite, GBP Basic+ and Local Growth Standard. GBP Lite is $1,200 a month; [compare all three](/pricing).',
    'Cleanup of 5 listings on GBP Lite, 20+ on GBP Basic+. GBP Lite is $1,200 a month on a 12-month agreement, with a deposit to start.',
    'GBP Basic+ and Local Growth Standard are priced on request. $1,200 a month gets you GBP Lite.',
    // "per mo", "each month", "a mo"
    'GBP Lite is $1,200 per mo on a 12-month agreement.',
    'GBP Lite is $1,200 each month on a 12-month agreement.',
    'GBP Lite costs $1,200 a mo.',
    // Another plan later in the sentence, in a clause that says "on request" or "quoted"
    'GBP Lite is $1,200 a month on a 12-month agreement, and GBP Basic+ and Local Growth Standard are priced on request.',
    'GBP Lite is $1,200 a month and GBP Basic+ is quoted for your scope.',
    // Plain words are not plan names
    'GBP Lite is $1,200 a month and handles basic local SEO.',
    'GBP Lite is $1,200 a month for steady local growth.',
    'For local growth on a budget, GBP Lite is $1,200 a month.',
    'GBP Lite is $1,200 a month, our standard starting point, plus a deposit.',
    'GBP Lite covers the basics. It is $1,200 a month.',
    'The basic plan, GBP Lite, is $1,200 a month.',
  ])('the approved monthly amount stated for GBP Lite is approved: %s', (line) => {
    const r = scan(line);
    expect(r.cls).toBe('approved');
    expect(r.approvedLines).toEqual([line]);
  });

  it('"Lite" in one of the 3 non-empty lines before binds the amount; 4 lines before does not', () => {
    expect(scan('### GBP Lite\n\nFor owners who want us managing the profile.\n\n$1,200/month').cls).toBe('approved');
    expect(scan('### GBP Lite\none\ntwo\nthree\n$1,200/month').cls).toBe('fees');
  });

  it('the approved amount without "a month", or bound to no plan, is a fee line', () => {
    expect(scan('GBP Lite costs $1,200.').cls).toBe('fees');
    expect(scan('## WHAT $1,200 A MONTH covers.').cls).toBe('fees');
  });

  it('a reviewed line is served only on its own page and only while it is unchanged', () => {
    const r = REVIEWED_CLIENT_FIGURES[0];
    expect(scanText(r.id, r.line, APPROVED)).toMatchObject({ cls: 'none', feeLines: [], reviewedLines: [r.line] });
    expect(scanText('/other-page', r.line, APPROVED).cls).toBe('fees');
    expect(scanText(r.id, `${r.line} `, APPROVED).cls).toBe('fees');
    // The reviewed list can be passed in (the model does, for tests).
    expect(scanText(r.id, r.line, APPROVED, []).cls).toBe('fees');
  });
});

describe('GBP Lite binding (approved amount on the wrong plan)', () => {
  it.each([
    'Local Growth Standard is $1,200 a month.',
    'GBP Basic+ costs $1,200 a month too.',
    'All three plans are $1,200 a month.',
    'GBP Basic+ costs $1,200 a month, like GBP Lite.',
    'GBP Lite and GBP Basic+ are $1,200 a month.',
    'All three plans are $1,200 a month, starting with GBP Lite.',
    '### GBP Lite\nGBP Basic+: $1,200 a month',
    '### GBP Lite\n$1,200 a month for Basic+',
    '### GBP Lite\n### GBP Basic+\n$1,200/mo',
    // The amount's sentence names another plan before it, even with Lite nearer.
    'GBP Basic+ and GBP Lite are $1,200 a month.',
    'The Lite and Plus tiers cost $1,200 a month.',
    'GBP Pro is $1,200 a month. GBP Lite is our entry plan.',
    'GBP Lite is our entry plan. The new Enterprise tier is $1,200 a month.',
    '### GBP Lite\n\nGBP Starter is $1,200 a month.',
    '| GBP Lite | $1,200 a month |\n| Growth Standard | $1,200 a month |',
    'GBP LITE AND LOCAL GROWTH STANDARD: $1,200 A MONTH',
    // "both" or "each" next to the amount.
    'GBP Lite and Standard are both $1,200 a month.',
    'Lite and Growth Standard: $1,200 a month each.',
    'GBP Lite is $1,200 a month for each additional location.',
    'GBP Lite and the Growth tier both start at $1,200 a month.',
    'We have two tiers for GBP Lite clients, each of which costs $1,200 a month.',
    // Another plan after the amount, to the end of its sentence, outside a clause with "on request" or "quoted".
    'GBP Lite costs $1,200 a month, as does GBP Basic+.',
    'GBP Lite is $1,200 a month, and so is Local Growth Standard.',
    'GBP Lite is $1,200 a month, and so is the Standard plan.',
    'GBP Lite is $1,200 a month and so is Basic+, which is otherwise quoted.',
    // A later sentence of the line gives another plan the same price.
    'GBP Lite costs $1,200 a month; Pro costs the same.',
    'Lite: $1,200 a month. Standard: same price.',
    // "Lite" later on the line, outside the amount's sentence, does not bind it.
    'The new tier is $1,200 a month. GBP Lite is our entry plan.',
  ])('is a fee line: %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });
});

describe('the approved amount is never served as another plan’s price (round-2 review MCP2-3)', () => {
  it.each([
    // "The other plans", several plans with "same" or a comparison ("as are", "so are", "like"), or "same price" in the
    // amount's sentence (the reviewer's probes).
    'GBP Lite is $1,200 a month, as are all three plans.',
    'GBP Lite is $1,200 a month, like every other plan.',
    'GBP Lite is $1,200 a month, and the other two plans cost the same.',
    'GBP Lite is $1,200 a month, as is every package we sell.',
    'GBP Lite is $1,200 a month, and so are all three plans.',
    'GBP Lite is $1,200 a month, like all three plans.',
    'GBP Lite is $1,200 a month, the same price as before.',
    'Unlike the other tiers, GBP Lite is $1,200 a month.',
    // A later sentence of the line, or the next non-empty line, names another plan or the other plans with same, also or
    // too, or several plans with same.
    'GBP Lite is $1,200 a month. All three plans cost the same.',
    'GBP Lite is $1,200 a month; the other tiers are the same price.',
    'GBP Lite is $1,200 a month.\nGBP Pro costs the same.',
    'GBP Lite is $1,200 a month.\n\nLocal Growth Standard is too.',
    'GBP Lite is $1,200 a month.\nThe other plans start there as well.',
    'GBP Lite is $1,200 a month on a 12-month agreement.\n- GBP Basic+: also $1,200 a month',
    // The approved sentence itself, given to another plan as well.
    `${S1}\nGBP Pro costs the same.`,
    `${S1} GBP Pro is too.`,
    `Like GBP Pro, ${S1}`,
    `| Plan | GBP Basic+ |\n| Price | ${S1} |`,
    // Tables: each amount is bound to its column header and its row's first cell.
    '| Plan | GBP Basic+ | GBP Lite |\n| Price | $1,200 a month | $1,200 a month |',
    '| Plan | GBP Lite | GBP Pro |\n| Price | $1,200 a month | $1,200 a month |',
    '| GBP Lite | GBP Basic+ |\n| $1,200 a month | $1,200 a month |',
    '| Plan | Price |\n| GBP Lite and GBP Basic+ | $1,200 a month |',
    '| Plan | Price |\n| Basic+ | $1,200 a month |',
    '| | GBP Lite |\n| GBP Pro | $1,200 a month |',
    '| Plan | Price |\n| Monthly | $1,200 a month |',
    '| Plan | Price |\n| Entry plan | GBP Lite: $1,200 a month |',
    '| Plan | Price |\n| GBP Lite | $1,200 a month each |',
    '| Plan | Price |\n| GBP Lite | $1,200 a month |\n| GBP Pro | same |',
    // A heading above that names another plan wins over "Lite" in the sentence.
    '### GBP Standard\n\nIncludes everything in Lite for $1,200 a month.',
    // "vs." does not end the sentence.
    'GBP Pro (vs. GBP Lite) is $1,200 a month.',
    // Lite as written or in capitals: "lite" is not the plan.
    'Our lite audit costs $1,200 a month.',
  ])('is a fee line: %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it.each([
    // The other plans in a clause that keeps their price open.
    'GBP Lite is $1,200 a month, and the other plans are priced on request.',
    'GBP Lite is $1,200 a month; the other two plans are quoted for your scope.',
    // A next line that names another plan without same, also or too, or says "also" without a plan.
    'GBP Lite is $1,200 a month.\nGBP Basic+ tracks 5 keywords with 20 posts a month.',
    'GBP Lite is $1,200 a month.\nYou can also add a second location later.',
    // Several plans with what every plan includes: features, not a price (round-3 review MCP3-1 decision; fee lines in
    // round 3, approved in 1.1.0).
    'GBP Lite is $1,200 a month and every plan includes a reply to every review.',
    'GBP Lite is $1,200 a month and all plans include review replies.',
    // Tables whose column header or row names Lite and nothing else.
    '| Plan | Price |\n| GBP Lite | $1,200 a month |',
    '| | GBP Lite | GBP Basic+ |\n| Price | $1,200 a month | On request |',
    '| Plan | GBP Basic+ | GBP Lite |\n| Price | On request | $1,200 a month |',
    '| GBP LITE | $1,200 A MONTH |',
    // A heading above that names Lite.
    '### GBP Lite\n\nIncludes a reply to every review for $1,200 a month.',
    // "e.g." does not end the sentence either.
    'GBP Lite (e.g. for one location) is $1,200 a month.',
    // The approved sentences as the guides quote them, and in a table that names no other plan.
    `Say exactly: "${S1}" and "${S2}" State no other price or fee.`,
    `- On price, say only: "${S1}" and "${S2}"`,
    `| Question | Answer |\n| How much? | ${S1} |`,
  ])('stays approved: %s', (text) => {
    expect(scan(text).cls).toBe('approved');
  });

  it.each([
    [
      '/citation-audit',
      'Citation audit and corrections are included in every [Local Howl plan](/pricing): cleanup of 5 listings on GBP Lite, 20+ a year on GBP Basic+ and 45+ a year on Local Growth Standard. GBP Lite is $1,200 a month on a 12-month agreement, with a deposit to start; the other plans are priced on request. Beyond that, the scope depends on the locations and work involved, and we explain any additional cleanup or directory fees before that work starts.\nHow is a citation different from a backlink?',
    ],
    [
      '/dallas-seo',
      '## WHAT $1,200 A MONTH covers.\n\n[GBP Lite](/pricing) is $1,200 a month on a 12-month agreement, with a deposit to start.\n\nGBP Basic+ tracks 5 keywords with 20 posts a month and adds deeper technical audits. Both are priced on request. Every plan starts with keyword research.',
    ],
    [
      '/google-business-profile-optimization',
      '- GBP Lite ($1,200 a month on a 12-month agreement): three keywords, a 5 × 5 grid and 12 posts monthly.\n- GBP Basic+ (priced on request): five keywords, a 7 × 7 grid and 20 posts monthly.',
    ],
    [
      '/kirkwood-seo',
      'GBP Lite is $1,200 a month on a 12-month agreement; GBP Basic+ and Local Growth Standard are priced on request. Each plan includes 4 Google Business Profile posts per tracked keyword a month. Working outside Kirkwood too? See the [other markets](/markets) we work in.',
    ],
  ])('wording from today’s %s stays approved', (_page, text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });
});

describe('a heading above, several plans and same-price wording before the amount (round-3 reviews MCP3-1, MCP3-3)', () => {
  const FAQ = 'GBP Lite is $1,200 a month, and yes, there is a contract: a 12-month agreement, with a deposit to start. GBP Basic+ and Local Growth Standard are priced on request, so ask about their billing terms when you get pricing.';
  const KIRKWOOD =
    'GBP Lite is $1,200 a month on a 12-month agreement; GBP Basic+ and Local Growth Standard are priced on request. Each plan includes 4 Google Business Profile posts per tracked keyword a month: 12, 20 or 24 posts for 3, 5 or 6 keywords.';

  it.each([
    ['names the other plans in a quoted clause', '## How to state price (GBP Basic+ and Standard are quoted)\n\nGBP Lite is $1,200 a month.'],
    ['names them in an on-request clause', '## Pricing: GBP Basic+ and Local Growth Standard are priced on request\n\nGBP Lite is $1,200 a month on a 12-month agreement.'],
  ])('a heading above that %s leaves the amount to GBP Lite, as a sentence would', (_why, text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });

  it('a heading above that names another plan outside its quoted clause still takes the amount', () => {
    expect(scan('### GBP Standard (GBP Basic+ is quoted)\n\nIncludes everything in Lite for $1,200 a month.').cls).toBe('fees');
  });

  it('a quoted heading over the services-and-pricing guide’s "Say exactly:" line keeps the guard (it failed in round 3)', () => {
    const base = model();
    const withheld = (m: ReturnType<typeof model>) => {
      const p = pricingState(m, m.checkedAtMs + HOUR);
      return m.pages.filter((page) => withheldReason(page, p)).map((page) => page.id);
    };
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === PRICING_SKILL)!;
      skill.text = skill.text.replace(/^.*Say exactly:.*$/m, (line) => `## How to state price (GBP Basic+ and Standard are quoted)\n\n${line}`);
    });
    expect(s.skills.find((k) => k.name === PRICING_SKILL)!.text).toContain('## How to state price (GBP Basic+ and Standard are quoted)');
    const m = model(s);
    expect(base.guard.ok).toBe(true);
    expect(m.guard.ok).toBe(true);
    // No text is withheld that the copy under test serves (the heading may move the copy's own lines apart, so compare
    // which texts are withheld, not their lines).
    const withheldTexts = (x: typeof m) => new Set(x.textFindings.map((f) => f.where));
    for (const where of withheldTexts(m)) expect(withheldTexts(base).has(where), where).toBe(true);
    expect(withheld(m)).toEqual(withheld(base));
  });

  it.each([
    ['a later sentence with "also"', 'GBP Lite is $1,200 a month on a 12-month agreement. Every plan also starts with keyword research.'],
    ['the next line with "also"', 'GBP Lite is $1,200 a month on a 12-month agreement.\nAll plans also include review replies.'],
    ['the next line with "too"', 'GBP Lite is $1,200 a month.\nEach plan includes review replies too.'],
    ['the next line with "as well"', 'GBP Lite is $1,200 a month.\nAll three plans include review replies as well.'],
    ['a note cell of the GBP Lite row', '| Plan | Price | Notes |\n| GBP Lite | $1,200 a month | every plan includes review replies |'],
    ['today’s /kirkwood-seo line with "Each plan also includes"', KIRKWOOD.replace('Each plan includes', 'Each plan also includes')],
    ['today’s /faq line with "Every plan also includes review replies." added', `${FAQ} Every plan also includes review replies.`],
  ])('several plans with "also", "too" or "as well" describe features, so the amount stays approved: %s', (_where, text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });

  it.each([
    'GBP Lite is $1,200 a month.\nEvery plan is the same price.',
    'GBP Lite is $1,200 a month.\nAll three plans are identical in price.',
    'GBP Lite is $1,200 a month. Both tiers cost the same.',
    'GBP Lite is $1,200 a month. Both cost the same.',
  ])('several plans with "same" still take the amount: %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it('"costs the same each month" is about one plan, so the amount stays approved (only "both" stands for several plans)', () => {
    expect(scan('GBP Lite is $1,200 a month. It costs the same each month.')).toMatchObject({ cls: 'approved', feeLines: [] });
  });

  it.each([
    'GBP Lite is $1,200 a month on a 12-month agreement.\nGBP Basic+ also tracks 5 keywords.',
    'GBP Lite is $1,200 a month.\nThe other plans add backlinks as well.',
  ])('another plan or "the other plans" with "also", "too" or "as well" still takes the amount (fail closed): %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it.each([
    ['in the amount’s sentence (task wording)', 'Basic+ costs the same as GBP Lite: $1,200 a month'],
    ['a comparison in the amount’s sentence (task wording)', 'Like Basic+, GBP Lite is $1,200 a month'],
    ['on the line above', 'Basic+ costs the same as GBP Lite.\nGBP Lite is $1,200 a month.'],
    ['on the non-empty line above', 'GBP Basic+ costs the same as GBP Lite.\n\nGBP Lite is $1,200 a month on a 12-month agreement.'],
    ['earlier on the line', 'GBP Pro costs the same. GBP Lite is $1,200 a month.'],
    ['"both" earlier on the line', 'Is GBP Basic+ more expensive than GBP Lite? No, both cost the same. GBP Lite is $1,200 a month on a 12-month agreement.'],
    ['several plans on the line above', 'All three plans cost the same.\nGBP Lite is $1,200 a month.'],
    ['the other plans earlier on the line', 'The other plans are the same price. GBP Lite is $1,200 a month.'],
    ['over the approved sentence itself', `GBP Basic+ costs the same as GBP Lite.\n${S1}`],
    ['"approx." does not end the sentence', 'GBP Pro (approx. GBP Lite) is $1,200 a month.'],
    ['"incl." does not end the sentence', 'GBP Pro (incl. GBP Lite) is $1,200 a month.'],
  ])('same-price wording before the amount makes a fee line: %s', (_where, text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it.each([
    ['an earlier "also" cannot point at a later amount', 'GBP Basic+ also tracks 5 keywords.\nGBP Lite is $1,200 a month.'],
    ['the other plans on request', 'GBP Basic+ and Local Growth Standard are priced on request. GBP Lite is $1,200 a month.'],
    ['a quoted plan', 'GBP Basic+ is quoted, never the same price as GBP Lite.\nGBP Lite is $1,200 a month.'],
    ['a comparison of features', 'Like GBP Pro, GBP Lite includes review replies. GBP Lite is $1,200 a month.'],
    [
      'today’s /services-overview wording',
      'Our [local SEO services](/local-seo-services) bundle this work into three programs: GBP Lite, GBP Basic+ and Local Growth Standard. GBP Lite is $1,200 a month on a 12-month agreement; [compare all three](/pricing).',
    ],
  ])('without same-price wording the amount stays approved: %s', (_where, text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });
});

describe('several plans take the amount through a comparison, a price word or a preposition (round-4 review R4-MCP-2)', () => {
  it.each([
    // The reviewer's lines (approved in 1.1.0 and round 4, fee lines in round 3).
    'GBP Lite is $1,200 a month, for every plan.',
    'GBP Lite is $1,200 a month on every plan.',
    'GBP Lite is $1,200 a month across all three plans.',
    'GBP Lite is $1,200 a month, as with all three plans.',
    'GBP Lite is $1,200 a month, which is what every plan costs.',
    'GBP Lite is $1,200 a month, the price of every plan.',
    'GBP Lite is $1,200 a month — all three plans are.',
    'GBP Lite is $1,200 a month, and every plan costs that much.',
    'GBP Lite is $1,200 a month, and all three plans are priced that way.',
    'GBP Lite is $1,200 a month.\nEvery plan costs that much.',
    'GBP Lite is $1,200 a month.\nAll three plans are priced the same way.',
    // The task's forms.
    'GBP Lite is $1,200 a month, as are all three plans.',
    'GBP Lite is $1,200 a month, so is every tier.',
    'GBP Lite is $1,200 a month, like every plan.',
    'All plans are $1,200 a month.',
    'GBP Lite is $1,200 a month for every plan.',
    'Each plan is $1,200 a month.',
    // Only "too" with several plans, or nothing but the plans and "are", after the amount (a round-4 known limit).
    'GBP Lite is $1,200 a month, and every plan too.',
    'GBP Lite is $1,200 a month. All three plans are.',
    `${S1} The price of all three plans is the same.`,
  ])('is a fee line: %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it.each([
    'GBP Lite is $1,200 a month and every plan includes a reply to every review.',
    'GBP Lite is $1,200 a month and all plans include review replies.',
    'GBP Lite is $1,200 a month, and every plan comes with a dedicated strategist.',
    'GBP Lite is $1,200 a month. Each plan also includes review replies.',
    'GBP Lite is $1,200 a month.\nEvery plan also starts with keyword research.',
    // A price word that is not about the plans, in a later sentence.
    'GBP Lite is $1,200 a month on a 12-month agreement; compare all three on the [pricing page](/pricing).',
    'GBP Lite is $1,200 a month, and yes, there is a contract. Compare all three on the [pricing page](/pricing).',
  ])('a clause that says what the plans include, or names them without a price, stays approved: %s', (text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });
});

describe('more wording in a later sentence that gives the amount to another plan (round-5 review R5-MCP-8)', () => {
  it.each([
    'GBP Lite is $1,200 a month. So is GBP Basic+.',
    'GBP Lite is $1,200 a month. So are GBP Basic+ and Local Growth Standard.',
    'GBP Lite is $1,200 a month. GBP Basic+ is priced identically.',
    'GBP Lite is $1,200 a month. GBP Basic+ is equal.',
    'GBP Lite is $1,200 a month. GBP Basic+ is no different.',
    'GBP Lite is $1,200 a month. Upgrading to GBP Basic+ costs nothing extra.',
    'GBP Lite is $1,200 a month. GBP Basic+ costs no more.',
    'GBP Lite is $1,200 a month. That is what GBP Pro costs.',
    'GBP Lite is $1,200 a month. Standard? Identical.',
    'GBP Lite is $1,200 a month. And GBP Basic+? The same.',
    'GBP Lite is $1,200 a month.\nSo is GBP Basic+.',
    'GBP Lite is $1,200 a month.\nStandard? Same price.',
  ])('is a fee line: %s', (text) => {
    expect(scan(text).cls).toBe('fees');
  });

  it.each([
    'GBP Lite is $1,200 a month. Standard is a little more.',
    'GBP Lite is $1,200 a month. Standard? Priced on request.',
    'GBP Lite is $1,200 a month. Is GBP Basic+ right for you? Ask us.',
    'GBP Lite is $1,200 a month. GBP Basic+ is quoted, and so is Local Growth Standard.',
    'GBP Lite is $1,200 a month. All keywords are not created equal.',
  ])('stays approved: %s', (text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });
});

describe('same-price wording before the amount counts only in price words, and never in a question (round-4 reviews R4-MCP-1, R4-MCP-4)', () => {
  const FAQ_ANSWER = 'GBP Lite is $1,200 a month, and yes, there is a contract: a 12-month agreement, with a deposit to start. GBP Basic+ and Local Growth Standard are priced on request.';

  it.each([
    ['"the same" about something else on the line above', `All three plans start with the same onboarding call.\n${S1}`],
    ['"the same" about the agreement on the line above', `All plans use the same 12-month agreement.\n${S1}`],
    ['"identical" about contract terms earlier on the line', `Contract terms are identical across all three plans. ${S1}`],
    ['a heading with "the same rules"', `## How to state price (the same rules for every plan)\n${S1}`],
    ['a question with "same contract" above the answer (R4-MCP-4)', `How much does Local Howl cost? Do all three plans have the same contract?\n\n${FAQ_ANSWER}`],
    ['a question with "cost the same" above the answer', `Do all three plans cost the same?\n${S1}`],
    ['a question earlier on the line', `Is GBP Basic+ the same price as GBP Lite? ${S1}`],
  ])('stays approved: %s', (_why, text) => {
    expect(scan(text)).toMatchObject({ cls: 'approved', feeLines: [] });
  });

  it.each([
    ['"same price"', `Every plan is the same price.\n${S1}`],
    ['"the same monthly price"', `Every plan has the same monthly price.\n${S1}`],
    ['"same cost"', `All three plans have the same cost.\n${S1}`],
    ['"same rate"', `The other plans bill at the same rate.\n${S1}`],
    ['"costs the same"', `GBP Basic+ costs the same as GBP Lite.\n${S1}`],
    ['"priced the same"', `GBP Basic+ is priced the same as GBP Lite.\n${S1}`],
    ['"identical prices"', `All three plans have identical prices.\n${S1}`],
    ['"both" with "cost the same" in an answer after a question', `Is GBP Basic+ more expensive than GBP Lite? No, both cost the same. ${S1}`],
    ['an indirect question that ends with a period', `Users often ask whether every plan costs the same. It does not.\n${S1}`],
  ])('price wording makes a fee line: %s', (_why, text) => {
    expect(scan(text).cls).toBe('fees');
  });
});

describe('a heading binds forward to the GBP Lite line under it', () => {
  it('a heading whose only amount is the approved monthly amount is approved when the next non-empty line states it for GBP Lite', () => {
    const dallas = '## WHAT $1,200 A MONTH covers.\n\n[GBP Lite](/pricing) is $1,200 a month on a 12-month agreement, with a deposit to start.';
    const r = scan(dallas);
    expect(r.cls).toBe('approved');
    expect(r.approvedLines).toEqual(['## WHAT $1,200 A MONTH covers.', '[GBP Lite](/pricing) is $1,200 a month on a 12-month agreement, with a deposit to start.']);
    expect(scan('### $1,200/mo\nGBP Lite is $1,200 a month.').cls).toBe('approved');
  });

  it.each([
    ['the next line names Lite without the amount', '## Pricing: $1,200/mo\n\nGBP Lite covers your profile.'],
    ['the next line names another plan before the amount', '## $1,200 A MONTH\n\nGBP Basic+ and GBP Lite are $1,200 a month.'],
    ['the next line gives the amount to another plan too', '## $1,200 A MONTH\n\nGBP Lite is $1,200 a month, as is Standard.'],
    ['GBP Lite comes two lines down', '## $1,200 A MONTH\n\nWhat you get.\n\nGBP Lite is $1,200 a month.'],
    ['the heading has another amount', '## $1,200 A MONTH, $300 SETUP\n\nGBP Lite is $1,200 a month.'],
    ['the heading names another plan', '## GBP Basic+: $1,200 A MONTH\n\nGBP Lite is $1,200 a month.'],
    ['a plan named above binds the heading first', '### GBP Basic+\n\n## $1,200 A MONTH\n\nGBP Lite is $1,200 a month.'],
    ['"each" follows the amount', '## $1,200 A MONTH EACH\n\nGBP Lite is $1,200 a month.'],
    ['the line is not a heading', 'WHAT $1,200 A MONTH covers.\n\nGBP Lite is $1,200 a month.'],
  ])('the heading stays a fee line when %s', (_why, text) => {
    const r = scan(text);
    expect(r.cls).toBe('fees');
    expect(r.feeLines[0]).toBe(text.split('\n').find((l) => MONEY.test(l)));
  });

  it.skipIf(REFRESH)('/dallas-seo is served again, its heading approved', async () => {
    const m = model();
    const page = m.byId.get('/dallas-seo')!;
    expect(page.scan).toMatchObject({ cls: 'approved', feeLines: [] });
    expect(page.scan.approvedLines).toContain('## WHAT $1,200 A MONTH covers.');
    const r = await call(await connect(m), 'fetch', { id: '/dallas-seo' });
    expect(r.metadata.withheld).toBe(false);
    expect(r.text).toContain('## WHAT $1,200 A MONTH covers.');
  });
});

describe('REVIEWED_CLIENT_FIGURES', () => {
  it.skipIf(REFRESH)('every entry is a line in its text today', () => {
    const m = model();
    for (const r of REVIEWED_CLIENT_FIGURES) expect(reviewableLines(m, r.id), `${r.id}: ${r.line}`).toContain(r.line);
  });

  it('every entry has a reason, an amount, and names a page or a text that is not a page', () => {
    const textIds = new Set<string>([TEXT_ID.bullet, TEXT_ID.brandFact, TEXT_ID.service]);
    for (const r of REVIEWED_CLIENT_FIGURES) {
      expect(r.why.length, r.line).toBeGreaterThan(10);
      expect(MONEY.test(r.line), r.line).toBe(true);
      expect(r.id.startsWith('/') || textIds.has(r.id) || /^skill:[a-z0-9-]+$/.test(r.id), r.id).toBe(true);
    }
  });

  it('no entry states a Local Howl price or fee', () => {
    for (const r of REVIEWED_CLIENT_FIGURES) {
      expect(r.line, r.id).not.toMatch(/Local Howl|\bLite\b|\bBasic\b|Local Growth|\bplans?\b|\bfees?\b|\$1,200|\bper platform\b|\bbundle\b|\bone[-\s]?time\b/i);
    }
  });

  it('the /keywords Semrush cost-per-click lines are reviewed like the same figures on the Huntington case study', () => {
    const keywords = REVIEWED_CLIENT_FIGURES.filter((r) => r.id === '/keywords');
    expect(keywords.map((r) => r.line.match(/\$[\d.]+/)?.[0])).toEqual(['$13.98', '$6.52', '$6.88', '$7.92']);
    for (const r of keywords) expect(r.line, r.line).toMatch(/per click\)$/);
  });

  it.skipIf(REFRESH)('cover every currency figure on the six reviewed pages, so they stay served', async () => {
    const m = model();
    const p = pricingState(m, m.checkedAtMs + HOUR);
    for (const id of REVIEWED_PAGES) {
      const page = m.byId.get(id)!;
      expect(page.scan.feeLines, id).toEqual([]);
      expect(page.scan.reviewedLines.length, id).toBeGreaterThan(0);
      expect(withheldReason(page, p), id).toBeNull();
    }
    const c = await connect(m);
    const huntington = await call(c, 'fetch', { id: '/case-studies/huntington-learning-center' });
    expect(huntington.metadata.withheld).toBe(false);
    expect(huntington.text).toContain('$13.98');
    const keywords = await call(c, 'fetch', { id: '/keywords' });
    expect(keywords.metadata.withheld).toBe(false);
    expect(keywords.text).toContain('$13.98 per click');
  });
});

describe('withheld pages', () => {
  it('the note says the page has dollar figures, not that it states Local Howl prices', () => {
    expect(WITHHELD_PAGE_NOTE).toBe("Text withheld: this page has dollar figures this server does not repeat. Use get_pricing for Local Howl's prices, or open the link.");
  });

  it.skipIf(REFRESH)('on today’s snapshot are exactly the expected five', () => {
    const m = model();
    const p = pricingState(m, m.checkedAtMs + HOUR);
    expect(m.pages.filter((page) => withheldReason(page, p)).map((page) => page.id)).toEqual(WITHHELD_TODAY);
  });
});

describe('neutral title for a withheld page whose title carries an amount', () => {
  const FEE_TITLE = 'Harmful link cleanup: $300 one-time fee on GBP Lite';
  /** A served page without an amount (today: /authority-building). */
  const target = () => {
    const m = model();
    const today = m.byId.get('/authority-building');
    return today?.scan.cls === 'none' ? today.id : m.pages.find((p) => p.section === 'pages' && p.id !== '/' && p.scan.cls === 'none')!.id;
  };
  const withFeeTitle = (id: string) =>
    model(
      editedSnapshot((s) => {
        const p = s.pages.find((x) => x.id === id)!;
        p.title = FEE_TITLE;
        p.text = p.text.replace(/^# .*$/m, `# ${FEE_TITLE}`);
      }),
    );

  it('fetch, list_pages and search show the path instead', async () => {
    const id = target();
    const c = await connect(withFeeTitle(id));
    const f = await call(c, 'fetch', { id });
    expect(f.metadata.withheld).toBe(true);
    expect(f.title).toBe(id);
    expect(f.text).toBe(`# ${id}\n\n${WITHHELD_PAGE_NOTE}\n\nhttps://www.localhowl.com${id}\n`);
    const list = await call(c, 'list_pages', { limit: 200 });
    expect(list.pages.find((x: { id: string }) => x.id === id).title).toBe(id);
    // The fee title is not listed; any other page of the copy under test that matches stays listed (round-3 review MCP3-5).
    const ids = (r: { pages: { id: string }[] }) => r.pages.map((x) => x.id);
    const before = ids(await call(await connect(), 'list_pages', { contains: 'harmful link cleanup', limit: 200 })).filter((x) => x !== id);
    const after = await call(c, 'list_pages', { contains: 'harmful link cleanup', limit: 200 });
    expect(ids(after)).not.toContain(id);
    expect(ids(after)).toEqual(before);
    expect(after.total).toBe(before.length);
    const s = await call(c, 'search', { query: id.slice(1).replace(/[-/]/g, ' ') });
    const hit = s.results.find((x: { id: string }) => x.id === id);
    if (hit) expect(hit.title).toBe(id);
    expect(JSON.stringify([f, list, s])).not.toContain('$300');
  });

  it.skipIf(REFRESH)('today: search "authority building" finds /authority-building under its path', async () => {
    const c = await connect(withFeeTitle('/authority-building'));
    const hit = (await call(c, 'search', { query: 'authority building' })).results.find((x: { id: string }) => x.id === '/authority-building');
    expect(hit?.title).toBe('/authority-building');
  });

  it('a served page keeps its title', async () => {
    const id = target();
    const r = await call(await connect(), 'fetch', { id });
    expect(r.title).not.toBe(id);
  });
});

describe('pricing guard and the /pricing page', () => {
  /*
   * 1.1.0's own guard tests (git show 1d5fa66:test/pricing.test.ts), on the
   * frozen fixture (test/fixtures.ts) instead of data/, so they hold on any
   * copy test:refresh runs on. One expectation changed in round 7 (marked
   * below). The guard's own tests are in test/guard.test.ts.
   */
  const amount = '$1,200';
  const statement = S1.replace(/\.$/, '');
  const pricingText = () => FIXTURE.pricing;
  const guardFor = (text: string | undefined) => {
    const i = fixtureInputs();
    return evaluatePricingGuard(i.llms, i.skills, text === undefined ? undefined : { text });
  };
  /** The line of /pricing where text appended as `${pricingText()}\n\n${added}` starts. */
  const added = pricingText().split('\n').length + 2;

  it('passes on today’s snapshot, where /pricing says the approved sentence', () => {
    expect(pricingText()).toContain('GBP Lite is $1,200 a month on a 12-month agreement');
    expect(guardFor(pricingText())).toMatchObject({ ok: true, statements: [S1, S2] });
  });

  it('passes on the copy, where /pricing says the approved GBP Lite sentence', () => {
    expect(guardFor(pricingText())).toMatchObject({ ok: true });
    expect(pricingText()).toContain(statement);
  });

  it('fails when /pricing changes the GBP Lite price, keeps the old sentence but states another, or is missing', () => {
    expect(guardFor(pricingText().replaceAll(amount, '$9,876'))).toEqual({ ok: false, detail: `the /pricing page does not say "${statement}"` });
    expect(guardFor(`${pricingText()}\n\n## More\n\n- GBP Lite: $9,876 a month\n`)).toEqual({
      ok: false,
      detail: 'the /pricing page states another monthly amount for GBP Lite: "$9,876 a month"',
    });
    expect(guardFor(`${pricingText()}\n\n### GBP Lite\n\n$9,876/mo\n`)).toEqual({ ok: false, detail: `the /pricing page's GBP Lite section states another amount: "$9,876"` });
    expect(guardFor(undefined)).toEqual({ ok: false, detail: 'the /pricing page is not in the snapshot' });
  });

  it.each([
    ['a tier card with "per mo"', '### GBP Lite\n\n$9,876 per mo'],
    ['a tier card with k shorthand', '### GBP Lite\n\n$9.9k/month'],
    ['a tier card with "per month" on the next line', '### GBP Lite\n\n$9,876\n\nper month'],
    ['a tier card amount without a period', '### GBP LITE\n\nFrom $9,876'],
    ['a comparison table column', '## Compare\n\n| | GBP Lite | GBP Basic+ |\n| Price | $9,876 a month | On request |'],
    ['a comparison table row', '## Compare\n\n| Plan | Price |\n| GBP Lite | $9,876 |'],
    ['a list line with "per mo"', '## More\n\n- GBP Lite: $9,876 per mo'],
    ['a heading over a GBP Lite line', '## WHAT $9,876 A MONTH covers.\n\nGBP Lite covers your profile.'],
  ])('fails on another GBP Lite amount in %s', (_where, text) => {
    expect(guardFor(`${pricingText()}\n\n${text}\n`).ok).toBe(false);
  });

  it('the approved amount in the GBP Lite section does not fail it', () => {
    expect(guardFor(`${pricingText()}\n\n### GBP Lite\n\n${amount}/mo\n`).ok).toBe(true);
  });

  // Changed in round 7: 1.1.0 passed another plan's amount. It is a dollar value no person has reviewed
  // (REVIEWED_PRICING_AMOUNTS), so the guard now fails it.
  it('another plan’s amount fails it: a dollar value no person has reviewed (1.1.0 passed it)', () => {
    expect(guardFor(`${pricingText()}\n\n### GBP Basic+\n\n$2,500/mo\n`)).toEqual({
      ok: false,
      detail: `the /pricing page states "$2,500" (line ${added + 2}), a dollar amount that is neither the approved price nor a reviewed amount (REVIEWED_PRICING_AMOUNTS in src/pricing.ts)`,
    });
    expect(guardFor(`${pricingText()}\n\n## Compare\n\n| | GBP Lite | GBP Basic+ |\n| Price | ${amount} a month | $2,500 a month |\n`).ok).toBe(false);
  });

  describe('on the copy under test', () => {
    const base = model();
    /** The approved GBP Lite sentence and its amount, as the copy states them ("$1,200"). */
    const lite = base.guard.ok ? base.guard.statements[0] : S1;
    const copyAmount = approvedAmounts([lite])[0];

    it('get_pricing reports guard_failed when /pricing disagrees, and pages that restate the approved price are withheld', async () => {
      const changed = editedSnapshot((s) => {
        const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
        p.text = p.text.replaceAll(copyAmount, '$9,876');
      });
      const m = model(changed);
      expect(m.guard.ok).toBe(false);
      const c = await connect(m);
      const r = await call(c, 'get_pricing');
      expect(r).toMatchObject({ available: false, reason: 'guard_failed' });
      expect(r.statements).toBeUndefined();
      for (const p of m.pages.filter((x) => x.scan.cls === 'approved')) expect((await call(c, 'fetch', { id: p.id })).metadata.withheld, p.id).toBe(true);
    });

    it.skipIf(REFRESH)('today: 25 pages restate the approved price, so a failed guard withholds 30', () => {
      const m = model(
        editedSnapshot((s) => {
          const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
          p.text = p.text.replaceAll('$1,200', '$9,876');
        }),
      );
      expect(base.pages.filter((p) => p.scan.cls === 'approved')).toHaveLength(25);
      const p = pricingState(m, m.checkedAtMs + HOUR);
      expect(m.pages.filter((page) => withheldReason(page, p))).toHaveLength(30);
    });
  });
});
