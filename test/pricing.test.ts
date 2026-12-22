import { afterEach, describe, expect, it } from 'vitest';

import { pricingState, reviewableLines, withheldReason } from '../src/model.js';
import { approvedAmounts, evaluatePricingGuard, MONEY, PRICING_PAGE_ID, REVIEWED_CLIENT_FIGURES, scanText, TEXT_ID } from '../src/pricing.js';
import { parseLlmsTxt } from '../src/site.js';
import { WITHHELD_PAGE_NOTE } from '../src/server.js';
import { app, call, client, editedSnapshot, HOUR, model, REFRESH, snapshot } from './helpers.js';

const S1 = 'GBP Lite is $1,200 a month on a 12-month agreement.';
const S2 = 'GBP Basic+ and Local Growth Standard are priced on request.';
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

  it('a line that is only a currency sign or code is a fee line', () => {
    for (const sign of ['$', '**$**', 'USD', '  ＄  ', '€', '- $']) expect(scan(sign).feeLines, sign).toEqual([sign]);
    expect(scan('Harmful link removal\n\n$\n\n300\n\none-time')).toMatchObject({ cls: 'fees', feeLines: ['$'] });
  });

  it('every number in a table whose header names a currency or price is an amount', () => {
    const withDelimiter = '| Add-on | Price (USD) |\n|---|---|\n| Multi-platform post sharing | 50 per platform |\n| Bundle of three platforms | 99 |';
    expect(scan(withDelimiter).feeLines).toEqual(['| Multi-platform post sharing | 50 per platform |', '| Bundle of three platforms | 99 |']);
    // As the site writes tables: no delimiter row, the first row is the header.
    for (const header of ['| Service | Cost |', '| Item | Fee |', '| Plan | Rate |', '| Plan | $ |', '| Option | Pricing |', '| Add-on | USD |']) {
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
    'GBP Lite is $1,200 a month and every plan includes a reply to every review.',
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
    return m.byId.get('/authority-building')?.id ?? m.pages.find((p) => p.section === 'pages' && p.id !== '/' && p.scan.cls === 'none')!.id;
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
    expect((await call(c, 'list_pages', { contains: 'harmful link cleanup' })).total).toBe(0);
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
  const base = model();
  /** The approved GBP Lite sentence and its amount, as the copy states them ("$1,200"). */
  const lite = base.guard.ok ? base.guard.statements[0] : S1;
  const amount = approvedAmounts([lite])[0];
  const statement = lite.replace(/\.$/, '');
  const pricingText = () => snapshot().pages.find((p) => p.id === PRICING_PAGE_ID)!.text;
  const guardFor = (text: string | undefined) => evaluatePricingGuard(parseLlmsTxt(snapshot().llmsTxt.text), snapshot().skills, text === undefined ? undefined : { text });

  it.skipIf(REFRESH)('passes on today’s snapshot, where /pricing says the approved sentence', () => {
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
  ])('fails on another GBP Lite amount in %s', (_where, added) => {
    expect(guardFor(`${pricingText()}\n\n${added}\n`).ok).toBe(false);
  });

  it('the approved amount in the GBP Lite section and another plan’s amount do not fail it', () => {
    expect(guardFor(`${pricingText()}\n\n### GBP Lite\n\n${amount}/mo\n`).ok).toBe(true);
    expect(guardFor(`${pricingText()}\n\n### GBP Basic+\n\n$2,500/mo\n`).ok).toBe(true);
    expect(guardFor(`${pricingText()}\n\n## Compare\n\n| | GBP Lite | GBP Basic+ |\n| Price | ${amount} a month | $2,500 a month |\n`).ok).toBe(true);
  });

  it('get_pricing reports guard_failed when /pricing disagrees, and pages that restate the approved price are withheld', async () => {
    const changed = editedSnapshot((s) => {
      const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
      p.text = p.text.replaceAll(amount, '$9,876');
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
    const m = model(editedSnapshot((s) => {
      const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
      p.text = p.text.replaceAll('$1,200', '$9,876');
    }));
    expect(base.pages.filter((p) => p.scan.cls === 'approved')).toHaveLength(25);
    const p = pricingState(m, m.checkedAtMs + HOUR);
    expect(m.pages.filter((page) => withheldReason(page, p))).toHaveLength(30);
  });
});
