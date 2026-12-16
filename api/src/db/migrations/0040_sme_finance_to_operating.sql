-- IFRS for SMEs 20.8: a finance lease whose terms the two sides change can be an operating lease from that date.
-- Rule: finance or operating lease v3 (the percentages stay those of v1).
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000143', r."key", 3, r."framework", r."ref", r."title",
  replace(r."summary", $q$ Komputy doesn't book a finance lease that becomes an operating lease, or a sale and leaseback that changes class.$q$,
    $q$ A finance lease that becomes an operating lease comes off the balance sheet that day: the asset and what is owed are derecognised, the difference is a gain or loss (11.36-11.38, 17.27-17.30), and the payments still to be made are expensed over the term that is left. What was recorded until then stays, and a provision for putting the asset back goes on as before. Komputy books one change of class per lease, and none for a sale and leaseback.$q$),
  r."params", r."applies", 'amend', r."effective_from", 'approved',
  'Komputy rulebook, from Sections 11, 17 and 20 of the IFRS for SMEs Standard (2015; Section 20 unchanged in the 2025 third edition), with paragraph 20.8 as explained in the IFRS Foundation''s Module 20 supporting material (version 2019-01): the revised agreement is a new agreement over its term, and either class can become the other. Neither says how to take a finance lease off the books; the derecognition follows Sections 11 and 17', now()
FROM "ifrs_rules" r WHERE r."key" = 'sme_lease_classification' AND r."version" = 2
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The suggestion is stored with the books: queue a rebuild of the changed finance leases of companies on IFRS for SMEs,
-- twenty minutes on, when the leases engine is on the new code (see 0029). Their figures don't change. Idempotent.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('sme-finance-to-operating:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
JOIN lease_books b ON b.lease_id = l.id AND b.treatment = 'capitalised'
WHERE EXISTS (SELECT 1 FROM lease_entities e WHERE e.tenant_id = l.tenant_id AND e.framework = 'SMES')
  AND EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event IN ('modification', 'term'))
ON CONFLICT (id) DO NOTHING;
