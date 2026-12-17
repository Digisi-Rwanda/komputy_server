-- IFRS for SMEs finance subleases: an unguaranteed residual value (20.17(b)). Rulebook only: no stored books change,
-- because no sublease could carry one before.
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000147', r."key", 3, r."framework", r."ref", r."title",
  replace(replace(r."summary",
    $q$Komputy measures no unguaranteed residual value, so it refuses a finance sublease whose rent adds up to no more than that fair value, and adds no initial direct costs (20.18).$q$,
    $q$When the sublease ends before the company's own lease, the preparer gives what the part sublet will be worth when it comes back, its unguaranteed residual value (20.17(b)); the rate then makes the rent and that value together worth the fair value. When the sublease runs to the end of the company's own lease nothing comes back to it and there is none. A finance sublease whose rent and residual value add up to no more than its fair value is refused (the rate would be nil or less). Komputy adds no initial direct costs (20.18). The 20.5(d) test compares the rent alone, at the rate implicit in the sublease, with the fair value.$q$),
    $q$A finance sublease that ends early gives the asset back at the net investment then,$q$,
    $q$The day after a finance sublease ends, what is left of the receivable, its residual value, becomes the asset again and is depreciated over what is left of the company's own lease. One that ends early gives the asset back at the net investment then,$q$),
  r."params", r."applies", 'amend', r."effective_from", 'approved', r."source", now()
FROM "ifrs_rules" r WHERE r."key" = 'sme_subleases' AND r."version" = 2
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "ifrs_rules" ("id","key","version","framework","ref","title","summary","params","applies","change","effective_from","status","source","approved_at")
SELECT 'RULE0000000000000000000148', r."key", 5, r."framework", r."ref", r."title",
  replace(r."summary",
    $q$the unguaranteed residual values, the allowance for uncollectable payments and the contingent rent recognised as income, which Komputy records as nil;$q$,
    $q$the unguaranteed residual values accruing to the company, undiscounted and at present value; the allowance for uncollectable payments and the contingent rent recognised as income, which Komputy records as nil;$q$),
  r."params", r."applies", 'amend', r."effective_from", 'approved', r."source", now()
FROM "ifrs_rules" r WHERE r."key" = 'sme_disclosures' AND r."version" = 4
ON CONFLICT DO NOTHING;
