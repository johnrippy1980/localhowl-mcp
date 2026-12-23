import { afterEach, describe, expect, it } from 'vitest';

import type { Client } from '@modelcontextprotocol/client';

import { normalizeId } from '../src/ids.js';
import { pricingState, redactContactDetails, searchPages, WITHHELD_PRICES_BULLET, withheldReason, type SiteModel } from '../src/model.js';
import { onlyApprovedAmounts, PRICING_PAGE_ID, REVIEWED_PRICING_AMOUNTS } from '../src/pricing.js';
import { CASE_STUDY_NOTE, cursorTag, PREAMBLE, stalePromptNote, WITHHELD_PAGE_NOTE } from '../src/server.js';
import { app, call, callRaw, client, DAY, editedSnapshot, HOUR, model, REFRESH } from './helpers.js';

const all = (list: { pages: { id: string }[] }) => list.pages.map((p) => p.id);

const S1 = 'GBP Lite is $1,200 a month on a 12-month agreement.';
const S2 = 'GBP Basic+ and Local Growth Standard are priced on request.';
/** The add-on fees /pricing lists: never in any output. */
const ADD_ON_FEES = ['$50 per platform', '$99 for a bundle', '$300 one-time', '$300'];
/**
 * An add-on fee value (the reviewed amounts other than the approved price, REVIEWED_PRICING_AMOUNTS) in any
 * currency form the price scan reads ("$50", "$ 99", "$**300**", "&#36;50", "300 USD", "50 dollars"; "$50.00" too,
 * not "$500" or "$50,000"): the scan withholds text with such an amount and no reviewed line has one, so it is never
 * in any output, whatever the copy.
 */
const ADD_ON_VALUES = REVIEWED_PRICING_AMOUNTS.filter((r) => !r.approved).map((r) => r.value);
const ADD_ON_FEE = new RegExp(
  ADD_ON_VALUES.flatMap((v) => [
    String.raw`(?:[$＄€£]|&#0*36;|&dollar;)(?:[\s*_~]|<\/?su[pb]>)*${v}(?:\.00)?(?![\d.,]\d|\d)`,
    String.raw`(?<![\d.,])${v}(?:\.00)?[\s-]*(?:U\.?S\.?[\s-]*)?(?:USD|dollars?)\b`,
  ]).join('|'),
  'i',
);

const base = model();
/** The two price sentences as this copy's llms.txt Prices bullet states them. */
const pricesBullet = base.llms.instructions.find((b) => b.startsWith('Prices:')) ?? '';
const statements = base.guard.ok ? base.guard.statements : (['', ''] as [string, string]);
/** An add-on fee value written as a bare number ("| Post sharing | 50 |"), not part of another number. */
const BARE_ADD_ON_VALUE = new RegExp(ADD_ON_VALUES.map((v) => String.raw`(?<![\d.,])${v}(?!\d|[.,]\d)`).join('|'));
/**
 * The lines of a copy's /pricing that state other amounts (the add-on fees): never in any output. A line that states
 * only the approved price, with no add-on value in it, is left out: the scan withholds it where it cannot tell the
 * price is stated for GBP Lite alone (next to another plan), yet the approved sentence is in get_pricing and in pages
 * that are served.
 */
const feeLinesOf = (m: SiteModel) =>
  m.byId
    .get(PRICING_PAGE_ID)!
    .scan.feeLines.filter((l) => l.trim().length > 20 && (BARE_ADD_ON_VALUE.test(l) || !onlyApprovedAmounts(l, m.guard.ok ? m.guard.statements : statements)));
const PRICING_FEE_LINES = feeLinesOf(base);

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

async function connect(ageMs = HOUR, m = model()) {
  const c = await client(app(m, ageMs), 'modern');
  open.push(c);
  return c;
}

