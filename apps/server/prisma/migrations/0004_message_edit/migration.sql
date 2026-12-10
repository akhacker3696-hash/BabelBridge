-- Phase 6.4 — an author may replace their own message text.
-- Additive only: one nullable column, no backfill, no index (message reads are by id/seq).

ALTER TABLE "messages" ADD COLUMN "edited_at" TIMESTAMP(3);
