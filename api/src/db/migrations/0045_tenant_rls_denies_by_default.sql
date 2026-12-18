-- Tenant isolation that shows nothing by default. Until now a transaction with no app.tenant_id saw every company's
-- rows, so one forgotten setting could show one company's data to another. Now it sees none: cross-company work (crons,
-- the staff console, sign-in, migrations, the seed) asks for it with app.system = 'on', set by TxService.runAsSystem
-- (API) and system_tx (workers). Ship the code that sets it BEFORE this migration.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'tenant_isolation' LOOP
    EXECUTE format('ALTER POLICY tenant_isolation ON %I USING (current_setting(''app.system'', true) = ''on'' OR tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "ecl_exports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "ecl_exports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "ecl_exports" USING (current_setting('app.system', true) = 'on' OR tenant_id = nullif(current_setting('app.tenant_id', true), ''));