/** Every output of the server at one age: instructions, every tool, every prompt and every page. */
async function everyOutput(c: Client): Promise<[string, string][]> {
  const out: [string, string][] = [['instructions', c.getInstructions() ?? '']];
  for (const name of ['get_business_info', 'get_contact_options', 'get_pricing', 'get_agent_rules']) out.push([name, JSON.stringify(await call(c, name))]);
  const list = await call(c, 'list_pages', { limit: 200 });
  out.push(['list_pages', JSON.stringify(list)]);
  for (const query of ['multi-platform post sharing bundle removal fee', 'pricing cost price', 'harmful link removal one-time', 'GBP Lite Basic+ Standard']) {
    out.push([`search ${query}`, JSON.stringify(await call(c, 'search', { query }))]);
  }
  for (const p of (await c.listPrompts()).prompts) out.push([`prompt ${p.name}`, JSON.stringify(await c.getPrompt({ name: p.name, arguments: {} }))]);
  for (const p of list.pages) out.push([`fetch ${p.id}`, JSON.stringify(await call(c, 'fetch', { id: p.id }))]);
  return out;
}

describe('get_pricing', () => {
  it('states exactly the two sentences of the llms.txt Prices bullet, the rule and the pricing page', async () => {
    const r = await call(await connect(), 'get_pricing');
    expect(r.available).toBe(true);
    expect(r.statements).toEqual([...statements]);
    expect(pricesBullet).toBe(`Prices: ${r.statements[0]} ${r.statements[1]} ${r.rule}`);
    expect(r.rule).toMatch(/^Don[’']t state other prices\.$/);
    expect(r.pricingPage).toBe('https://www.localhowl.com/pricing');
    expect(r.stale).toBe(false);
  });

  it.skipIf(REFRESH)('today’s sentences', async () => {
    expect((await call(await connect(), 'get_pricing')).statements).toEqual([S1, S2]);
  });

  it('withholds prices once the copy is more than 7 days old', async () => {
    const r = await call(await connect(8 * DAY), 'get_pricing');
    expect(r).toMatchObject({ available: false, reason: 'snapshot_older_than_7_days', pricingPage: 'https://www.localhowl.com/pricing' });
    expect(r.statements).toBeUndefined();
  });

  it('marks results stale after 72 hours but still states prices', async () => {
    const r = await call(await connect(4 * DAY), 'get_pricing');
    expect(r).toMatchObject({ available: true, stale: true });
  });

  it('withholds prices when llms.txt and the pricing guide disagree', async () => {
    const changed = editedSnapshot((s) => {
      s.llmsTxt.text = s.llmsTxt.text.replace(/^(- Prices: [^$\n]*)\$[\d,]+/m, '$1$9,876');
    });
    const r = await call(await connect(HOUR, model(changed)), 'get_pricing');
    expect(r).toMatchObject({ available: false, reason: 'guard_failed' });
  });

  it('is exact or withheld: the two approved sentences word for word, or no statement at all', async () => {
    const variants: [string, SiteModel][] = [
      ['today', base],
      ['Prices bullet changed', model(editedSnapshot((s) => void (s.llmsTxt.text = s.llmsTxt.text.replace(/^(- Prices: [^$\n]*)\$[\d,]+/m, '$1$9,876'))))],
      ['Prices bullet removed', model(editedSnapshot((s) => void (s.llmsTxt.text = s.llmsTxt.text.replace(/^- Prices: .*\n/m, ''))))],
      ['/pricing missing', model(editedSnapshot((s) => void (s.pages = s.pages.filter((p) => p.id !== PRICING_PAGE_ID))))],
    ];
    for (const [label, m] of variants) {
      for (const age of [HOUR, 4 * DAY, 8 * DAY]) {
        const r = await call(await connect(age, m), 'get_pricing');
        if (r.available) {
          expect(r.statements, label).toEqual([...statements]);
          expect(age, label).toBeLessThanOrEqual(7 * DAY);
        } else {
          expect(r.statements, label).toBeUndefined();
          expect(r.rule, label).toBeUndefined();
          expect(['guard_failed', 'snapshot_older_than_7_days'], label).toContain(r.reason);
        }
      }
    }
  });
});

describe('fetch and the add-on fees', () => {
  it('/pricing returns the two sentences and the link, never the add-on fees', async () => {
    const r = await call(await connect(), 'fetch', { id: '/pricing' });
    expect(r.metadata.withheld).toBe(true);
    expect(r.text).toContain(statements[0]);
    expect(r.text).toContain(statements[1]);
    expect(r.text).toContain('https://www.localhowl.com/pricing');
    for (const fee of [...ADD_ON_FEES, ...PRICING_FEE_LINES]) expect(r.text).not.toContain(fee);
  });

  it.each([
    ['1 hour', HOUR],
    ['100 hours (stale, pricing still stated)', 100 * HOUR],
    ['8 days', 8 * DAY],
  ])('no output at %s carries an add-on fee or a fee line of /pricing', async (_label, age) => {
    const outputs = await everyOutput(await connect(age));
    expect(outputs.length).toBeGreaterThan(base.pages.length);
    for (const [where, text] of outputs) {
      for (const fee of ADD_ON_FEES) expect(text, where).not.toContain(fee);
      expect(text, where).not.toMatch(ADD_ON_FEE);
      for (const line of PRICING_FEE_LINES) expect(text, where).not.toContain(JSON.stringify(line).slice(1, -1));
    }
  });

  /** The round-7 review's copies where /pricing restates the approved sentence next to another plan (rbD1, rbD4). */
  const NEXT_TO_ANOTHER_PLAN: [string, (text: string) => string][] = [
    [
      'rbD1 (a section on GBP Basic+ restates S1)',
      (t) => `${t}\n\n## HOW GBP BASIC+ COMPARES.\n\n${statements[0]}\n\nGBP Basic+ adds deeper audits, backlinks and schema code for five pages, and is quoted for your market.\n`,
    ],
    ['rbD4 (S1, then "GBP Basic+ also adds ...")', (t) => `${t}\n\n${statements[0].slice(0, -1)}, with a deposit to start.\nGBP Basic+ also adds deeper technical audits and backlink building.\n`],
  ];
  it.each(NEXT_TO_ANOTHER_PLAN)('%s: no output carries a fee line of that copy’s /pricing', async (_label, plant) => {
    const m = model(
      editedSnapshot((s) => {
        const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
        p.text = plant(p.text);
      }),
    );
    const lines = feeLinesOf(m);
    for (const [where, text] of await everyOutput(await connect(HOUR, m))) {
      for (const line of lines) expect(text, where).not.toContain(JSON.stringify(line).slice(1, -1));
    }
  });

  it('the fee lines checked keep a row whose only currency amount is the approved price but which has a bare add-on value', () => {
    const m = model(
      editedSnapshot((s) => {
        const p = s.pages.find((x) => x.id === PRICING_PAGE_ID)!;
        p.text = `${p.text}\n\n| Plan | Monthly price | Post sharing, per platform |\n| --- | --- | --- |\n| GBP Lite | $1,200 | 50 |\n`;
      }),
    );
    expect(feeLinesOf(m)).toContain('| GBP Lite | $1,200 | 50 |');
    expect(BARE_ADD_ON_VALUE.test('| GBP Lite | $1,200 | 50 |')).toBe(true);
    for (const other of ['| GBP Lite | $1,200 | 500 |', 'GBP Lite is $1,200 a month on a 12-month agreement.', '1,250 searches', '50.5']) expect(BARE_ADD_ON_VALUE.test(other), other).toBe(false);
  });

  it('the add-on fee pattern catches the forms the price scan reads, and not other amounts', () => {
    for (const fee of ['$50', '$ 99', '$**300**', '&#36;50', '<sup>$</sup>99', '300 USD', '50 dollars', '300 US dollars', '$50.00']) expect(fee).toMatch(ADD_ON_FEE);
    for (const other of ['$500', '$50,000', '$1,300', '$3,000', '$50.50', '150 dollars', '$13.98']) expect(other).not.toMatch(ADD_ON_FEE);
  });

  it('a page that restates the approved price is served while pricing is available, withheld after 7 days', async () => {
    const fresh = await connect();
    const old = await connect(8 * DAY);
    for (const p of base.pages.filter((x) => x.scan.cls === 'approved' && x.id !== PRICING_PAGE_ID)) {
      expect((await call(fresh, 'fetch', { id: p.id })).metadata.withheld, p.id).toBe(false);
      const r = await call(old, 'fetch', { id: p.id });
      expect(r.metadata.withheld, p.id).toBe(true);
      expect(r.text, p.id).toContain(WITHHELD_PAGE_NOTE);
      expect(r.text, p.id).not.toMatch(/\$\s?\d/);
    }
  });

  it.skipIf(REFRESH)('/local-seo-services restates the approved price on today’s copy', async () => {
    const fresh = await call(await connect(), 'fetch', { id: '/local-seo-services' });
    expect(fresh.metadata.withheld).toBe(false);
    expect(fresh.text).toContain('$1,200');
    const old = await call(await connect(8 * DAY), 'fetch', { id: '/local-seo-services' });
    expect(old.metadata.withheld).toBe(true);
    expect(old.text).not.toContain('$1,200');
  });

  it('/pricing says pricing is unavailable after 7 days', async () => {
    const r = await call(await connect(8 * DAY), 'fetch', { id: '/pricing' });
    expect(r.text).not.toContain('$');
  });
});

describe('fetch ids', () => {
  it.each([
    ['/pricing/', '/pricing'],
    ['/faq.md', '/faq'],
    ['https://www.localhowl.com/faq', '/faq'],
    ['https://localhowl.com/faq?x=1#top', '/faq'],
    ['/', '/'],
    ['/index.md', '/'],
    ['FAQ', '/faq'],
    ['www.localhowl.com/faq', '/faq'],
    ['localhowl.com/faq', '/faq'],
    ['WWW.LocalHowl.com/FAQ.md', '/faq'],
    ['www.localhowl.com/faq?x=1#top', '/faq'],
    ['localhowl.com', '/'],
    ['www.localhowl.com/', '/'],
  ])('normalizeId(%s) -> %s', (input, id) => {
    expect(normalizeId(input)).toEqual({ ok: true, id });
  });

  it.skipIf(REFRESH).each([
    ['/pricing/', '/pricing'],
    ['/faq.md', '/faq'],
    ['https://www.localhowl.com/faq', '/faq'],
    ['https://localhowl.com/faq?x=1#top', '/faq'],
    ['/', '/'],
    ['/index.md', '/'],
    ['FAQ', '/faq'],
    ['www.localhowl.com/faq', '/faq'],
    ['WWW.LocalHowl.com/FAQ.md', '/faq'],
    ['localhowl.com', '/'],
  ])('fetch %s -> %s', async (input, id) => {
    const r = await call(await connect(), 'fetch', { id: input });
    expect(r.id).toBe(id);
  });

  it.each(['https://evil.example/pricing', '/../etc/passwd', '/faq/../pricing', 'file:///etc/passwd', '//evil.example/x', '/no-such-page'])(
    '%s is refused with nearest ids',
    async (input) => {
      const r = await callRaw(await connect(), 'fetch', { id: input });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/Nearest ids: \//);
    },
  );

  it.each(['?x=1', '#top', '?', '#'])('%s (no path) is refused as not a page path', async (input) => {
    const r = await callRaw(await connect(), 'fetch', { id: input });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Not served: not a page path\./);
  });

  it.each(['www.localhowl.com.evil.example/faq', 'www.localhowl.com:8080/faq'])('%s is not a site URL', async (input) => {
    const r = await callRaw(await connect(), 'fetch', { id: input });
    expect(r.isError).toBe(true);
  });
});

describe('list_pages and search', () => {
  it('lists every page of the copy with its section', async () => {
    const c = await connect();
    const list = await call(c, 'list_pages', { limit: 200 });
    expect(list.total).toBe(base.pages.length);
    expect(all(list)).toEqual(base.pages.map((p) => p.id));
    const counts = { pages: 0, posts: 0, case_studies: 0 } as Record<string, number>;
    for (const p of list.pages) counts[p.section]++;
    expect(counts).toEqual({ pages: base.snapshot.checked.counts.pages, posts: base.snapshot.checked.counts.posts, case_studies: base.snapshot.checked.counts.case_studies });
    const p = pricingState(base, base.checkedAtMs + HOUR);
    const cs = await call(c, 'list_pages', { section: 'case_studies', limit: 200 });
    for (const page of cs.pages) expect(page.note, page.id).toBe(withheldReason(base.byId.get(page.id)!, p) ? WITHHELD_PAGE_NOTE : CASE_STUDY_NOTE);
    const key = await call(c, 'list_pages', { section: 'key', limit: 200 });
    expect(key.total).toBe(base.keyIds.size);
    expect(all(key).sort()).toEqual([...base.keyIds].sort());
  });

  it.skipIf(REFRESH)('today’s copy has 107 pages: 67 pages, 13 posts and 27 case studies, none withheld', async () => {
    const c = await connect();
    const list = await call(c, 'list_pages', { limit: 200 });
    expect(list.total).toBe(107);
    const counts = { pages: 0, posts: 0, case_studies: 0 } as Record<string, number>;
    for (const p of list.pages) counts[p.section]++;
    expect(counts).toEqual({ pages: 67, posts: 13, case_studies: 27 });
    const cs = await call(c, 'list_pages', { section: 'case_studies', limit: 200 });
    expect(cs.pages.every((p: { note?: string; withheld: boolean }) => p.note === CASE_STUDY_NOTE && !p.withheld)).toBe(true);
  });

  it('pages with cursor until the list ends', async () => {
    const c = await connect();
    const first = await call(c, 'list_pages', { limit: 50 });
    expect(first.nextCursor).toBe(base.pages.length > 50 ? `50.${cursorTag('all', undefined)}` : null);
    const seen: string[] = [...all(first)];
    let next = first.nextCursor;
    while (next) {
      expect(next).toMatch(/^\d+\.[0-9a-f]{4}$/);
      const page = await call(c, 'list_pages', { limit: 50, cursor: next });
      seen.push(...all(page));
      next = page.nextCursor;
    }
    expect(seen).toEqual(all(await call(c, 'list_pages', { limit: 200 })));
    expect(seen).toHaveLength(first.total);
  });

  it('a cursor is bound to its section and contains filter', async () => {
    const c = await connect();
    // A section with at least two pages in the copy under test (today: posts; a refreshed copy may have fewer posts), and another one.
    const count = (s: string) => base.pages.filter((p) => p.section === s).length;
    const section = (['posts', 'case_studies', 'pages'] as const).find((s) => count(s) >= 2)!;
    const other = section === 'pages' ? 'posts' : 'pages';
    const posts = await call(c, 'list_pages', { section, limit: 1 });
    expect(posts.nextCursor).toMatch(/^1\.[0-9a-f]{4}$/);
    expect((await call(c, 'list_pages', { section, limit: 1, cursor: posts.nextCursor })).pages).toHaveLength(1);
    // The same filter in other spellings: section all is the default, contains is case-insensitive.
    const seo = await call(c, 'list_pages', { contains: 'SEO', limit: 2 });
    // The next page of the same filter: up to 2 more of the copy's pages that match (today: many).
    if (seo.nextCursor) expect((await call(c, 'list_pages', { contains: 'seo', limit: 2, cursor: seo.nextCursor })).pages).toHaveLength(Math.min(2, seo.total - 2));
    expect((await call(c, 'list_pages', { section: 'all', limit: 2 })).nextCursor).toBe((await call(c, 'list_pages', { limit: 2 })).nextCursor);

    for (const args of [
      { section: other, cursor: posts.nextCursor },
      { cursor: posts.nextCursor },
      { section, contains: 'seo', cursor: posts.nextCursor },
      { section, cursor: `1.${posts.nextCursor.endsWith('0000') ? 'ffff' : '0000'}` },
    ]) {
      const r = await callRaw(c, 'list_pages', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content[0].text).toMatch(/^Invalid cursor: it belongs to a list_pages call with a different section or contains\./);
    }
  });

  it('a cursor at or past the end is refused while the list has pages', async () => {
    const c = await connect();
    const total = base.pages.length;
    for (const offset of [total, total + 1, 9999]) {
      const r = await callRaw(c, 'list_pages', { cursor: `${offset}.${cursorTag('all', undefined)}` });
      expect(r.isError, String(offset)).toBe(true);
      expect(r.content[0].text).toContain(`offset ${offset} is past the end of the list (${total} pages)`);
    }
    const none = await call(c, 'list_pages', { contains: 'no-such-text-anywhere', cursor: `5.${cursorTag('all', 'no-such-text-anywhere')}` });
    expect(none).toMatchObject({ pages: [], total: 0, nextCursor: null });
  });

  it.each(['50', '050.abcd', '50.ABCD', '50.abc', 'abc'])('cursor %s is rejected by the input schema', async (cursor) => {
    const r = await callRaw(await connect(), 'list_pages', { cursor });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Input validation error/);
  });

  it('search returns up to 8 known pages and never the pricing page', async () => {
    const c = await connect();
    const r = await call(c, 'search', { query: 'roofing case study' });
    // As many as the copy's index finds, at most 8 (today: 8).
    expect(r.results.length).toBe(Math.min(8, searchPages(base, 'roofing case study').length));
    for (const hit of r.results) expect(base.byId.has(hit.id), hit.id).toBe(true);
    const fees = await call(c, 'search', { query: 'multi-platform post sharing bundle removal fee' });
    expect(fees.results.map((x: { id: string }) => x.id)).not.toContain('/pricing');
    for (const hit of fees.results) for (const fee of ADD_ON_FEES) expect(hit.snippet).not.toContain(fee);
  });
});

