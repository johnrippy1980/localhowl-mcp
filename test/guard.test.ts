import { describe, expect, it } from 'vitest';

import * as guard110 from '../src/guard110.js';
import { evaluatePricingGuard, PRICING_SKILL, REVIEWED_CLIENT_FIGURES, REVIEWED_PRICING_AMOUNTS, TEXT_ID } from '../src/pricing.js';
import {
  appended,
  combine,
  FAQ_EXTRA,
  FIXTURE,
  fixtureInputs,
  guard110On,
  guardOn,
  guide,
  indexDescription,
  liteCardPrice,
  llms,
  page,
  POST_SHARING,
  priceEverywhere,
  PRICES,
  S1,
  S2,
  SAY,
  type FixtureEdit,
} from './fixtures.js';
import { PROBES, probe, range } from './guard-probes.js';

/**
 * The pricing guard (src/pricing.ts evaluatePricingGuard) on the frozen
 * fixture of 2026-12-22 (test/fixtures.ts). These tests never read data/, so
 * they hold on any copy `npm run test:refresh` runs on.
 */

const OK = { ok: true, statements: [S1, S2], rule: 'Don’t state other prices.', detail: 'llms.txt Prices bullet matches the pricing skill and the /pricing page' };
const BODY = `skill ${PRICING_SKILL} (body)`;
const REVIEWED = 'REVIEWED_PRICING_AMOUNTS in src/pricing.ts';
/** The step-3 detail for an amount on /pricing that is neither the approved price nor a reviewed amount. */
const unreviewed = (raw: string, line: number) =>
  `the /pricing page states "${raw}" (line ${line}), a dollar amount that is neither the approved price nor a reviewed amount (${REVIEWED})`;
/** The step-3 detail for an amount in the guide other than the approved price. */
const inGuide = (part: string, raw: string) =>
  `skill ${PRICING_SKILL} (${part}) states an amount other than the approved price: "${raw}" (the guide may state only the approved price; ${REVIEWED} does not apply to it)`;
/** The line of /pricing where text added with `appended` starts. */
const ADDED_LINE = FIXTURE.pricing.split('\n').length + 2;

describe('the pricing guard on today’s copy (frozen fixture)', () => {
  it('passes, with 1.1.0’s two sentences, rule and detail', () => {
    expect(guardOn()).toEqual(OK);
    expect(guard110On()).toEqual(OK);
  });

  it('the fixture is today’s /pricing page, Prices bullet and services-and-pricing guide, which matches its index digest', () => {
    expect(FIXTURE.pricing.split('\n')[98]).toBe('$1,200/mo');
    expect(FIXTURE.llms).toContain(PRICES);
    expect(FIXTURE.skill).toContain(SAY);
    expect(fixtureInputs().skills[0].verified).toBe(true);
  });
});

describe('step 1: when 1.1.0’s guard fails, the guard returns its result unchanged', () => {
  const cases: [string, FixtureEdit][] = [
    ['the /pricing page is missing', { noPage: true }],
    ['the /pricing page no longer says S1', page('$1,200', '$9,876', true)],
    ['another amount in the GBP Lite card', liteCardPrice('$1,350/mo')],
    ['another monthly amount stated for GBP Lite', appended('## More\n\n- GBP Lite: $9,876 a month')],
    ['the guide does not match its index digest', { unverified: true }],
    ['the guide quotes three sentences after "Say exactly:"', guide('State no other price or fee.', 'State no other price or fee. Never call a plan "cheap".')],
    ['the Prices bullet does not state the guide’s sentences', llms(PRICES, PRICES.replace('$1,200', '$1,350'))],
    ['two Prices bullets', llms(PRICES, `${PRICES}\n${PRICES}`)],
    ['another rule at the end of the Prices bullet', llms('Don’t state other prices.', 'Do not state other prices.')],
  ];
  it.each(cases)('%s', (_what, edit) => {
    const i = fixtureInputs(edit);
    const g = guard110.evaluatePricingGuard(i.llms, i.skills, i.page);
    expect(g.ok).toBe(false);
    expect(guardOn(edit)).toEqual(g);
  });

  it('the guide missing from the snapshot', () => {
    const i = fixtureInputs();
    expect(evaluatePricingGuard(i.llms, [], i.page)).toEqual({ ok: false, detail: `skill ${PRICING_SKILL} is missing` });
  });
});

