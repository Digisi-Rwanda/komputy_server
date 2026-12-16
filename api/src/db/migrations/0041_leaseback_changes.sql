-- A sale and leaseback that changes after it starts. Rule v5: what happens to the buyer's financing when the rent no
-- longer pays it (IFRS 9.3.3.1, 3.3.3, B5.4.6), and changes to a leaseback that is expensed (they were refused).
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000144', r."key", 5, r."framework", r."ref" || '; IFRS 9.3.3.1, 3.3.3, B5.4.6', r."title",
  r."summary" || $q$ Changes after the start: the financing goes on as fixed at commencement for as long as the rent still pays it. When the leaseback ends early, is shortened, or its rent falls below the financing's part of it, the payments that fall away repay nothing any more: that part of the liability is extinguished and its carrying amount goes to profit or loss (IFRS 9.3.3.1 and 3.3.3). When the transfer is not a sale every payment repays the proceeds, so a new rent or term changes the financial liability and never creates a lease: it is remeasured at its original effective interest rate, with the difference in profit or loss (IFRS 9 B5.4.6); Komputy doesn't test whether the change is substantial enough to be a new liability at a new market rate (3.3.2), and it doesn't record such a transfer ending early, because the asset then is either kept or sold and its book value isn't in Komputy. An expensed leaseback that changes: what is expensed stays, and the rent still due and the amount still deferred are spread over the term that is left; ended early, both go to the lease expense that month. One that no longer qualifies to be expensed goes onto the balance sheet as a new lease from that day (7), and the amount still deferred becomes part of the right-of-use asset, as 100(a) has it for a leaseback that starts there. The Standard doesn't say this in terms: it follows from applying 7 and 100(a) together.$q$,
  r."params", r."applies", 'amend', r."effective_from", 'approved',
  r."source" || '; changes to the financing: IFRS 9 as issued by the IASB, 2026 edition', now()
FROM "ifrs_rules" r WHERE r."key" = 'sale_and_leaseback' AND r."version" = 4
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- A leaseback that ended early or was shortened had the rest of the financing booked as paid to the buyer, and one that
-- was not a sale got a right-of-use asset when its rent changed. Queue one rebuild of every changed leaseback, twenty
-- minutes on, when the leases engine is on the new code (see 0029). Posted months are trued up by the next month's
-- catch-up lines, and a lease whose journals come out the same stays fresh. Idempotent: ids come from the lease.
INSERT INTO outbox (id, tenant_id, type, queue, payload, run_at)
SELECT upper(substr(md5('leaseback-changes:' || l.id), 1, 26)), l.tenant_id, 'leases.calculate', 'leases',
       jsonb_build_object('mode', 'books', 'leaseId', l.id, 'tenantId', l.tenant_id, 'versionId', NULL, 'requestedBy', NULL),
       now() + interval '20 minutes'
FROM leases l
WHERE EXISTS (SELECT 1 FROM lease_books b WHERE b.lease_id = l.id)
  AND EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event = 'initial' AND v.terms -> 'saleLeaseback' ->> 'isSale' IS NOT NULL)
  AND EXISTS (SELECT 1 FROM lease_versions v WHERE v.lease_id = l.id AND v.status = 'approved' AND v.event IN ('modification', 'term', 'index', 'termination'))
ON CONFLICT (id) DO NOTHING;
