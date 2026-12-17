-- Sale and leaseback: a transfer that wasn't a sale can now end early (IFRS 16.103 with IFRS 9.3.3.1), and under IFRS
-- for SMEs a repurchase price makes the transfer a loan (23.51), the leaseback's class can change (20.8), and what is
-- still deferred follows a change to the term. Rulebook only.
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000149', r."key", 6, r."framework", r."ref", r."title",
  replace(r."summary",
    $q$Komputy doesn't test whether the change is substantial enough to be a new liability at a new market rate (3.3.2), and it doesn't record such a transfer ending early, because the asset then is either kept or sold and its book value isn't in Komputy.$q$,
    $q$Komputy doesn't test whether the change is substantial enough to be a new liability at a new market rate (3.3.2). When such a transfer ends early, the liability is extinguished: what was still owed less what is paid to end it goes to profit or loss (IFRS 9.3.3.1 and 3.3.3). The preparer says what happened to the asset. Kept, it stays in property, plant and equipment as it was. Taken by the buyer, it is sold that day: it leaves the books at the carrying amount the preparer gives, in the company's own currency at the rate on the day for a lease in another currency, and the difference is the gain or loss on the sale.$q$),
  r."params", r."applies", 'amend', r."effective_from", 'approved', r."source", now()
FROM "ifrs_rules" r WHERE r."key" = 'sale_and_leaseback' AND r."version" = 5
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000150', r."key", 2, r."framework", r."ref", r."title",
  replace(r."summary",
    $q$and refuses a repurchase price.$q$,
    $q$and treats a price the company must or can pay to buy the asset back as keeping control of it (23.51): nothing is sold and nothing is leased, the asset stays in property, plant and equipment, and the proceeds are a loan repaid by the rent and the repurchase price at their effective interest rate (Section 11), booked as IFRS 16.103 books a transfer that isn't a sale. A later change of the leaseback's class (20.8) leaves the profit as it was measured at the sale, with the class it had then; a change that moves the end of the lease spreads what is still deferred over the term as it now stands, and a lease that ends early releases the rest that month. Section 20 says neither: Komputy reads both from the deferral being over the lease term.$q$),
  r."params", r."applies", 'amend', r."effective_from", 'approved', r."source", now()
FROM "ifrs_rules" r WHERE r."key" = 'sme_sale_and_leaseback' AND r."version" = 1
ON CONFLICT DO NOTHING;
