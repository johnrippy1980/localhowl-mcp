/**
 * Parsers for the documents www.localhowl.com publishes for agents:
 * llms.txt, the Agent Skills SKILL.md files, sitemaps and the Markdown
 * copies of pages. Used by the snapshot script and by the server, so both
 * read the site the same way. Nothing here touches the network.
 */

import { SITE_HOST, SITE_ORIGIN } from './identity.js';

export type SectionId = 'pages' | 'posts' | 'case_studies';

export interface LlmsEntry {
  title: string;
  /** The URL exactly as llms.txt lists it (usually the .md copy). */
  url: string;
  description?: string;
}

export interface LlmsSection {
  heading: string;
  section: SectionId | null;
  entries: LlmsEntry[];
}

export interface ParsedLlms {
  title: string;
  summary?: string;
  /** Bullets under **Instructions for AI agents**, verbatim (without "- "). */
  instructions: string[];
  /** Bullets under **Brand facts**, verbatim (without "- "). */
  brandFacts: string[];
  sections: LlmsSection[];
}

const SECTION_BY_HEADING: Record<string, SectionId> = {
  pages: 'pages',
  posts: 'posts',
  'case studies': 'case_studies',
  'case study': 'case_studies',
};

export function sectionForHeading(heading: string): SectionId | null {
  return SECTION_BY_HEADING[heading.trim().toLowerCase()] ?? null;
}

/** Parses llms.txt as Howl SEO writes it (title, summary, bold blocks, ## link lists). */
export function parseLlmsTxt(text: string): ParsedLlms {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const result: ParsedLlms = { title: '', instructions: [], brandFacts: [], sections: [] };
  let block: 'instructions' | 'brand' | null = null;
  let section: LlmsSection | null = null;

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!result.title && line.startsWith('# ')) {
      result.title = line.slice(2).trim();
      continue;
    }
    if (result.summary === undefined && line.startsWith('> ') && !section && !block) {
      result.summary = line.slice(2).trim();
      continue;
    }
    const bold = /^\*\*(.+?)\*\*$/.exec(line.trim());
    if (bold) {
      const name = bold[1].trim().toLowerCase();
      block = name === 'instructions for ai agents' ? 'instructions' : name === 'brand facts' ? 'brand' : null;
      section = null;
      continue;
    }
    if (line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      section = { heading, section: sectionForHeading(heading), entries: [] };
      result.sections.push(section);
      block = null;
      continue;
    }
    if (line.startsWith('- ')) {
      const bullet = line.slice(2);
      if (section) {
        const m = /^\[([^\]]*)\]\(([^)\s]+)\)(?::\s*(.*))?$/.exec(bullet);
        if (m) {
          const entry: LlmsEntry = { title: m[1].trim(), url: m[2].trim() };
          if (m[3] && m[3].trim()) entry.description = m[3].trim();
          section.entries.push(entry);
        }
      } else if (block === 'instructions') {
        result.instructions.push(bullet);
      } else if (block === 'brand') {
        result.brandFacts.push(bullet);
      }
    }
  }
  return result;
}

// ---------- Opening hours in the Contact bullet ----------

