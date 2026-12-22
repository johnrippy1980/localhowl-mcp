/**
 * Prints the pricing guard result and every page line with a dollar amount,
 * grouped by how the server treats the page: withheld (states Local Howl
 * prices or fees), approved price only, or served as is. Run after each
 * snapshot: npm run price-report
 */

import { loadSnapshot } from '../src/data.js';
import { buildModel, pricingState, withheldReason } from '../src/model.js';

const model = buildModel(loadSnapshot());
const pricing = pricingState(model, Date.parse(model.snapshot.checked.checkedAt));
console.log(`Pricing guard: ${model.guard.ok ? 'OK' : 'FAILED'} (${model.guard.detail})`);
console.log(`Pricing now: ${pricing.available ? 'available' : `withheld (${pricing.reason})`}\n`);

const trim = (l: string) => l.replace(/\s+/g, ' ').trim().slice(0, 160);
const withheld = model.pages.filter((p) => withheldReason(p, pricing));
console.log(`WITHHELD (${withheld.length}): served as title + link only`);
for (const p of withheld) {
  console.log(`- ${p.id} [${p.scan.cls}]`);
  for (const l of p.scan.feeLines) console.log(`    fee: ${trim(l)}`);
}
const served = model.pages.filter((p) => !withheldReason(p, pricing) && p.scan.dollarLines.length);
console.log(`\nSERVED, CONTAINS "$" (${served.length}): review that none states a Local Howl price`);
for (const p of served) {
  console.log(`- ${p.id} [${p.scan.cls}]`);
  for (const l of p.scan.dollarLines) console.log(`    $: ${trim(l)}`);
}
