/**
 * D-220 Z3 — production-wiring review port contract (PO D-220 §2).
 *
 * src/reading/production-wiring.ts no longer imports the review implementations; the real
 * ones are bound only in src/index.ts (composition root, not loaded here). This file proves
 * the contract with a TEST-ONLY port (never used by production):
 *  - missing / malformed port → throws before any wiring is built (fail-closed, no default);
 *  - without a durable Firestore client, createReviewAccess is NOT called (reviewAccess null,
 *    exactly as before) and createPremiumGuard is called once with (purchase guard, null,
 *    config, clock); its result is the wiring's soulmateEntitlement.
 * What it does NOT prove: that src/index.ts binds the real classes with the same arguments
 * (index.ts imports the review modules and stays outside the allowlist); that binding is
 * checked by tsc (typecheck) and by reading the composition root.
 *
 * LOCAL ONLY: no Firestore, no network (network lockdown setup), no production data.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createProductionReadingWiring, type ProductionReviewPort } from '../src/reading/production-wiring.js';

describe('D-220 Z3 production wiring: review port is required (fail-closed)', () => {
  it.each([
    ['missing port', undefined],
    ['null port', null],
    ['empty object', {}],
    ['only createReviewAccess', { createReviewAccess: () => ({}) }],
    ['only createPremiumGuard', { createPremiumGuard: () => ({}) }],
    ['non-function members', { createReviewAccess: 1, createPremiumGuard: 'x' }],
  ])('%s → throws production_wiring:review_port_missing', (_name, port) => {
    expect(() => createProductionReadingWiring(loadConfig({}), port as never)).toThrow('production_wiring:review_port_missing');
  });

  it('without durable Firestore: no review access is built; the Premium guard comes from the port, once', () => {
    const config = loadConfig({});
    const calls: { access: number; guard: unknown[][] } = { access: 0, guard: [] };
    const guard = { marker: 'test-only-premium-guard' };
    const port: ProductionReviewPort<{ marker: string }> = {
      createReviewAccess: () => {
        calls.access += 1;
        return { marker: 'test-only-review-access' };
      },
      createPremiumGuard: (...args) => {
        calls.guard.push(args);
        return guard as never;
      },
    };
    const wiring = createProductionReadingWiring(config, port);
    expect(calls.access).toBe(0);
    expect(wiring.reviewAccess).toBeNull();
    expect(calls.guard).toHaveLength(1);
    const [purchase, reviewAccess, passedConfig, clock] = calls.guard[0];
    expect(purchase).toBeTruthy();
    expect(reviewAccess).toBeNull();
    expect(passedConfig).toBe(config);
    expect(clock).toBe(wiring.clock);
    expect(wiring.soulmateEntitlement).toBe(guard);
  });
});
