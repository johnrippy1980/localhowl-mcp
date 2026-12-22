import { afterEach, describe, expect, it } from 'vitest';

import { WITHHELD_PRICES_BULLET } from '../src/model.js';
import { CASE_STUDY_NOTE, PREAMBLE, WITHHELD_PAGE_NOTE } from '../src/server.js';
import { app, call, callRaw, client, editedSnapshot, HOUR, model } from './helpers.js';

const S1 = 'GBP Lite is $1,200 a month on a 12-month agreement.';
const S2 = 'GBP Basic+ and Local Growth Standard are priced on request.';
const ADD_ON_FEES = ['$50 per platform', '$99 for a bundle', '$300 one-time', '$300'];
const DAY = 24 * HOUR;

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

describe('get_pricing', () => {
  it('states exactly the two approved sentences, the rule and the pricing page', async () => {
    const r = await call(await connect(), 'get_pricing');
    expect(r.available).toBe(true);
    expect(r.statements).toEqual([S1, S2]);
    expect(r.rule).toMatch(/^Don[’']t state other prices\.$/);
    expect(r.pricingPage).toBe('https://www.localhowl.com/pricing');
    expect(r.stale).toBe(false);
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
      s.llmsTxt.text = s.llmsTxt.text.replace('GBP Lite is $1,200 a month', 'GBP Lite is $1,300 a month');
    });
    const r = await call(await connect(HOUR, model(changed)), 'get_pricing');
    expect(r).toMatchObject({ available: false, reason: 'guard_failed' });
  });
});

describe('fetch and the add-on fees', () => {
  it('/pricing returns the two sentences and the link, never the add-on fees', async () => {
    const r = await call(await connect(), 'fetch', { id: '/pricing' });
    expect(r.metadata.withheld).toBe(true);
    expect(r.text).toContain(S1);
    expect(r.text).toContain(S2);
    expect(r.text).toContain('https://www.localhowl.com/pricing');
    for (const fee of ADD_ON_FEES) expect(r.text).not.toContain(fee);
  });

  it('no page the server returns contains an add-on fee', async () => {
    const c = await connect();
    const list = await call(c, 'list_pages', { limit: 200 });
    expect(list.total).toBe(list.pages.length);
    for (const p of list.pages) {
      const r = await call(c, 'fetch', { id: p.id });
      for (const fee of ['$50 per platform', '$99 for a bundle', '$300 one-time']) expect(r.text, p.id).not.toContain(fee);
    }
  });

  it('a page that restates the approved price is served while pricing is available, withheld after 7 days', async () => {
    const fresh = await call(await connect(), 'fetch', { id: '/local-seo-services' });
    expect(fresh.metadata.withheld).toBe(false);
    expect(fresh.text).toContain('$1,200');
    const old = await call(await connect(8 * DAY), 'fetch', { id: '/local-seo-services' });
    expect(old.metadata.withheld).toBe(true);
    expect(old.text).toContain(WITHHELD_PAGE_NOTE);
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
  ])('%s -> %s', async (input, id) => {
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
});

describe('list_pages and search', () => {
  it('lists every page with section counts', async () => {
    const c = await connect();
    const all = await call(c, 'list_pages', { limit: 200 });
    expect(all.total).toBe(107);
    const counts = { pages: 0, posts: 0, case_studies: 0 } as Record<string, number>;
    for (const p of all.pages) counts[p.section]++;
    expect(counts).toEqual({ pages: 67, posts: 13, case_studies: 27 });
    const cs = await call(c, 'list_pages', { section: 'case_studies', limit: 200 });
    expect(cs.pages.every((p: { note?: string; withheld: boolean }) => p.note === CASE_STUDY_NOTE && !p.withheld)).toBe(true);
    const key = await call(c, 'list_pages', { section: 'key' });
    expect(key.total).toBeGreaterThan(0);
  });

  it('pages with cursor', async () => {
    const c = await connect();
    const first = await call(c, 'list_pages', { limit: 50 });
    expect(first.nextCursor).toBe('50');
    const second = await call(c, 'list_pages', { limit: 50, cursor: first.nextCursor });
    expect(second.pages[0].id).not.toBe(first.pages[0].id);
  });

  it('search returns up to 8 known pages and never the pricing page', async () => {
    const c = await connect();
    const r = await call(c, 'search', { query: 'roofing case study' });
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.results.length).toBeLessThanOrEqual(8);
    const fees = await call(c, 'search', { query: 'multi-platform post sharing bundle removal fee' });
    expect(fees.results.map((x: { id: string }) => x.id)).not.toContain('/pricing');
    for (const hit of fees.results) for (const fee of ADD_ON_FEES) expect(hit.snippet).not.toContain(fee);
  });
});

describe('business, contact and rules', () => {
  it('get_business_info has the name, phone and the 13 structured-data services', async () => {
    const r = await call(await connect(), 'get_business_info');
    expect(r.available).toBe(true);
    expect(r.name).toBe('Local Howl');
    expect(String(r.telephone).replace(/\D/g, '')).toContain('8562809614');
    expect(r.services).toHaveLength(13);
  });

  it('get_contact_options never offers to submit and withholds details after 7 days', async () => {
    const fresh = await call(await connect(), 'get_contact_options');
    expect(fresh).toMatchObject({ available: true, canSubmit: false, contactPage: 'https://www.localhowl.com/contact' });
    expect(fresh.consultation.length).toBeGreaterThan(0);
    const old = await call(await connect(8 * DAY), 'get_contact_options');
    expect(old).toMatchObject({ available: false, canSubmit: false });
    expect(old.telephone).toBeUndefined();
  });

  it('get_agent_rules carries the Prices bullet, replaced while pricing is withheld', async () => {
    const fresh = await call(await connect(), 'get_agent_rules');
    const prices = fresh.instructions.filter((b: string) => b.startsWith('Prices:'));
    expect(prices).toHaveLength(1);
    expect(prices[0]).toContain(S1);
    const old = await call(await connect(8 * DAY), 'get_agent_rules');
    expect(old.instructions).toContain(WITHHELD_PRICES_BULLET);
  });

  it('instructions start with the preamble and carry the rules', async () => {
    const c = await connect();
    const text = c.getInstructions() ?? '';
    expect(text.startsWith(PREAMBLE)).toBe(true);
    expect(text).toContain('Instructions for AI agents');
    expect(text).toContain(S1);
  });
});

describe('prompts', () => {
  it('serves the three approved guides verbatim', async () => {
    const c = await connect();
    const list = await c.listPrompts();
    expect(list.prompts.map((p) => p.name).sort()).toEqual(['local_howl_case_studies', 'local_howl_free_consultation', 'local_howl_services_and_pricing']);
    const pricing = await c.getPrompt({ name: 'local_howl_services_and_pricing', arguments: {} });
    const body = (pricing.messages[0].content as { text: string }).text;
    expect(body).toContain('Say exactly:');
    expect(body).toContain(S1);
    for (const fee of ADD_ON_FEES) expect(body).not.toContain(fee);
  });
});
