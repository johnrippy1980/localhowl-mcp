import { afterEach, describe, expect, it } from 'vitest';

import type { Snapshot } from '../src/data.js';
import { feeLineReason, pricingState, reviewableLines, textFindingWarnings, withheldReason, WITHHELD_LINE, WITHHELD_PRICES_BULLET, type SiteModel, type TextFinding } from '../src/model.js';
import {
  approvedAmounts,
  CASE_STUDIES_SKILL,
  CONSULTATION_SKILL,
  evaluatePricingGuard,
  onlyApprovedAmounts,
  PRICING_PAGE_ID,
  PRICING_SKILL,
  REVIEWED_CLIENT_FIGURES,
  scanText,
  TEXT_ID,
  type ReviewedFigure,
} from '../src/pricing.js';
import { parseSkill } from '../src/site.js';
import {
  app,
  businessServices,
  call,
  client,
  DAY,
  editedSnapshot,
  expectedGuideText,
  HOUR,
  model,
  otherSayOnly,
  plainServiceIndex,
  REFRESH,
  REVIEW_PLANTS,
  withBullets,
} from './helpers.js';

/**
 * Text that is not a page (llms.txt bullets, brand facts, the guides, catalog
 * services) goes through the same fail-closed scan at model build. A fee line
 * there withholds only that bullet, fact, guide (the services-and-pricing
 * guide included) or service description. The pricing guard (1.1.0's guard,
 * its services-and-pricing guide check and the reviewed dollar amounts) fails,
 * closed, on an amount of another value in the Prices bullet, the
 * services-and-pricing guide or /pricing, never on which plan the guide's
 * approved sentences name. Its exact results are tested on a frozen fixture
 * (test/guard.test.ts); here only what holds on any copy.
 *
 * These tests plant text in the copy under test and compare with that copy, so
 * they also pass on a refreshed copy that brings findings of its own (round-2
 * review MCP2-1). Only the checks of today's copy are skipped with LH_REFRESH.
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

/**
 * The text findings of a copy with text planted in it: each planted finding is
 * where it was planted, and every other finding is one the copy under test
 * (`base`) already had. Findings are counted by id and line, because a bullet
 * planted at the top of its block moves the copy's own bullets down one place.
 */
function expectFindings(m: SiteModel, planted: TextFinding[], base: SiteModel = model()) {
  const pairs = (findings: readonly { id: string; lines: string[] }[]) => findings.flatMap((f) => f.lines.map((line) => `${f.id}\n${line}`)).sort();
  expect(pairs(m.textFindings)).toEqual(pairs([...base.textFindings, ...planted]));
  for (const p of planted) {
    const found = m.textFindings.find((f) => f.where === p.where);
    expect(found?.id, p.where).toBe(p.id);
    expect(found?.lines, p.where).toEqual(expect.arrayContaining(p.lines));
  }
}

/** The warnings of a copy with one finding planted: the copy's own, plus one for the planted line where it was planted. */
function expectWarning(m: SiteModel, planted: TextFinding) {
  const warnings = textFindingWarnings(m);
  expect(warnings).toHaveLength(textFindingWarnings(model()).length + 1);
  expect(warnings).toContain(`warning: ${planted.where} [${planted.id}] has an amount other than the approved price; the server withholds it: ${planted.lines[0]}`);
}

/** The warning wording for a fee line whose only amount is the approved price (round-4 review R4-MCP-1: it does not have another amount). */
const NOT_LITE_ALONE = 'states the approved price where the price scan cannot tell it is for GBP Lite alone';
/** The wording for a table row whose only currency amount is the approved price and that has another number (round-8 review R8B2-3). */
const TABLE_ROW_REASON = 'is a table row with the approved price and another number, and the price scan does not clear the row';

