import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** The line that ends src/guard110.ts's header. */
const HEADER_END = "// ---- end of header: everything below is 1.1.0's src/pricing.ts ----\n";
/** sha256 of `git show 1d5fa66:src/pricing.ts` (localhowl-mcp 1.1.0). */
const PRICING_110_SHA256 = '759c206e339a2ec9acea443b2686d7d48d869397042bdc51d2a06e345543e574';

describe('src/guard110.ts: 1.1.0’s pricing guard and price scan, frozen', () => {
  const text = readFileSync(new URL('../src/guard110.ts', import.meta.url), 'utf8');
  const at = text.indexOf(HEADER_END);

  it('below its header it is 1.1.0’s src/pricing.ts, byte for byte (sha256 pinned)', () => {
    expect(at).toBeGreaterThan(0);
    expect(createHash('sha256').update(text.slice(at + HEADER_END.length)).digest('hex')).toBe(PRICING_110_SHA256);
  });

  it('its header is comments only and says what it is, that src/pricing.ts fails whenever it would, never to edit below it, and that this test pins its hash', () => {
    const header = text.slice(0, at);
    expect(header.split('\n').filter(Boolean).every((line) => line.startsWith('//'))).toBe(true);
    expect(header).toContain("FROZEN COPY of localhowl-mcp 1.1.0's pricing guard and price scan");
    expect(header).toContain('src/pricing.ts fails the pricing guard whenever this code would');
    expect(header).toContain('Never edit below this header');
    expect(header).toContain('test/guard110.test.ts strips the header and pins the sha256');
  });
});
