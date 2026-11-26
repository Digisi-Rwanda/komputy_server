// `make seed` / `npm run db:seed`: demo world (src/db/seed/seed.ts). Runs as system (no app.tenant_id: RLS passes all rows).
import { createDb } from "./core/db/db";
import { seed } from "./db/seed/seed";

void (async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("seed: DATABASE_URL is required");
  const db = createDb(url, 2);
  await seed(db);
  process.exit(0);
})().catch((e: unknown) => { console.error(e); process.exit(1); });
