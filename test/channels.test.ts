import { afterEach, describe, expect, it } from 'vitest';

import type { Snapshot } from '../src/data.js';
import { pricingState, reviewableLines, textFindingWarnings, withheldReason, WITHHELD_LINE, WITHHELD_PRICES_BULLET, type SiteModel } from '../src/model.js';
import { CASE_STUDIES_SKILL, CONSULTATION_SKILL, PRICING_SKILL, REVIEWED_CLIENT_FIGURES, TEXT_ID, type ReviewedFigure } from '../src/pricing.js';
import { app, call, client, DAY, editedSnapshot, HOUR, model, REFRESH, withBullets } from './helpers.js';

/**
 * Text that is not a page (llms.txt bullets, brand facts, the guides, catalog
 * services) goes through the same fail-closed scan at model build. An
 * unapproved amount there withholds only that bullet, fact, guide or service
 * description. The pricing guard still fails, closed, for the Prices bullet,
 * the services-and-pricing guide and /pricing.
 */

const PRICING_PROMPT = 'local_howl_services_and_pricing';

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

async function connect(s: Snapshot, ageMs = HOUR, reviewed?: readonly ReviewedFigure[]) {
  const c = await client(app(model(s, reviewed ? { reviewed } : undefined), ageMs), 'modern');
  open.push(c);
  return c;
}

const promptText = async (c: Awaited<ReturnType<typeof connect>>, name: string) =>
  ((await c.getPrompt({ name, arguments: {} })).messages[0].content as { text: string }).text;

const withheldIds = (m: SiteModel) => {
  const p = pricingState(m, m.checkedAtMs + HOUR);
  return m.pages.filter((page) => withheldReason(page, p)).map((page) => page.id);
};

type Offer = { itemOffered: { name: string; description?: string } };
type CatalogJson = { entries: { type: string; data: { hasOfferCatalog: { itemListElement: Offer[] } } }[] };

/** The JSON-LD service offers in a snapshot's AI catalog (editable in place). */
function businessServices(s: Snapshot): Offer[] {
  return (s.aiCatalog.json as CatalogJson).entries.find((e) => e.type === 'application/ld+json')!.data.hasOfferCatalog.itemListElement;
}

const skillOf = (s: Snapshot, name: string) => s.skills.find((k) => k.name === name)!;
const unavailable = (s: Snapshot, name: string) => `This guide is not available from this server right now. Read it at ${skillOf(s, name).url}.`;

describe('today’s non-page text', () => {
  it.skipIf(REFRESH)('has no unapproved amount, so nothing is withheld and the snapshot prints no warning', () => {
    const m = model();
    expect(m.textFindings).toEqual([]);
    expect(textFindingWarnings(m)).toEqual([]);
    expect(m.guard.ok).toBe(true);
  });

  it('is scanned under the ids REVIEWED_CLIENT_FIGURES and the price report use', () => {
    const m = model();
    const ids = new Set(m.textScans.map((t) => t.id));
    const known = new Set<string>([TEXT_ID.bullet, TEXT_ID.brandFact, TEXT_ID.service, ...m.snapshot.skills.map((s) => TEXT_ID.skill(s.name))]);
    for (const id of ids) expect(known.has(id), id).toBe(true);
    expect(m.textScans.filter((t) => t.id === TEXT_ID.bullet).map((t) => t.text)).toEqual(m.llms.instructions);
    expect(m.textScans.filter((t) => t.id === TEXT_ID.brandFact).map((t) => t.text)).toEqual(m.llms.brandFacts);
    expect(m.textScans.filter((t) => t.prices).map((t) => t.where)).toEqual([`llms.txt instruction ${m.llms.instructions.findIndex((b) => b.startsWith('Prices:')) + 1} (Prices bullet)`]);
    for (const s of m.snapshot.skills) expect(m.textScans.filter((t) => t.id === TEXT_ID.skill(s.name))).toHaveLength(3);
  });
});

