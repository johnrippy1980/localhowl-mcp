/**
 * Checks scripts/snapshot.ts makes on a new copy of the site before it writes
 * it. They live apart from the script, which fetches the site as soon as it
 * runs, so the tests can call them.
 */

import { feeLineReason, pricingState, withheldReason, type SiteModel } from '../src/model.js';
import { idFromPageUrl, markdownUrlForId } from '../src/site.js';

/** Requests a run may make beyond one per page listed in llms.txt (llms.txt, the AI catalog, the guides, the sitemaps). */
export const REQUEST_MARGIN = 40;
/** The most requests a run makes, whatever llms.txt lists (600 requests 2 s apart take about 20 minutes). */
export const REQUEST_CAP = 600;

/** The request budget of a run: the pages llms.txt lists plus REQUEST_MARGIN, at most REQUEST_CAP. */
export function requestBudget(pagesListed: number): number {
  return Math.min(Math.max(0, pagesListed) + REQUEST_MARGIN, REQUEST_CAP);
}

/** Content guards that stop the run (exit 2, data/ unchanged); --accept-changes overrides pageCount and pagesChanged. */
export const BLOCKING_GUARDS = ['phone', 'rules', 'businessNode', 'pageCount', 'pagesChanged'] as const;
/** Content guards that only warn: the copy is written either way (no hours: the server leaves them out). */
export const WARN_ONLY_GUARDS = ['hours'] as const;

/** The warning printed when the llms.txt Contact bullet has no hours the server can read (the copy is still written). */
export const HOURS_WARNING =
  'warning: no opening hours found in the llms.txt Contact bullet; the server leaves out the hours (get_business_info hoursNote, get_contact_options hours, the rebuilt Contact bullet)';

/** A page that the last copy served and the new copy withholds, and why. */
export interface NewlyWithheld {
  id: string;
  /** Why the new copy withholds it, for people. */
  reason: string;
  /** The lines that cause it, each with why (empty when pricing is withheld: the guard detail is the reason). */
  lines: string[];
}

/**
 * The pages the last copy served that the new copy withholds (title + link
 * only), each read by the current code with its own copy fresh (as served at
 * its checkedAt): a page with fee lines, or one that restates the approved
 * price while the new copy's pricing guard fails. /pricing (always withheld)
 * and pages new in this copy are left out.
 */
export function newlyWithheld(previous: SiteModel, next: SiteModel): NewlyWithheld[] {
  const before = pricingState(previous, previous.checkedAtMs);
  const after = pricingState(next, next.checkedAtMs);
  const out: NewlyWithheld[] = [];
  for (const page of next.pages) {
    const old = previous.byId.get(page.id);
    if (!old || withheldReason(old, before) !== null || withheldReason(page, after) === null) continue;
    if (page.scan.cls === 'fees') {
      const flat = (l: string) => l.replace(/\s+/g, ' ').trim();
      out.push({ id: page.id, reason: 'the price scan reads a line as a price', lines: page.scan.feeLines.map((l) => `${feeLineReason(l, next.approvedSentences)}: ${flat(l)}`) });
    } else {
      out.push({ id: page.id, reason: `it restates the approved price and pricing is withheld (${after.available ? 'available' : after.detail})`, lines: [] });
    }
  }
  return out;
}

/** The snapshot's warnings for newlyWithheld pages: one line per page, then one per line that causes it. */
export function newlyWithheldWarnings(pages: readonly NewlyWithheld[]): string[] {
  return pages.flatMap((p) => [
    `warning: ${p.id} was served in the last copy and is withheld in this one (title + link only): ${p.reason}`,
    ...p.lines.map((l) => `    ${l}`),
  ]);
}

/** The snapshot's exit codes (README, "npm run snapshot exit codes"). */
export const EXIT = {
  /** Written; warnings included. */
  ok: 0,
  /** Stopped on a 429/5xx, a network error or the request budget; data/ unchanged. */
  stopped: 1,
  /** A content guard failed; data/ unchanged. */
  contentGuard: 2,
  /** Written, but the pricing guard failed. */
  pricingGuard: 3,
  /** A page of the last copy would be left out; data/ unchanged (--accept-removals writes it). */
  removals: 4,
} as const;

/** A URL the snapshot did not keep, and why. */
export interface Skipped {
  url: string;
  reason: string;
}

/** A page of the last copy (data/pages.json) that the new copy does not have. */
export interface MissingPage {
  id: string;
  /** Why the new copy has no page with this id. */
  reason: string;
}

/** The reason given for a page of the last copy that this run neither fetched nor skipped. */
export const NOT_LISTED = 'no longer listed in llms.txt or the sitemaps';

/**
 * The pages of the last copy that the new copy does not have, in the last
 * copy's order, each with the reason the snapshot skipped it: a non-200
 * answer, a content type other than text/markdown, a body that does not start
 * with "# ", a Canonical line for another page, or a page missing from
 * llms.txt or the sitemaps.
 */
export function missingPages(previous: readonly { id: string }[], kept: readonly { id: string }[], skipped: readonly Skipped[]): MissingPage[] {
  const keptIds = new Set(kept.map((p) => p.id));
  return previous
    .filter((p) => !keptIds.has(p.id))
    .map((p) => {
      const skip = skipped.find((s) => s.url === markdownUrlForId(p.id) || idFromPageUrl(s.url) === p.id);
      return { id: p.id, reason: skip?.reason ?? NOT_LISTED };
    });
}

/** The removals guard recorded in data/checked.json. */
export function removalsGuard(missing: readonly MissingPage[], acceptRemovals: boolean): { ok: boolean; detail: string } {
  if (!missing.length) return { ok: true, detail: 'every page of the last copy is in the new one' };
  const ids = missing.map((m) => m.id).join(', ');
  return acceptRemovals
    ? { ok: true, detail: `${missing.length} page(s) of the last copy left out with --accept-removals: ${ids}` }
    : { ok: false, detail: `${missing.length} page(s) of the last copy missing: ${ids}` };
}

export interface RemovalDecision {
  /** EXIT.removals when the snapshot must stop without writing, else null. */
  exitCode: typeof EXIT.removals | null;
  /** One line per missing page, with its reason. */
  lines: string[];
  /** The closing message: an error when it stops, a warning when --accept-removals lets it write. */
  message: string | null;
}

/**
 * What the snapshot does about pages of the last copy that the new copy does
 * not have: it lists them, then stops with exit 4 and leaves data/ as it was,
 * unless --accept-removals is given; with the flag it warns and writes.
 */
export function removalDecision(missing: readonly MissingPage[], acceptRemovals: boolean): RemovalDecision {
  if (!missing.length) return { exitCode: null, lines: [], message: null };
  const lines = missing.map((m) => `  missing ${m.id}: ${m.reason}`);
  if (acceptRemovals) {
    return { exitCode: null, lines, message: `warning: writing the copy without ${missing.length} page(s) of the last copy (--accept-removals)` };
  }
  return {
    exitCode: EXIT.removals,
    lines,
    message: `not written: ${missing.length} page(s) of the last copy are missing from the new copy (re-run with --accept-removals if the removal is real)`,
  };
}