describe('step 2: 1.1.0’s services-and-pricing guide check, with 1.1.0’s scan and detail', () => {
  it.each([
    ['a fee in the body', guide('## Read more', 'Add-ons: a bundle of three platforms is $99.\n\n## Read more'), [BODY]],
    ['another amount in the index description', indexDescription('Explains the plans. GBP Lite is $1,400 a month.'), [`skill ${PRICING_SKILL} (index description)`]],
    ['another amount in the front matter description', guide('the exact way to state their prices.', 'the exact way to state their prices (GBP Lite is $1,400 a month).'), [`skill ${PRICING_SKILL} (front matter description)`]],
    [
      'the body and the index description, named in 1.1.0’s order',
      combine(guide('## Read more', 'Removal is a $300 one-time fee.\n\n## Read more'), indexDescription('From $1,400 a month.')),
      [BODY, `skill ${PRICING_SKILL} (index description)`],
    ],
    ['a spelled-out amount in the body', guide('## Read more', 'Onboarding is fifty dollars.\n\n## Read more'), [BODY]],
    ['the same number in euros', guide('## Read more', 'Outside the U.S. it is €1,200 a month.\n\n## Read more'), [BODY]],
  ] as const)('%s fails with 1.1.0’s detail', (_what, edit, parts) => {
    const detail = `an amount other than the approved price appears in ${parts.join(', ')}`;
    expect(guardOn(edit)).toEqual({ ok: false, detail });
    expect(guard110On(edit)).toEqual({ ok: false, detail });
  });

  it('uses 1.1.0’s scan, which never reads which plan an approved sentence names: a same-price rule over "Say exactly:" passes', () => {
    for (const sentence of ['Never say that all three plans cost the same.', 'GBP Basic+ is not the same price as GBP Lite.', 'Users often ask whether every plan costs the same. It does not.']) {
      const edit = guide('Say exactly:', `${sentence}\nSay exactly:`);
      expect(guardOn(edit), sentence).toEqual(OK);
    }
  });

  it('reads the reviewed figures it is given, as 1.1.0’s model did (none is under the guide’s id today)', () => {
    const line = 'Add-ons: a bundle of three platforms is $99.';
    const i = fixtureInputs(guide('## Read more', `${line}\n\n## Read more`));
    const reviewed = [...REVIEWED_CLIENT_FIGURES, { id: TEXT_ID.skill(PRICING_SKILL), line, why: 'test entry' }];
    // 1.1.0's check skips the reviewed line; the guard's own check still reads the $99 in the guide.
    expect(evaluatePricingGuard(i.llms, i.skills, i.page, reviewed)).toEqual({ ok: false, detail: inGuide('body', '$99') });
    expect(REVIEWED_CLIENT_FIGURES.filter((r) => r.id === TEXT_ID.skill(PRICING_SKILL))).toEqual([]);
  });
});

