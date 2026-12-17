/**
 * Client-IP derivation for per-IP limits (05-SECURITY C-08, C-18).
 *
 * X-Forwarded-For is attacker-controlled unless the request came through a trusted
 * proxy. With `trustProxy = 0` the socket address wins, so a direct client cannot
 * spoof its way into a fresh allowance. With N trusted hops, the address is the Nth
 * entry from the right (the one the outermost trusted proxy appended), which ignores
 * anything the client prepended.
 */
export function clientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: number,
): string {
  const remote = remoteAddress !== undefined && remoteAddress !== '' ? remoteAddress : 'unknown';
  if (trustProxy <= 0) return remote;

  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const forwarded = header
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .reverse();
  const chain = [remote, ...forwarded];
  const index = Math.min(trustProxy, chain.length - 1);
  return chain[index] ?? remote;
}
