-- Phase 6.5 — moderation: a mute flag on membership, and a flag per member per message.
-- Additive only: one nullable column and one new table. Existing members start unmuted.

ALTER TABLE "room_members" ADD COLUMN "muted_at" TIMESTAMP(3);

CREATE TABLE "message_reports" (
    "message_id" UUID NOT NULL,
    "reporter_id" UUID NOT NULL,
    "reason" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_reports_pkey" PRIMARY KEY ("message_id", "reporter_id")
);

CREATE INDEX "message_reports_reporter_id_idx" ON "message_reports"("reporter_id");

ALTER TABLE "message_reports" ADD CONSTRAINT "message_reports_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_reports" ADD CONSTRAINT "message_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