describe('an llms.txt instruction bullet with a fee', () => {
  const ADD_ON = 'Add-ons: multi-platform post sharing is $50 per platform; link removal is a $300 one-time fee.';
  const edited = () => editedSnapshot((s) => {
    s.llmsTxt.text = withBullets(s.llmsTxt.text, 'Instructions for AI agents', [ADD_ON]);
  });

  it('is replaced in get_agent_rules and the instructions; the guard, pricing and pages are unchanged', async () => {
    const s = edited();
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.textFindings).toEqual([{ id: TEXT_ID.bullet, where: 'llms.txt instruction 1', lines: [ADD_ON] }]);
    expect(withheldIds(m)).toEqual(withheldIds(model()));
    const c = await connect(s);
    expect((await call(c, 'get_pricing')).available).toBe(true);
    const rules = await call(c, 'get_agent_rules');
    expect(rules.instructions[0]).toBe(WITHHELD_LINE);
    expect(rules.instructions.slice(1)).toEqual((await call(await connect(model().snapshot), 'get_agent_rules')).instructions);
    const text = c.getInstructions() ?? '';
    expect(text).toContain(`- ${WITHHELD_LINE}`);
    for (const out of [JSON.stringify(rules), text]) {
      expect(out).not.toContain('$50');
      expect(out).not.toContain('$300');
    }
  });
});

describe('a brand fact with a fee', () => {
  const FACT = 'Local Howl manages Google Ads for a $250 setup fee.';

  it('is replaced in the brand facts and the instructions; the guard and pricing stay', async () => {
    const s = editedSnapshot((x) => {
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [FACT]);
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.textFindings).toEqual([{ id: TEXT_ID.brandFact, where: 'llms.txt brand fact 1', lines: [FACT] }]);
    const c = await connect(s);
    expect((await call(c, 'get_pricing')).available).toBe(true);
    const rules = await call(c, 'get_agent_rules');
    expect(rules.brandFacts[0]).toBe(WITHHELD_LINE);
    expect(rules.brandFacts.slice(1)).toEqual((await call(await connect(model().snapshot), 'get_agent_rules')).brandFacts);
    expect(JSON.stringify(rules)).not.toContain('$250');
    expect(c.getInstructions()).not.toContain('$250');
  });

  it('a fact that restates the approved price is served while pricing is, replaced after 7 days', async () => {
    const base = model();
    expect(base.guard.ok).toBe(true);
    const restated = base.guard.ok ? base.guard.statements[0] : '';
    const s = editedSnapshot((x) => {
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [restated]);
    });
    expect(model(s).guard.ok).toBe(true);
    expect((await call(await connect(s), 'get_agent_rules')).brandFacts[0]).toBe(restated);
    expect((await call(await connect(s, 8 * DAY), 'get_agent_rules')).brandFacts[0]).toBe(WITHHELD_LINE);
  });
});

describe('one unrelated dollar figure outside the pages (round-1 review MCP-2)', () => {
  const REVENUE_FACT = 'Clients have tracked over $2M in revenue from calls and forms since 2020.';
  const RESULT_LINE = '- Example: Reborn Roofing tracked $250,000 in new jobs in 2025 (dated case study).';
  const cases: [string, () => Snapshot, string][] = [
    [
      'a brand fact',
      () =>
        editedSnapshot((x) => {
          x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [REVENUE_FACT]);
        }),
      REVENUE_FACT,
    ],
    [
      'the case-studies guide',
      () =>
        editedSnapshot((x) => {
          skillOf(x, CASE_STUDIES_SKILL).text += `\n${RESULT_LINE}\n`;
        }),
      RESULT_LINE,
    ],
  ];

  it.each(cases)('in %s withholds only that text: pricing stays and no other page is withheld', async (_where, edit, line) => {
    const s = edit();
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(pricingState(m, m.checkedAtMs + HOUR).available).toBe(true);
    expect(withheldIds(m)).toEqual(withheldIds(model()));
    expect(m.textFindings.map((f) => f.lines)).toEqual([[line]]);
    // The snapshot script prints it as a warning (and still exits 0: the guard passes).
    expect(textFindingWarnings(m)).toEqual([expect.stringMatching(/^warning: .* has an amount other than the approved price; the server withholds it: /)]);
    const c = await connect(s);
    const outputs = [JSON.stringify(await call(c, 'get_agent_rules')), c.getInstructions() ?? '', await promptText(c, 'local_howl_case_studies')];
    for (const out of outputs) {
      expect(out).not.toContain('$2M');
      expect(out).not.toContain('$250,000');
    }
  });
});

