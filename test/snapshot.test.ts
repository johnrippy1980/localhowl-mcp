import { describe, expect, it } from 'vitest';

import {
  BLOCKING_GUARDS,
  EXIT,
  HOURS_WARNING,
  missingPages,
  newlyWithheld,
  newlyWithheldWarnings,
  NOT_LISTED,
  removalDecision,
  removalsGuard,
  REQUEST_CAP,
  REQUEST_MARGIN,
  requestBudget,
  WARN_ONLY_GUARDS,
  type Skipped,
} from '../scripts/snapshot-checks.js';
import { guideWarnings, pricingState, textFindingWarnings, withheldReason } from '../src/model.js';
import { approvedAmounts, CASE_STUDIES_SKILL, CONSULTATION_SKILL, PRICING_PAGE_ID, TEXT_ID } from '../src/pricing.js';
import { markdownUrlForId, pageUrlForId } from '../src/site.js';
import { editedSnapshot, model, otherSayOnly, REFRESH } from './helpers.js';

/**
 * The checks scripts/snapshot.ts makes before it writes a new copy (the
 * script itself fetches the site, so it is not run here).
 */

describe('pages of the last copy that a new copy leaves out (round-2 review MCP2-5)', () => {
  const previous = ['/', '/about', '/contact', '/faq', '/keywords', '/dallas-seo', '/kirkwood-seo', '/blog/old-post', '/pricing'].map((id) => ({ id }));
  const skipped: Skipped[] = [
    { url: markdownUrlForId('/about'), reason: 'HTTP 404' },
    { url: markdownUrlForId('/contact'), reason: 'HTTP 301 to https://www.localhowl.com/contact-us' },
    { url: markdownUrlForId('/faq'), reason: 'content-type text/html' },
    { url: markdownUrlForId('/keywords'), reason: 'body does not start with "# "' },
    { url: markdownUrlForId('/dallas-seo'), reason: 'Canonical line https://www.localhowl.com/dallas does not match https://www.localhowl.com/dallas-seo' },
    { url: pageUrlForId('/kirkwood-seo'), reason: 'listed in llms.txt but not in the sitemaps' },
    { url: 'https://www.localhowl.com/author/someone', reason: 'in the sitemaps but not listed in llms.txt (no section), not fetched' },
  ];
  const kept = [{ id: '/' }, { id: '/pricing' }, { id: '/new-page' }];

  it('are listed in the last copy’s order, each with the reason it was skipped, whatever the reason', () => {
    expect(missingPages(previous, kept, skipped)).toEqual([
      { id: '/about', reason: 'HTTP 404' },
      { id: '/contact', reason: 'HTTP 301 to https://www.localhowl.com/contact-us' },
      { id: '/faq', reason: 'content-type text/html' },
      { id: '/keywords', reason: 'body does not start with "# "' },
      { id: '/dallas-seo', reason: 'Canonical line https://www.localhowl.com/dallas does not match https://www.localhowl.com/dallas-seo' },
      { id: '/kirkwood-seo', reason: 'listed in llms.txt but not in the sitemaps' },
      { id: '/blog/old-post', reason: NOT_LISTED },
    ]);
    expect(NOT_LISTED).toBe('no longer listed in llms.txt or the sitemaps');
  });

  it('a page in the sitemaps but not in llms.txt, the home page, and new or kept pages', () => {
    expect(missingPages([{ id: '/about' }], [], [{ url: 'https://www.localhowl.com/about/', reason: 'in the sitemaps but not listed in llms.txt (no section), not fetched' }])).toEqual([
      { id: '/about', reason: 'in the sitemaps but not listed in llms.txt (no section), not fetched' },
    ]);
    expect(missingPages([{ id: '/' }], [], [{ url: 'https://www.localhowl.com/index.md', reason: 'HTTP 503' }])).toEqual([{ id: '/', reason: 'HTTP 503' }]);
    expect(missingPages(kept, kept, skipped)).toEqual([]);
    expect(missingPages([], kept, skipped)).toEqual([]);
  });

  it('without --accept-removals the snapshot lists them and stops with exit 4, data/ unchanged', () => {
    const missing = missingPages(previous, kept, skipped);
    const decision = removalDecision(missing, false);
    expect(decision.exitCode).toBe(4);
    expect(decision.exitCode).toBe(EXIT.removals);
    expect(decision.lines).toEqual(missing.map((m) => `  missing ${m.id}: ${m.reason}`));
    expect(decision.message).toBe('not written: 7 page(s) of the last copy are missing from the new copy (re-run with --accept-removals if the removal is real)');
    expect(removalsGuard(missing, false)).toEqual({
      ok: false,
      detail: '7 page(s) of the last copy missing: /about, /contact, /faq, /keywords, /dallas-seo, /kirkwood-seo, /blog/old-post',
    });
  });

  it('with --accept-removals it lists them, warns and writes the copy', () => {
    const missing = missingPages(previous, kept, skipped);
    const decision = removalDecision(missing, true);
    expect(decision.exitCode).toBeNull();
    expect(decision.lines).toHaveLength(7);
    expect(decision.message).toBe('warning: writing the copy without 7 page(s) of the last copy (--accept-removals)');
    expect(removalsGuard(missing, true)).toMatchObject({ ok: true, detail: expect.stringMatching(/^7 page\(s\) of the last copy left out with --accept-removals: \/about, /) });
  });

  it('nothing missing: nothing to say, with or without the flag', () => {
    for (const accept of [false, true]) {
      expect(removalDecision([], accept)).toEqual({ exitCode: null, lines: [], message: null });
      expect(removalsGuard([], accept)).toEqual({ ok: true, detail: 'every page of the last copy is in the new one' });
    }
  });

  it('the exit codes the README documents', () => {
    expect(EXIT).toEqual({ ok: 0, stopped: 1, contentGuard: 2, pricingGuard: 3, removals: 4 });
  });
});

