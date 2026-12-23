import { afterEach, describe, expect, it } from 'vitest';

import type { Snapshot } from '../src/data.js';
import { agentRules, CONTACT_PLACEHOLDER, contactWithheldBullet, emailPatternFor, phonePatternFor, pricingState, redactContactDetails, withheldReason, type PageModel } from '../src/model.js';
import { CASE_STUDIES_SKILL, CONSULTATION_SKILL, PRICING_PAGE_ID, scanText, TEXT_ID } from '../src/pricing.js';
import { CONTACT_NOTE, CONTACT_WITHHELD_NOTE, stalePromptNote } from '../src/server.js';
import { hoursFromContactBullet, parseSkill, phoneDigits } from '../src/site.js';
import {
  app,
  businessServices,
  call,
  client,
  DAY,
  editedSnapshot,
  expectedBullet,
  expectedConsultation,
  expectedPromptMeta,
  expectedServices,
  HOUR,
  model,
  plainServiceIndex,
  REFRESH,
  REVIEW_PLANTS,
  snapshot,
  withBullets,
} from './helpers.js';

/**
 * One rule for contact details. Older than 7 days: no phone or email anywhere
 * (the contact page instead); the address and hours stay everywhere, and every
 * result says stale. Up to 7 days everything is served as published.
 */

const OLD = 8 * DAY;
const CONTACT_PAGE = 'https://www.localhowl.com/contact';
const base = model();
/** The business phone and email as this copy publishes them (JSON-LD), in any format. */
const PHONE = new RegExp(base.phonePattern ?? '(?!)');
const EMAIL = new RegExp(base.emailPattern, 'i');
const DIGITS = phoneDigits(base.business?.telephone ?? '');
/** The start of the street address ("10465 Manchester Rd"), as pages write it. */
const STREET = (base.business?.address ?? '').split(/[,\s]+/).slice(0, 3).join(' ');
const CONTACT_BULLET = 'Contact: https://www.localhowl.com/contact or +1-856-280-9614, Monday to Friday, 9 AM to 9 PM Central.';

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open) await o.close();
  open = [];
});

async function connect(ageMs: number, s: Snapshot = snapshot()) {
  const c = await client(app(model(s), ageMs), 'modern');
  open.push(c);
  return c;
}

const noContact = (out: unknown, where: string) => {
  const text = typeof out === 'string' ? out : JSON.stringify(out);
  expect(text, where).not.toMatch(PHONE);
  expect(text, where).not.toMatch(EMAIL);
  expect(text, where).not.toMatch(/@localhowl\.com/i);
};

/** Text as the server gives it after 7 days: the business phone and email of this copy replaced. */
const redact = (text: string) => redactContactDetails(text, base.phonePattern, base.emailPattern);
/** The llms.txt Contact bullet's hours as the server gives them after 7 days (equal to the published ones unless they carry the phone or email). */
const OLD_HOURS = base.hoursNote && redact(base.hoursNote);

describe('the copy has the details these tests rely on', () => {
  it('a phone (the snapshot will not write a copy without one)', () => {
    expect(DIGITS).toMatch(/^\d{10}$/);
  });

  it.skipIf(REFRESH)('today: hours (a refreshed copy may have none: the snapshot warns and the server leaves them out)', () => {
    expect(base.hoursNote).toBe('Monday to Friday, 9 AM to 9 PM Central');
  });

  it.skipIf(REFRESH)('today: a JSON-LD email, street address and opening hours too', () => {
    expect(base.business?.email).toBe('info@localhowl.com');
    expect(STREET).toBe('10465 Manchester Rd');
    expect(base.business?.openingHours).toHaveLength(5);
  });
});

/** The copy under test, and the copies of the round-5 review whose catalog services or consultation bullets restate the approved price (R5-MCP-2). */
const COPIES: [string, (s: Snapshot) => void][] = [
  ['the copy under test', () => {}],
  ['n10a (a catalog service description restates the approved price)', REVIEW_PLANTS.n10a],
  ['n10b (a consultation bullet restates the approved price)', REVIEW_PLANTS.n10b],
  ['n10 (both, and other text with amounts outside the pages)', REVIEW_PLANTS.n10],
];

