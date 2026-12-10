-- Phase 6.7 — read state per membership.
-- Additive and constant-defaulted, so it is safe on a live table (docs/07 §7).
ALTER TABLE "room_members" ADD COLUMN "last_read_seq" BIGINT NOT NULL DEFAULT 0;
