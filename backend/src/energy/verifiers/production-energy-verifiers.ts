/**
 * D-208 — the ONE permitted creation point of production energy verifiers
 * (PO D-208 §2, ENERGY-VERIFIER-FACTORY-INJECTION).
 *
 * `createProductionEnergyVerifiers(config)` takes the accepted server
 * configuration (the frozen `loadConfig` result) and NOTHING else. Every
 * dependency is built by the boundary modules themselves:
 *  - Play: the Play lookup built inside the boundary — the billing-owned,
 *    seam-free consumable client on the QA ledger only (PO FIX 22); the
 *    production ledger stays `provider_not_configured` / `play_lookup_unwired`;
 *  - Apple: the existing JWS verifier with a seam-free `AppleStoreConfig`
 *    (no `verifyJws` hook can be passed). PO FIX 22: the optional third
 *    argument registers the D-186 token source (a real
 *    `FirestoreReadingCreditLedger` only; see apple-energy-verifier);
 *  - SSV: the existing `GoogleAdMobSsvVerifier`; without a registered
 *    energy claim issuer → fail closed `ssv_claim_issuer_unavailable`.
 *    PO FIX 21: the optional second argument registers the real
 *    `EnergyAdClaims` / `EnergyAdAttemptStore` of an enabled energy ad
 *    policy (only the real classes are accepted; see ssv-energy-verifier);
 *  - catalog: `productionEnergyCatalog()` — never from the caller.
 *
 * Their outputs are PRODUCTION-branded and never leave the boundary; the
 * verifiers return the decision only. Construction makes no network call.
 *
 * Ledger target (`energy-ledger-target.ts`, D-209 A): derived from the WP2
 * gate-registered Firestore target of this process (the target the WP3
 * central client factory builds the one client from), never from config
 * fields: `config` must be THE frozen configuration object the startup gate
 * registered; a plain / copied / hand-built config, a missing registration
 * or an inconsistent target → `unverified_target` (throw, fail closed).
 * Sandbox / TestFlight / Play test purchases never create value in the
 * production ledger.
 *
 * Wired (PO FIX 21 / 22): only `routes/energy-wallet-wiring.ts` imports this
 * module, and only on the Play QA service (static tests).
 */
import type { AppConfig } from '../../config.js';
import { productionEnergyCatalog, type EnergyCatalog } from '../energy-catalog.js';
import {
  createProductionAppleEnergyVerifier,
  type AppleAccountTokenRegistration,
  type AppleEnergyVerifier,
} from './apple-energy-verifier.js';
import { energyLedgerTarget, type EnergyLedgerTarget } from './energy-ledger-target.js';
import { createProductionPlayEnergyVerifier, type PlayEnergyVerifier } from './play-energy-verifier.js';
import {
  createProductionSsvEnergyVerifier,
  type SsvEnergyRegistration,
  type SsvEnergyVerifier,
} from './ssv-energy-verifier.js';

export type ProductionEnergyVerifiers = Readonly<{
  play: PlayEnergyVerifier;
  apple: AppleEnergyVerifier;
  ssv: SsvEnergyVerifier;
  catalog: EnergyCatalog;
  ledgerTarget: EnergyLedgerTarget;
}>;

export type ProductionEnergyVerifierConfig = Pick<
  AppConfig,
  | 'appEnv'
  | 'playPackageName'
  | 'googlePlayCredentials'
  | 'googlePlayUseAdc'
  | 'appleBundleId'
  | 'appleAppAppleId'
  | 'appleRootCertificates'
  | 'applePreferEnvironment'
  | 'playQaService'
  | 'firestoreDatabaseId'
>;

export function createProductionEnergyVerifiers(
  config: ProductionEnergyVerifierConfig,
  adRewards: SsvEnergyRegistration | null = null,
  appleTokens: AppleAccountTokenRegistration | null = null,
): ProductionEnergyVerifiers {
  // D-209 A: FIRST, before any boundary is built — only the gate-registered
  // frozen configuration of the process's verified Firestore target is
  // accepted; anything else throws `unverified_target` (nothing constructed).
  const ledgerTarget = energyLedgerTarget(config);
  return Object.freeze({
    play: createProductionPlayEnergyVerifier(config),
    apple: createProductionAppleEnergyVerifier(config, appleTokens),
    ssv: createProductionSsvEnergyVerifier(config, adRewards),
    catalog: productionEnergyCatalog(),
    ledgerTarget,
  });
}
