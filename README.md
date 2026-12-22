# localhowl-mcp

Public, read-only MCP server for www.localhowl.com: https://mcp.localhowl.com/mcp (server card at /mcp/server-card, status at /status.json).

It answers only from the snapshot committed in `data/`; it never fetches anything while answering. Seven tools (get_business_info, get_contact_options, get_pricing, get_agent_rules, list_pages, search, fetch), three prompts (the site's approved Agent Skills guides) and the llms.txt rules as instructions.

## Pricing rule (John, 2026-12-22, option 4a)
- get_pricing states only the two price sentences from llms.txt, and only while llms.txt and the approved pricing guide agree word for word.
- /pricing (which lists add-on fees) is never returned; fetch answers it with the two sentences and the link.
- Any page with a dollar amount other than "$1,200 a month" next to price words is served as title + link only (`npm run price-report` lists them).
- Older than 72 h: results say stale. Older than 7 days: prices and contact details are withheld (links only).

## Refresh the copy of the site
1. `npm run snapshot` (requests go only to www.localhowl.com, 2 s apart, ~120 requests; it stops on any 429/5xx and keeps the last good copy).
2. `npm run price-report`, then `npm test` and `npm run typecheck`.
3. Commit, then deploy (below).

## Deploy (Vercel project localhowl-mcp, team johns-projects-a947fdbc)
`vercel deploy --prod --cwd /Users/jrippy/localhowl-mcp --scope johns-projects-a947fdbc` from a linked folder only (check `.vercel/project.json` first).
