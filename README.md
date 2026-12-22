# localhowl-mcp

Public, read-only MCP server for www.localhowl.com: https://mcp.localhowl.com/mcp (server card at /mcp/server-card, status at /status.json). Version 1.1.0.

It answers only from the snapshot committed in `data/`; it never fetches anything while answering. Seven tools (get_business_info, get_contact_options, get_pricing, get_agent_rules, list_pages, search, fetch), three prompts (the site's approved Agent Skills guides) and the llms.txt rules as instructions.

## Pricing rule (John, 2026-12-22, option 4a)
- get_pricing states only the two price sentences from llms.txt, and only while the pricing guard passes. The guard needs:
  - llms.txt and the approved services-and-pricing guide agree word for word, and that guide states no other amount;
  - the /pricing page says "GBP Lite is $1,200 a month on a 12-month agreement" and states no other amount for GBP Lite: not in the GBP Lite section or tier card (from a heading that names Lite to the next heading), not in a table column or row for GBP Lite, and not as a monthly amount stated for GBP Lite anywhere else.

  Otherwise pricing is withheld (reason guard_failed).
- /pricing (which lists add-on fees) is never returned; fetch answers it with the two sentences and the link.
- Fail-closed price scan: every amount counts as a price. That means:
  - $50, ＄50, US$50, €50, £50, USD 50, 50 USD, 50-USD, 50 dollars, 300-dollar, 50$ and fifty dollars, with spaces, hyphens or invisible characters allowed between the parts;
  - a line that is only a currency sign or code;
  - every number in a Markdown table whose header names a currency or price ($, USD, price, cost, fee, rate).

  The only exceptions:
  - the two approved sentences;
  - "$1,200 a month" (or /mo, /month, per month, per mo, a mo, each month, monthly) where it is stated for GBP Lite (rules below);
  - a Markdown heading whose only amount is that one and names no plan, when the next non-empty line states it for GBP Lite with no other plan before it (the /dallas-seo heading "WHAT $1,200 A MONTH covers.");
  - the exact lines in REVIEWED_CLIENT_FIGURES (src/pricing.ts): figures a person checked and found are not Local Howl prices, such as ad cost-per-click data and illustrative examples, each with a reason. Never add a line that states a Local Howl price or fee.
- "Stated for GBP Lite" means all of these:
  - Lite is named in the amount's sentence, or is the nearest plan named before it (earlier on the line, then in the 3 non-empty lines before). Sentences end at . ; ! ? and line ends; a decimal point or thousands separator is not an end.
  - The amount's sentence names no other plan before the amount, and no wording for several plans ("all three plans").
  - "both" or "each" is not next to the amount ("are both $1,200 a month", "$1,200 a month each", "$1,200 a month for each location").
  - After the amount, to the end of its sentence, another plan appears only in a clause that says "on request" or "quoted".
  - No later sentence of the line gives another plan the same price ("Pro costs the same").

  Plan names match as written or in capitals, so "basic", "local growth" or "pro" in a sentence are not plans. The names are GBP Basic, Basic+, Local Growth, Local Growth Standard, Standard, Plus, Pro, Enterprise, Starter, and GBP followed by any other capitalised word.
- A page with any other amount is served as title + link only ("Text withheld: this page has dollar figures this server does not repeat. ..."), under its path instead of its title when the title carries an amount. `npm run price-report` prints every line with an amount and how the scan read it.
- The same scan runs at startup on the text that is not a page, under fixed ids that REVIEWED_CLIENT_FIGURES entries can use (keyed by the exact line): llms.txt instruction bullets (`llms:bullet`; the Prices bullet is checked by the guard), brand facts (`llms:brand-fact`), the three guides (`skill:<name>`) and the catalog services (`catalog:service`).
  - An unapproved amount there withholds only that text: the bullet or fact is replaced with a placeholder, the guide is withheld (link only) and the service description is dropped (the whole service when the amount is in its name).
  - It fails the pricing guard only in the services-and-pricing guide, as do the Prices bullet and /pricing.
  - A consultation guide that quotes other price sentences is withheld the same way.

## Freshness
- Older than 72 h: results say stale.
- Older than 7 days, prices are withheld (links only), and one rule covers contact details: the phone and email are withheld everywhere, the address and hours are kept everywhere, and every result says stale.
  - get_business_info and get_contact_options leave out telephone and email and add reason snapshot_older_than_7_days, the contact page and a note. The address, opening hours and hours stay, and available stays true.
  - The llms.txt Contact bullet becomes "Contact: https://www.localhowl.com/contact, <hours> (phone and email withheld: this copy of the site is more than 7 days old)."
  - Everywhere else the phone (in any format) and the business email (the JSON-LD email, plus any @localhowl.com address) become "[phone or email withheld; see https://www.localhowl.com/contact]". That covers the other bullets and brand facts, page text, search snippets, list_pages descriptions, the consultation bullets and the guides.

## Request limits
- /mcp takes bodies up to 64 KiB (413 above) and JSON-RPC batches of at most 4 messages (400, -32600, above). The function's maxDuration is 5 s.
- search reads a query this way:
  - lowercase, with runs of single letters joined first ("E-E-A-T" is "eeat", "Q&A" is "qa", "A/B" is "ab");
  - split on anything that is not a letter or digit, duplicates dropped, at most 24 distinct terms;
  - 1- and 2-character terms match exactly, prefix matching only for terms of 3+ characters, fuzzy matching only for 5+.

  The index reads page text the same way. A query with no term left returns no results.
- list_pages cursors look like `50.1a2b` and only work with the section and contains filter they came from.

## Refresh the copy of the site
Automatic: `.github/workflows/refresh-snapshot.yml` runs on Mondays and Thursdays at 09:17 UTC, and on demand.
- Steps: `npm ci`, `npm run snapshot`, `npm run price-report`, `npm run typecheck` and `npm run test:refresh`, then it commits data/ if it changed.
- Any failing step stops the job and nothing is committed, so the last good copy stays live.
- It needs the repo on GitHub, and the Vercel project connected to it, for the commit to deploy.

`npm run snapshot` exit codes:
- 0: written, and the pricing guard passes. Text outside the pages with an unapproved amount is only a warning, because the server withholds that text itself.
- 1: stopped on a 429/5xx, a network error or the request budget; data/ unchanged.
- 2: a content guard failed; data/ unchanged.
- 3: written, but the pricing guard failed.

`npm run test:refresh` (LH_REFRESH=1) skips only the assertions pinned to today's copy: exact page counts, the withheld-page list, reviewed lines, specific pages, texts and top results. The invariants still run: protocol, transport, server card, schemas, no add-on fee anywhere, get_pricing exact or withheld, the contact rules, search cost and batch limits.

By hand:
1. `npm run snapshot` (requests go only to www.localhowl.com, 2 s apart, ~120 requests; it stops on any 429/5xx and keeps the last good copy).
2. `npm run price-report`, then `npm test` (the pinned assertions show what changed) and `npm run typecheck`. Check every line the report prints under SERVED and NOT A PAGE. If the report lists a STALE reviewed line, check the new line and update or remove the entry, then update the pinned expectations.
3. Commit, then deploy (below).

## Deploy (Vercel project localhowl-mcp, team johns-projects-a947fdbc)
`vercel deploy --prod --cwd /Users/jrippy/localhowl-mcp --scope johns-projects-a947fdbc` from a linked folder only (check `.vercel/project.json` first).