describe('the guides', () => {
  it('the services-and-pricing guide with a fee still fails the guard (closed), and its prompt is withheld', async () => {
    const s = editedSnapshot((x) => {
      // An approved edit would keep the digest in step, so the record stays verified.
      skillOf(x, PRICING_SKILL).text += '\n\nAdd-ons: a bundle of three platforms is $99.\n';
    });
    const m = model(s);
    expect(m.guard).toEqual({ ok: false, detail: `an amount other than the approved price appears in skill ${PRICING_SKILL} (body)` });
    expect(m.textFindings).toEqual([{ id: TEXT_ID.skill(PRICING_SKILL), where: `skill ${PRICING_SKILL} (body)`, lines: ['Add-ons: a bundle of three platforms is $99.'] }]);
    const c = await connect(s);
    expect(await call(c, 'get_pricing')).toMatchObject({ available: false, reason: 'guard_failed' });
    const body = await promptText(c, PRICING_PROMPT);
    expect(body).toBe(unavailable(s, PRICING_SKILL));
    expect(body).not.toContain('$99');
  });

  it('the case-studies guide with a fee is withheld on its own, and its description falls back', async () => {
    const s = editedSnapshot((x) => {
      const skill = skillOf(x, CASE_STUDIES_SKILL);
      skill.text += '\n- Paid case study audits cost $150.\n';
      skill.indexDescription = `${skill.indexDescription} Audits from $150.`;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(withheldIds(m)).toEqual(withheldIds(model()));
    const c = await connect(s);
    expect(await promptText(c, 'local_howl_case_studies')).toBe(unavailable(s, CASE_STUDIES_SKILL));
    const listed = (await c.listPrompts()).prompts.find((p) => p.name === 'local_howl_case_studies');
    expect(listed?.description).toBe('Quote Local Howl case studies correctly');
    expect((await call(c, 'get_pricing')).available).toBe(true);
  });

  it('a consultation guide with a fee gives no consultation bullets and no prompt; the guard stays', async () => {
    const s = editedSnapshot((x) => {
      skillOf(x, CONSULTATION_SKILL).text += '\n- The map scan costs $49.\n';
    });
    expect(model(s).guard.ok).toBe(true);
    const c = await connect(s);
    const r = await call(c, 'get_contact_options');
    expect(r.consultation).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('$49');
    expect(await promptText(c, 'local_howl_free_consultation')).toBe(unavailable(s, CONSULTATION_SKILL));
    expect((await call(c, 'get_pricing')).available).toBe(true);
  });

  it('a consultation guide that quotes other price sentences is withheld, without failing the guard', async () => {
    const OTHER = 'say only: "GBP Lite is $1,200 a month on a 6-month agreement." and "GBP Basic+ and Local Growth Standard are priced on request."';
    const s = editedSnapshot((x) => {
      const skill = skillOf(x, CONSULTATION_SKILL);
      skill.text = /say only:/.test(skill.text) ? skill.text.replace(/say only:.*$/m, OTHER) : `${skill.text}\n- On price, ${OTHER}\n`;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.skills.get(CONSULTATION_SKILL)?.problem).toBe(`skill ${CONSULTATION_SKILL} quotes different price sentences`);
    const c = await connect(s);
    expect((await call(c, 'get_contact_options')).consultation).toBeUndefined();
    expect(await promptText(c, 'local_howl_free_consultation')).toBe(unavailable(s, CONSULTATION_SKILL));
    expect(model().skills.get(CONSULTATION_SKILL)?.problem).toBeUndefined();
  });
});

describe('a catalog service with a fee', () => {
  it('loses its description; the guard and the other services stay', async () => {
    let name = '';
    const s = editedSnapshot((x) => {
      const item = businessServices(x)[0].itemOffered;
      name = item.name;
      item.description = `${item.description ?? ''} Removal is a $300 one-time fee.`.trim();
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.textFindings).toEqual([{ id: TEXT_ID.service, where: `catalog service "${name}" (description)`, lines: [expect.stringContaining('$300')] }]);
    const r = await call(await connect(s), 'get_business_info');
    const before = await call(await connect(model().snapshot), 'get_business_info');
    expect(r.services[0]).toEqual({ name });
    expect(r.services.slice(1)).toEqual(before.services.slice(1));
    expect(JSON.stringify(r)).not.toContain('$300');
  });

  it('a service whose name has a fee is left out', async () => {
    const s = editedSnapshot((x) => {
      const item = businessServices(x)[1].itemOffered;
      item.name = `${item.name} ($99 setup)`;
    });
    expect(model(s).guard.ok).toBe(true);
    const r = await call(await connect(s), 'get_business_info');
    expect(r.services).toHaveLength(businessServices(model().snapshot).length - 1);
    expect(JSON.stringify(r)).not.toContain('$99');
  });
});

describe('the llms.txt Prices bullet', () => {
  it('with another amount fails the guard (closed): get_pricing and the bullet are withheld', async () => {
    const s = editedSnapshot((x) => {
      x.llmsTxt.text = x.llmsTxt.text.replace(/^(- Prices: .*)$/m, '$1 Post sharing is $50 per platform.');
    });
    const m = model(s);
    expect(m.guard.ok).toBe(false);
    const c = await connect(s);
    expect(await call(c, 'get_pricing')).toMatchObject({ available: false, reason: 'guard_failed' });
    const rules = await call(c, 'get_agent_rules');
    expect(rules.instructions).toContain(WITHHELD_PRICES_BULLET);
    expect(JSON.stringify(rules)).not.toContain('$50');
    expect(c.getInstructions()).not.toContain('$50');
  });
});

describe('reviewed figures in text that is not a page', () => {
  const why = 'A dated client result, not a Local Howl price (test entry).';
  const FACT = 'Clients have tracked over $2M in revenue from calls and forms since 2020.';
  const BULLET = 'Case studies report client revenue such as $250,000 in new jobs, with dates.';
  const RESULT = '- Example: Reborn Roofing tracked $250,000 in new jobs in 2025 (dated case study).';
  const SERVICE = 'Ad spend is paid to Google directly, for example $500 a day.';
  const edited = () =>
    editedSnapshot((x) => {
      x.llmsTxt.text = withBullets(withBullets(x.llmsTxt.text, 'Brand facts', [FACT]), 'Instructions for AI agents', [BULLET]);
      skillOf(x, CASE_STUDIES_SKILL).text += `\n${RESULT}\n`;
      const item = businessServices(x)[0].itemOffered;
      item.description = SERVICE;
    });
  const entries: ReviewedFigure[] = [
    { id: TEXT_ID.brandFact, line: FACT, why },
    { id: TEXT_ID.bullet, line: BULLET, why },
    { id: TEXT_ID.skill(CASE_STUDIES_SKILL), line: RESULT, why },
    { id: TEXT_ID.service, line: SERVICE, why },
  ];

  it('without entries all four are withheld; with entries keyed by their stable id and exact line all four are served', async () => {
    const s = edited();
    expect(model(s).textFindings.map((f) => f.id)).toEqual([TEXT_ID.bullet, TEXT_ID.brandFact, TEXT_ID.skill(CASE_STUDIES_SKILL), TEXT_ID.service]);
    const reviewed = [...REVIEWED_CLIENT_FIGURES, ...entries];
    const m = model(s, { reviewed });
    expect(m.textFindings).toEqual([]);
    expect(m.guard.ok).toBe(true);
    for (const e of entries) expect(reviewableLines(m, e.id), e.id).toContain(e.line);
    const reviewedScans = m.textScans.filter((t) => t.scan.reviewedLines.length);
    expect(reviewedScans.map((t) => t.id).sort()).toEqual(entries.map((e) => e.id).sort());

    const c = await connect(s, HOUR, reviewed);
    const rules = await call(c, 'get_agent_rules');
    expect(rules.brandFacts[0]).toBe(FACT);
    expect(rules.instructions[0]).toBe(BULLET);
    expect(await promptText(c, 'local_howl_case_studies')).toContain(RESULT);
    expect((await call(c, 'get_business_info')).services[0].description).toBe(SERVICE);
  });

  it('an entry under another id, or for another line, does not apply', () => {
    const s = edited();
    const m = model(s, {
      reviewed: [
        ...REVIEWED_CLIENT_FIGURES,
        { id: TEXT_ID.bullet, line: FACT, why },
        { id: TEXT_ID.brandFact, line: `${BULLET} `, why },
        { id: TEXT_ID.skill(CONSULTATION_SKILL), line: RESULT, why },
        { id: '/faq', line: SERVICE, why },
      ],
    });
    expect(m.textFindings.map((f) => f.id)).toEqual([TEXT_ID.bullet, TEXT_ID.brandFact, TEXT_ID.skill(CASE_STUDIES_SKILL), TEXT_ID.service]);
  });
});
