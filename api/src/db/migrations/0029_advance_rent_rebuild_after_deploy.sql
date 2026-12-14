-- 0028 queued its rebuilds the moment the backend migrated, and the leases engine deploys separately: one picked up
-- before the engine was on the new code would rebuild the books exactly as before. Queue the same rebuilds again,
-- twenty minutes later (the relay sends a row once run_at has passed), when every service is on the new code. A
-- rebuild is deterministic, so running one twice changes nothing; a draft batch stays fresh unless the journals moved.
-- Idempotent: the ids are derived from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('advance-rent-due-month-after-deploy:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
WHERE EXISTS (SELECT 1 FROM lease_books b WHERE b.lease_id = l.id)
  AND EXISTS (
    SELECT 1 FROM lease_versions v
    WHERE v.lease_id = l.id AND v.status = 'approved'
      AND (
        v.terms -> 'paymentRule' ->> 'timing' = 'advance'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.terms -> 'manualLines', '[]'::jsonb)) m WHERE m ->> 'endOfDay' = 'false')
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.terms -> 'subleases', '[]'::jsonb)) s WHERE s ->> 'timing' = 'advance')
      )
  )
ON CONFLICT (id) DO NOTHING;