/** A day: "Monday", "Mon", "Mon.", "Tues", "Thurs". */
const DAY = String.raw`(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b\.?`;
/** What joins the ends of a range: a hyphen or dash, "to", "through", "thru", "until". */
const RANGE = String.raw`\s*(?:-|–|—|‐|−|to\b|through\b|thru\b|until\b|till\b)\s*`;
/** Days: a day or a range of days ("Monday to Friday", "Mon-Fri", "Mon–Sat"), a list ("Mon, Wed & Fri"), "weekdays", "M-F", "daily", "7 days a week". */
const DAYS = String.raw`(?:${DAY}(?:${RANGE}${DAY})?(?:\s*(?:,|&|and\b)\s*${DAY}(?:${RANGE}${DAY})?)*|week\s?days\b|weekends\b|M\s?-\s?F\b|every\s+day\b|daily\b|(?:7|seven)\s+days\s+a\s+week\b)`;
/** A time: "9", "9 AM", "9am", "9:30 a.m.", "17:00", "noon", "midnight". */
const TIME = String.raw`(?:(?<![\d:])\d{1,2}(?::\d{2})?(?!\d)(?:\s*[ap]\.?\s?m\.?(?![a-z]))?|noon\b|midnight\b)`;
/** A range of times: "9 AM to 9 PM", "9am-9pm", "9 to 9", "8:00–17:00". */
const TIMES = `${TIME}${RANGE}${TIME}`;
/** A time zone: "Central", "Central Time", "CT", "CST", "Eastern", "ET", "local time". */
const ZONE = String.raw`(?:\s*,?\s*(?:(?:Central|Eastern|Mountain|Pacific)(?:\s+(?:Standard\s+|Daylight\s+)?Time)?\b|\(?(?:CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT)\b\)?|local\s+time\b))?`;
/** Days and times in either order: "Monday to Friday, 9 AM to 9 PM", "Mon-Fri 9am-9pm", "9 AM to 9 PM, Monday to Friday". */
const DAY_TIMES = String.raw`(?:${DAYS}[\s,:]*(?:from\s+)?${TIMES}|${TIMES}${ZONE}[\s,]*(?:on\s+|every\s+)?${DAYS})`;
/**
 * Opening hours as the llms.txt Contact bullet may write them: days and
 * times, more of them after a comma, semicolon or "and" ("Mon-Fri 9-5,
 * Sat 10-2"), a time zone, and a note in parentheses right after it ("(closed
 * on federal holidays)"); or "24/7".
 */
const HOURS = new RegExp(
  String.raw`${DAY_TIMES}(?:\s*(?:[,;]|and\b)\s*${DAY_TIMES})*${ZONE}(?:\s*\([^()]*\))?|\b24\s*/\s*7\b|\b24\s+hours\s+a\s+day(?:,\s*(?:7|seven)\s+days\s+a\s+week)?\b`,
  'i',
);

/**
 * The opening hours in the llms.txt Contact bullet, found anywhere in it:
 * "Monday to Friday, 9 AM to 9 PM Central", "Mon-Fri 9am-9pm CT", "weekdays
 * 9 to 9 Central", "Hours: Monday through Friday from 9 a.m. to 9 p.m. CT".
 * Only the hours text is returned, so a phone, email or link before or after
 * it is never part of it. Undefined when the bullet is missing or no hours
 * are found (the snapshot then warns, and the server leaves the hours out).
 */
export function hoursFromContactBullet(instructions: string[]): string | undefined {
  const bullet = instructions.find((b) => b.startsWith('Contact:'));
  if (!bullet) return undefined;
  const m = HOURS.exec(bullet);
  if (!m) return undefined;
  // The sentence's own period is not part of the hours (the period of "p.m." is).
  const hours = m[0].trim().replace(/[\s,;]+$/, '');
  return /[ap]\.\s?m\.$/i.test(hours) ? hours : hours.replace(/\.$/, '');
}

/** Digits of a phone number with a leading US country code removed. */
export function phoneDigits(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/** Every phone-looking number in a text, as bare 10-digit strings. */
export function phoneNumbersIn(text: string): string[] {
  const out = new Set<string>();
  const re = /(?:\+?1[-\s.]?)?\(?\b(\d{3})\)?[-\s.]?(\d{3})[-\s.]?(\d{4})\b/g;
  for (const m of text.matchAll(re)) out.add(`${m[1]}${m[2]}${m[3]}`);
  return [...out];
}

// ---------- Agent Skills ----------

export interface ParsedSkill {
  name: string;
  description: string;
  /** Everything after the YAML front matter, verbatim. */
  body: string;
  /** The first "# " heading of the body. */
  title: string;
  /** "## heading" -> lines under it (verbatim, blank lines dropped). */
  sections: Map<string, string[]>;
}

export function parseSkill(text: string): ParsedSkill {
  const normalized = text.replace(/\r\n?/g, '\n');
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  let name = '';
  let description = '';
  let body = normalized;
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      if (m[1] === 'name') name = m[2].trim();
      if (m[1] === 'description') description = m[2].trim();
    }
    body = normalized.slice(fm[0].length).replace(/^\n+/, '');
  }
  const sections = new Map<string, string[]>();
  let title = '';
  let current: string[] | null = null;
  for (const line of body.split('\n')) {
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
      continue;
    }
    if (line.startsWith('## ')) {
      current = [];
      sections.set(line.slice(3).trim(), current);
      continue;
    }
    if (current && line.trim()) current.push(line);
  }
  return { name, description, body, title, sections };
}

