-- Phase 6.3 (ADR-018) — passphrase accounts and revocable sessions.
-- Additive only: nullable columns on a live table, one new table, no backfill.

ALTER TABLE "users" ADD COLUMN "handle" VARCHAR(32);
ALTER TABLE "users" ADD COLUMN "passphrase_hash" VARCHAR(255);
CREATE UNIQUE INDEX "users_handle_key" ON "users"("handle");

CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sessions_user_id_revoked_at_idx" ON "sessions"("user_id", "revoked_at");

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
