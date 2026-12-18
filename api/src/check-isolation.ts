// `npm run db:check-isolation` (CI, after migrating): tenant isolation as the database enforces it. Needs a superuser
// DATABASE_URL, because Postgres skips RLS for superusers: the checks run as a plain role, as production's user is.
// Everything happens in one transaction that is rolled back.
import postgres from "postgres";

// Tables with a tenant_id and no RLS, on purpose: COPY FROM isn't allowed on a table with RLS (ECL results), and these
// three also hold rows of no tenant. A new tenant table must have the policy or be added here with a reason.
const NO_RLS = ["ecl_pd_results", "ecl_lgd_results", "ecl_ead_results", "ecl_loan_summaries", "ecl_run_exceptions", "audit_logs", "files", "outbox"];
const ROLE = "komputy_isolation_check";
class Rollback extends Error {}

void (async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const bad: string[] = [];
  let tables = 0;
  await sql.begin(async (tx) => {
    const all = await tx<{ t: string; rls: boolean; policies: string[] | null }[]>`
      select c.relname as t, c.relrowsecurity and c.relforcerowsecurity as rls,
        (select array_agg(p.qual) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
      where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1`;
    for (const { t, rls, policies } of all) {
      if (NO_RLS.includes(t)) continue;
      tables++;
      const q = policies?.length === 1 ? policies[0] : "";
      if (!rls || !q.includes("app.system") || !q.includes("NULLIF(current_setting('app.tenant_id'")) bad.push(`${t}: no tenant_isolation policy that denies by default`);
    }

    await tx`set local session_replication_role = replica`; // the rows below need no parents
    await tx`insert into workspace_notes (id, tenant_id, body) values ('iso_a', 'iso_tenant_a', 'a'), ('iso_b', 'iso_tenant_b', 'b')`;
    await tx.unsafe(`create role ${ROLE} nosuperuser nobypassrls; grant select, insert, update on workspace_notes to ${ROLE}; set local role ${ROLE}`);
    const seen = async (tenant: string, system: string) => {
      await tx`select set_config('app.tenant_id', ${tenant}, true), set_config('app.system', ${system}, true)`;
      return (await tx<{ id: string }[]>`select id from workspace_notes where id in ('iso_a', 'iso_b') order by id`).map((r) => r.id).join(",");
    };
    const expect = async (what: string, tenant: string, system: string, want: string) => {
      const got = await seen(tenant, system);
      if (got !== want) bad.push(`${what}: saw [${got}], expected [${want}]`);
    };
    const [{ fresh }] = await tx<{ fresh: number }[]>`select count(*)::int as fresh from workspace_notes where id in ('iso_a', 'iso_b')`;
    if (fresh) bad.push(`nothing set at all: saw ${fresh} rows, expected none`);
    await expect("no company", "", "off", "");
    await expect("company A", "iso_tenant_a", "off", "iso_a");
    await expect("company B", "iso_tenant_b", "", "iso_b");
    await expect("system access", "", "on", "iso_a,iso_b");
    await seen("iso_tenant_a", "off");
    const moved = await tx`update workspace_notes set body = 'x' where id = 'iso_b'`;
    if (moved.count) bad.push("company A changed company B's row");
    const wrote = await tx.savepoint((s) => s`insert into workspace_notes (id, tenant_id, body) values ('iso_c', 'iso_tenant_b', 'c')`).then(() => true, () => false);
    if (wrote) bad.push("company A wrote a row for company B");
    throw new Rollback();
  }).catch((e: unknown) => { if (!(e instanceof Rollback)) throw e; });
  await sql.end();
  if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
  console.log(`tenant isolation ok: ${tables} tables deny by default`);
})().catch((e: unknown) => { console.error(e); process.exit(1); });
