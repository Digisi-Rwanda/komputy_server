-- Rent due on the day a change takes effect now belongs to the lease as changed (worker domain/engine.py Segment.opens).
-- A new rent from 1 July, paid in advance, used to start with the August payment, and a lease ended from 1 July still
-- paid July's rent. Only rent due at the start of a day is concerned, so queue one rebuild of every lease with such rent
-- and an approved change, twenty minutes on, when the leases engine is on the new code (see 0029). Posted months are
-- trued up by the next month's catch-up lines, a draft journal batch built from the old books reads as stale, and a
-- lease whose journals come out the same stays fresh. Idempotent: ids come from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('change-day-rent:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
WHERE EXISTS (SELECT 1 FROM lease_books b WHERE b.lease_id = l.id)
  AND EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event NOT IN ('initial', 'impairment'))
  AND EXISTS (
    SELECT 1 FROM lease_versions v
    WHERE v.lease_id = l.id AND v.status = 'approved'
      AND (
        v.terms -> 'paymentRule' ->> 'timing' = 'advance'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.terms -> 'manualLines', '[]'::jsonb)) m WHERE m ->> 'endOfDay' = 'false')
      )
  )
ON CONFLICT (id) DO NOTHING;
