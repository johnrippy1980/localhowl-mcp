import { afterEach, describe, expect, it } from 'vitest';

import type { Snapshot } from '../src/data.js';
import { agentRules, CONTACT_PLACEHOLDER, contactWithheldBullet, emailPatternFor, phonePatternFor, pricingState, redactContactDetails, withheldReason } from '../src/model.js';
import { CONTACT_NOTE, CONTACT_WITHHELD_NOTE } from '../src/server.js';
import { phoneDigits } from '../src/site.js';
import { app, call, client, DAY, editedSnapshot, HOUR, model, REFRESH, snapshot, withBullets } from './helpers.js';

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

describe('the copy has the details these tests rely on', () => {
  it('a phone and hours (the snapshot will not write a copy without them)', () => {
    expect(DIGITS).toMatch(/^\d{10}$/);
    expect(base.hoursNote).toBeTruthy();
  });

  it.skipIf(REFRESH)('today: a JSON-LD email, street address and opening hours too', () => {
    expect(base.business?.email).toBe('info@localhowl.com');
    expect(STREET).toBe('10465 Manchester Rd');
    expect(base.business?.openingHours).toHaveLength(5);
  });
});

describe('get_business_info', () => {
  it('after 7 days: no phone or email, with a note and the contact page; address, hours and the rest unchanged', async () => {
    const r = await call(await connect(OLD), 'get_business_info');
    const fresh = await call(await connect(HOUR), 'get_business_info');
    expect(r).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', contactPage: CONTACT_PAGE, note: CONTACT_WITHHELD_NOTE, stale: true });
    expect(r.telephone).toBeUndefined();
    expect(r.email).toBeUndefined();
    expect(r.address).toBe(base.business?.address);
    expect(r.openingHours).toEqual(base.business?.openingHours);
    expect(r.hoursNote).toBe(base.hoursNote);
    for (const key of Object.keys(fresh).filter((k) => !['telephone', 'email', 'stale'].includes(k))) expect(r[key], key).toEqual(fresh[key]);
    noContact(r, 'get_business_info');
  });

  it('at 1 hour: everything, phone and email included, and no note', async () => {
    const r = await call(await connect(HOUR), 'get_business_info');
    expect(r).toMatchObject({ available: true, telephone: base.business?.telephone, email: base.business?.email, address: base.business?.address, stale: false });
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
  it('after 7 days: no phone or email; the contact page, hours and consultation stay', async () => {
    const r = await call(await connect(OLD), 'get_contact_options');
    const fresh = await call(await connect(HOUR), 'get_contact_options');
    expect(r).toMatchObject({ available: true, reason: 'snapshot_older_than_7_days', contactPage: CONTACT_PAGE, hours: base.hoursNote, canSubmit: false, stale: true });
    expect(r.note).toBe(`${CONTACT_WITHHELD_NOTE} ${CONTACT_NOTE}`);
    expect(r.telephone).toBeUndefined();
    expect(r.email).toBeUndefined();
    expect(r.consultation).toEqual(fresh.consultation?.map((b: string) => redactContactDetails(b, base.phonePattern, base.emailPattern)));
    noContact(r, 'get_contact_options');
  });

  it('at 1 hour: the phone, email and hours, and the plain note', async () => {
    const r = await call(await connect(HOUR), 'get_contact_options');
    expect(r).toMatchObject({ available: true, telephone: base.business?.telephone, email: base.business?.email, hours: base.hoursNote, note: CONTACT_NOTE, canSubmit: false });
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
    const bullet = contactWithheldBullet(base.hoursNote);
    expect(bullet).toContain(base.hoursNote);
    expect(rules.instructions).toContain(bullet);
    expect(rules.instructions.filter((b: string) => b.startsWith('Contact:'))).toEqual([bullet]);
    noContact(rules, 'get_agent_rules');
    const text = c.getInstructions() ?? '';
    expect(text).toContain(`- ${bullet}`);
    noContact(text, 'instructions');
  });

  it('at 1 hour the Contact bullet is the llms.txt one', async () => {
    const c = await connect(HOUR);
    const published = base.llms.instructions.find((b) => b.startsWith('Contact:'))!;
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
    expect((await call(fresh, 'list_pages', { contains: paren })).total).toBe(1);
  });
});

describe('prompts', () => {
  it('after 7 days a served guide has its phone and email replaced, and keeps every other line', async () => {
    // Without its price line the consultation guide is not withheld with pricing, so its contact lines are what is tested.
    const s = editedSnapshot((x) => {
      const skill = x.skills.find((k) => k.name === 'local-howl-free-consultation')!;
      skill.text = skill.text.replace(/^.*say only:.*\n/m, '');
    });
    const original = model(s).skills.get('local-howl-free-consultation')!.parsed.body;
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

describe('every result says stale after 7 days', () => {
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
