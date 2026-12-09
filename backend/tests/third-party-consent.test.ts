import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { AI_CONSENT_TEXT_VERSION, MemoryAiConsentRecords, consentAllowsTransfer } from '../src/privacy/ai-consent-record.js';
import { allowsThirdPartyTransfer, bindAiConsentToServer, refuseWithoutThirdPartyConsent } from '../src/privacy/third-party-consent.js';

describe('third-party AI consent', () => {
  it('refuses a missing or revoked header when enforcement is on', () => {
    expect(allowsThirdPartyTransfer(undefined, true)).toBe(false);
    expect(allowsThirdPartyTransfer('0', true)).toBe(false);
    expect(allowsThirdPartyTransfer('1', true)).toBe(true);
  });

  it('still refuses an explicit revoke when enforcement is off', () => {
    expect(allowsThirdPartyTransfer(undefined, false)).toBe(true);
    expect(allowsThirdPartyTransfer('0', false)).toBe(false);
  });

  it('ignores a forged consent header and follows the server record', async () => {
    const records = new MemoryAiConsentRecords();
    // G10F-CONSENT-HARDENING: the store is bound to one Fastify instance, not a module global.
    const server = Fastify();
    bindAiConsentToServer(server, { records, locked: false });
    const sent: number[] = [];
    const codes: string[] = [];
    const reply = {
      code(status: number) {
        sent.push(status);
        return this;
      },
      async send(body: { error?: { code?: string } }) {
        codes.push(body.error?.code ?? '');
        return undefined;
      },
    };
    const request = {
      identityKey: 'owner-a',
      headers: { 'x-oracly-ai-consent': '1' },
      server,
    };
    expect(consentAllowsTransfer(null, 'owner-a')).toBe(false);
    expect(await refuseWithoutThirdPartyConsent(request as never, reply as never)).toBe(true);
    await records.save({
      ownerUid: 'owner-a',
      allowed: true,
      textVersion: AI_CONSENT_TEXT_VERSION,
      updatedAtMs: 5,
    });
    expect(await refuseWithoutThirdPartyConsent(request as never, reply as never)).toBe(false);
    await records.save({
      ownerUid: 'owner-a',
      allowed: false,
      textVersion: AI_CONSENT_TEXT_VERSION,
      updatedAtMs: 6,
    });
    expect(await refuseWithoutThirdPartyConsent(request as never, reply as never)).toBe(true);
    expect(consentAllowsTransfer(await records.get('owner-b'), 'owner-b')).toBe(false);
    expect(sent.every((status) => status === 403)).toBe(true);
    expect(codes.every((code) => code === 'ai_consent_required')).toBe(true);
    await server.close();
  });
});