describe('business, contact and rules', () => {
  it('get_business_info has the name, phone and the structured-data services', async () => {
    const r = await call(await connect(), 'get_business_info');
    expect(r.available).toBe(true);
    expect(r.name).toBe(base.business?.name);
    expect(r.telephone).toBe(base.business?.telephone);
    expect(r.services).toHaveLength(base.services.length);
  });

  it.skipIf(REFRESH)('today’s business info: Local Howl, its phone and 13 services', async () => {
    expect(base.services.length).toBeGreaterThan(0);
    const r = await call(await connect(), 'get_business_info');
    expect(r.name).toBe('Local Howl');
    expect(String(r.telephone).replace(/\D/g, '')).toContain('8562809614');
    expect(r.services).toHaveLength(13);
  });

  it('get_contact_options never offers to submit, and after 7 days drops only the phone and email', async () => {
    const fresh = await call(await connect(), 'get_contact_options');
    expect(fresh).toMatchObject({ available: true, canSubmit: false, contactPage: 'https://www.localhowl.com/contact' });
    const old = await call(await connect(8 * DAY), 'get_contact_options');
    // The hours stay; a phone or email written after them is replaced (round-3 review MCP3-4).
    expect(old).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', canSubmit: false });
    // Checked on its own: a refreshed copy may have no hours the server can read (round-4 review R4-MCP-5).
    expect(old.hours).toBe(fresh.hours && redactContactDetails(fresh.hours, base.phonePattern, base.emailPattern));
    expect(old.telephone).toBeUndefined();
    expect(old.email).toBeUndefined();
  });

  it.skipIf(REFRESH)('today’s consultation guide gives consultation bullets, at 1 hour and after 7 days', async () => {
    expect((await call(await connect(), 'get_contact_options')).consultation.length).toBeGreaterThan(0);
    expect((await call(await connect(8 * DAY), 'get_contact_options')).consultation.length).toBeGreaterThan(0);
  });

  it('get_agent_rules carries the Prices bullet, replaced while pricing is withheld', async () => {
    const fresh = await call(await connect(), 'get_agent_rules');
    const prices = fresh.instructions.filter((b: string) => b.startsWith('Prices:'));
    expect(prices).toEqual([pricesBullet]);
    expect(prices[0]).toContain(statements[0]);
    const old = await call(await connect(8 * DAY), 'get_agent_rules');
    expect(old.instructions).toContain(WITHHELD_PRICES_BULLET);
  });

  it('instructions start with the preamble and carry the rules', async () => {
    const c = await connect();
    const text = c.getInstructions() ?? '';
    expect(text.startsWith(PREAMBLE)).toBe(true);
    expect(text).toContain('Instructions for AI agents');
    expect(text).toContain(statements[0]);
  });
});

