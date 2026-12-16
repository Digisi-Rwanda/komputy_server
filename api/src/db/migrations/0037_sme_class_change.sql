-- IFRS for SMEs 20.8: an operating lease whose terms the two sides change can be a finance lease from that date.
-- Rule: finance or operating lease v2 (the percentages stay those of v1).
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000140', r."key", 2, r."framework", '20.4-20.8', r."title",
  r."summary" || $q$ The class is decided at the start and looked at again only when the two sides agree to change the terms, other than by simply renewing (20.8); a change of circumstances or an index rise isn't one. The revised agreement is then a new agreement over its term: Komputy compares what is left of the term with what is left of the asset's life, and what is left to pay with its fair value on that day, and suggests the class. The books follow only a reviewer's decision. An operating lease that becomes a finance lease stops being expensed as rent that day: the payments still to be made go onto the balance sheet at the fair value or, if lower, their present value at the company's rate on that day, and any rent paid ahead or still owed goes into the asset. What is already expensed stays. Komputy doesn't book a finance lease that becomes an operating lease, or a sale and leaseback that changes class.$q$,
  r."params", r."applies", 'amend', r."effective_from", 'approved',
  'Komputy rulebook, from Section 20 of the IFRS for SMEs Standard (2015; unchanged in the 2025 third edition), as reproduced in the IFRS Foundation''s Module 20 supporting material (version 2019-01), paragraph 20.8 with its notes and Example 19', now()
FROM "ifrs_rules" r WHERE r."key" = 'sme_lease_classification' AND r."version" = 1
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The suggestion is stored with the books: queue a rebuild of the changed operating leases, twenty minutes on, when the
-- leases engine is on the new code (see 0029). Their figures don't change. Idempotent: ids come from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('sme-class-change:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
JOIN lease_books b ON b.lease_id = l.id AND b.treatment LIKE 'operating%'
WHERE EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event IN ('modification', 'term'))
ON CONFLICT (id) DO NOTHING;