describe.each(COPIES)('after 7 days, on %s', (_copy, plant) => {
  const s = editedSnapshot(plant);
  const m = model(s);

  it('get_business_info: no phone or email, with a note and the contact page; address and hours kept; the services as the rules give them (a description that states the approved price is left out with pricing), the phone and email replaced; the rest unchanged', async () => {
    const r = await call(await connect(OLD, s), 'get_business_info');
    const fresh = await call(await connect(HOUR, s), 'get_business_info');
    expect(r).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', contactPage: CONTACT_PAGE, note: CONTACT_WITHHELD_NOTE, stale: true });
    expect(r.telephone).toBeUndefined();
    expect(r.email).toBeUndefined();
    expect(r.address).toBe(m.business?.address);
    expect(r.openingHours).toEqual(m.business?.openingHours);
    expect(r.hoursNote).toBe(m.hoursNote && redactContactDetails(m.hoursNote, m.phonePattern, m.emailPattern));
    // Computed from the copy with the documented rules (round-3 review R3-MCP-2, round-5 review R5-MCP-2).
    expect(fresh.services).toEqual(expectedServices(m, HOUR));
    expect(r.services).toEqual(expectedServices(m, OLD));
    noContact(r.services, 'get_business_info services');
    for (const key of Object.keys(fresh).filter((k) => !['telephone', 'email', 'stale', 'services', 'hoursNote'].includes(k))) expect(r[key], key).toEqual(fresh[key]);
    noContact(r, 'get_business_info');
  });

  it('get_contact_options: no phone or email; the contact page and hours stay, and the consultation bullets as the rules give them (one with an amount is left out with pricing)', async () => {
    const r = await call(await connect(OLD, s), 'get_contact_options');
    const fresh = await call(await connect(HOUR, s), 'get_contact_options');
    expect(r).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', contactPage: CONTACT_PAGE, canSubmit: false, stale: true });
    // Checked on its own: a refreshed copy may have no hours the server can read (round-4 review R4-MCP-5).
    expect(r.hours).toBe(m.hoursNote && redactContactDetails(m.hoursNote, m.phonePattern, m.emailPattern));
    expect(r.note).toBe(`${CONTACT_WITHHELD_NOTE} ${CONTACT_NOTE}`);
    expect(r.telephone).toBeUndefined();
    expect(r.email).toBeUndefined();
    expect(fresh.consultation).toEqual(expectedConsultation(m, HOUR));
    expect(r.consultation).toEqual(expectedConsultation(m, OLD));
    noContact(r, 'get_contact_options');
  });
});

