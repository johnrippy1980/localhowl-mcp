/**
 * Prints the pricing guard result and every line with an amount (a currency
 * amount in any form MONEY knows, a line that is only a currency sign, or a
 * number in a price table), each labelled with how the price scan reads it,
 * grouped by how the server treats the text: withheld pages (title + link
 * only), served pages, and the agent-facing text that is not a page (llms.txt
 * bullets, brand facts, the guides and the catalog services, under the same
 * ids the server and REVIEWED_CLIENT_FIGURES use). Run after each snapshot:
 * npm run price-report
 */

import { buildModel, guideWarnings, pricingState, reviewableLines, shownTitle, withheldReason } from '../src/model.js';
import { loadSnapshot } from '../src/data.js';
import { REVIEWED_CLIENT_FIGURES, type PriceScan } from '../src/pricing.js';

const model = buildModel(loadSnapshot());
const pricing = pricingState(model, Date.parse(model.snapshot.checked.checkedAt));
console.log(`Pricing guard: ${model.guard.ok ? 'OK' : 'FAILED'} (${model.guard.detail})`);
console.log(`Pricing now: ${pricing.available ? 'available' : `withheld (${pricing.reason})`}`);
console.log(
  `Text outside the pages the price scan withholds (on its own; never a guard failure): ${model.textFindings.length ? model.textFindings.map((f) => `${f.where} [${f.id}]`).join(', ') : 'none'}`,
);
const guides = guideWarnings(model);
console.log(`Guides withheld for another reason (digest, other price sentences): ${guides.length ? `\n${guides.map((w) => `- ${w}`).join('\n')}` : 'none'}\n`);

const flat = (l: string) => l.replace(/\s+/g, ' ').trim();
const why = new Map(REVIEWED_CLIENT_FIGURES.map((r) => [`${r.id}\n${r.line}`, r.why]));

/** Every matched line of a scan, labelled: fee (withholds), reviewed (with why), approved, or $ (no rule applied). */
function printLines(id: string, scan: PriceScan): void {
  for (const l of scan.dollarLines) {
    const label = scan.feeLines.includes(l)
      ? 'fee'
      : scan.reviewedLines.includes(l)
        ? `reviewed (${why.get(`${id}\n${l}`)})`
        : scan.approvedLines.includes(l)
          ? 'approved'
          : '$';
    console.log(`    ${label}: ${flat(l)}`);
  }
}

const withheld = model.pages.filter((p) => withheldReason(p, pricing));
console.log(`WITHHELD (${withheld.length}): served as title + link only`);
for (const p of withheld) {
  const title = shownTitle(p, true);
  console.log(`- ${p.id} [${p.scan.cls}]${title !== p.title ? ` (title shown as ${title})` : ''}`);
  printLines(p.id, p.scan);
}

const served = model.pages.filter((p) => !withheldReason(p, pricing) && p.scan.dollarLines.length);
console.log(`\nSERVED, WITH A CURRENCY AMOUNT (${served.length}): check that none states a Local Howl price other than the approved one`);
for (const p of served) {
  console.log(`- ${p.id} [${p.scan.cls}]`);
  printLines(p.id, p.scan);
}

console.log('\nNOT A PAGE, WITH A CURRENCY AMOUNT (the Prices bullet is checked by the guard; a fee here withholds only that text, the services-and-pricing guide included; the guard fails only on an amount of another value)');
const other = model.textScans.filter((t) => t.scan.dollarLines.length);
for (const t of other) {
  console.log(`- ${t.where} [${t.id}] [${t.prices ? 'checked by the guard' : t.scan.cls}]`);
  printLines(t.id, t.scan);
}
if (!other.length) console.log('- none');

const stale = REVIEWED_CLIENT_FIGURES.filter((r) => !reviewableLines(model, r.id).includes(r.line));
console.log(`\nREVIEWED_CLIENT_FIGURES: ${REVIEWED_CLIENT_FIGURES.length} lines, ${stale.length} no longer in their text`);
for (const r of stale) console.log(`- STALE ${r.id}: ${flat(r.line)}`);
