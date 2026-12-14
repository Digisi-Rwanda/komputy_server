-- Posted balances are what the next journal batch compares the books with (books through P less posted through P-1).
-- A realised exchange difference on payment (kind fx_paid, written when a batch is approved) is never in the books, so
-- counting it as posted made the next month reverse it as a catch up. Lock no longer counts such lines; this takes out
-- the ones already counted: those of period batches whose month is locked (reopening removed the others). Where a later
-- month already reversed one, the next batch puts it back, so the GL ends up holding each difference once.
UPDATE "lease_posted_balances" pb SET "amount" = pb."amount" - x.s
FROM (
  SELECT jl."lease_id", jl."account", SUM(jl."debit" - jl."credit") AS s
  FROM "lease_journal_lines" jl
  JOIN "lease_journal_batches" jb ON jb."id" = jl."batch_id"
  JOIN "lease_periods" p ON p."tenant_id" = jb."tenant_id" AND p."key" = jb."period" AND p."status" = 'locked'
  WHERE jl."kind" = 'fx_paid' AND jb."type" = 'period' AND jb."status" = 'posted'
  GROUP BY jl."lease_id", jl."account"
) x
WHERE pb."lease_id" = x."lease_id" AND pb."account" = x."account";
