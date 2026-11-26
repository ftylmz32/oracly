import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type RitualRewardKind = 'coffee' | 'palm';

type Claim = {
  v: 2;
  purpose: 'ritual';
  owner: string;
  kind: RitualRewardKind;
  attempt: string;
  exp: number;
  nonce: string;
};

const ATTEMPT = /^[a-f0-9]{24}$/;

/** Separate from the gem claim (`v: 1`). A gem token cannot open a reading. */
export class RitualRewardClaims {
  constructor(private readonly secret: string, private readonly ttlMs = 10 * 60_000) {}

  get configured(): boolean { return this.secret.length >= 32; }

  issue(input: { owner: string; kind: RitualRewardKind; attempt: string }, nowMs: number): { customData: string; expiresAtMs: number } {
    if (!this.configured || !input.owner || !ATTEMPT.test(input.attempt)) throw new Error('reward_claim_unconfigured');
    const claim: Claim = {
      v: 2,
      purpose: 'ritual',
      owner: input.owner,
      kind: input.kind,
      attempt: input.attempt,
      exp: nowMs + this.ttlMs,
      nonce: randomBytes(12).toString('hex'),
    };
    const payload = Buffer.from(JSON.stringify(claim)).toString('base64url');
    return { customData: `${payload}.${this.sign(payload)}`, expiresAtMs: claim.exp };
  }

  verify(token: string, nowMs: number): Claim | null {
    if (!this.configured || token.length > 1600) return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra) return null;
    const expected = this.sign(payload);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Claim>;
      if (value.v !== 2 || value.purpose !== 'ritual' || typeof value.owner !== 'string' || !value.owner) return null;
      if (value.kind !== 'coffee' && value.kind !== 'palm') return null;
      if (typeof value.attempt !== 'string' || !ATTEMPT.test(value.attempt)) return null;
      if (typeof value.exp !== 'number' || value.exp < nowMs || value.exp > nowMs + this.ttlMs + 5000) return null;
      if (typeof value.nonce !== 'string' || value.nonce.length < 16) return null;
      return value as Claim;
    } catch { return null; }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}

export function newRitualAttemptId(): string {
  return randomBytes(12).toString('hex');
}