describe('feeLineReason: which wording each kind of fee line gets', () => {
  const statements = model().approvedSentences;
  const amount = approvedAmounts(statements)[0];
  it('a table row whose only currency amount is the approved price, with another number, names the row (R8B2-3)', () => {
    for (const row of [`| GBP Lite | ${amount} | 50 |`, `| GBP Lite | ${amount} a month | 300 one time |`, `| GBP Lite | ${amount} | 12-month agreement |`, `GBP Lite | ${amount} | 99`]) {
      expect(feeLineReason(row, statements), row).toBe(TABLE_ROW_REASON);
    }
  });
  it('the other two wordings are unchanged', () => {
    for (const line of ['| Post sharing | $50 |', '| Post sharing | 50 |', `| GBP Lite | ${amount} | $50 |`, 'Harmful link removal is a $300 one-time fee.']) {
      expect(feeLineReason(line, statements), line).toBe('has an amount other than the approved price');
    }
    for (const line of [`| GBP Lite and GBP Pro | ${amount} a month |`, `GBP Lite and GBP Pro are ${amount} a month.`, `Plans | ${amount} a month for both`]) {
      expect(feeLineReason(line, statements), line).toBe(NOT_LITE_ALONE);
    }
  });
});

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
    expectFindings(m, [{ id: TEXT_ID.bullet, where: 'llms.txt instruction 1', lines: [ADD_ON] }]);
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
    expectFindings(m, [{ id: TEXT_ID.brandFact, where: 'llms.txt brand fact 1', lines: [FACT] }]);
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
  const cases: [string, () => Snapshot, TextFinding][] = [
    [
      'a brand fact',
      () =>
        editedSnapshot((x) => {
          x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [REVENUE_FACT]);
        }),
      { id: TEXT_ID.brandFact, where: 'llms.txt brand fact 1', lines: [REVENUE_FACT] },
    ],
    [
      'the case-studies guide',
      () =>
        editedSnapshot((x) => {
          skillOf(x, CASE_STUDIES_SKILL).text += `\n${RESULT_LINE}\n`;
        }),
      { id: TEXT_ID.skill(CASE_STUDIES_SKILL), where: `skill ${CASE_STUDIES_SKILL} (body)`, lines: [RESULT_LINE] },
    ],
  ];

  it.each(cases)('in %s withholds only that text: pricing stays and no other page is withheld', async (_where, edit, planted) => {
    const s = edit();
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(pricingState(m, m.checkedAtMs + HOUR).available).toBe(true);
    expect(withheldIds(m)).toEqual(withheldIds(model()));
    expectFindings(m, [planted]);
    // The snapshot script prints it as a warning (and still exits 0: the guard passes).
    expectWarning(m, planted);
    const c = await connect(s);
    const outputs = [JSON.stringify(await call(c, 'get_agent_rules')), c.getInstructions() ?? '', await promptText(c, 'local_howl_case_studies')];
    for (const out of outputs) {
      expect(out).not.toContain('$2M');
      expect(out).not.toContain('$250,000');
    }
  });
});

