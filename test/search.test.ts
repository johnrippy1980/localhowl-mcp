import { afterEach, describe, expect, it } from 'vitest';

import { MAX_QUERY_TERMS, queryTerms, searchPages, searchTokens } from '../src/model.js';
import { app, call, client, HOUR, model, REFRESH } from './helpers.js';

/** "s s s ... s": 100 one-letter terms, 199 characters (the tool allows 200). */
const HEAVY = Array(100).fill('s').join(' ');

/** Top results recorded before the query normalisation was added. */
const TOP_BEFORE: Record<string, string> = {
  'roofing case study': '/case-studies/roofing',
  HVAC: '/hvac-seo',
  'review removal': '/remove-negative-google-reviews',
  contact: '/contact',
  Kirkwood: '/kirkwood-seo',
};

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

const timed = (fn: () => unknown) => {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
};

describe('query normalisation', () => {
  it('lowercases, splits on non-alphanumerics, dedupes and keeps 1-character terms', () => {
    expect(queryTerms(HEAVY)).toEqual(['s']);
    expect(queryTerms('HVAC hvac Hvac')).toEqual(['hvac']);
    expect(queryTerms('a b roofing')).toEqual(['a', 'b', 'roofing']);
    expect(queryTerms('review-removal/fee')).toEqual(['review', 'removal', 'fee']);
  });

  it('joins runs of single letters separated by "-", ".", "/" or "&" first', () => {
    expect(queryTerms('E-E-A-T')).toEqual(['eeat']);
    expect(queryTerms('e.e.a.t checklist')).toEqual(['eeat', 'checklist']);
    expect(queryTerms('Q&A')).toEqual(['qa']);
    expect(queryTerms('A/B test')).toEqual(['ab', 'test']);
    expect(queryTerms('U.S. map pack')).toEqual(['us', 'map', 'pack']);
    // Only single letters join: words and numbers keep their split.
    expect(queryTerms('x-ray St. Louis 3-2-1')).toEqual(['x', 'ray', 'st', 'louis', '3', '2', '1']);
  });

  it('the index reads the page text the same way', () => {
    expect(searchTokens('E-E-A-T Checklist for Small Business Websites')).toEqual(['EEAT', 'Checklist', 'for', 'Small', 'Business', 'Websites']);
    expect(searchTokens('GBP Basic+ (Q&A)')).toEqual(['GBP', 'Basic', 'QA']);
  });

  it(`keeps at most ${MAX_QUERY_TERMS} distinct terms`, () => {
    expect(MAX_QUERY_TERMS).toBe(24);
    const words = Array.from({ length: 30 }, (_, i) => `w${i}`);
    expect(queryTerms(words.join(' '))).toEqual(words.slice(0, 24));
    expect(queryTerms([...words.slice(0, 3), ...words.slice(0, 3)].join(' '))).toEqual(words.slice(0, 3));
  });

  it('a query with no term left returns no results', async () => {
    const c = await client(app(), 'modern');
    open.push(c);
    expect((await call(c, 'search', { query: '? ! .' })).results).toEqual([]);
    expect((await call(c, 'search', { query: '— …' })).results).toEqual([]);
  });
});

describe('search cost', () => {
  it('"s s s ..." (100 terms, one exact term after dedupe) completes in under 50 ms in process', async () => {
    const m = model();
    expect(timed(() => searchPages(m, HEAVY))).toBeLessThan(50);
    const c = await client(app(m), 'modern');
    open.push(c);
    await call(c, 'search', { query: 'warm up' });
    const t0 = performance.now();
    await call(c, 'search', { query: HEAVY });
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('24 distinct 3-letter terms (the most common prefixes in the copy, prefix search on each) complete in under 50 ms in process', () => {
    const m = model();
    const counts = new Map<string, number>();
    for (const p of m.pages) for (const w of p.text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3) counts.set(w.slice(0, 3), (counts.get(w.slice(0, 3)) ?? 0) + 1);
    const query = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24)
      .map(([prefix]) => prefix)
      .join(' ');
    expect(query.length).toBeLessThanOrEqual(200);
    expect(queryTerms(query)).toHaveLength(24);
    searchPages(m, query);
    expect(timed(() => searchPages(m, query))).toBeLessThan(50);
  });

  it('24 distinct single letters and 8 long fuzzy terms stay well under 50 ms', () => {
    const m = model();
    const letters = 'abcdefghijklmnopqrstuvwx'.split('').join(' ');
    expect(queryTerms(letters)).toHaveLength(24);
    expect(timed(() => searchPages(m, letters))).toBeLessThan(50);
    const fuzzy = Array.from({ length: 8 }, (_, i) => `abcdefghijklmnopqrstuvw${String.fromCharCode(97 + i)}`).join(' ');
    expect(queryTerms(fuzzy)).toHaveLength(8);
    expect(timed(() => searchPages(m, fuzzy))).toBeLessThan(50);
  });
});

describe.skipIf(REFRESH)('search results on today’s copy', () => {
  it.each(Object.entries(TOP_BEFORE))('"%s" still has the same top result', async (query, top) => {
    const c = await client(app(model(), HOUR), 'modern');
    open.push(c);
    const r = await call(c, 'search', { query });
    expect(r.results[0].id).toBe(top);
  });

  it('a long agent question keeps its content words: /hvac-seo is in the top 3', () => {
    const query = 'what does Local Howl do for heating and cooling companies HVAC';
    expect(queryTerms(query)).toContain('hvac');
    expect(searchPages(model(), query).slice(0, 3)).toContain('/hvac-seo');
  });

  it('"E-E-A-T" returns the E-E-A-T checklist first', async () => {
    const c = await client(app(model(), HOUR), 'modern');
    open.push(c);
    expect((await call(c, 'search', { query: 'E-E-A-T' })).results[0].id).toBe('/blog/eeat-checklist-small-business');
  });

  it('"Q&A" finds the pages with a Q&A', () => {
    expect(searchPages(model(), 'Q&A').slice(0, 2).sort()).toEqual(['/blog/chatgpt-shopping-optimization-guide', '/case-studies/huntington-learning-center']);
  });

  it('/dallas-seo is indexed again: a markets question finds it in the top 3', () => {
    expect(searchPages(model(), 'which markets does Local Howl serve besides Kirkwood Missouri like Dallas Fort Worth').slice(0, 3)).toContain('/dallas-seo');
  });
});
