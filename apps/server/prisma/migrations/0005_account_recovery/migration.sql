-- Recovery codes: an account can be recovered without email (6.3 follow-up).
-- Additive and nullable; existing accounts simply have no code until they set one.

ALTER TABLE "users" ADD COLUMN "recovery_code_hash" VARCHAR(255);
