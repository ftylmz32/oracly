/** Play `obfuscatedExternalAccountId` on a verified purchase resource. */
export function readPlayAccountTag(body: Record<string, unknown>): string | null {
  const direct = text(body.obfuscatedExternalAccountId);
  if (direct) return direct;
  const ids = body.externalAccountIdentifiers;
  if (!ids || typeof ids !== 'object') return null;
  return text((ids as Record<string, unknown>).obfuscatedExternalAccountId);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}
