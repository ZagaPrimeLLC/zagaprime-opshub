import { q } from './db';
import { SCHEMA } from './entities';
import { createEzraSync } from './ezra-sync-core.mjs';

export { outcome } from './ezra-sync-core.mjs';
export const syncEzraPrs = createEzraSync({ query: q, schema: SCHEMA });