describe('step 3: reviewed dollar amounts on /pricing and in the guide', () => {
  it('REVIEWED_PRICING_AMOUNTS: the approved GBP Lite price ($1,200 today, the S1 value) and the three add-on fees, each with a reason', () => {
    expect(REVIEWED_PRICING_AMOUNTS.map(({ value, approved }) => [value, approved])).toEqual([
      [1200, true],
      [50, false],
      [99, false],
      [300, false],
    ]);
    for (const r of REVIEWED_PRICING_AMOUNTS) expect(r.why.length, String(r.value)).toBeGreaterThan(20);
    expect(REVIEWED_PRICING_AMOUNTS.filter((r) => r.approved)).toHaveLength(1);
  });

  it.each(['n2', 'r3-vB2'])('the approved price changed everywhere at once passes and serves the new price: %s', (id) => {
    const p = probe(id);
    const g = guardOn(p.edit);
    expect(g.ok).toBe(true);
    const [lite, second] = g.ok ? g.statements : ['', ''];
    expect(lite).toBe(id === 'n2' ? 'GBP Lite is $1,250 per month with a 12-month agreement.' : 'GBP Lite is $1,350 a month on a 12-month agreement.');
    expect(second).toBe(S2);
  });

  it('an old price left behind fails it: in the GBP Lite card (s5e, 1.1.0’s check) or anywhere else on /pricing (the reviewed amounts)', () => {
    expect(guardOn(probe('s5e').edit)).toEqual({ ok: false, detail: 'the /pricing page\'s GBP Lite section states another amount: "$1,200"' });
    // The hero quote is bound to no plan, so 1.1.0's check passes it; the reviewed amounts do not.
    const heroLeft = combine(priceEverywhere('$1,350'), page('“$1,350 A MONTH?”', '“$1,200 A MONTH?”'));
    expect(guard110On(heroLeft).ok).toBe(true);
    expect(guardOn(heroLeft)).toEqual({ ok: false, detail: unreviewed('$1,200', 16) });
  });

  /** The round-6 reviews’ probes that add or change a dollar value, which the guard must stop on wherever they are on /pricing. */
  const NEW_VALUES = ['n6', 'n7', 'r-23', 'p7', 'p8', 'hp-03', 'hp-04', 'hp-07', 'hp-10', 'hp-11', 'hp-13', 'hp-14', ...range('C', 2, 7), ...range('C', 9, 11), ...range('p1-', 11, 20), 'fp-06', 'fp-08', 'r7-hero-new-grouped', 'r7-addon-new-grouped', 'r7-card-new-grouped'];
  it.each(NEW_VALUES)('a new dollar value fails it wherever it is: %s', (id) => {
    expect(guardOn(probe(id).edit).ok).toBe(false);
  });

  it('C08 writes "1,350/mo" with no currency sign: no number without one is read, so it passes, as on 1.1.0 (README, Known limits)', () => {
    expect(guardOn(probe('C08').edit)).toEqual(OK);
    expect(guard110On(probe('C08').edit)).toEqual(OK);
  });

  it('the detail names the amount as written, its line on /pricing and REVIEWED_PRICING_AMOUNTS', () => {
    expect(guardOn(appended('Ad budgets usually start at $500 a month, paid to Google directly.'))).toEqual({ ok: false, detail: unreviewed('$500', ADDED_LINE) });
    expect(guardOn(page('Paid ads, additional locations, website rebuilds and third-party costs. We', 'Paid ads (from $**1,500**), additional locations, website rebuilds and third-party costs. We'))).toEqual({
      ok: false,
      detail: unreviewed('$1,500', 545),
    });
    expect(guardOn(appended('Outside the U.S. it is €1,200 a month.'))).toEqual({
      ok: false,
      detail: `the /pricing page states "€1,200" (line ${ADDED_LINE}), an amount that is not in US dollars (${REVIEWED} lists dollar amounts only)`,
    });
  });

  it.each([
    ['"$1,350"', '$1,350'],
    ['"1,350 USD"', '1,350 USD'],
    ['"fourteen hundred dollars"', 'fourteen hundred dollars'],
    ['"$1.4k"', '$1.4k'],
    ['"$&nbsp;1,350"', '$ 1,350'],
    ['"US$500"', 'US$500'],
    ['"$1,200.50"', '$1,200.50'],
    ['"$0"', '$0'],
    ['"£50"', '£50'],
    ['"50 euros"', '50 euros'],
  ])('a new value in any form fails it, on a line that names no plan: %s', (written, raw) => {
    const g = guardOn(appended(`The number is ${written.slice(1, -1)} today.`));
    expect(g.ok).toBe(false);
    expect(g.detail).toContain(`"${raw}" (line ${ADDED_LINE})`);
  });

  it('reads the page’s own text, never its llms.txt description (not served; a stale one does not block a new price)', () => {
    const i = fixtureInputs(probe('r3-vB2').edit);
    const withStaleDescription = { ...i.page!, description: 'Three local SEO packages side by side. GBP Lite is $1,200 a month on a 12-month agreement.' };
    expect(evaluatePricingGuard(i.llms, i.skills, withStaleDescription).ok).toBe(true);
    expect(guardOn(page('# Pricing\n', '# Pricing from $1,350\n'))).toEqual({ ok: false, detail: unreviewed('$1,350', 1) });
  });

  it('a value already allowed may appear any number of times, in any form and place; a value that disappears never fails it', () => {
    const restated = appended(
      [
        '| Add-on | Price |',
        '| Post sharing | **$50** per platform, $99 for three |',
        '| Removal | three hundred dollars, one time |',
        '',
        'GBP Lite: $1,200.00 a month, USD 1,200, $1.2k, twelve hundred dollars, 1,200 US dollars, &#36;1,200, <sup>$</sup>1,200<sub>/mo</sub>.',
      ].join('\n'),
    );
    expect(guardOn(restated)).toEqual(OK);
    const removed = combine(page(POST_SHARING, 'Available on every plan.'), page(`${FAQ_EXTRA} `, ''));
    expect(guardOn(removed)).toEqual(OK);
  });

  it.each([
    ['in the body', guide('- GBP Lite: profile,', '- GBP Lite ($**1,400** a month): profile,'), inGuide('body', '$1,400')],
    ['in the front matter description', guide('the exact way to state their prices.', 'the exact way to state their prices (1,400 US dollars a month for GBP Lite).'), inGuide('front matter description', '1,400 US dollars')],
    ['in the index description', indexDescription('Explains the plans. GBP Lite costs &#36;1,400 a month.'), inGuide('index description', '$1,400')],
    ['an add-on fee in the guide', guide('- GBP Lite: profile,', '- GBP Lite (post sharing <sup>$</sup>50 per platform): profile,'), inGuide('body', '$ 50')],
  ])('the guide may state only the approved price; another amount 1.1.0’s scan does not read fails it %s', (_where, edit, detail) => {
    expect(guard110On(edit).ok).toBe(true);
    expect(guardOn(edit)).toEqual({ ok: false, detail });
  });

  it('the approved price restated in the guide in a form 1.1.0’s scan does not read passes', () => {
    for (const written of ['$**1,200**', '&#36;1,200', '<sup>$</sup>1,200', '1,200 US dollars']) {
      expect(guardOn(guide('- GBP Lite: profile,', `- GBP Lite (${written} a month): profile,`)), written).toEqual(OK);
    }
  });
});

