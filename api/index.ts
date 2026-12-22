/**
 * Vercel Function entry (Node.js runtime, Web-standard fetch handler).
 * vercel.json rewrites /mcp, /mcp/, /mcp/server-card, /status.json and every
 * unknown path here; the router in src/app.ts answers by path.
 */

import { createApp } from '../src/app.js';
import { loadSnapshot } from '../src/data.js';
import { buildModel } from '../src/model.js';

const app = createApp({ model: buildModel(loadSnapshot()) });

export default { fetch: app.fetch };