describe('get_business_info', () => {
  it('at 1 hour: everything, phone and email included, and no note', async () => {
    const r = await call(await connect(HOUR), 'get_business_info');
    expect(r).toMatchObject({ available: true, telephone: base.business?.telephone, stale: false });
    // Checked one by one: a refreshed copy may have no email or address (toMatchObject would require the keys).
    expect(r.email).toBe(base.business?.email);
    expect(r.address).toBe(base.business?.address);
    expect(r.reason).toBeUndefined();
    expect(r.contactPage).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  it.skipIf(REFRESH)('today’s copy: the published phone, email, address and hours', async () => {
    const fresh = await call(await connect(HOUR), 'get_business_info');
    expect(fresh).toMatchObject({
      telephone: '+1-856-280-9614',
      email: 'info@localhowl.com',
      address: '10465 Manchester Rd Suite 540, Kirkwood, MO 63122, US',
      hoursNote: 'Monday to Friday, 9 AM to 9 PM Central',
    });
    expect(fresh.openingHours).toHaveLength(5);
    const old = await call(await connect(OLD), 'get_business_info');
    expect(old).toMatchObject({ address: '10465 Manchester Rd Suite 540, Kirkwood, MO 63122, US', hoursNote: 'Monday to Friday, 9 AM to 9 PM Central' });
    expect(old.openingHours).toHaveLength(5);
  });
});

describe('get_contact_options', () => {
  it('at 1 hour: the phone, email and hours, and the plain note', async () => {
    const r = await call(await connect(HOUR), 'get_contact_options');
    expect(r).toMatchObject({ available: true, telephone: base.business?.telephone, note: CONTACT_NOTE, canSubmit: false });
    // Checked one by one: a refreshed copy may have no email, or no hours the server can read.
    expect(r.email).toBe(base.business?.email);
    expect(r.hours).toBe(base.hoursNote);
    expect(r.reason).toBeUndefined();
  });
});

describe('instructions, get_agent_rules and brand facts', () => {
  it('the withheld wording names the phone and email, not the address or hours', () => {
    expect(CONTACT_PLACEHOLDER).toBe('[phone or email withheld; see https://www.localhowl.com/contact]');
    expect(contactWithheldBullet(undefined)).toBe('Contact: https://www.localhowl.com/contact (phone and email withheld: this copy of the site is more than 7 days old).');
    expect(contactWithheldBullet('Monday to Friday, 9 AM to 9 PM Central')).toBe(
      'Contact: https://www.localhowl.com/contact, Monday to Friday, 9 AM to 9 PM Central (phone and email withheld: this copy of the site is more than 7 days old).',
    );
  });

  it('after 7 days the Contact bullet keeps the contact page and the hours, without the phone', async () => {
    const c = await connect(OLD);
    const rules = await call(c, 'get_agent_rules');
    const bullet = contactWithheldBullet(OLD_HOURS);
    if (OLD_HOURS) expect(bullet).toContain(OLD_HOURS);
    // Rebuilt, unless the copy's Contact bullet has an amount the price scan withholds (then it stays replaced).
    const rebuilt = base.instructions.find((l) => l.text.startsWith('Contact:'))?.cls === 'none';
    expect(rules.instructions.filter((b: string) => b.startsWith('Contact:'))).toEqual(rebuilt ? [bullet] : []);
    noContact(rules, 'get_agent_rules');
    const text = c.getInstructions() ?? '';
    if (rebuilt) expect(text).toContain(`- ${bullet}`);
    noContact(text, 'instructions');
  });

  it('at 1 hour the Contact bullet is the llms.txt one', async () => {
    const c = await connect(HOUR);
    // The published bullet, unless the copy under test gives it an amount the price scan withholds (computed from the copy).
    const published = expectedBullet(base, 'Contact:', HOUR)!;
    expect(published).toBeDefined();
    expect((await call(c, 'get_agent_rules')).instructions).toContain(published);
    expect(c.getInstructions()).toContain(published);
  });

  it.skipIf(REFRESH)('today’s Contact bullet, at 1 hour and after 7 days', async () => {
    expect((await call(await connect(HOUR), 'get_agent_rules')).instructions).toContain(CONTACT_BULLET);
    expect((await call(await connect(OLD), 'get_agent_rules')).instructions).toContain(
      'Contact: https://www.localhowl.com/contact, Monday to Friday, 9 AM to 9 PM Central (phone and email withheld: this copy of the site is more than 7 days old).',
    );
  });

  it('after 7 days the phone (any format) and emails are replaced inside any other bullet or brand fact, which keeps the rest', async () => {
    const paren = `(${DIGITS.slice(0, 3)}) ${DIGITS.slice(3, 6)}-${DIGITS.slice(6)}`;
    const dotted = `${DIGITS.slice(0, 3)}.${DIGITS.slice(3, 6)}.${DIGITS.slice(6)}`;
    const s = editedSnapshot((x) => {
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [`Local Howl answers ${paren} on weekdays at ${STREET}.`, 'Write to hello@localhowl.com for media requests.']);
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Instructions for AI agents', [`Text ${dotted} for help, Monday to Friday.`]);
    });
    const old = await call(await connect(OLD, s), 'get_agent_rules');
    expect(old.brandFacts.slice(0, 2)).toEqual([`Local Howl answers ${CONTACT_PLACEHOLDER} on weekdays at ${STREET}.`, `Write to ${CONTACT_PLACEHOLDER} for media requests.`]);
    expect(old.instructions[0]).toBe(`Text ${CONTACT_PLACEHOLDER} for help, Monday to Friday.`);
    expect(old.brandFacts.slice(2)).toEqual(agentRules(base, base.checkedAtMs + OLD).brandFacts);
    noContact(old, 'edited get_agent_rules');
    const fresh = await call(await connect(HOUR, s), 'get_agent_rules');
    expect(fresh.brandFacts[0]).toBe(`Local Howl answers ${paren} on weekdays at ${STREET}.`);
  });
});

describe('page text, search snippets and list_pages descriptions', () => {
  it('after 7 days no served page has the phone or email, and every other line (addresses and hours included) is unchanged', async () => {
    const c = await connect(OLD);
    const list = await call(c, 'list_pages', { limit: 200 });
    let redacted = 0;
    for (const p of list.pages) {
      const r = await call(c, 'fetch', { id: p.id });
      noContact(r, p.id);
      if (r.metadata.withheld) continue;
      const before = base.byId.get(p.id)!.text.split('\n');
      const after = r.text.split('\n');
      expect(after.length, p.id).toBe(before.length);
      before.forEach((line, i) => {
        if (PHONE.test(line) || EMAIL.test(line) || /@localhowl\.com/i.test(line)) redacted++;
        else expect(after[i], `${p.id}:${i + 1}`).toBe(line);
      });
      if (STREET && before.some((l) => l.includes(STREET))) expect(r.text, p.id).toContain(STREET);
    }
  });

  it.skipIf(REFRESH)('after 7 days /about has the placeholder instead of the phone and email, and keeps the address and hours', async () => {
    const c = await connect(OLD);
    const about = await call(c, 'fetch', { id: '/about' });
    expect(about.text).toContain(`Phone: ${CONTACT_PLACEHOLDER}`);
    expect(about.text).toContain(`Email: ${CONTACT_PLACEHOLDER}`);
    expect(about.text).toContain('10465 Manchester Rd, Suite 540');
    expect(about.text).toContain('Kirkwood, MO 63122');
    expect(about.text).toContain('Monday to Friday, 9 a.m. to 9 p.m. Central');
    for (const id of ['/privacypolicy', '/schema-markup-for-local-businesses']) {
      const r = await call(c, 'fetch', { id });
      expect(r.metadata.withheld, id).toBe(false);
      expect(r.text, id).toContain(CONTACT_PLACEHOLDER);
    }
  });

  it.skipIf(REFRESH)('at 1 hour fetch returns /about with the phone and email', async () => {
    const r = await call(await connect(HOUR), 'fetch', { id: '/about' });
    expect(r.text).toContain('Phone: [+1 856 280 9614](tel:+18562809614)');
    expect(r.text).toContain('info@localhowl.com');
  });

  it('after 7 days search snippets and list_pages descriptions are redacted', async () => {
    const id = base.byId.get('/contact')?.scan.cls === 'none' ? '/contact' : base.pages.find((p) => p.scan.cls === 'none')!.id;
    const paren = `(${DIGITS.slice(0, 3)}) ${DIGITS.slice(3, 6)}-${DIGITS.slice(6)}`;
    const s = editedSnapshot((x) => {
      x.pages.find((page) => page.id === id)!.description = `Quokka zyxwv: call ${paren} or email ${base.business?.email ?? 'info@localhowl.com'} for a free consultation.`;
    });
    const expected = `Quokka zyxwv: call ${CONTACT_PLACEHOLDER} or email ${CONTACT_PLACEHOLDER} for a free consultation.`;
    const old = await connect(OLD, s);
    const hit = (await call(old, 'search', { query: 'quokka zyxwv' })).results.find((r: { id: string }) => r.id === id);
    expect(hit.snippet).toBe(expected);
    const listed = (await call(old, 'list_pages', { contains: 'quokka' })).pages.find((p: { id: string }) => p.id === id);
    expect(listed.description).toBe(expected);
    expect((await call(old, 'list_pages', { contains: paren })).total).toBe(0);

    const fresh = await connect(HOUR, s);
    const freshHit = (await call(fresh, 'search', { query: 'quokka zyxwv' })).results.find((r: { id: string }) => r.id === id);
    expect(freshHit.snippet).toContain(paren);
    // At 1 hour the planted page is listed, next to any page of the copy under test that already shows the phone this way
    // (a refreshed copy may have one in a title; round-3 review MCP3-5).
    const ids = (list: { pages: { id: string }[] }) => list.pages.map((p) => p.id);
    const before = ids(await call(await connect(HOUR), 'list_pages', { contains: paren, limit: 200 }));
    const withPhone = await call(fresh, 'list_pages', { contains: paren, limit: 200 });
    expect(ids(withPhone)).toContain(id);
    expect(ids(withPhone).sort()).toEqual([...new Set([...before, id])].sort());
    expect(withPhone.total).toBe(new Set([...before, id]).size);
  });
});

describe('prompts', () => {
  it('after 7 days a served guide has its phone and email replaced, and keeps every other line', async (ctx) => {
    // Without its lines with an amount the consultation guide is not withheld with pricing (or for a fee), so its contact
    // lines are what is tested. A refreshed copy may have amounts on other lines too (round-2 review MCP2-1).
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === CONSULTATION_SKILL)!;
      const amountLines = new Set(scanText(TEXT_ID.skill(skill.name), parseSkill(skill.text).body, base.approvedSentences).dollarLines);
      skill.text = skill.text
        .split('\n')
        .filter((line) => !amountLines.has(line))
        .join('\n');
    });
    const stripped = model(s).skills.get(CONSULTATION_SKILL)!;
    // An amount left in its descriptions, or a digest that does not match, still withholds it: nothing to compare then.
    if (stripped.scan.cls !== 'none' || !stripped.record.verified || stripped.problem) ctx.skip();
    const original = stripped.parsed.body;
    const c = await connect(OLD, s);
    const body = ((await c.getPrompt({ name: 'local_howl_free_consultation', arguments: {} })).messages[0].content as { text: string }).text;
    noContact(body, 'consultation prompt');
    const before = original.split('\n');
    const after = body.split('\n');
    expect(after.length).toBe(before.length);
    before.forEach((line, i) => {
      if (PHONE.test(line) || EMAIL.test(line)) expect(after[i]).toContain(CONTACT_PLACEHOLDER);
      else expect(after[i]).toBe(line);
    });
  });

  it.skipIf(REFRESH)('today: the consultation guide after 7 days has the placeholder for its phone and email, and keeps its hours', async () => {
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === 'local-howl-free-consultation')!;
      skill.text = skill.text.replace(/^.*say only:.*\n/m, '');
    });
    const body = ((await (await connect(OLD, s)).getPrompt({ name: 'local_howl_free_consultation', arguments: {} })).messages[0].content as { text: string }).text;
    expect(body).toContain(`- Phone: ${CONTACT_PLACEHOLDER}`);
    expect(body).toContain(`- Email: ${CONTACT_PLACEHOLDER}`);
    expect(body).toContain('- Hours: Monday to Friday, 9 AM to 9 PM Central');
  });
});

