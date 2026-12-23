import { readFileSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import { CARD_URL } from '../src/identity.js';

/** The files www.localhowl.com publishes about this server, and the landing page. */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const entry = JSON.parse(read('../discovery/ai-catalog-entry.json'));

function validator(schemaFile: string, def: string) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  ajv.addSchema(JSON.parse(read(`./schemas/${schemaFile}`)), schemaFile);
  return { ajv, validate: ajv.getSchema(`${schemaFile}#/$defs/${def}`)! };
}

describe('discovery/ai-catalog-entry.json', () => {
  it('names the server publisher:name:kind and points at the server card', () => {
    expect(entry.identifier).toBe('urn:air:www.localhowl.com:website:mcp');
    expect(entry.url).toBe(CARD_URL);
    expect(entry.type).toBe('application/mcp-server-card+json');
  });

  it('validates against the ARD 1.0 entry schema', () => {
    const { ajv, validate } = validator('ard-entry.schema.json', 'ArdEntry');
    expect(validate(entry), ajv.errorsText(validate.errors)).toBe(true);
    // The schema really checks what we rely on: exactly one of url or data.
    expect(validate({ ...entry, data: {} })).toBe(false);
    const { url: _url, ...noUrl } = entry;
    expect(validate(noUrl)).toBe(false);
  });

  it('validates against the v0.9 catalog entry schema (urn:air pattern, 2-5 queries)', () => {
    const { ajv, validate } = validator('ard-ai-catalog-v0.9.schema.json', 'catalogEntry');
    expect(validate(entry), ajv.errorsText(validate.errors)).toBe(true);
    expect(validate({ ...entry, identifier: 'mcp-website' })).toBe(false);
    expect(validate({ ...entry, representativeQueries: ['one'] })).toBe(false);
  });
});

describe('landing page', () => {
  it('says tool results are dated, not every answer', () => {
    const html = read('../public/index.html');
    expect(html).toContain('Tool results say when the copy was checked.');
    expect(html).not.toContain('Every answer says when the copy was checked.');
  });
});

describe('repository housekeeping', () => {
  it('vitest output (.vitest/) is never committed or deployed', () => {
    for (const file of ['../.gitignore', '../.vercelignore']) expect(read(file).split('\n'), file).toContain('.vitest/');
  });
});

describe('automatic snapshot refresh', () => {
  const workflow = read('../.github/workflows/refresh-snapshot.yml');
  const pkg = JSON.parse(read('../package.json'));

  it('npm run test:refresh runs vitest with LH_REFRESH=1', () => {
    expect(pkg.scripts['test:refresh']).toBe('LH_REFRESH=1 vitest run');
    expect(pkg.scripts.snapshot).toBe('tsx scripts/snapshot.ts');
  });

  it('the workflow runs Monday and Thursday at 09:17 UTC, with pinned actions', () => {
    expect(workflow).toContain("- cron: '17 9 * * 1,4'");
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1');
    expect(workflow).toContain('uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0');
    expect(workflow).toContain('permissions:\n  contents: write');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).not.toMatch(/\t|\r/);
  });

  it('allows 30 minutes, enough for the largest request budget (600 requests, 2 s apart) (round-4 review R4-MCP-6)', () => {
    expect(workflow).toContain('    timeout-minutes: 30\n');
    expect(workflow.match(/timeout-minutes:/g)).toHaveLength(1);
  });

  it('copies the site, then checks it, and commits only data/ when every step passed', () => {
    const steps = ['run: npm ci', 'run: npm run snapshot', 'run: npm run price-report', 'run: npm run typecheck', 'run: npm run test:refresh', 'git add data'];
    const at = steps.map((s) => workflow.indexOf(s));
    for (const [i, s] of steps.entries()) expect(at[i], s).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(workflow).toContain('if [ -n "$(git status --porcelain data)" ]; then');
    expect(workflow).not.toContain('continue-on-error');
  });

  it('a manual run can accept removed pages: accept_removals is a boolean input that defaults to false (round-2 review MCP2-5)', () => {
    expect(workflow).toContain('  workflow_dispatch:\n    inputs:\n      accept_removals:\n');
    const input = workflow.slice(workflow.indexOf('      accept_removals:'), workflow.indexOf('\npermissions:'));
    expect(input).toContain('        type: boolean\n');
    expect(input).toContain('        default: false');
  });

  it('passes --accept-removals only on a manual run with accept_removals: a scheduled run never accepts removals', () => {
    expect(workflow).toContain("        if: ${{ !(github.event_name == 'workflow_dispatch' && inputs.accept_removals) }}\n        run: npm run snapshot\n");
    expect(workflow).toContain("        if: ${{ github.event_name == 'workflow_dispatch' && inputs.accept_removals }}\n        run: npm run snapshot -- --accept-removals\n");
    expect(workflow.split('\n').filter((l) => l.includes('run: npm run snapshot'))).toEqual(['        run: npm run snapshot', '        run: npm run snapshot -- --accept-removals']);
  });

  it('the README documents the snapshot exit codes, accept_removals and the known limits', () => {
    const readme = read('../README.md');
    for (const code of ['- 0: ', '- 1: ', '- 2: ', '- 3: ', '- 4: ']) expect(readme, code).toContain(code);
    expect(readme).toContain('--accept-removals');
    expect(readme).toContain('accept_removals');
    expect(readme).toContain('## Known limits');
  });
});
