/**
 * Gem → Deep Tarot pass migration (`gem-to-tarot-v1`).
 *
 * 1. snapshot  — read every legacy Gem balance (read-only) while the server
 *                runs DEEP_TAROT_ACCESS_MODE=migration_pause (no Gem can be
 *                spent), compute passes = floor(balance / 20) per account,
 *                and freeze the result as a PLAN with a checksum.
 * 2. apply     — grant exactly the frozen plan, one idempotent transaction per
 *                account (marker in the pass ledger). Safe to re-run after an
 *                interruption: done accounts are skipped, never granted twice.
 * 3. verify    — every planned account holds its marker with the planned count.
 * 4. rollback  — removes only the UNUSED part of each grant (never negative).
 *
 * Legacy Gem balances and history are never written. Counts are computed by
 * the ledger from the snapshot balance — the plan cannot inject a count.
 */
import { createHash } from 'node:crypto';
import {
  DeepTarotPassLedger,
  GEM_TO_TAROT_MIGRATION_ID,
  passesForGemBalance,
} from './deep-tarot-passes.js';

export type GemBalanceRow = { identityKey: string; balance: number };

export type MigrationPlan = {
  migrationId: string;
  snapshotAtMs: number;
  rows: Array<{ identityKey: string; balance: number; passes: number }>;
  summary: {
    accounts: number;
    totalGems: number;
    totalPasses: number;
    accountsWithPasses: number;
    accountsWithGemsButNoPass: number;
    leftoverGems: number;
    distribution: Record<string, number>;
  };
  checksum: string;
};