describe('the request budget grows with the site (round-4 review R4-MCP-6)', () => {
  it('is the pages llms.txt lists plus 40, at most 600', () => {
    expect([REQUEST_MARGIN, REQUEST_CAP]).toEqual([40, 600]);
    expect(requestBudget(107)).toBe(147);
    expect(requestBudget(143)).toBe(183);
    expect(requestBudget(0)).toBe(40);
    expect(requestBudget(560)).toBe(600);
    expect(requestBudget(5000)).toBe(600);
    expect(requestBudget(-3)).toBe(40);
  });

  it('covers the copy under test (today: 107 pages listed, 119 requests)', () => {
    const m = model();
    const listed = new Set(m.llms.sections.filter((s) => s.section).flatMap((s) => s.entries.map((e) => e.url))).size;
    expect(listed).toBeGreaterThanOrEqual(m.pages.length);
    expect(requestBudget(listed)).toBeGreaterThanOrEqual(m.snapshot.checked.requests);
  });
});

describe('content guards: what stops the run and what only warns (round-4 review R4-MCP-5)', () => {
  it('no hours in the Contact bullet only warns: the copy is written and the server leaves the hours out', () => {
    expect(BLOCKING_GUARDS).toEqual(['phone', 'rules', 'businessNode', 'pageCount', 'pagesChanged']);
    expect(WARN_ONLY_GUARDS).toEqual(['hours']);
    expect(HOURS_WARNING).toMatch(/^warning: no opening hours found in the llms\.txt Contact bullet; the server leaves out the hours/);
  });
});

