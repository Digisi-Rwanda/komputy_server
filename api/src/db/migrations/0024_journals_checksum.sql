-- A draft journal batch records what it was generated from. A books rebuild that keeps the approved chain (an engine
-- fix, a framework change, migration 0022) changes the journals, so the batch checksum now includes this hash.
-- Existing draft batches read as out of date once and need Regenerate.
ALTER TABLE "lease_books" ADD COLUMN "journals_checksum" varchar(32) GENERATED ALWAYS AS (md5(journals::text)) STORED NOT NULL;