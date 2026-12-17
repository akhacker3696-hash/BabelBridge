-- Phase 6.4 gap — keep every earlier version of an edited message.
-- Additive only: one new table. The current text stays on `messages.text`.
-- ON DELETE CASCADE: a deleted message takes its history with it (FR-38).

CREATE TABLE "message_edits" (
    "id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "edited_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "message_edits_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "message_edits_message_id_edited_at_idx" ON "message_edits"("message_id", "edited_at");

ALTER TABLE "message_edits" ADD CONSTRAINT "message_edits_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