/** Bullet texts ("- x") in one skill section, verbatim without the dash. */
export function skillBullets(skill: ParsedSkill, heading: string): string[] {
  return (skill.sections.get(heading) ?? []).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
}

/** The double-quoted sentences on the first line of `text` that contains `marker`. */
export function quotedSentencesAfter(text: string, marker: string): string[] | null {
  const line = text.split('\n').find((l) => l.includes(marker));
  if (!line) return null;
  const after = line.slice(line.indexOf(marker) + marker.length);
  return [...after.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

// ---------- Sitemaps ----------

export interface SitemapEntry {
  loc: string;
  lastmod?: string;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

export function parseSitemap(xml: string): { kind: 'index' | 'urlset' | 'unknown'; entries: SitemapEntry[] } {
  const kind = /<sitemapindex[\s>]/.test(xml) ? 'index' : /<urlset[\s>]/.test(xml) ? 'urlset' : 'unknown';
  const tag = kind === 'index' ? 'sitemap' : 'url';
  const entries: SitemapEntry[] = [];
  const blockRe = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  for (const m of xml.matchAll(blockRe)) {
    const loc = /<loc>([\s\S]*?)<\/loc>/.exec(m[1]);
    if (!loc) continue;
    const lastmod = /<lastmod>([\s\S]*?)<\/lastmod>/.exec(m[1]);
    entries.push({ loc: decodeXml(loc[1]), ...(lastmod ? { lastmod: decodeXml(lastmod[1]) } : {}) });
  }
  return { kind, entries };
}

// ---------- Page ids and Markdown copies ----------

/**
 * A page id is the canonical URL path on www.localhowl.com: "/" for the home
 * page, otherwise "/slug" or "/a/b" with no trailing slash, lowercase.
 */
export const ID_PATTERN = /^\/(?:[a-z0-9][a-z0-9._~-]*(?:\/[a-z0-9][a-z0-9._~-]*)*)?$/;

/** Canonical page URL -> page id, or null when it is not a www.localhowl.com page URL. */
export function idFromPageUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== SITE_HOST || u.port || u.search || u.hash) return null;
  let path = decodeURIComponentSafe(u.pathname);
  if (path === null) return null;
  if (path.length > 1) path = path.replace(/\/+$/, '');
  path = path.toLowerCase();
  return ID_PATTERN.test(path) ? path : null;
}

export function decodeURIComponentSafe(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function pageUrlForId(id: string): string {
  return id === '/' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${id}`;
}

export function markdownUrlForId(id: string): string {
  return id === '/' ? `${SITE_ORIGIN}/index.md` : `${SITE_ORIGIN}${id}.md`;
}

/** Data-folder file for a page id, relative to data/pages/. */
export function fileForId(id: string): string {
  return id === '/' ? 'index.md' : `${id.slice(1)}.md`;
}

export interface ParsedMarkdownCopy {
  title: string;
  description?: string;
  canonical?: string;
}

/** Reads the header Howl SEO writes on every Markdown copy: "# Title", "> desc", "Canonical: URL". */
export function parseMarkdownCopy(md: string): ParsedMarkdownCopy {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const title = lines[0]?.startsWith('# ') ? lines[0].slice(2).trim() : '';
  let description: string | undefined;
  let canonical: string | undefined;
  for (const line of lines.slice(1, 12)) {
    if (description === undefined && line.startsWith('> ')) description = line.slice(2).trim();
    const c = /^Canonical:\s*(\S+)\s*$/.exec(line);
    if (c && canonical === undefined) canonical = c[1];
  }
  return { title, ...(description ? { description } : {}), ...(canonical ? { canonical } : {}) };
}
