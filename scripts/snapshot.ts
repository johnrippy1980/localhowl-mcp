/**
 * Takes a snapshot of www.localhowl.com for the MCP server and writes it to
 * data/. Run from the repo root:
 *
 *   npm run snapshot              full run, writes data/ when it succeeds
 *   npm run snapshot -- --plan    llms.txt and sitemaps only, writes nothing
 *   npm run snapshot -- --accept-changes   allow a large change in pages
 *   npm run snapshot -- --accept-removals  allow pages of the last copy to be left out
 *
 * Politeness rules (WP Engine rate-limits this site with HTTP 429):
 * - requests go only to https://www.localhowl.com, one at a time, 2 s apart
 * - at most one request per page llms.txt lists plus 40, never more than 600
 *   per run (snapshot-checks.ts requestBudget)
 * - redirects are not followed (a page that redirects is skipped)
 * - the first 429 or 5xx stops the run and data/ is left as it was
 *
 * The pricing guard and the price scan are the server's own: the script builds
 * the same model the server builds from the new copy. These are printed as
 * warnings only, because the server withholds that text by itself:
 * - text outside the pages that the price scan withholds (an llms.txt bullet,
 *   a brand fact, a guide, the services-and-pricing guide included, a catalog
 *   service);
 * - a guide that does not match its index digest, and a consultation guide
 *   that quotes price sentences other than the approved ones;
 * - a page the last copy (data/) served that the new copy withholds, with the
 *   lines that cause it;
 * - no opening hours found in the llms.txt Contact bullet (the server then
 *   leaves the hours out).
 *
 * A page of the last copy (data/pages.json) that the new copy leaves out, for
 * any reason (a non-200 answer, another content type, no "# " title, a
 * Canonical mismatch, no longer in llms.txt or the sitemaps), is listed, and
 * the run stops without writing unless --accept-removals is given.
 *
 * Exit codes (scripts/snapshot-checks.ts EXIT): 0 written (warnings
 * included); 1 stopped (429/5xx/network/budget), data/ unchanged; 2 a content
 * guard failed, data/ unchanged; 3 written, but the pricing guard failed, so
 * the server withholds pricing until it is fixed; 4 a page of the last copy
 * would be left out, data/ unchanged. Any other error also exits non-zero.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { loadSnapshot, sha256Hex, skillFile, skillsIndexEntries, type CheckedJson, type PageIndexEntry, type SkillRecord, type Snapshot, type SourceMeta } from '../src/data.js';
import { SITE_HOST, SITE_ORIGIN, SNAPSHOT_USER_AGENT } from '../src/identity.js';
import { buildModel, guideWarnings, textFindingWarnings, type SiteModel } from '../src/model.js';
import {
  fileForId,
  hoursFromContactBullet,
  idFromPageUrl,
  markdownUrlForId,
  pageUrlForId,
  parseLlmsTxt,
  parseMarkdownCopy,
  parseSitemap,
  parseSkill,
  phoneDigits,
  phoneNumbersIn,
  type ParsedLlms,
  type SectionId,
  type SitemapEntry,
} from '../src/site.js';
import {
  BLOCKING_GUARDS,
  EXIT,
  HOURS_WARNING,
  missingPages,
  newlyWithheld,
  newlyWithheldWarnings,
  removalDecision,
  removalsGuard,
  REQUEST_CAP,
  requestBudget,
  WARN_ONLY_GUARDS,
} from './snapshot-checks.js';

const SPACING_MS = 2000;
const TIMEOUT_MS = 30_000;
const DATA_DIR = join(process.cwd(), 'data');
const LOG_FILE = join(process.cwd(), '.snapshot-log.json');

const args = new Set(process.argv.slice(2));
const PLAN_ONLY = args.has('--plan');
const ACCEPT_CHANGES = args.has('--accept-changes');
const ACCEPT_REMOVALS = args.has('--accept-removals');

class StopError extends Error {}

interface Fetched {
  url: string;
  status: number;
  headers: Headers;
  bytes: Buffer;
  text: string;
}

interface LogLine {
  n: number;
  url: string;
  status: number | string;
  type: string;
  bytes: number;
  ms: number;
  cache?: string;
}

class PoliteFetcher {
  count = 0;
  /** The request budget: REQUEST_CAP until llms.txt is read, then requestBudget(pages it lists). */
  budget = REQUEST_CAP;
  private lastEnd = 0;
  readonly log: LogLine[] = [];

  async get(url: string, accept: string): Promise<Fetched> {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== SITE_HOST || u.port !== '' || u.username || u.password) {
      throw new StopError(`refusing to fetch ${url}: only ${SITE_ORIGIN} is allowed`);
    }
    if (this.count >= this.budget) throw new StopError(`request budget of ${this.budget} reached (pages listed in llms.txt + 40, at most ${REQUEST_CAP})`);
    const wait = this.lastEnd + SPACING_MS - Date.now();
    if (this.count > 0 && wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.count++;
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(u, {
        headers: { 'user-agent': SNAPSHOT_USER_AGENT, accept },
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      this.lastEnd = Date.now();
      this.log.push({ n: this.count, url, status: 'error', type: '', bytes: 0, ms: this.lastEnd - started });
      throw new StopError(`network error on ${url}: ${(err as Error).message}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    this.lastEnd = Date.now();
    this.log.push({
      n: this.count,
      url,
      status: res.status,
      type: res.headers.get('content-type') ?? '',
      bytes: bytes.length,
      ms: this.lastEnd - started,
      cache: res.headers.get('x-cache') ?? undefined,
    });
    if (res.status === 429 || res.status >= 500) {
      const retry = res.headers.get('retry-after');
      throw new StopError(`HTTP ${res.status} on ${url}${retry ? `; Retry-After: ${retry} (wait at least that long before the next run)` : ''}`);
    }
    return { url, status: res.status, headers: res.headers, bytes, text: bytes.toString('utf8') };
  }
}

function meta(f: Fetched): SourceMeta {
  const out: SourceMeta = { url: f.url };
  const lm = f.headers.get('last-modified');
  const etag = f.headers.get('etag');
  if (lm) out.lastModified = new Date(lm).toISOString();
  if (etag) out.etag = etag;
  return out;
}

function typeOf(f: Fetched): string {
  return (f.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

function expectOk(f: Fetched, types: string[], what: string): void {
  if (f.status !== 200) throw new StopError(`${what}: expected 200, got ${f.status} from ${f.url}`);
  if (!types.includes(typeOf(f))) throw new StopError(`${what}: unexpected content-type ${typeOf(f)} from ${f.url}`);
}

/** llms.txt entry URL (usually the .md copy) -> page id. */
function idFromLlmsUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname !== SITE_HOST) return null;
  const path = u.pathname;
  if (path === '/index.md') return '/';
  return idFromPageUrl(`${SITE_ORIGIN}${path.endsWith('.md') ? path.slice(0, -3) : path}`);
}

async function fetchSitemaps(f: PoliteFetcher): Promise<{ urls: SitemapEntry[]; sources: SourceMeta[]; children: string[] }> {
  const sources: SourceMeta[] = [];
  let index = await f.get(`${SITE_ORIGIN}/sitemap_index.xml`, 'application/xml, text/xml;q=0.9');
  if (index.status >= 300 && index.status < 400) {
    const loc = index.headers.get('location');
    const next = loc ? new URL(loc, index.url) : null;
    if (!next || next.hostname !== SITE_HOST) throw new StopError(`sitemap_index.xml redirects off the site: ${loc}`);
    index = await f.get(next.href, 'application/xml, text/xml;q=0.9');
  }
  if (index.status === 404) index = await f.get(`${SITE_ORIGIN}/sitemap.xml`, 'application/xml, text/xml;q=0.9');
  expectOk(index, ['application/xml', 'text/xml'], 'sitemap index');
  sources.push(meta(index));
  const parsed = parseSitemap(index.text);
  const urls: SitemapEntry[] = [];
  const children: string[] = [];
  if (parsed.kind === 'urlset') return { urls: parsed.entries, sources, children };
  if (parsed.kind !== 'index') throw new StopError('sitemap index is neither a sitemapindex nor a urlset');
  for (const child of parsed.entries) {
    const u = new URL(child.loc);
    if (u.hostname !== SITE_HOST) continue;
    children.push(u.href);
    const res = await f.get(u.href, 'application/xml, text/xml;q=0.9');
    expectOk(res, ['application/xml', 'text/xml'], `sitemap ${u.pathname}`);
    sources.push(meta(res));
    const set = parseSitemap(res.text);
    if (set.kind !== 'urlset') throw new StopError(`${u.pathname} is not a urlset`);
    urls.push(...set.entries);
  }
  return { urls, sources, children };
}

interface PreviousIndex {
  pages: PageIndexEntry[];
}

function readPrevious(): PreviousIndex | null {
  const file = join(DATA_DIR, 'pages.json');
  if (!existsSync(file)) return null;
  try {
    return { pages: JSON.parse(readFileSync(file, 'utf8')) as PageIndexEntry[] };
  } catch {
    return null;
  }
}

/** The model the current code builds from the last copy (data/), or null when there is none or it cannot be read. */
function readPreviousModel(): SiteModel | null {
  if (!existsSync(join(DATA_DIR, 'checked.json'))) return null;
  try {
    return buildModel(loadSnapshot(DATA_DIR));
  } catch (err) {
    console.warn(`  note: the last copy in data/ could not be read, so served pages are not compared: ${(err as Error).message}`);
    return null;
  }
}

function writeAtomically(files: Map<string, Buffer | string>): void {
  const tmp = join(process.cwd(), `data.tmp-${process.pid}`);
  const old = join(process.cwd(), `data.old-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  for (const [rel, content] of files) {
    if (rel.includes('..') || rel.startsWith('/')) throw new Error(`unsafe path ${rel}`);
    const full = join(tmp, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  if (existsSync(DATA_DIR)) renameSync(DATA_DIR, old);
  renameSync(tmp, DATA_DIR);
  rmSync(old, { recursive: true, force: true });
}

function printLog(f: PoliteFetcher): void {
  writeFileSync(LOG_FILE, JSON.stringify(f.log, null, 1));
  const statuses = new Map<string, number>();
  for (const l of f.log) statuses.set(String(l.status), (statuses.get(String(l.status)) ?? 0) + 1);
  console.log(`requests: ${f.count} (${[...statuses].map(([s, n]) => `${s}x${n}`).join(', ')}); log: ${LOG_FILE}`);
}

function businessNode(catalog: unknown): Record<string, unknown> | null {
  const entries = (catalog as { entries?: unknown[] })?.entries;
  if (!Array.isArray(entries)) return null;
  for (const e of entries) {
    const entry = e as { type?: string; data?: Record<string, unknown> };
    if (entry.type === 'application/ld+json' && entry.data && typeof entry.data === 'object') return entry.data;
  }
  return null;
}

function contentGuards(llms: ParsedLlms, catalog: unknown, skills: SkillRecord[]): Record<string, { ok: boolean; detail: string }> {
  const guards: Record<string, { ok: boolean; detail: string }> = {};
  const node = businessNode(catalog);
  const jsonLdPhone = typeof node?.telephone === 'string' ? phoneDigits(node.telephone) : '';
  const contact = llms.instructions.find((b) => b.startsWith('Contact:')) ?? '';
  const llmsPhones = phoneNumbersIn(contact);
  const consultation = skills.find((s) => s.name === 'local-howl-free-consultation');
  const skillPhones = consultation ? phoneNumbersIn(parseSkill(consultation.text).body) : [];
  const all = new Set([jsonLdPhone, ...llmsPhones, ...skillPhones].filter(Boolean));
  guards.phone = {
    ok: Boolean(jsonLdPhone) && llmsPhones.length > 0 && skillPhones.length > 0 && all.size === 1,
    detail: `JSON-LD ${jsonLdPhone || 'none'}; llms.txt ${llmsPhones.join(',') || 'none'}; consultation skill ${skillPhones.join(',') || 'none'}`,
  };
  const text = llms.instructions.join('\n');
  const rules = {
    'no ranking guarantee': /guarantee/i.test(text),
    'no review removal': /review removal/i.test(text),
    'case study dates': /case stud(?:y|ies)[^\n]*dates?/i.test(text),
  };
  const missing = Object.entries(rules).filter(([, ok]) => !ok).map(([name]) => name);
  guards.rules = { ok: missing.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : 'all present' };
  // A warning only (WARN_ONLY): without hours the server leaves them out.
  const hours = hoursFromContactBullet(llms.instructions);
  guards.hours = hours ? { ok: true, detail: hours } : { ok: false, detail: 'not found in the llms.txt Contact bullet (warning: the copy is still written, without hours)' };
  guards.businessNode = { ok: Boolean(node?.name), detail: node?.name ? String(node.name) : 'no LocalBusiness node in the AI catalog' };
  return guards;
}

async function main(): Promise<number> {
  const f = new PoliteFetcher();
  const skipped: { url: string; reason: string }[] = [];
  try {
    const llmsRes = await f.get(`${SITE_ORIGIN}/llms.txt`, 'text/plain, text/markdown;q=0.9');
    expectOk(llmsRes, ['text/plain', 'text/markdown'], 'llms.txt');
    if (!llmsRes.text.startsWith('# ')) throw new StopError('llms.txt does not start with "# "');
    const llms = parseLlmsTxt(llmsRes.text);

    const listed = new Map<string, { section: SectionId; title: string; description?: string }>();
    for (const section of llms.sections) {
      if (!section.section) continue;
      for (const entry of section.entries) {
        const id = idFromLlmsUrl(entry.url);
        if (!id) {
          skipped.push({ url: entry.url, reason: 'llms.txt entry is not a www.localhowl.com page' });
          continue;
        }
        if (!listed.has(id)) listed.set(id, { section: section.section, title: entry.title, ...(entry.description ? { description: entry.description } : {}) });
      }
    }
    f.budget = requestBudget(listed.size);
    console.log(`pages listed in llms.txt: ${listed.size}; request budget: ${f.budget}`);

    if (PLAN_ONLY) {
      const { urls, children } = await fetchSitemaps(f);
      const ids = new Set(urls.map((u) => idFromPageUrl(u.loc)).filter((x): x is string => Boolean(x)));
      console.log(`child sitemaps (${children.length}):\n  ${children.join('\n  ')}`);
      console.log(`sitemap URLs: ${urls.length}, page ids: ${ids.size}; llms.txt entries: ${listed.size}`);
      console.log(`in sitemaps, not in llms.txt: ${[...ids].filter((i) => !listed.has(i)).join(', ') || 'none'}`);
      console.log(`in llms.txt, not in sitemaps: ${[...listed.keys()].filter((i) => !ids.has(i)).join(', ') || 'none'}`);
      printLog(f);
      return EXIT.ok;
    }

    const catalogRes = await f.get(`${SITE_ORIGIN}/.well-known/ai-catalog.json`, 'application/json');
    expectOk(catalogRes, ['application/json', 'application/ai-catalog+json'], 'ai-catalog.json');
    const catalog = JSON.parse(catalogRes.text) as unknown;

    const indexUrl = `${SITE_ORIGIN}/.well-known/agent-skills/index.json`;
    const indexRes = await f.get(indexUrl, 'application/json');
    expectOk(indexRes, ['application/json'], 'agent-skills/index.json');
    const skillsIndex = JSON.parse(indexRes.text) as unknown;
    const skills: SkillRecord[] = [];
    const skillBytes = new Map<string, Buffer>();
    for (const entry of skillsIndexEntries(skillsIndex)) {
      const url = new URL(entry.url, indexUrl).href;
      const res = await f.get(url, 'text/markdown, text/plain;q=0.9');
      expectOk(res, ['text/markdown', 'text/plain'], `skill ${entry.name}`);
      const digest = `sha256:${sha256Hex(res.bytes)}`;
      skills.push({ name: entry.name, url, indexDescription: entry.description, expectedDigest: entry.digest, digest, verified: digest === entry.digest, text: res.text });
      skillBytes.set(entry.name, res.bytes);
    }

    const { urls, sources: sitemapSources } = await fetchSitemaps(f);
    const candidates = new Map<string, SitemapEntry>();
    for (const u of urls) {
      const id = idFromPageUrl(u.loc);
      if (!id) {
        skipped.push({ url: u.loc, reason: 'not a www.localhowl.com page URL' });
        continue;
      }
      if (!candidates.has(id)) candidates.set(id, u);
    }
    for (const id of listed.keys()) {
      if (!candidates.has(id)) skipped.push({ url: pageUrlForId(id), reason: 'listed in llms.txt but not in the sitemaps' });
    }

    const pages: PageIndexEntry[] = [];
    const pageFiles = new Map<string, Buffer>();
    for (const [id, entry] of candidates) {
      const info = listed.get(id);
      if (!info) {
        skipped.push({ url: entry.loc, reason: 'in the sitemaps but not listed in llms.txt (no section), not fetched' });
        continue;
      }
      const mdUrl = markdownUrlForId(id);
      const res = await f.get(mdUrl, 'text/markdown');
      if (res.status !== 200) {
        const loc = res.headers.get('location');
        skipped.push({ url: mdUrl, reason: `HTTP ${res.status}${loc ? ` to ${loc}` : ''}` });
        continue;
      }
      if (typeOf(res) !== 'text/markdown') {
        skipped.push({ url: mdUrl, reason: `content-type ${typeOf(res)}` });
        continue;
      }
      if (!res.text.startsWith('# ')) {
        skipped.push({ url: mdUrl, reason: 'body does not start with "# "' });
        continue;
      }
      const copy = parseMarkdownCopy(res.text);
      if (!copy.canonical || idFromPageUrl(copy.canonical) !== id) {
        skipped.push({ url: mdUrl, reason: `Canonical line ${copy.canonical ?? 'missing'} does not match ${pageUrlForId(id)}` });
        continue;
      }
      const file = fileForId(id);
      pages.push({
        id,
        url: pageUrlForId(id),
        markdownUrl: mdUrl,
        section: info.section,
        title: copy.title || info.title,
        ...(info.description ? { description: info.description } : {}),
        ...(entry.lastmod ? { lastModified: new Date(entry.lastmod).toISOString() } : {}),
        sha256: sha256Hex(res.bytes),
        bytes: res.bytes.length,
        file,
      });
      pageFiles.set(file, res.bytes);
    }

    // ----- guards -----
    const guards = contentGuards(llms, catalog, skills);
    const counts = { pages: 0, posts: 0, case_studies: 0, total: pages.length };
    for (const p of pages) counts[p.section]++;
    const sources = { llmsTxt: meta(llmsRes), aiCatalog: meta(catalogRes), skillsIndex: meta(indexRes), sitemaps: sitemapSources };
    const checkedAt = new Date().toISOString();

    // The model the server will build from this copy: the same pricing guard and the same price scan.
    const copy: Snapshot = {
      checked: { checkedAt, generator: 'scripts/snapshot.ts', origin: SITE_ORIGIN, requests: f.count, counts, skipped, guards: {}, sources },
      llmsTxt: { meta: sources.llmsTxt, text: llmsRes.text },
      aiCatalog: { meta: sources.aiCatalog, json: catalog },
      skillsIndex: { meta: sources.skillsIndex, json: skillsIndex },
      skills,
      pages: pages.map((p) => ({ ...p, text: pageFiles.get(p.file)!.toString('utf8') })),
      dropped: [],
    };
    const model = buildModel(copy);
    const pricing = model.guard;
    guards.pricing = { ok: pricing.ok, detail: pricing.detail };
    for (const s of skills) guards[`skill:${s.name}`] = { ok: s.verified, detail: s.verified ? 'digest matches the index' : `digest ${s.digest} != ${s.expectedDigest}` };

    const previous = readPrevious();
    // Pages of the last copy that this copy leaves out, for any reason.
    const missing = previous ? missingPages(previous.pages, pages, skipped) : [];
    if (previous && previous.pages.length > 0) {
      const before = new Map(previous.pages.map((p) => [p.id, p.sha256]));
      const after = new Map(pages.map((p) => [p.id, p.sha256]));
      const countChange = Math.abs(after.size - before.size) / before.size;
      let changed = 0;
      for (const id of new Set([...before.keys(), ...after.keys()])) if (before.get(id) !== after.get(id)) changed++;
      const changedShare = changed / before.size;
      guards.pageCount = { ok: countChange <= 0.1, detail: `${before.size} -> ${after.size} pages (${(countChange * 100).toFixed(1)}%, limit 10%)` };
      guards.pagesChanged = { ok: changedShare <= 0.3, detail: `${changed} of ${before.size} pages added, removed or changed (${(changedShare * 100).toFixed(1)}%, limit 30%)` };
      guards.removals = removalsGuard(missing, ACCEPT_REMOVALS);
    } else {
      guards.pageCount = { ok: pages.length > 0, detail: `first snapshot: ${pages.length} pages` };
    }

    console.log(`kept: ${counts.total} (pages ${counts.pages}, posts ${counts.posts}, case_studies ${counts.case_studies}); skipped: ${skipped.length}`);
    for (const s of skipped) console.log(`  skipped ${s.url}: ${s.reason}`);
    const warnOnly = new Set<string>(WARN_ONLY_GUARDS);
    for (const [name, g] of Object.entries(guards)) console.log(`  guard ${g.ok ? 'ok  ' : warnOnly.has(name) ? 'warn' : 'FAIL'} ${name}: ${g.detail}`);
    // Warnings, not failures: the server withholds that text itself. Text outside the pages the price scan
    // withholds, a guide that fails its digest, a consultation guide with other price sentences, a page the
    // last copy served that this one withholds, and no hours in the Contact bullet.
    const previousModel = previous ? readPreviousModel() : null;
    const served = previousModel ? newlyWithheldWarnings(newlyWithheld(previousModel, model)) : [];
    const noHours = guards.hours.ok ? [] : [HOURS_WARNING];
    for (const warning of [...textFindingWarnings(model), ...guideWarnings(model), ...served, ...noHours]) console.warn(`  ${warning}`);

    const blocking = BLOCKING_GUARDS.filter((k) => guards[k] && !guards[k].ok);
    const overridable = new Set(['pageCount', 'pagesChanged']);
    const stillBlocking = blocking.filter((k) => !(ACCEPT_CHANGES && overridable.has(k)));
    if (stillBlocking.length) {
      console.error(`not written: guard(s) failed: ${stillBlocking.join(', ')}${stillBlocking.some((k) => overridable.has(k)) ? ' (re-run with --accept-changes if the change is real)' : ''}`);
      printLog(f);
      return EXIT.contentGuard;
    }

    // A page of the last copy left out: listed; the run stops unless --accept-removals (never on a scheduled run).
    const removal = removalDecision(missing, ACCEPT_REMOVALS);
    for (const line of removal.lines) console.warn(line);
    if (removal.exitCode !== null) {
      console.error(removal.message);
      printLog(f);
      return removal.exitCode;
    }
    if (removal.message) console.warn(`  ${removal.message}`);

    // Price scan report (informational: the server decides at runtime; npm run price-report has the details).
    for (const p of model.pages) {
      if (p.scan.dollarLines.length) console.log(`  $ ${p.scan.cls.padEnd(8)} ${p.id} (${p.scan.dollarLines.length} line(s))`);
    }

    const checked: CheckedJson = {
      checkedAt,
      generator: 'scripts/snapshot.ts',
      origin: SITE_ORIGIN,
      requests: f.count,
      counts,
      skipped,
      guards,
      sources,
    };

    const files = new Map<string, Buffer | string>();
    files.set('checked.json', `${JSON.stringify(checked, null, 2)}\n`);
    files.set('llms.txt', llmsRes.bytes);
    files.set('ai-catalog.json', catalogRes.bytes);
    files.set('agent-skills/index.json', indexRes.bytes);
    for (const [name, bytes] of skillBytes) files.set(skillFile(name), bytes);
    files.set('pages.json', `${JSON.stringify(pages.sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`);
    for (const [file, bytes] of pageFiles) files.set(`pages/${file}`, bytes);
    writeAtomically(files);
    console.log(`wrote ${files.size} files to ${DATA_DIR} (checkedAt ${checked.checkedAt})`);
    printLog(f);
    if (!pricing.ok) {
      console.error(
        `PRICING GUARD FAILED: ${pricing.detail}. The server will withhold pricing until llms.txt, the services-and-pricing guide and the /pricing page agree.`,
      );
      return EXIT.pricingGuard;
    }
    return EXIT.ok;
  } catch (err) {
    if (err instanceof StopError) {
      console.error(`stopped, data/ left as it was: ${err.message}`);
      printLog(f);
      return EXIT.stopped;
    }
    printLog(f);
    throw err;
  }
}

process.exitCode = await main();
