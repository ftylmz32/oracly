/**
 * Operator CLI for the Gem → Deep Tarot pass migration. Explicit target only
 * (never the default database by accident); every write needs `--apply`.
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *     npx tsx scripts/deep-tarot-pass-migration.ts <command> --project=<p> --database=<db> ...
 *
 *   snapshot --out=<plan.json> --confirm-migration-pause
 *       Read-only. Reads all legacy Gem balances and freezes the plan
 *       (checksum). Only run while the server is in migration_pause.
 *   apply    --plan=<plan.json> [--apply]     dry run unless --apply; resumable
 *   verify   --plan=<plan.json>               read-only
 *   rollback --plan=<plan.json> [--apply]     removes only unused passes
 *
 * Prints counts only — never identity keys.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { DeepTarotPassLedger } from './deep-tarot-passes.js';
import {
  applyMigrationPlan,
  buildMigrationPlan,
  rollbackMigrationPlan,
  verifyMigrationPlan,
  type GemBalanceRow,
  type MigrationPlan,
} from './deep-tarot-pass-migration.js';

type Deps = {
  store?: FirestoreLike;
  listBalances?: () => Promise<GemBalanceRow[]>;
  liveBalance?: (identityKey: string) => Promise<number | null>;
  now?: () => number;
  out?: (line: string) => void;
  readFile?: (path: string) => string;
  writeFile?: (path: string, content: string) => void;
};

function args(argv: string[]) {
  const a: Record<string, string | boolean> = {};
  let command: string | null = null;
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const [k, ...rest] = raw.slice(2).split('=');
      a[k] = rest.length ? rest.join('=') : true;
    } else if (!command) command = raw;
  }
  return { command, a };
}

async function firestoreBalances(db: Firestore): Promise<GemBalanceRow[]> {
  const snap = await db.collection('gemBalances').get();
  return snap.docs.map((d) => {
    const data = d.data() as { ownerUserId?: unknown; balance?: unknown };
    return {
      identityKey: typeof data.ownerUserId === 'string' ? data.ownerUserId : '',
      balance: typeof data.balance === 'number' ? data.balance : Number.NaN,
    };
  });
}

export async function runDeepTarotPassMigration(argv: string[], env: NodeJS.ProcessEnv, deps: Deps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const now = deps.now ?? (() => Date.now());
  const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const write = deps.writeFile ?? ((p: string, c: string) => writeFileSync(p, c, { encoding: 'utf8', flag: 'wx' }));
  const { command, a } = args(argv);
  if (!command || !['snapshot', 'apply', 'verify', 'rollback'].includes(command)) {
    out('usage: <snapshot|apply|verify|rollback> --project=<p> --database=<db> [--plan=<file>|--out=<file>] [--apply]');
    return 2;
  }
  let store = deps.store;
  let listBalances = deps.listBalances;
  let liveBalance = deps.liveBalance;
  if (!store) {
    const project = typeof a.project === 'string' ? a.project : '';
    const database = typeof a.database === 'string' ? a.database : '';
    if (!project || !database) {
      out('refused: --project and --database are required (no default database)');
      return 2;
    }
    if (env.FIREBASE_PROJECT_ID !== project || env.FIRESTORE_DATABASE_ID !== database) {
      out('refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID');
      return 2;
    }
    const db = new Firestore({ projectId: project, databaseId: database });
    store = db as unknown as FirestoreLike;
    listBalances = () => firestoreBalances(db);
    liveBalance = async (identityKey: string) => {
      const id = createHash('sha256').update(identityKey).digest('hex');
      const snap = await db.collection('gemBalances').doc(id).get();
      const data = snap.data() as { ownerUserId?: unknown; balance?: unknown } | undefined;
      if (!snap.exists) return 0;
      if (data?.ownerUserId !== identityKey || typeof data.balance !== 'number') return null;
      return data.balance;
    };
  }
  const ledger = new DeepTarotPassLedger(store);

  if (command === 'snapshot') {
    if (a['confirm-migration-pause'] !== true) {
      out('refused: snapshot only while the server runs DEEP_TAROT_ACCESS_MODE=migration_pause (--confirm-migration-pause)');
      return 2;
    }
    const target = typeof a.out === 'string' ? a.out : '';
    if (!target || !listBalances) {
      out('refused: --out=<plan.json> is required');
      return 2;
    }
    const plan = buildMigrationPlan(await listBalances(), now());
    write(target, JSON.stringify(plan, null, 1));
    out(JSON.stringify({ snapshotAtMs: plan.snapshotAtMs, checksum: plan.checksum, ...plan.summary }));
    return 0;
  }

  const planPath = typeof a.plan === 'string' ? a.plan : '';
  if (!planPath) {
    out('refused: --plan=<plan.json> is required');
    return 2;
  }
  let plan: MigrationPlan;
  try {
    plan = JSON.parse(read(planPath)) as MigrationPlan;
  } catch {
    out('refused: plan file unreadable');
    return 2;
  }
  try {
    if (command === 'verify') {
      out(JSON.stringify(await verifyMigrationPlan(ledger, plan)));
      return 0;
    }
    const dryRun = a.apply !== true;
    if (command === 'apply' && !liveBalance) {
      out('refused: apply needs live balance verification');
      return 2;
    }
    const result = command === 'apply'
      ? await applyMigrationPlan(ledger, plan, now, { dryRun, liveBalance })
      : await rollbackMigrationPlan(ledger, plan, now, { dryRun });
    out(JSON.stringify({ command, dryRun, ...result }));
    return 0;
  } catch (error) {
    out(`refused: ${error instanceof Error ? error.message : 'migration_failed'}`);
    return 2;
  }
}
