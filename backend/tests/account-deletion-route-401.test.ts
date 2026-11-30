import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { AccountDeletedError } from '../src/account/deletion-barrier.js';
import type { AiConsentRecord, AiConsentRecords } from '../src/privacy/ai-consent-record.js';
import type { BillingAccountTagRow, BillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { signHs256, testConfig } from './helpers.js';

/**
 * E-06 — the consent and Play account-tag routes answer 401 for a deleted
 * account (direct or wrapped AccountDeletedError) and keep every other
 * outcome unchanged. In-process Fastify inject only; fake stores.
 */
const SECRET = 'unit-test-jwt-secret';
const auth = { authorization: `Bearer ${signHs256(SECRET, { sub: 'route-user-1' })}`, 'content-type': 'application/json' };

class ScriptedConsent implements AiConsentRecords {
  saved: AiConsentRecord[] = [];
  constructor(private readonly failure: unknown = null) {}
  async get(): Promise<AiConsentRecord | null> { return null; }
  async save(record: AiConsentRecord): Promise<void> {
    if (this.failure) throw this.failure;
    this.saved.push(record);
  }
}

class ScriptedTags implements BillingAccountTagStore {
  remembered: BillingAccountTagRow[] = [];
  constructor(private readonly failure: unknown = null) {}
  async remember(row: BillingAccountTagRow): Promise<void> {
    if (this.failure) throw this.failure;
    this.remembered.push(row);
  }
  async lookup(): Promise<BillingAccountTagRow | null> { return null; }
}

let app: FastifyInstance | null = null;
afterEach(async () => { await app?.close(); app = null; });

async function server(consent: AiConsentRecords, tags: BillingAccountTagStore) {
  app = await buildServer({
    config: testConfig({ AI_JWT_SECRET: SECRET }),
    logger: false,
    aiConsentRecords: consent,
    billingAccountTags: tags,
  });
  return app;
}

const deleted = new AccountDeletedError();
const wrapped = new Error('transaction_failed', { cause: new AccountDeletedError() });

describe('POST /v1/privacy/ai-consent', () => {
  for (const [label, failure] of [['direct', deleted], ['wrapped', wrapped]] as const) {
    it(`answers 401 for a deleted account (${label} error)`, async () => {
      const consent = new ScriptedConsent(failure);
      const res = await (await server(consent, new ScriptedTags())).inject({
        method: 'POST', url: '/v1/privacy/ai-consent', headers: auth, payload: { allowed: true },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error?.code ?? res.json().code).toBe('unauthorized');
      expect(res.body).not.toContain('route-user-1');
      expect(consent.saved).toHaveLength(0);
    });
  }

  it('keeps a live account at 200', async () => {
    const consent = new ScriptedConsent();
    const res = await (await server(consent, new ScriptedTags())).inject({
      method: 'POST', url: '/v1/privacy/ai-consent', headers: auth, payload: { allowed: true },
    });
    expect(res.statusCode).toBe(200);
    expect(consent.saved).toHaveLength(1);
  });

  it('does not turn an unrelated storage failure into 401', async () => {
    const res = await (await server(new ScriptedConsent(new Error('firestore_unavailable')), new ScriptedTags())).inject({
      method: 'POST', url: '/v1/privacy/ai-consent', headers: auth, payload: { allowed: true },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('firestore_unavailable');
  });
});

describe('POST /v1/billing/account-tag', () => {
  for (const [label, failure] of [['direct', deleted], ['wrapped', wrapped]] as const) {
    it(`answers 401 for a deleted account (${label} error)`, async () => {
      const tags = new ScriptedTags(failure);
      const res = await (await server(new ScriptedConsent(), tags)).inject({
        method: 'POST', url: '/v1/billing/account-tag', headers: auth, payload: {},
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error?.code ?? res.json().code).toBe('unauthorized');
      expect(res.body).not.toContain('route-user-1');
      expect(tags.remembered).toHaveLength(0);
    });
  }

  it('keeps a live account at 200 with its tag', async () => {
    const tags = new ScriptedTags();
    const res = await (await server(new ScriptedConsent(), tags)).inject({
      method: 'POST', url: '/v1/billing/account-tag', headers: auth, payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().androidTag).toBe('string');
    expect(tags.remembered).toHaveLength(1);
  });

  it('does not turn an unrelated storage failure into 401', async () => {
    const res = await (await server(new ScriptedConsent(), new ScriptedTags(new Error('firestore_unavailable')))).inject({
      method: 'POST', url: '/v1/billing/account-tag', headers: auth, payload: {},
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('firestore_unavailable');
  });
});
