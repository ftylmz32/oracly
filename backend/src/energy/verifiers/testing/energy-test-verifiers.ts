/**
 * D-208 — TEST-ONLY entry point for the injectable energy verifier
 * constructors (fake Play lookup / Apple decoder / AdMob + claim verifiers).
 *
 * Imported ONLY from `backend/tests/**`; no file under `backend/src` may
 * import this module or the constructors it re-exports (static test
 * `energy-verifier-factory-d208`). Every verification these verifiers produce
 * is TEST-branded: the adapters in `energy-source.ts` refuse it with
 * `test_verifier_not_allowed` outside the local test runner context, so a
 * fake dependency can never create a production energy source.
 */
export { createAppleEnergyVerifier } from '../apple-energy-verifier.js';
export { createPlayEnergyVerifier } from '../play-energy-verifier.js';
export { createSsvEnergyVerifier } from '../ssv-energy-verifier.js';
