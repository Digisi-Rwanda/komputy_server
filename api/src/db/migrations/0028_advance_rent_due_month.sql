-- A payment now belongs to the month it is due (worker domain/engine.py pos). Rent in advance due on the 1st used to land
-- in the month before, because it shares an instant with that month's end; so did a manual line due at the start of a
-- day and a sublease's rent received in advance. Totals and the liability at commencement do not change, but the
-- monthly payments, interest and closing balances of those leases do, so queue one rebuild (leases.calculate, mode
-- books) for every lease that has any such payment. Posted months are trued up by the next month's catch-up lines and a
-- draft journal batch built from the old books reads as stale. A lease whose journals come out unchanged stays fresh.
-- Idempotent: the ids are derived from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload)
SELECT upper(substr(md5('advance-rent-due-month:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL)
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
