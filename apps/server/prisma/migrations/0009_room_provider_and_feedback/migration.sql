-- Phase 6.6 — per-room translator, and "this is wrong" feedback on a translation.
-- Additive only: one column with a default, and one new table. Existing rooms follow the
-- server's provider, so nothing changes for them until the owner picks another one.

ALTER TABLE "rooms" ADD COLUMN "provider" VARCHAR(16) NOT NULL DEFAULT 'default';

CREATE TABLE "translation_reports" (
    "message_id" UUID NOT NULL,
    "target_lang" VARCHAR(10) NOT NULL,
    "reporter_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "translation_reports_pkey" PRIMARY KEY ("message_id", "target_lang", "reporter_id")
);

CREATE INDEX "translation_reports_reporter_id_idx" ON "translation_reports"("reporter_id");

ALTER TABLE "translation_reports" ADD CONSTRAINT "translation_reports_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "translation_reports" ADD CONSTRAINT "translation_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