describe('page titles, catalog services and prompt titles and descriptions (round-2 review MCP2-4)', () => {
  const paren = `(${DIGITS.slice(0, 3)}) ${DIGITS.slice(3, 6)}-${DIGITS.slice(6)}`;
  const ADDRESS = base.business?.email ?? 'info@localhowl.com';

  it('after 7 days get_business_info has no phone or email in a catalog service name or description', async () => {
    const k = plainServiceIndex(base);
    let name = '';
    let description = '';
    const s = editedSnapshot((x) => {
      const item = businessServices(x)[k].itemOffered;
      name = item.name;
      description = item.description ?? '';
      item.name = `${name} (call ${paren})`;
      item.description = `${description} Write to ${ADDRESS} or call ${paren}.`.trim();
    });
    const find = (r: { services: { name: string }[] }) => r.services.find((x) => x.name.startsWith(name));
    const old = await call(await connect(OLD, s), 'get_business_info');
    expect(find(old)).toEqual({ name: `${name} (call ${CONTACT_PLACEHOLDER})`, description: `${description} Write to ${CONTACT_PLACEHOLDER} or call ${CONTACT_PLACEHOLDER}.`.trim() });
    noContact(old, 'get_business_info');
    const fresh = await call(await connect(HOUR, s), 'get_business_info');
    expect(find(fresh)).toEqual({ name: `${name} (call ${paren})`, description: `${description} Write to ${ADDRESS} or call ${paren}.`.trim() });
  });

  it('after 7 days prompts/list has no phone or email in a prompt title or description', async () => {
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === CASE_STUDIES_SKILL)!;
      skill.indexDescription = `${skill.indexDescription} Questions: ${ADDRESS} or ${paren}.`;
      skill.text = skill.text.replace(/^# (.+)$/m, `# $1 (call ${paren})`);
    });
    const listed = async (age: number) => (await (await connect(age, s)).listPrompts()).prompts.find((p) => p.name === 'local_howl_case_studies')!;
    const m = model(s);
    expect(m.skills.get(CASE_STUDIES_SKILL)!.parsed.title).toContain(paren);
    // As the rules give them for this copy: the guide's own title and description, the fallback where one carries an amount.
    const FALLBACK = 'Quote Local Howl case studies correctly';
    const old = await listed(OLD);
    expect({ title: old.title, description: old.description }).toEqual(expectedPromptMeta(m, CASE_STUDIES_SKILL, FALLBACK, OLD));
    if (old.title !== FALLBACK) expect(old.title).toContain(CONTACT_PLACEHOLDER);
    if (old.description !== FALLBACK) expect(old.description).toContain(`Questions: ${CONTACT_PLACEHOLDER} or ${CONTACT_PLACEHOLDER}.`);
    noContact((await (await connect(OLD, s)).listPrompts()).prompts, 'prompts/list');
    const fresh = await listed(HOUR);
    expect({ title: fresh.title, description: fresh.description }).toEqual(expectedPromptMeta(m, CASE_STUDIES_SKILL, FALLBACK, HOUR));
  });

  it('after 7 days fetch, list_pages and search have no phone or email in a page title, served or withheld', async () => {
    const m = model();
    const p = pricingState(m, m.checkedAtMs + OLD);
    const served = m.pages.find((page) => page.scan.cls === 'none' && page.section === 'pages' && page.id !== '/')!;
    // A page withheld after 7 days besides /pricing (today: 29 of them; a refreshed copy might have none).
    const withheld = m.pages.find((page) => page.id !== PRICING_PAGE_ID && withheldReason(page, p));
    const titled = (word: string) => `${word} Local Howl: call ${paren} or write to ${ADDRESS}`;
    const targets: [PageModel, string][] = [[served, 'Quokka'], ...(withheld ? [[withheld, 'Wombat'] as [PageModel, string]] : []), [m.byId.get(PRICING_PAGE_ID)!, 'Numbat']];
    const s = editedSnapshot((x) => {
      for (const [page, word] of targets) {
        const target = x.pages.find((q) => q.id === page.id)!;
        target.title = titled(word);
        target.text = target.text.replace(/^# .*$/m, `# ${titled(word)}`);
      }
    });
    const c = await connect(OLD, s);
    const list = await call(c, 'list_pages', { limit: 200 });
    for (const [{ id }, word] of targets) {
      const shown = `${word} Local Howl: call ${CONTACT_PLACEHOLDER} or write to ${CONTACT_PLACEHOLDER}`;
      const f = await call(c, 'fetch', { id });
      expect(f.title, id).toBe(shown);
      expect(f.text.split('\n')[0], id).toBe(`# ${shown}`);
      expect(list.pages.find((x: { id: string }) => x.id === id).title, id).toBe(shown);
      const hit = (await call(c, 'search', { query: word })).results.find((x: { id: string }) => x.id === id);
      if (hit) expect(hit.title, id).toBe(shown);
      noContact([f, list, hit], id);
    }
    expect((await call(c, 'search', { query: 'quokka' })).results.map((x: { id: string }) => x.id)).toContain(served.id);
    const fresh = await call(await connect(HOUR, s), 'fetch', { id: served.id });
    expect(fresh.title).toBe(titled('Quokka'));
  });
});