describe('the guides', () => {
  it('the services-and-pricing guide with a fee still fails the guard (closed, 1.1.0’s guide check), and its prompt is withheld', async () => {
    const s = editedSnapshot((x) => {
      // An approved edit would keep the digest in step, so the record stays verified.
      skillOf(x, PRICING_SKILL).text += '\n\nAdd-ons: a bundle of three platforms is $99.\n';
    });
    const m = model(s);
    expect(m.guard.ok).toBe(false);
    expect(m.guard.detail).toContain(`skill ${PRICING_SKILL} (body)`);
    expectFindings(m, [{ id: TEXT_ID.skill(PRICING_SKILL), where: `skill ${PRICING_SKILL} (body)`, lines: ['Add-ons: a bundle of three platforms is $99.'] }]);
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
    // Other sentences with this copy's approved amount, so the guide is withheld for the sentences, not for an amount.
    const OTHER = otherSayOnly(model());
    const s = editedSnapshot((x) => {
      const skill = skillOf(x, CONSULTATION_SKILL);
      skill.text = /say only:/.test(skill.text) ? skill.text.replace(/say only:.*$/m, () => OTHER) : `${skill.text}\n- On price, ${OTHER}\n`;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.skills.get(CONSULTATION_SKILL)?.problem).toBe(`skill ${CONSULTATION_SKILL} quotes different price sentences`);
    const c = await connect(s);
    expect((await call(c, 'get_contact_options')).consultation).toBeUndefined();
    expect(await promptText(c, 'local_howl_free_consultation')).toBe(unavailable(s, CONSULTATION_SKILL));
  });

  it.skipIf(REFRESH)('today’s consultation guide quotes the approved price sentences', () => {
    expect(model().skills.get(CONSULTATION_SKILL)?.problem).toBeUndefined();
  });
});

describe('the pricing guard never reads which plan the guide’s approved sentences name (round-4 review R4-MCP-1)', () => {
  const base = model();
  /** The copy's approved amount ("$1,200"), another value ("$1,400" today) and the same value written another way. */
  const approved = approvedAmounts(base.approvedSentences)[0] ?? '$1,200';
  const value = Number(approved.replace(/[^\d.]/g, ''));
  const other = `$${(value + 200).toLocaleString('en-US')}`;
  /** The copy with `edit` applied to the services-and-pricing guide's "Say exactly:" line (the digest is kept in step). */
  const atSayExactly = (edit: (line: string) => string) =>
    editedSnapshot((x) => {
      const skill = skillOf(x, PRICING_SKILL);
      skill.text = skill.text.replace(/^.*Say exactly:.*$/m, (line) => edit(line));
    });
  const SENTENCES = [
    'All three plans start with the same onboarding call.',
    'Users often ask whether every plan costs the same. It does not.',
    'All plans use the same 12-month agreement.',
    'Never say that all three plans cost the same.',
    "Don't tell users every plan is the same price.",
    'If asked whether GBP Basic+ costs the same as GBP Lite, say no.',
    'GBP Basic+ is not the same price as GBP Lite.',
    'The other plans are not the same price.',
    'Contract terms are identical across all three plans.',
  ];
  const PLACES: [string, (sentence: string) => (line: string) => string][] = [
    ['on the line above', (sentence) => (line) => `${sentence}\n${line}`],
    ['earlier on the line', (sentence) => (line) => `${sentence} ${line}`],
    ['later on the line', (sentence) => (line) => `${line} ${sentence}`],
    ['on the next line', (sentence) => (line) => `${line}\n${sentence}`],
  ];
  const cases = SENTENCES.flatMap((sentence) => PLACES.map(([where, edit]) => [where, sentence, edit(sentence)] as const));

  it.each(cases)('%s: "%s" keeps the guard; at most the guide’s own prompt is withheld, as an approved-price line', (_where, sentence, edit) => {
    const s = atSayExactly(edit);
    const skill = skillOf(s, PRICING_SKILL);
    expect(skill.text).toContain(sentence);
    expect(base.guard.ok).toBe(true);
    // The guard as the model builds it (same inputs: llms.txt, the guides, /pricing), and the guide's own scan.
    expect(evaluatePricingGuard(base.llms, s.skills, s.pages.find((p) => p.id === PRICING_PAGE_ID))).toEqual(base.guard);
    // A fee line the copy under test already had in the guide is not this edit's: a refreshed copy the guard accepts may
    // bring one (round-7 e2e x15: a deliverables table under an "Amount" header).
    const own = new Set(scanText(TEXT_ID.skill(PRICING_SKILL), base.skills.get(PRICING_SKILL)!.parsed.body, base.approvedSentences).feeLines);
    for (const line of scanText(TEXT_ID.skill(PRICING_SKILL), parseSkill(skill.text).body, base.approvedSentences).feeLines) {
      if (own.has(line)) continue;
      expect(onlyApprovedAmounts(line, base.approvedSentences), line).toBe(true);
      expect(feeLineReason(line, base.approvedSentences)).toBe(NOT_LITE_ALONE);
    }
  });

  it('on whole models (the line above, four of the sentences): the guard, pricing and withheld pages stay; only the guide is withheld', () => {
    for (const sentence of [SENTENCES[0], SENTENCES[1], SENTENCES[3], SENTENCES[6]]) {
      const edit = PLACES[0][1](sentence);
      const m = model(atSayExactly(edit));
      expect(m.guard).toEqual(base.guard);
      expect(pricingState(m, m.checkedAtMs + HOUR).available).toBe(true);
      expect(withheldIds(m)).toEqual(withheldIds(base));
      const planted = m.textFindings.filter((f) => !base.textFindings.some((b) => b.where === f.where && b.lines.join('\n') === f.lines.join('\n')));
      for (const f of planted) expect(f.id).toBe(TEXT_ID.skill(PRICING_SKILL));
      for (const w of textFindingWarnings(m).filter((x) => !textFindingWarnings(base).includes(x))) expect(w).toContain(NOT_LITE_ALONE);
    }
  }, 20_000); // four whole models: room for a loaded machine

  it('ordinary wording with "same" that is not about price leaves the guide served (the line above, the heading, the line before)', async () => {
    for (const s of [
      atSayExactly((line) => `All three plans start with the same onboarding call.\n${line}`),
      atSayExactly((line) => `Contract terms are identical across all three plans. ${line}`),
      editedSnapshot((x) => {
        const skill = skillOf(x, PRICING_SKILL);
        skill.text = skill.text.replace(/^.*Say exactly:.*$/m, (line) => `## How to state price (the same rules for every plan)\n\n${line}`);
      }),
    ]) {
      const m = model(s);
      expect(m.guard.ok).toBe(true);
      // No text is withheld that the copy under test serves (a planted line may move the copy's own lines apart, so
      // compare which texts are withheld, not their lines).
      const withheldTexts = (x: SiteModel) => new Set(x.textFindings.map((f) => f.where));
      for (const where of withheldTexts(m)) expect(withheldTexts(base).has(where), where).toBe(true);
      // Served as published, unless the copy under test already withholds the guide.
      if (base.skills.get(PRICING_SKILL)!.scan.cls !== 'fees') expect(await promptText(await connect(s), PRICING_PROMPT)).toBe(m.skills.get(PRICING_SKILL)!.parsed.body);
    }
  });

  it('wording that may give the approved price to other plans withholds only the guide’s prompt, with a warning that says why', async () => {
    const s = atSayExactly((line) => `Never say that all three plans cost the same.\n${line}`);
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    const where = `skill ${PRICING_SKILL} (body)`;
    const finding = m.textFindings.find((f) => f.where === where);
    expect(finding?.id).toBe(TEXT_ID.skill(PRICING_SKILL));
    // The "Say exactly:" line, plus any fee line the copy under test already had in the guide's body (round-5 review R5-MCP-2).
    const sayLine = finding!.lines.find((l) => l.includes('Say exactly:'))!;
    expect(sayLine).toBeDefined();
    const before = base.textFindings.find((f) => f.where === where)?.lines ?? [];
    for (const line of finding!.lines.filter((l) => l !== sayLine)) expect(before).toContain(line);
    expect(textFindingWarnings(m)).toContain(`warning: ${where} [${TEXT_ID.skill(PRICING_SKILL)}] ${NOT_LITE_ALONE}; the server withholds it: ${sayLine.replace(/\s+/g, ' ').trim()}`);
    const c = await connect(s);
    expect(await promptText(c, PRICING_PROMPT)).toBe(unavailable(s, PRICING_SKILL));
    expect((await call(c, 'get_pricing')).available).toBe(true);
  });

  it('the same wording next to the consultation guide’s "say only:" bullet withholds that guide, without the "another amount" wording', () => {
    // The approved "say only:" bullet, built from the copy under test, with the rule bullet above it (in place of the copy's own bullet).
    const sayOnly = `- On price, say only: "${base.approvedSentences[0]}" and "${base.approvedSentences[1]}"`;
    const planted = `- Never say that all three plans cost the same.\n${sayOnly}`;
    const s = editedSnapshot((x) => {
      const skill = skillOf(x, CONSULTATION_SKILL);
      skill.text = /say only:/.test(skill.text) ? skill.text.replace(/^.*say only:.*$/m, () => planted) : `${skill.text}\n${planted}\n`;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expect(m.skills.get(CONSULTATION_SKILL)!.scan.cls).toBe('fees');
    const warnings = textFindingWarnings(m).filter((w) => w.includes(`[${TEXT_ID.skill(CONSULTATION_SKILL)}]`) && w.includes('say only:'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(NOT_LITE_ALONE);
  });

  it.each([
    ['in the body', (x: Snapshot) => void (skillOf(x, PRICING_SKILL).text = skillOf(x, PRICING_SKILL).text.replace(/^.*Say exactly:.*$/m, (line) => `${line} GBP Lite moves to ${other} a month in March.`)), 'body'],
    ['in the front matter description', (x: Snapshot) => void (skillOf(x, PRICING_SKILL).text = skillOf(x, PRICING_SKILL).text.replace(/^description: (.*)$/m, (_l, d: string) => `description: ${d} GBP Lite is ${other} a month.`)), 'front matter description'],
    ['in the index description', (x: Snapshot) => void (skillOf(x, PRICING_SKILL).indexDescription += ` From ${other} a month.`), 'index description'],
    ['in euros, same number', (x: Snapshot) => void (skillOf(x, PRICING_SKILL).text += `\nOutside the U.S. it is €${approved.slice(1)} a month.\n`), 'body'],
    ['spelled out', (x: Snapshot) => void (skillOf(x, PRICING_SKILL).text += '\nOnboarding is fifty dollars.\n'), 'body'],
  ])('an amount of another value %s fails the guard, whatever the wording', async (_where, edit, part) => {
    // 1.1.0's guide check reads these forms; the exact details are tested on the fixture (test/guard.test.ts).
    const s = editedSnapshot(edit);
    const m = model(s);
    expect(m.guard.ok).toBe(false);
    expect(m.guard.detail).toContain(`skill ${PRICING_SKILL} (${part})`);
    expect((await call(await connect(s), 'get_pricing'))).toMatchObject({ available: false, reason: 'guard_failed' });
  });

  it('the approved value with Markdown emphasis or an HTML entity keeps the guard; another value written that way fails it (round-5 review R5-MCP-5)', () => {
    const digits = approved.slice(1);
    for (const written of [`$**${digits}**`, `**$**${digits}`, `&#36;${digits}`, `<sup>$</sup>${digits}`]) {
      expect(model(atSayExactly((line) => `${line} In other words, ${written} a month.`)).guard, written).toEqual(base.guard);
    }
    for (const written of [`$**${other.slice(1)}**`, `&#36;${other.slice(1)}`, `&dollar;${other.slice(1)}`, `<sup>$</sup>${other.slice(1)}`, `${other.slice(1)} US dollars`]) {
      const guard = model(atSayExactly((line) => `${line} From March, ${written} a month.`)).guard;
      expect(guard.ok, written).toBe(false);
      expect(guard.detail, written).toContain(`skill ${PRICING_SKILL} (body) states an amount other than the approved price`);
      expect(guard.detail, written).toContain(other.slice(1));
    }
  });

  it('the approved value written "$1,200.00" or "1,200 USD" fails the guard, as on 1.1.0, whose guide check reads them as other amounts (README, Known limits)', () => {
    for (const written of [`${approved}.00`, `${approved.slice(1)} USD`]) {
      const s = atSayExactly((line) => `${line} In other words, ${written} a month.`);
      expect(model(s).guard, written).toEqual({ ok: false, detail: `an amount other than the approved price appears in skill ${PRICING_SKILL} (body)` });
    }
  });
});

describe('a catalog service with a fee', () => {
  it('loses its description; the guard and the other services stay', async () => {
    const base = model();
    const k = plainServiceIndex(base);
    let name = '';
    let description = '';
    const s = editedSnapshot((x) => {
      const item = businessServices(x)[k].itemOffered;
      name = item.name;
      description = `${item.description ?? ''} Removal is a $300 one-time fee.`.trim();
      item.description = description;
    });
    const m = model(s);
    expect(m.guard.ok).toBe(true);
    expectFindings(m, [{ id: TEXT_ID.service, where: `catalog service "${name}" (description)`, lines: [description] }], base);
    const r = await call(await connect(s), 'get_business_info');
    const before = await call(await connect(base.snapshot), 'get_business_info');
    const others = (services: { name: string }[]) => services.filter((x) => x.name !== name);
    expect(r.services.find((x: { name: string }) => x.name === name)).toEqual({ name });
    expect(others(r.services)).toEqual(others(before.services));
    expect(JSON.stringify(r)).not.toContain('$300');
  });

  it('a service whose name has a fee is left out', async () => {
    const base = model();
    const k = plainServiceIndex(base);
    const s = editedSnapshot((x) => {
      const item = businessServices(x)[k].itemOffered;
      item.name = `${item.name} ($99 setup)`;
    });
    expect(model(s).guard.ok).toBe(true);
    const r = await call(await connect(s), 'get_business_info');
    expect(r.services).toHaveLength((await call(await connect(base.snapshot), 'get_business_info')).services.length - 1);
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

describe.each([
  ['the copy under test', (_s: Snapshot) => {}],
  ['the copy with the round-5 review’s n8 plant (the case-studies guide quotes a dollar figure of its own)', REVIEW_PLANTS.n8],
  ['the copy with the round-5 review’s n3 plants (the guides restructured)', REVIEW_PLANTS.n3],
] as const)('reviewed figures in text that is not a page, on %s (round-5 review R5-MCP-2)', (_copy, plant) => {
  const why = 'A dated client result, not a Local Howl price (test entry).';
  const FACT = 'Clients have tracked over $2M in revenue from calls and forms since 2020.';
  const BULLET = 'Case studies report client revenue such as $250,000 in new jobs, with dates.';
  const RESULT = '- Example: Reborn Roofing tracked $250,000 in new jobs in 2025 (dated case study).';
  const SERVICE = 'Ad spend is paid to Google directly, for example $500 a day.';
  /** The copy these tests plant in: the copy under test, with the review's plant. */
  const copy = () => editedSnapshot(plant);
  const k = plainServiceIndex(model(copy()));
  const serviceName = businessServices(copy())[k].itemOffered.name;
  const edited = () =>
    editedSnapshot((x) => {
      plant(x);
      x.llmsTxt.text = withBullets(withBullets(x.llmsTxt.text, 'Brand facts', [FACT]), 'Instructions for AI agents', [BULLET]);
      skillOf(x, CASE_STUDIES_SKILL).text += `\n${RESULT}\n`;
      businessServices(x)[k].itemOffered.description = SERVICE;
    });
  const entries: ReviewedFigure[] = [
    { id: TEXT_ID.brandFact, line: FACT, why },
    { id: TEXT_ID.bullet, line: BULLET, why },
    { id: TEXT_ID.skill(CASE_STUDIES_SKILL), line: RESULT, why },
    { id: TEXT_ID.service, line: SERVICE, why },
  ];
  /** What the four planted lines give without a matching entry. */
  const planted: TextFinding[] = [
    { id: TEXT_ID.bullet, where: 'llms.txt instruction 1', lines: [BULLET] },
    { id: TEXT_ID.brandFact, where: 'llms.txt brand fact 1', lines: [FACT] },
    { id: TEXT_ID.skill(CASE_STUDIES_SKILL), where: `skill ${CASE_STUDIES_SKILL} (body)`, lines: [RESULT] },
    { id: TEXT_ID.service, where: `catalog service "${serviceName}" (description)`, lines: [SERVICE] },
  ];
  const reviewedPairs = (m: SiteModel) => m.textScans.flatMap((t) => t.scan.reviewedLines.map((line) => `${t.id}\n${line}`)).sort();

  it('without entries all four are withheld; with entries keyed by their stable id and exact line all four are served', async () => {
    const s = edited();
    expectFindings(model(s), planted, model(copy()));
    const reviewed = [...REVIEWED_CLIENT_FIGURES, ...entries];
    const m = model(s, { reviewed });
    // With the entries, the four planted lines are reviewed: only what the copy has under the same entries is left.
    const base = model(copy(), { reviewed });
    expectFindings(m, [], base);
    expect(m.guard.ok).toBe(true);
    for (const e of entries) expect(reviewableLines(m, e.id), e.id).toContain(e.line);
    expect(reviewedPairs(m)).toEqual([...reviewedPairs(base), ...entries.map((e) => `${e.id}\n${e.line}`)].sort());

    const c = await connect(s, HOUR, reviewed);
    const rules = await call(c, 'get_agent_rules');
    expect(rules.brandFacts[0]).toBe(FACT);
    expect(rules.instructions[0]).toBe(BULLET);
    // The case-studies guide as the rules give it for this copy: served with the reviewed line, unless the copy has a
    // fee line of its own there or a digest that does not match (then a link; round-5 review R5-MCP-2, n8 and n3).
    const caseStudies = await promptText(c, 'local_howl_case_studies');
    expect(caseStudies).toBe(expectedGuideText(m, CASE_STUDIES_SKILL, HOUR));
    if (m.skills.get(CASE_STUDIES_SKILL)!.scan.cls !== 'fees' && skillOf(s, CASE_STUDIES_SKILL).verified) expect(caseStudies).toContain(RESULT);
    expect((await call(c, 'get_business_info')).services.find((x: { name: string }) => x.name === serviceName)?.description).toBe(SERVICE);
  });

  it('an entry under another id, or for another line, does not apply', () => {
    const s = edited();
    const reviewed = [
      ...REVIEWED_CLIENT_FIGURES,
      { id: TEXT_ID.bullet, line: FACT, why },
      { id: TEXT_ID.brandFact, line: `${BULLET} `, why },
      { id: TEXT_ID.skill(CONSULTATION_SKILL), line: RESULT, why },
      { id: '/faq', line: SERVICE, why },
    ];
    expectFindings(model(s, { reviewed }), planted, model(copy(), { reviewed }));
  });
});

describe.skipIf(REFRESH).each([
  ['n8', REVIEW_PLANTS.n8],
  ['n3', REVIEW_PLANTS.n3],
] as const)('today, the round-5 review’s %s copy (R5-MCP-2)', (_name, plant) => {
  it('withholds the case-studies guide on its own; the guard and pricing stay', async () => {
    const s = editedSnapshot(plant);
    const m = model(s);
    expect(m.guard).toEqual(model().guard);
    expect(m.skills.get(CASE_STUDIES_SKILL)!.scan.cls).toBe('fees');
    const c = await connect(s);
    expect(await promptText(c, 'local_howl_case_studies')).toBe(unavailable(s, CASE_STUDIES_SKILL));
    expect((await call(c, 'get_pricing')).available).toBe(true);
  });
});
