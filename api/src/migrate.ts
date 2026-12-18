// `npm run db:migrate` (tsx) and `node dist/migrate.js` (prod): applies src/db/migrations (tsup copies them to dist/migrations).
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

void (async () => {
  const url = process.env.DATABASE_URL ?? "postgres://komputy:komputy@localhost:5450/komputy";
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  await sql`select set_config('app.system', 'on', false)`; // a migration may change every tenant's rows (RLS shows none by default)
  const dir = __filename.endsWith(".ts") ? join(__dirname, "db/migrations") : join(__dirname, "migrations");
  await migrate(drizzle(sql), { migrationsFolder: dir });
  await sql.end();
  console.log("migrations applied");
})().catch((e: unknown) => { console.error(e); process.exit(1); });