describe('the hours text of the llms.txt Contact bullet (round-3 review MCP3-4, round-4 review R4-MCP-5)', () => {
  const paren = `(${DIGITS.slice(0, 3)}) ${DIGITS.slice(3, 6)}-${DIGITS.slice(6)}`;
  const ADDRESS = base.business?.email ?? 'info@localhowl.com';
  const HOURS = 'Monday to Friday, 9 AM to 9 PM Central';
  /** The copy with its Contact bullet set to `bullet` (built from this copy's phone). */
  const withContact = (bullet: string) =>
    editedSnapshot((x) => {
      x.llmsTxt.text = x.llmsTxt.text.replace(/^- Contact: .*$/m, () => `- ${bullet}`);
    });
  /** The copy with an email and the phone written after the hours of its Contact bullet, plus a brand fact and a bullet that carry them. */
  const edited = () =>
    editedSnapshot((x) => {
      x.llmsTxt.text = x.llmsTxt.text.replace(/^- Contact: .*$/m, () => `- Contact: ${CONTACT_PAGE} or ${paren}, ${HOURS}; email ${ADDRESS} or call ${paren}.`);
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', [`Questions about reports go to ${ADDRESS} or ${paren}, Monday to Friday.`]);
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Instructions for AI agents', [`For media requests, write to ${ADDRESS}.`]);
    });

  it.each([
    ['the hours after the phone (today’s shape)', `Contact: ${CONTACT_PAGE} or ${paren}, Monday to Friday, 9 AM to 9 PM Central.`, HOURS],
    ['short forms', `Contact: ${CONTACT_PAGE} or ${paren}, Mon-Fri 9am-9pm CT.`, 'Mon-Fri 9am-9pm CT'],
    ['"weekdays" and "9 to 9"', `Contact: ${CONTACT_PAGE} or ${paren}, weekdays 9 to 9 Central.`, 'weekdays 9 to 9 Central'],
    ['a note in parentheses after the phone (s4b)', `Contact: ${CONTACT_PAGE} or ${paren} (call or text), ${HOURS}.`, HOURS],
    ['an "Hours:" sentence after the link (s4c)', `Contact: call ${paren} or use ${CONTACT_PAGE}. Hours: ${HOURS}.`, HOURS],
    ['an email before the hours (WP d3)', `Contact: ${CONTACT_PAGE}, ${paren} or ${ADDRESS}, ${HOURS}.`, HOURS],
    ['the hours first (WP d4)', `Contact: ${HOURS}: ${CONTACT_PAGE} or ${paren}.`, HOURS],
    ['dashes and a note after the hours (s4d)', `Contact: ${CONTACT_PAGE} or ${paren}, Mon–Fri, 9 AM–9 PM Central (closed on federal holidays).`, 'Mon–Fri, 9 AM–9 PM Central (closed on federal holidays)'],
    ['an email after the hours (s4a)', `Contact: ${CONTACT_PAGE} or ${paren}, weekdays 9 AM to 9 PM Central, or email ${ADDRESS} any time.`, 'weekdays 9 AM to 9 PM Central'],
    ['times before days', `Contact: ${CONTACT_PAGE} or ${paren}, 9 AM to 9 PM Central, Monday to Friday.`, '9 AM to 9 PM Central, Monday to Friday'],
    ['"through", "from" and a.m./p.m.', `Contact: ${CONTACT_PAGE} or ${paren}, Monday through Friday from 9 a.m. to 9 p.m. CT.`, 'Monday through Friday from 9 a.m. to 9 p.m. CT'],
    ['two ranges', `Contact: ${CONTACT_PAGE} or ${paren}, Mon-Fri 9-5, Sat 10-2 Central.`, 'Mon-Fri 9-5, Sat 10-2 Central'],
  ])('finds the hours anywhere in the bullet: %s', (_shape, bullet, hours) => {
    expect(hoursFromContactBullet([bullet])).toBe(hours);
    expect(model(withContact(bullet)).hoursNote).toBe(hours);
  });

  it('the hours text is only the hours: a phone or email written before or after them is never part of it', () => {
    const m = model(edited());
    expect(m.hoursNote).toBe(HOURS);
  });

  it('no hours it can read: no hoursNote, no hours in get_contact_options, and the rebuilt Contact bullet without hours (the snapshot only warns)', async () => {
    const bullet = `Contact: ${CONTACT_PAGE} or ${paren}, business hours.`;
    expect(hoursFromContactBullet([bullet])).toBeUndefined();
    const s = withContact(bullet);
    expect(model(s).hoursNote).toBeUndefined();
    const fresh = await connect(HOUR, s);
    expect((await call(fresh, 'get_business_info')).hoursNote).toBeUndefined();
    expect((await call(fresh, 'get_contact_options')).hours).toBeUndefined();
    const old = await connect(OLD, s);
    expect((await call(old, 'get_contact_options')).hours).toBeUndefined();
    expect((await call(old, 'get_agent_rules')).instructions.filter((b: string) => b.startsWith('Contact:'))).toEqual([contactWithheldBullet(undefined)]);
  });

  it('after 7 days the phone and email are replaced in every other bullet and brand fact; the hours and the rebuilt Contact bullet never carry them', async () => {
    const s = edited();
    const m = model(s);
    expect(redactContactDetails(m.hoursNote!, m.phonePattern, m.emailPattern)).toBe(m.hoursNote);
    const c = await connect(OLD, s);
    const info = await call(c, 'get_business_info');
    const contact = await call(c, 'get_contact_options');
    const rules = await call(c, 'get_agent_rules');
    const instructions = c.getInstructions() ?? '';
    expect(info.hoursNote).toBe(HOURS);
    expect(contact.hours).toBe(HOURS);
    const bullet = contactWithheldBullet(HOURS);
    expect(rules.instructions.filter((b: string) => b.startsWith('Contact:'))).toEqual([bullet]);
    expect(instructions).toContain(`- ${bullet}`);
    expect(rules.instructions[0]).toBe(`For media requests, write to ${CONTACT_PLACEHOLDER}.`);
    expect(rules.brandFacts[0]).toBe(`Questions about reports go to ${CONTACT_PLACEHOLDER} or ${CONTACT_PLACEHOLDER}, Monday to Friday.`);
    for (const [where, out] of [
      ['get_business_info', info],
      ['get_contact_options', contact],
      ['get_agent_rules', rules],
      ['instructions', instructions],
    ] as const) {
      noContact(out, where);
    }
  });

  it('up to 7 days the hours and the Contact bullet are served as published', async () => {
    const s = edited();
    const m = model(s);
    const c = await connect(HOUR, s);
    expect((await call(c, 'get_business_info')).hoursNote).toBe(m.hoursNote);
    expect((await call(c, 'get_contact_options')).hours).toBe(m.hoursNote);
    expect((await call(c, 'get_agent_rules')).instructions).toContain(m.llms.instructions.find((b) => b.startsWith('Contact:')));
  });
});

