import { afterEach, describe, expect, it } from 'vitest';

import type { Client } from '@modelcontextprotocol/client';

import { normalizeId } from '../src/ids.js';
import { pricingState, WITHHELD_PRICES_BULLET, withheldReason, type SiteModel } from '../src/model.js';
import { PRICING_PAGE_ID } from '../src/pricing.js';
import { CASE_STUDY_NOTE, cursorTag, PREAMBLE, WITHHELD_PAGE_NOTE } from '../src/server.js';
import { app, call, callRaw, client, DAY, editedSnapshot, HOUR, model, REFRESH } from './helpers.js';

const all = (list: { pages: { id: string }[] }) => list.pages.map((p) => p.id);

const S1 = 'GBP Lite is $1,200 a month on a 12-month agreement.';
const S2 = 'GBP Basic+ and Local Growth Standard are priced on request.';
/** The add-on fees /pricing lists: never in any output. */
const ADD_ON_FEES = ['$50 per platform', '$99 for a bundle', '$300 one-time', '$300'];

const base = model();
/** The two price sentences as this copy's llms.txt Prices bullet states them. */
const pricesBullet = base.llms.instructions.find((b) => b.startsWith('Prices:')) ?? '';
const statements = base.guard.ok ? base.guard.statements : (['', ''] as [string, string]);
/** The lines of /pricing that state other amounts (the add-on fees): never in any output. */
const PRICING_FEE_LINES = base.byId.get(PRICING_PAGE_ID)!.scan.feeLines.filter((l) => l.trim().length > 20);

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
    ['8 days', 8 * DAY],
  ])('no output at %s carries an add-on fee or a fee line of /pricing', async (_label, age) => {
    const outputs = await everyOutput(await connect(age));
    expect(outputs.length).toBeGreaterThan(base.pages.length);
    for (const [where, text] of outputs) {
      for (const fee of ADD_ON_FEES) expect(text, where).not.toContain(fee);
      for (const line of PRICING_FEE_LINES) expect(text, where).not.toContain(JSON.stringify(line).slice(1, -1));
    }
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
    const key = await call(c, 'list_pages', { section: 'key' });
    expect(key.total).toBeGreaterThan(0);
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
    const posts = await call(c, 'list_pages', { section: 'posts', limit: 1 });
    expect(posts.nextCursor).toMatch(/^1\.[0-9a-f]{4}$/);
    expect((await call(c, 'list_pages', { section: 'posts', limit: 1, cursor: posts.nextCursor })).pages).toHaveLength(1);
    // The same filter in other spellings: section all is the default, contains is case-insensitive.
    const seo = await call(c, 'list_pages', { contains: 'SEO', limit: 2 });
    expect((await call(c, 'list_pages', { contains: 'seo', limit: 2, cursor: seo.nextCursor })).pages).toHaveLength(2);
    expect((await call(c, 'list_pages', { section: 'all', limit: 2 })).nextCursor).toBe((await call(c, 'list_pages', { limit: 2 })).nextCursor);

    for (const args of [
      { section: 'pages', cursor: posts.nextCursor },
      { cursor: posts.nextCursor },
      { section: 'posts', contains: 'seo', cursor: posts.nextCursor },
      { section: 'posts', cursor: `1.${posts.nextCursor.endsWith('0000') ? 'ffff' : '0000'}` },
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
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.results.length).toBeLessThanOrEqual(8);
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
    expect(r.services.length).toBeGreaterThan(0);
  });

  it.skipIf(REFRESH)('today’s business info: Local Howl, its phone and 13 services', async () => {
    const r = await call(await connect(), 'get_business_info');
    expect(r.name).toBe('Local Howl');
    expect(String(r.telephone).replace(/\D/g, '')).toContain('8562809614');
    expect(r.services).toHaveLength(13);
  });

  it('get_contact_options never offers to submit, and after 7 days drops only the phone and email', async () => {
    const fresh = await call(await connect(), 'get_contact_options');
    expect(fresh).toMatchObject({ available: true, canSubmit: false, contactPage: 'https://www.localhowl.com/contact' });
    const old = await call(await connect(8 * DAY), 'get_contact_options');
    expect(old).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', canSubmit: false, hours: fresh.hours });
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
    expect(body).toBe(base.skills.get('local-howl-services-and-pricing')!.parsed.body);
    expect(body).toContain('Say exactly:');
    expect(body).toContain(statements[0]);
    for (const fee of ADD_ON_FEES) expect(body).not.toContain(fee);
  });
});
