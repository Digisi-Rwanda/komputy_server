-- The last eight tables with a tenant_id get the rule of 0045: a company sees only its own rows, and nothing shows when
-- no company is set. Ship BEFORE this: result tables loaded through a temporary table (COPY FROM is refused here), the
-- outbox relay, health and crons reading as system, and the audit chain read through audit_chain_head (0046).
DO $$
DECLARE
  t text;
  mine constant text := 'current_setting(''app.system'', true) = ''on'' OR tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')';
BEGIN
  FOREACH t IN ARRAY ARRAY['ecl_pd_results', 'ecl_lgd_results', 'ecl_ead_results', 'ecl_loan_summaries', 'ecl_run_exceptions', 'files'] LOOP
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (%s)', t, mine);
  END LOOP;
  -- These also take rows of no company (sign-ins, mail jobs), which a company's transaction may add but never read.
  FOREACH t IN ARRAY ARRAY['audit_logs', 'outbox'] LOOP
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (%s) WITH CHECK (%s OR tenant_id IS NULL)', t, mine, mine);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['ecl_pd_results', 'ecl_lgd_results', 'ecl_ead_results', 'ecl_loan_summaries', 'ecl_run_exceptions', 'files', 'audit_logs', 'outbox'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