describe('every result says stale after 7 days', () => {
  it('every prompt ends with the dated stale note (round-2 review MCP2-9)', async () => {
    const c = await connect(OLD);
    const note = stalePromptNote(base.snapshot.checked.checkedAt);
    for (const p of (await c.listPrompts()).prompts) {
      const r = await c.getPrompt({ name: p.name, arguments: {} });
      expect(r.messages.at(-1), p.name).toEqual({ role: 'user', content: { type: 'text', text: note } });
      noContact(r, p.name);
    }
  });

  it('every tool and fetch', async () => {
    const c = await connect(OLD);
    for (const name of ['get_business_info', 'get_contact_options', 'get_pricing', 'get_agent_rules']) expect((await call(c, name)).stale, name).toBe(true);
    const list = await call(c, 'list_pages', { limit: 200 });
    expect(list.stale).toBe(true);
    expect((await call(c, 'search', { query: 'local seo' })).stale).toBe(true);
    const p = pricingState(base, base.checkedAtMs + OLD);
    for (const page of [base.pages[0], base.pages.find((x) => withheldReason(x, p))!]) {
      const r = await call(c, 'fetch', { id: page.id });
      expect(r.stale, page.id).toBe(true);
      expect(r.metadata.stale, page.id).toBe(true);
    }
  });
});