describe('prompts', () => {
  it('serves the three approved guides verbatim', async () => {
    const c = await connect();
    const list = await c.listPrompts();
    expect(list.prompts.map((p) => p.name).sort()).toEqual(['local_howl_case_studies', 'local_howl_free_consultation', 'local_howl_services_and_pricing']);
    const pricing = await c.getPrompt({ name: 'local_howl_services_and_pricing', arguments: {} });
    const body = (pricing.messages[0].content as { text: string }).text;
    const skill = base.skills.get('local-howl-services-and-pricing')!;
    // Verbatim, unless the copy under test withholds the guide: a refreshed copy may bring a line the price scan cannot
    // bind to GBP Lite alone (round-4 review R4-MCP-1); the snapshot warns, the guard and get_pricing stay.
    if (!REFRESH) expect(skill.scan.cls).not.toBe('fees');
    if (skill.record.verified && skill.scan.cls !== 'fees') {
      expect(body).toBe(skill.parsed.body);
      expect(body).toContain('Say exactly:');
      expect(body).toContain(statements[0]);
    } else {
      expect(body).toBe(`This guide is not available from this server right now. Read it at ${skill.record.url}.`);
    }
    for (const fee of ADD_ON_FEES) expect(body).not.toContain(fee);
  });

  describe('once the copy is more than 72 hours old, every prompts/get result ends with a dated note (round-2 review MCP2-9)', () => {
    const checkedAt = base.snapshot.checked.checkedAt;
    const note = stalePromptNote(checkedAt);
    const calls: [string, Record<string, string>][] = [
      ['local_howl_services_and_pricing', { question: 'How much is GBP Lite?' }],
      ['local_howl_services_and_pricing', {}],
      ['local_howl_free_consultation', {}],
      ['local_howl_case_studies', { industry: 'roofing' }],
      ['local_howl_case_studies', {}],
    ];
    const texts = (messages: { content: unknown }[]) => messages.map((m) => (m.content as { text: string }).text);

    it('the note names the date the copy was checked and the site', () => {
      expect(note).toBe(`Note: this copy of www.localhowl.com was checked at ${checkedAt} and may be out of date. Check https://www.localhowl.com before relying on it.`);
    });

    it.each([
      ['1 hour', HOUR],
      ['72 hours', 72 * HOUR],
    ])('at %s: no note, the messages are the guide and the argument', async (_label, age) => {
      const c = await connect(age);
      for (const [name, args] of calls) {
        const r = await c.getPrompt({ name, arguments: args });
        expect(texts(r.messages).some((t) => t.includes('may be out of date')), name).toBe(false);
        expect(r.messages, name).toHaveLength(1 + Object.keys(args).length);
      }
    });

    it.each([
      ['72 hours and a minute', 72 * HOUR + 60_000],
      ['4 days', 4 * DAY],
      ['8 days', 8 * DAY],
    ])('at %s: the same messages, then one user message with the note', async (_label, age) => {
      const fresh = await connect();
      const c = await connect(age);
      for (const [name, args] of calls) {
        const r = await c.getPrompt({ name, arguments: args });
        expect(r.messages.at(-1), name).toEqual({ role: 'user', content: { type: 'text', text: note } });
        expect(texts(r.messages).filter((t) => t === note), name).toHaveLength(1);
        const before = texts((await fresh.getPrompt({ name, arguments: args })).messages);
        expect(r.messages, name).toHaveLength(before.length + 1);
        // The argument still follows the guide (or the text that stands in for it).
        expect(texts(r.messages).slice(1, -1), name).toEqual(before.slice(1));
      }
    });
  });
});
