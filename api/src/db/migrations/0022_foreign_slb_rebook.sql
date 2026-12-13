-- Foreign-currency sale and leaseback: the sale is now translated at the rate on its date (IAS 21.21), the rate the user
-- gives, instead of that month's average. The engine tags the sale's lines with it, but a lease's stored journals only
-- change when its schedule is rebuilt, so queue one rebuild (leases.calculate, mode books) for every approved lease that
-- carries a sale-date rate. The outbox relay turns each row into the job. Idempotent: the ids are derived from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload)
SELECT upper(substr(md5('slb-spot-rebook:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL)
FROM leases l
WHERE EXISTS (SELECT 1 FROM lease_books b WHERE b.lease_id = l.id)
  AND EXISTS (
    SELECT 1 FROM lease_versions v
    WHERE v.lease_id = l.id AND v.status = 'approved'
      AND coalesce(v.terms -> 'saleLeaseback' ->> 'carryingRate', '') NOT IN ('', '0')
  )
ON CONFLICT (id) DO NOTHING;