function checksumOf(migrationId: string, snapshotAtMs: number, rows: MigrationPlan['rows']): string {
  const canonical = JSON.stringify({ migrationId, snapshotAtMs, rows: [...rows].sort((a, b) => a.identityKey.localeCompare(b.identityKey)) });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Pure: balances → frozen plan. Invalid rows (no owner, negative/NaN) are excluded. */
export function buildMigrationPlan(
  balances: GemBalanceRow[],
  snapshotAtMs: number,
  migrationId = GEM_TO_TAROT_MIGRATION_ID,
): MigrationPlan {
  const seen = new Set<string>();
  const rows: MigrationPlan['rows'] = [];
  for (const row of balances) {
    const id = row.identityKey?.trim();
    if (!id || seen.has(id)) continue;
    if (!Number.isInteger(row.balance) || row.balance < 0) continue;
    seen.add(id);
    rows.push({ identityKey: id, balance: row.balance, passes: passesForGemBalance(row.balance) });
  }
  const distribution: Record<string, number> = {};
  for (const r of rows) distribution[String(r.passes)] = (distribution[String(r.passes)] ?? 0) + 1;
  const summary = {
    accounts: rows.length,
    totalGems: rows.reduce((n, r) => n + r.balance, 0),
    totalPasses: rows.reduce((n, r) => n + r.passes, 0),
    accountsWithPasses: rows.filter((r) => r.passes > 0).length,
    accountsWithGemsButNoPass: rows.filter((r) => r.passes === 0 && r.balance > 0).length,
    leftoverGems: rows.reduce((n, r) => n + (r.balance % 20), 0),
    distribution,
  };
  return { migrationId, snapshotAtMs, rows, summary, checksum: checksumOf(migrationId, snapshotAtMs, rows) };
}

export function planIsIntact(plan: MigrationPlan): boolean {
  if (!plan || !Array.isArray(plan.rows)) return false;
  if (plan.rows.some((r) => r.passes !== passesForGemBalance(r.balance))) return false;
  return checksumOf(plan.migrationId, plan.snapshotAtMs, plan.rows) === plan.checksum;
}

export type ApplyResult = {
  accountsGranted: number;
  passesGranted: number;
  alreadyMigrated: number;
  skippedNoPass: number;
  /** Live Gem balance fell below the snapshot (spent after it): NOT granted. */
  driftedDown: number;
  failed: number;
};

/**
 * Grants the frozen plan. Before the first grant the global migration state
 * is set (from then on no Gem can buy Deep Tarot or acceleration, whatever
 * the mode flag says). With [liveBalance], every account is re-read first: a
 * balance BELOW the snapshot means Gems were spent after it — that account
 * is skipped and counted (operator re-snapshots); a higher balance is fine
 * (post-snapshot Gems never create passes). Resumable; never grants twice.
 */
export async function applyMigrationPlan(
  ledger: DeepTarotPassLedger,
  plan: MigrationPlan,
  nowMs: () => number,
  options: { dryRun: boolean; liveBalance?: (identityKey: string) => Promise<number | null> },
): Promise<ApplyResult> {
  if (!planIsIntact(plan)) throw new Error('migration_plan_tampered');
  const out: ApplyResult = { accountsGranted: 0, passesGranted: 0, alreadyMigrated: 0, skippedNoPass: 0, driftedDown: 0, failed: 0 };
  if (!options.dryRun) await ledger.setMigrationState(plan.migrationId, 'started', nowMs());
  for (const row of plan.rows) {
    if (row.passes < 1) {
      out.skippedNoPass += 1;
      continue;
    }
    try {
      if (options.liveBalance) {
        const live = await options.liveBalance(row.identityKey);
        if (live == null || live < row.balance) {
          out.driftedDown += 1;
          continue;
        }
      }
      if (options.dryRun) {
        out.accountsGranted += 1;
        out.passesGranted += row.passes;
        continue;
      }
      const r = await ledger.grantFromSnapshot({
        identityKey: row.identityKey,
        migrationId: plan.migrationId,
        sourceBalance: row.balance,
        snapshotAtMs: plan.snapshotAtMs,
        nowMs: nowMs(),
      });
      if (r.idempotent) out.alreadyMigrated += 1;
      else {
        out.accountsGranted += 1;
        out.passesGranted += r.granted;
      }
    } catch {
      out.failed += 1; // resumable: re-run apply; done accounts are skipped
    }
  }
  if (!options.dryRun && out.failed === 0 && out.driftedDown === 0) {
    await ledger.setMigrationState(plan.migrationId, 'completed', nowMs());
  }
  return out;
}

export async function rollbackMigrationPlan(
  ledger: DeepTarotPassLedger,
  plan: MigrationPlan,
  nowMs: () => number,
  options: { dryRun: boolean },
): Promise<{ accounts: number; passesRemoved: number }> {
  if (!planIsIntact(plan)) throw new Error('migration_plan_tampered');
  // SAFE ROLLBACK ONLY: if any account already spent (or holds in flight) a
  // pass from this grant, re-opening Gem prices would let the same converted
  // value be used twice (Gems were never debited). Refuse BEFORE any change;
  // the only path then is forward (keep premium_or_pass).
  let usedAccounts = 0;
  for (const row of plan.rows) {
    if (row.passes < 1) continue;
    const record = await ledger.migrationRecord(row.identityKey, plan.migrationId);
    if (!record || record.rolledBackAtMs) continue;
    const { available, reserved } = await ledger.balance(row.identityKey, nowMs());
    if (reserved > 0 || available < record.granted) usedAccounts += 1;
  }
  if (usedAccounts > 0) throw new Error(`rollback_refused_passes_used:${usedAccounts}`);
  let accounts = 0;
  let passesRemoved = 0;
  for (const row of plan.rows) {
    if (row.passes < 1) continue;
    if (options.dryRun) {
      accounts += 1;
      continue;
    }
    const removed = await ledger.rollbackGrant(row.identityKey, plan.migrationId, nowMs());
    if (removed > 0) accounts += 1;
    passesRemoved += removed;
  }
  // Only after every grant was taken back may legacy_gems sell for Gems again.
  if (!options.dryRun) await ledger.setMigrationState(plan.migrationId, 'rolled_back', nowMs());
  return { accounts, passesRemoved };
}

export async function verifyMigrationPlan(
  ledger: DeepTarotPassLedger,
  plan: MigrationPlan,
): Promise<{ ok: number; missing: number; mismatched: number; rolledBack: number }> {
  if (!planIsIntact(plan)) throw new Error('migration_plan_tampered');
  const out = { ok: 0, missing: 0, mismatched: 0, rolledBack: 0 };
  for (const row of plan.rows) {
    if (row.passes < 1) continue;
    const record = await ledger.migrationRecord(row.identityKey, plan.migrationId);
    if (!record) out.missing += 1;
    else if (record.rolledBackAtMs) out.rolledBack += 1;
    else if (record.granted !== row.passes || record.sourceBalance !== row.balance) out.mismatched += 1;
    else out.ok += 1;
  }
  return out;
}
