/**
 * Passphrase hashing (ADR-018, Phase 6.3).
 *
 * `scrypt` from `node:crypto` — no dependency, no native build. Parameters travel with
 * the hash, so the cost can be raised later without invalidating existing rows.
 *
 * Format: `scrypt$N$r$p$<salt base64>$<hash base64>`.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

/** Cost ≈ 60–100 ms on a laptop; high enough to make guessing expensive. */
const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const PREFIX = 'scrypt';
const MAX_MEM = 64 * 1024 * 1024;

/** A hash that no passphrase matches, so an unknown handle still costs one scrypt. */
export const DUMMY_HASH = [
  PREFIX,
  N,
  R,
  P,
  Buffer.alloc(SALT_BYTES).toString('base64'),
  Buffer.alloc(KEY_LENGTH).toString('base64'),
].join('$');

function derive(
  passphrase: string,
  salt: Buffer,
  keyLength: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      passphrase.normalize('NFKC'),
      salt,
      keyLength,
      { ...params, maxmem: MAX_MEM },
      (error, derived) => {
        if (error !== null) reject(error);
        else resolve(derived);
      },
    );
  });
}

export async function hashPassphrase(passphrase: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await derive(passphrase, salt, KEY_LENGTH, { N, r: R, p: P });
  return [PREFIX, N, R, P, salt.toString('base64'), derived.toString('base64')].join('$');
}

/**
 * Constant-time comparison of the derived key. A malformed stored value is a failed
 * match, never an exception that could leak the row's shape.
 */
export async function verifyPassphrase(passphrase: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== PREFIX) return false;

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const expected = Buffer.from(parts[5] ?? '', 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;

  try {
    const derived = await derive(passphrase, salt, expected.length, { N: n, r, p });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