describe('a page the last copy served that the new copy withholds (round-4 review R4-MCP-4)', () => {
  const base = model();
  const served = (m: ReturnType<typeof model>) => {
    const p = pricingState(m, m.checkedAtMs);
    return m.pages.filter((page) => withheldReason(page, p) === null);
  };
  /** A served page with no amount in this copy (an automatic refresh may change which one). */
  const plain = served(base).find((p) => p.section === 'pages' && p.id !== '/' && p.scan.dollarLines.length === 0)!;
  const lite = base.approvedSentences[0] ?? '';
  const plant = (line: string) =>
    model(
      editedSnapshot((x) => {
        const p = x.pages.find((page) => page.id === plain.id)!;
        p.text = `${p.text}\n\n${line}\n`;
      }),
    );

  it('none when nothing changed', () => {
    expect(newlyWithheld(base, base)).toEqual([]);
    expect(newlyWithheldWarnings([])).toEqual([]);
  });

  it('a fee line: the page and the line, with why', () => {
    const FEE = 'Harmful link removal is a $300 one-time fee.';
    const pages = newlyWithheld(base, plant(FEE));
    expect(pages).toEqual([{ id: plain.id, reason: 'the price scan reads a line as a price', lines: [`has an amount other than the approved price: ${FEE}`] }]);
    expect(newlyWithheldWarnings(pages)).toEqual([
      `warning: ${plain.id} was served in the last copy and is withheld in this one (title + link only): the price scan reads a line as a price`,
      `    has an amount other than the approved price: ${FEE}`,
    ]);
  });

  it('the approved price given to every plan: the line says it has no other amount', () => {
    const line = `${lite.replace(/\.$/, '')}, as are all three plans.`;
    const pages = newlyWithheld(base, plant(line));
    expect(pages).toEqual([{ id: plain.id, reason: 'the price scan reads a line as a price', lines: [`states the approved price where the price scan cannot tell it is for GBP Lite alone: ${line}`] }]);
  });

  it('a price-table row whose only currency amount is the approved price, with a bare add-on number: the line names the row (round-8 review R8B2-3)', () => {
    const amount = approvedAmounts(base.approvedSentences)[0];
    for (const [header, row] of [
      ['| Plan | Monthly price | Post sharing, per platform |', `| GBP Lite | ${amount} | 50 |`],
      ['| Plan | Price | Link removal |', `| GBP Lite | ${amount} a month | 300 one time |`],
    ]) {
      const pages = newlyWithheld(base, plant(`${header}\n${row}`));
      expect(pages, row).toEqual([
        { id: plain.id, reason: 'the price scan reads a line as a price', lines: [`is a table row with the approved price and another number, and the price scan does not clear the row: ${row}`] },
      ]);
    }
  });

  it('a failed pricing guard: every page that restates the approved price, with the guard as the reason', () => {
    const amount = approvedAmounts(base.approvedSentences)[0];
    const failed = model(
      editedSnapshot((x) => {
        const p = x.pages.find((page) => page.id === PRICING_PAGE_ID)!;
        p.text = p.text.replaceAll(amount, '$9,876');
      }),
    );
    expect(failed.guard.ok).toBe(false);
    const pages = newlyWithheld(base, failed);
    const approved = served(base).filter((p) => p.scan.cls === 'approved').map((p) => p.id);
    expect(pages.map((p) => p.id)).toEqual(approved);
    for (const p of pages) expect(p).toEqual({ id: p.id, reason: `it restates the approved price and pricing is withheld (${failed.guard.ok ? '' : failed.guard.detail})`, lines: [] });
  });

  it('a page new in this copy, or one the last copy already withheld, is not listed', () => {
    const p = pricingState(base, base.checkedAtMs);
    const withheldBefore = base.pages.filter((page) => withheldReason(page, p) !== null).map((page) => page.id);
    expect(newlyWithheld(base, base).map((x) => x.id).filter((id) => withheldBefore.includes(id))).toEqual([]);
    const withNew = model(
      editedSnapshot((x) => {
        const copy = structuredClone(x.pages.find((page) => page.id === plain.id)!);
        x.pages.push({ ...copy, id: '/new-fee-page', text: `${copy.text}\n\nRemoval is a $300 one-time fee.\n` });
      }),
    );
    expect(newlyWithheld(base, withNew)).toEqual([]);
  });
});

describe('guides the server withholds for a reason other than an amount (round-2 review MCP2-8)', () => {
  it.skipIf(REFRESH)('today: none, so the snapshot prints no such warning', () => {
    expect(guideWarnings(model())).toEqual([]);
  });

  it('a consultation guide quoting other price sentences gives a warning; the guard passes, so the snapshot still exits 0', () => {
    const base = model();
    // The planted sentences keep this copy's approved amount, so they bring no amount finding whatever the price is (round-3 review R3-MCP-1).
    const OTHER = otherSayOnly(base);
    expect(OTHER).toContain(approvedAmounts(base.approvedSentences)[0]);
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === CONSULTATION_SKILL)!;
      skill.text = /say only:/.test(skill.text) ? skill.text.replace(/say only:.*$/m, () => OTHER) : `${skill.text}\n- On price, ${OTHER}\n`;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    const warning = `warning: skill ${CONSULTATION_SKILL} quotes different price sentences [${TEXT_ID.skill(CONSULTATION_SKILL)}]; the server withholds the guide`;
    expect(new Set(guideWarnings(m))).toEqual(new Set([...guideWarnings(base), warning]));
    // It is not an amount finding: it adds no "another amount" warning to the copy under test's own. (The planted line
    // replaces the copy's "say only:" line, so a finding the copy had on that line may go or change its wording.)
    const otherAmount = (x: typeof m) => textFindingWarnings(x).filter((w) => w.includes('has an amount other than the approved price'));
    for (const w of otherAmount(m)) expect(otherAmount(base)).toContain(w);
    if (!REFRESH) expect(textFindingWarnings(m)).toEqual(textFindingWarnings(base));
  });

  it('a guide that does not match its index digest gives a warning', () => {
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === CASE_STUDIES_SKILL)!;
      skill.digest = 'sha256:0000';
      skill.verified = false;
    });
    const expected = s.skills.find((k) => k.name === CASE_STUDIES_SKILL)!.expectedDigest;
    const warning = `warning: skill ${CASE_STUDIES_SKILL} [${TEXT_ID.skill(CASE_STUDIES_SKILL)}] does not match its index digest (sha256:0000, index ${expected}); the server withholds the guide`;
    expect(new Set(guideWarnings(model(s)))).toEqual(new Set([...guideWarnings(model()).filter((w) => !w.includes(`skill ${CASE_STUDIES_SKILL} [`)), warning]));
  });
});
