import { describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { AppError } from '@babelbridge/shared';
import { GUEST_TOKEN_TTL_SECONDS, createTokenService } from '../src/auth/tokens.js';

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const user = { id: '6f1c2a10-8f5e-4b8e-9c1a-1f2b3c4d5e6f', displayName: 'Mira', language: 'pt-BR', isGuest: true };

/** T-AUTH-01 */
describe('guest tokens', () => {
  it('signs a token the same service can verify, with a 24 h lifetime', async () => {
    const tokens = createTokenService(SECRET);
    const issued = await tokens.sign(user);

    const decoded = await tokens.verify(issued.token);
    expect(decoded).toEqual(user);

    const ttlSeconds = (issued.expiresAt.getTime() - Date.now()) / 1000;
    expect(ttlSeconds).toBeGreaterThan(GUEST_TOKEN_TTL_SECONDS - 10);
    expect(ttlSeconds).toBeLessThanOrEqual(GUEST_TOKEN_TTL_SECONDS);
  });

  it('rejects a token signed with another secret', async () => {
    const issued = await createTokenService(SECRET).sign(user);
    const other = createTokenService('another-secret-0123456789abcdef01234567');

    await expect(other.verify(issued.token)).rejects.toMatchObject({ code: 'AUTH_INVALID' });
  });

  /** T-AUTH-03: `alg:none` must never be accepted. */
  it('rejects an unsigned alg:none token', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: user.id,
        name: 'Mira',
        lang: 'pt-BR',
        isGuest: true,
        iss: 'babelbridge',
        aud: 'babelbridge-app',
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    ).toString('base64url');

    await expect(createTokenService(SECRET).verify(`${header}.${payload}.`)).rejects.toMatchObject({
      code: 'AUTH_INVALID',
    });
  });

  /** T-AUTH-02 */
  it('reports AUTH_EXPIRED for an expired token', async () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    const expired = await new SignJWT({ name: 'Mira', lang: 'pt-BR', isGuest: true })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer('babelbridge')
      .setAudience('babelbridge-app')
      .setIssuedAt(past - 60)
      .setExpirationTime(past)
      .sign(new TextEncoder().encode(SECRET));

    await expect(createTokenService(SECRET).verify(expired)).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
    });
  });

  it('reports AUTH_REQUIRED when no token was sent', async () => {
    await expect(createTokenService(SECRET).verify('')).rejects.toBeInstanceOf(AppError);
    await expect(createTokenService(SECRET).verify('  ')).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });

  it('rejects a structurally valid token with unknown language claims', async () => {
    const issuer = createTokenService(SECRET);
    const forged = await new SignJWT({ name: 'Mira', lang: 'xx', isGuest: true })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer('babelbridge')
      .setAudience('babelbridge-app')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));

    await expect(issuer.verify(forged)).rejects.toMatchObject({ code: 'AUTH_INVALID' });
  });
});
