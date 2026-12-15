-- IFRS for SMEs: an operating lease that ended early kept expensing rent to its original end date. The engine now stops
-- at the early end, but stored books only change when they are rebuilt: queue a rebuild of exactly those leases, twenty
-- minutes on, when the leases engine is on the new code (see 0029). Month-end then books the difference as a catch-up.
-- Idempotent: the ids are derived from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('sme-operating-ended-early:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
JOIN lease_books b ON b.lease_id = l.id AND b.treatment LIKE 'operating%'
WHERE EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event = 'termination')
ON CONFLICT (id) DO NOTHING;
