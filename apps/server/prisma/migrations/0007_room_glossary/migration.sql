-- Phase 6.2 — a room's own terms (names, product words) are never translated.
-- Additive only: one new table. A term belongs to exactly one room.

CREATE TABLE "room_glossary_terms" (
    "room_id" UUID NOT NULL,
    "term" VARCHAR(60) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_glossary_terms_pkey" PRIMARY KEY ("room_id", "term")
);

ALTER TABLE "room_glossary_terms" ADD CONSTRAINT "room_glossary_terms_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
