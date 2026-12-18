-- The last link of the audit chain, whichever company wrote it. Every audit row is chained to the one before it, so a
-- company's transaction has to read another company's last link; this hands over only its number and hash. First step
-- towards the rule of 0045 on audit_logs (next migration): ship the code that calls it BEFORE that one.
-- Takes the chain lock first, held until commit, and puts app.system back as it was.
CREATE FUNCTION audit_chain_head(OUT seq bigint, OUT hash text) LANGUAGE plpgsql AS $$
DECLARE before text := coalesce(current_setting('app.system', true), '');
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('audit_logs_chain'));
  PERFORM set_config('app.system', 'on', true);
  SELECT a.chain_seq, a.chain_hash INTO seq, hash FROM audit_logs a WHERE a.chain_seq IS NOT NULL ORDER BY a.chain_seq DESC LIMIT 1;
  PERFORM set_config('app.system', before, true);
END $$;