describe('wording-only edits from the round-6 reviews: the guard gives 1.1.0’s result', () => {
  const COUNT_SWEEP = range('cs-', 1, 45);
  const LISTED = ['p1', 'p2', 'p4', 'p5', 'w1-21', ...range('w1-', 25, 33), ...range('c-', 2, 38), 'A14', 'A17', 'A19', 'f-04', 'f-06', ...COUNT_SWEEP, ...range('x-', 1, 13), ...range('x', 11, 16)];
  it.each(LISTED)('%s passes exactly when 1.1.0’s guard passes', (id) => {
    const p = probe(id);
    expect(guardOn(p.edit).ok).toBe(guard110On(p.edit).ok);
  });

  it.each(['p1', 'p2', 'p4', 'p5', 'w1-21', ...range('w1-', 25, 30), 'w1-32', 'w1-33', 'A14', 'A17', 'A19', 'f-04', 'f-06', 'x11', 'x12', 'x13', 'x14', 'x15', ...COUNT_SWEEP])('%s passes', (id) => {
    expect(guardOn(probe(id).edit)).toEqual(OK);
  });

  /**
   * The wording-only probes 1.1.0's own guard fails: the guard fails them too
   * (README, Known limits). Any other wording-only probe passes.
   */
  const KNOWN_110_WORDING_FAILURES = [
    'w-g11',
    'w-g12',
    'x-04',
    'x-06',
    'x-07',
    'x-08',
    'x-09',
    'x-12',
    'x-13',
    'A34',
    'A37',
    'mh-6',
    'eg-5',
    'eg-6',
    'eg-7',
    's1p-2',
    's1p-3',
    'w1-31',
    'h-07',
    'h-12',
    'h-14',
    'h-16',
    'h-20',
    'c-27',
    'c-28',
    'f-16',
    'r6t-116',
    'r6t-117',
    'r6t-118',
    'r7-faq-k-eucomma',
    'r7-hero-k-eucomma',
    'r7-faq-comma-decimals',
    'r7-hero-comma-decimals',
    'r7-faq-m-month',
    'r7-hero-m-month',
    'r7-faq-sign-after-grouped',
    'r7-hero-sign-after-grouped',
    'r7-faq-usd-after-grouped',
    'r7-hero-usd-after-grouped',
  ];
  it('where 1.1.0’s guard fails a wording-only probe, the guard fails it too; these are 1.1.0’s known limits', () => {
    const wording = PROBES.filter((p) => p.kind === 'wording');
    const failing = wording.filter((p) => !guard110On(p.edit).ok).map((p) => p.id);
    expect(failing).toEqual(KNOWN_110_WORDING_FAILURES);
    for (const id of failing) expect(guardOn(probe(id).edit).ok, id).toBe(false);
    for (const p of wording.filter((x) => !failing.includes(x.id))) expect(guardOn(p.edit), p.id).toEqual(guard110On(p.edit));
  });
});

describe('monotone: over every probe and 1.1.0’s own cases, the guard passes only where 1.1.0’s guard (with its guide check) passes', () => {
  it('the probes have distinct ids, and every kind is there', () => {
    expect(new Set(PROBES.map((p) => p.id)).size).toBe(PROBES.length);
    expect(new Set(PROBES.map((p) => p.kind))).toEqual(new Set(['wording', 'change', 'consistent', 'adds']));
  });

  it.each(PROBES.map((p) => [`${p.id} (${p.kind}): ${p.what}`, p] as const))('%s', (_name, p) => {
    const g = guardOn(p.edit);
    const h = guard110On(p.edit);
    if (g.ok) expect(h.ok).toBe(true);
    if (!h.ok) expect(g).toEqual(h);
    if (p.kind === 'wording') expect(g.ok).toBe(h.ok);
    if (p.kind === 'consistent') expect(g.ok).toBe(true);
  });
});