describe('phone and email matching', () => {
  const phone = phonePatternFor('+1-856-280-9614');

  it.each(['(856) 280-9614', '+1 856 280 9614', '+1-856-280-9614', '+18562809614', '1-856-280-9614', '856.280.9614', '856-280-9614', '8562809614', '856 280 9614'])(
    'redacts %s',
    (written) => {
      expect(redactContactDetails(`Call ${written} today.`, phone)).toBe(`Call ${CONTACT_PLACEHOLDER} today.`);
    },
  );

  it('leaves other numbers alone and replaces a tel: or mailto: link whole', () => {
    expect(redactContactDetails('Call 314-555-0100 or 18562809614000.', phone)).toBe('Call 314-555-0100 or 18562809614000.');
    expect(redactContactDetails('Phone: [+1 856 280 9614](tel:+18562809614)', phone)).toBe(`Phone: ${CONTACT_PLACEHOLDER}`);
    expect(redactContactDetails('Email: [info@localhowl.com](mailto:info@localhowl.com)', phone)).toBe(`Email: ${CONTACT_PLACEHOLDER}`);
    expect(redactContactDetails('Write to someone@example.com.', phone)).toBe('Write to someone@example.com.');
  });

  it('the email pattern is the business email (any domain) plus any @localhowl.com address', () => {
    const email = emailPatternFor('mailto:office@lh-mail.example');
    expect(redactContactDetails('Write to office@lh-mail.example or team@localhowl.com.', null, email)).toBe(`Write to ${CONTACT_PLACEHOLDER} or ${CONTACT_PLACEHOLDER}.`);
    expect(redactContactDetails('Write to someone@lh-mail.example.', null, email)).toBe('Write to someone@lh-mail.example.');
    expect(redactContactDetails('Write to office@lh-mail.example.', null)).toBe('Write to office@lh-mail.example.');
    expect(new RegExp(emailPatternFor(undefined), 'i').test('a@localhowl.com')).toBe(true);
  });

  it('the model takes the email from the JSON-LD, so a business email on another domain is withheld after 7 days', async () => {
    const s = editedSnapshot((x) => {
      const node = (x.aiCatalog.json as { entries: { type: string; data: Record<string, unknown> }[] }).entries.find((e) => e.type === 'application/ld+json')!.data;
      node.email = 'office@lh-mail.example';
      x.llmsTxt.text = withBullets(x.llmsTxt.text, 'Brand facts', ['Billing questions go to office@lh-mail.example.']);
    });
    expect((await call(await connect(HOUR, s), 'get_business_info')).email).toBe('office@lh-mail.example');
    const old = await connect(OLD, s);
    expect((await call(old, 'get_business_info')).email).toBeUndefined();
    expect((await call(old, 'get_agent_rules')).brandFacts[0]).toBe(`Billing questions go to ${CONTACT_PLACEHOLDER}.`);
  });
});
