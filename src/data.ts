/**
 * The snapshot of www.localhowl.com that the server answers from: raw copies
 * of llms.txt, the AI catalog, the Agent Skills and the Markdown copy of each
 * page, written to data/ by scripts/snapshot.ts and bundled with the
 * function. The loader re-checks every digest so a damaged file is dropped,
 * never served.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ID_PATTERN, type SectionId } from './site.js';

export interface SourceMeta {
  url: string;
  lastModified?: string;
  etag?: string;
}

export interface CheckedJson {
  checkedAt: string;
  generator: string;
  origin: string;
  requests: number;
  counts: Record<SectionId | 'total', number>;
  skipped: { url: string; reason: string }[];
  guards: Record<string, { ok: boolean; detail: string }>;
  sources: {
    llmsTxt: SourceMeta;
    aiCatalog: SourceMeta;
    skillsIndex: SourceMeta;
    sitemaps: SourceMeta[];
  };
}

export interface PageIndexEntry {
  id: string;
  url: string;
  markdownUrl: string;
  section: SectionId;
  title: string;
  /** The page's description as llms.txt lists it. */
  description?: string;
  /** The sitemap's lastmod for the page. */
  lastModified?: string;
  sha256: string;
  bytes: number;
  file: string;
}

export interface PageRecord extends PageIndexEntry {
  text: string;
}

export interface SkillRecord {
  name: string;
  url: string;
  indexDescription: string;
  expectedDigest: string;
  digest: string;
  verified: boolean;
  text: string;
}

export interface Snapshot {
  checked: CheckedJson;
  llmsTxt: { meta: SourceMeta; text: string };
  aiCatalog: { meta: SourceMeta; json: unknown };
  skillsIndex: { meta: SourceMeta; json: unknown };
  skills: SkillRecord[];
  pages: PageRecord[];
  /** Files that failed a digest or shape check and were left out. */
  dropped: string[];
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function skillFile(name: string): string {
  if (!SKILL_NAME.test(name)) throw new Error(`bad skill name: ${name}`);
  return `agent-skills/${name}/SKILL.md`;
}

interface SkillsIndexEntry {
  name: string;
  url: string;
  description: string;
  digest: string;
}

export function skillsIndexEntries(json: unknown): SkillsIndexEntry[] {
  const skills = (json as { skills?: unknown })?.skills;
  if (!Array.isArray(skills)) return [];
  const out: SkillsIndexEntry[] = [];
  for (const s of skills) {
    const e = s as Record<string, unknown>;
    if (typeof e.name !== 'string' || typeof e.url !== 'string' || typeof e.digest !== 'string') continue;
    if (!SKILL_NAME.test(e.name)) continue;
    out.push({ name: e.name, url: e.url, description: typeof e.description === 'string' ? e.description : '', digest: e.digest });
  }
  return out;
}

/** The directory the deployed function and the tests read: <cwd>/data. */
export function defaultDataDir(): string {
  return join(process.cwd(), 'data');
}

export function loadSnapshot(dir: string = defaultDataDir()): Snapshot {
  const read = (rel: string) => readFileSync(join(dir, rel));
  const dropped: string[] = [];

  const checked = JSON.parse(read('checked.json').toString('utf8')) as CheckedJson;
  if (!checked.checkedAt || Number.isNaN(Date.parse(checked.checkedAt))) throw new Error('data/checked.json has no valid checkedAt');

  const llmsText = read('llms.txt').toString('utf8');
  const aiCatalog = JSON.parse(read('ai-catalog.json').toString('utf8')) as unknown;
  const skillsIndex = JSON.parse(read('agent-skills/index.json').toString('utf8')) as unknown;

  const skills: SkillRecord[] = [];
  for (const entry of skillsIndexEntries(skillsIndex)) {
    const rel = skillFile(entry.name);
    if (!existsSync(join(dir, rel))) {
      dropped.push(rel);
      continue;
    }
    const bytes = read(rel);
    const digest = `sha256:${sha256Hex(bytes)}`;
    skills.push({
      name: entry.name,
      url: new URL(entry.url, checked.sources.skillsIndex.url).href,
      indexDescription: entry.description,
      expectedDigest: entry.digest,
      digest,
      verified: digest === entry.digest,
      text: bytes.toString('utf8'),
    });
  }

  const index = JSON.parse(read('pages.json').toString('utf8')) as PageIndexEntry[];
  const pages: PageRecord[] = [];
  const seen = new Set<string>();
  for (const entry of index) {
    const rel = `pages/${entry.file}`;
    if (!ID_PATTERN.test(entry.id) || seen.has(entry.id) || entry.file.includes('..') || !existsSync(join(dir, rel))) {
      dropped.push(rel);
      continue;
    }
    const bytes = read(rel);
    if (sha256Hex(bytes) !== entry.sha256) {
      dropped.push(rel);
      continue;
    }
    seen.add(entry.id);
    pages.push({ ...entry, text: bytes.toString('utf8') });
  }

  return {
    checked,
    llmsTxt: { meta: checked.sources.llmsTxt, text: llmsText },
    aiCatalog: { meta: checked.sources.aiCatalog, json: aiCatalog },
    skillsIndex: { meta: checked.sources.skillsIndex, json: skillsIndex },
    skills,
    pages,
    dropped,
  };
}
