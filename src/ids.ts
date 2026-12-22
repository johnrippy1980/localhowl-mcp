/**
 * Turns what a client passes to fetch (an id, a path, a .md path or a
 * www.localhowl.com URL) into a snapshot page id. Only ids in the snapshot are
 * served; there is no outbound request, so other hosts and path tricks are
 * simply not found.
 */

import { decodeURIComponentSafe, ID_PATTERN } from './site.js';

const SITE_HOSTS = new Set(['www.localhowl.com', 'localhowl.com']);

export type Normalized = { ok: true; id: string } | { ok: false; reason: string; hint: string };

/** "www.localhowl.com/..." or "localhowl.com/..." written without a scheme. */
const SCHEMELESS_SITE_URL = /^(?:www\.)?localhowl\.com(?:[/?#]|$)/i;

export function normalizeId(input: string): Normalized {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: 'empty id', hint: '' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return { ok: false, reason: 'id contains a control character or backslash', hint: raw };
  // Only a query or a fragment: there is no path to serve.
  if (raw.startsWith('?') || raw.startsWith('#')) return { ok: false, reason: 'not a page path', hint: raw };

  let path: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//') || SCHEMELESS_SITE_URL.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw.startsWith('//') ? `https:${raw}` : SCHEMELESS_SITE_URL.test(raw) ? `https://${raw}` : raw);
    } catch {
      return { ok: false, reason: 'not a valid URL', hint: raw };
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !SITE_HOSTS.has(u.hostname) || u.port || u.username || u.password) {
      return { ok: false, reason: 'only www.localhowl.com pages are served', hint: u.pathname };
    }
    path = u.pathname;
  } else {
    path = raw.split(/[?#]/, 1)[0];
    if (!path.startsWith('/')) path = `/${path}`;
  }

  const decoded = decodeURIComponentSafe(path);
  if (decoded === null) return { ok: false, reason: 'badly encoded path', hint: path };
  if (decoded.split('/').some((seg) => seg === '.' || seg === '..')) return { ok: false, reason: 'path segments "." and ".." are not allowed', hint: decoded };
  if (/\/\/+/.test(decoded)) return { ok: false, reason: 'empty path segment', hint: decoded };

  let id = decoded.toLowerCase();
  if (id.length > 1) id = id.replace(/\/+$/, '');
  if (id.endsWith('.md')) id = id.slice(0, -3) || '/';
  if (id === '/index' || id === '') id = '/';
  if (!ID_PATTERN.test(id)) return { ok: false, reason: 'not a page path', hint: decoded };
  return { ok: true, id };
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1));

/** The `count` ids closest to `hint`: shared words first, then edit distance. */
export function nearestIds(hint: string, ids: Iterable<string>, count = 3): string[] {
  const h = hint.toLowerCase().replace(/\.md$/, '').replace(/\/+$/, '');
  const ht = tokens(h);
  return [...ids]
    .map((id) => {
      const it = tokens(id);
      let shared = 0;
      for (const t of ht) if (it.has(t)) shared++;
      return { id, shared, dist: levenshtein(h, id) };
    })
    .sort((a, b) => b.shared - a.shared || a.dist - b.dist || a.id.localeCompare(b.id))
    .slice(0, count)
    .map((x) => x.id);
}
