/**
 * v13 — account deletion code.
 *
 * An anonymous ORACLY account has no email or password, so a person who has
 * uninstalled the app cannot otherwise prove which account is theirs. While
 * signed in, the app can ask for a one-time deletion code; the person keeps
 * it, and anyone holding it can later ask (on the web) for that account to be
 * deleted through the SAME v12 deletion sweep.
 *
 * - The code is 120 random bits (24 Crockford base32 characters). It is
 *   returned once and never stored: Firestore keeps only a SHA-256 digest as
 *   the document id, so a database or log reader cannot recover it.
 * - Knowing a Firebase UID, an order number or a digest is not enough: only
 *   the digest of a code that was actually issued resolves to an account.
 * - One code per account: issuing a new code removes the older ones.
 * - No code can be issued once a deletion barrier exists for the account.
 * - When the deletion is accepted, every code of the account becomes a
 *   `completed` tombstone (no owner, no UID) inside the same batch that
 *   accepts the receipt (see `account-deletion.ts`), so a repeated request
 *   can truthfully answer "already completed" and nothing else.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from './deletion-barrier.js';

export const ACCOUNT_DELETION_CODES = 'accountDeletionCodes';
export const DELETION_CODE_TOMBSTONE_TTL_MS = 30 * 86_400_000;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
const CODE_LENGTH = 24; // 24 × 5 bits = 120 bits
const CODE_BYTES = 15;

/** A fresh code, grouped for reading: `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. */
export function generateDeletionCode(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(CODE_BYTES);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out.match(/.{4}/g)!.join('-');
}

/** Canonical form of user input, or null when it cannot be a code.
 * Case, spaces and dashes are ignored; O→0 and I/L→1 (Crockford). */
export function normalizeDeletionCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const compact = input.toUpperCase().replace(/[\s-]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  if (compact.length !== CODE_LENGTH) return null;
  for (const ch of compact) if (!ALPHABET.includes(ch)) return null;
  return compact;
}

export function deletionCodeDocId(normalized: string): string {
  return createHash('sha256').update(`oracly-deletion-code\0${normalized}`).digest('hex');
}

export type ResolvedDeletionCode =
  | { kind: 'unknown' }
  | { kind: 'pending'; docId: string; identityKey: string; subject: string }
  | { kind: 'completed'; docId: string; receiptAccepted: boolean };

export interface DeletionCodeStore {
  /** Issues a new code for the signed-in account; null when the account is
   * already being deleted. Older codes of the account stop working. */
  issue(identityKey: string, subject: string): Promise<string | null>;
  resolve(normalizedCode: string): Promise<ResolvedDeletionCode>;
  /** Marks a pending code as in use (for diagnostics; the sweep never
   * depends on it). */
  markRedeeming(docId: string, identityKey: string): Promise<void>;
}

export class FirestoreDeletionCodeStore implements DeletionCodeStore {
  constructor(
    private readonly firestore: Firestore,
    private readonly now: () => number = Date.now,
  ) {}

  async issue(identityKey: string, subject: string): Promise<string | null> {
    const code = generateDeletionCode();
    const codes = this.firestore.collection(ACCOUNT_DELETION_CODES);
    const barrier = this.firestore.collection(ACCOUNT_DELETION_RECEIPTS)
      .doc(accountDeletionReceiptId(identityKey));
    return this.firestore.runTransaction(async (tx) => {
      // Reads first (Firestore transaction rule): barrier, then older codes.
      if ((await tx.get(barrier)).exists) return null;
      const older = await tx.get(codes.where('ownerUserId', '==', identityKey));
      for (const doc of older.docs) tx.delete(doc.ref);
      tx.create(codes.doc(deletionCodeDocId(normalizeDeletionCode(code)!)), {
        schemaVersion: 1,
        status: 'active',
        ownerUserId: identityKey,
        subject,
        createdAt: Timestamp.fromMillis(this.now()),
      });
      return code;
    });
  }

  async resolve(normalizedCode: string): Promise<ResolvedDeletionCode> {
    const docId = deletionCodeDocId(normalizedCode);
    const snap = await this.firestore.collection(ACCOUNT_DELETION_CODES).doc(docId).get();
    if (!snap.exists) return { kind: 'unknown' };
    const data = snap.data() ?? {};
    if (data.status === 'completed') {
      const receiptId = typeof data.receiptId === 'string' ? data.receiptId : '';
      const receipt = receiptId
        ? await this.firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(receiptId).get()
        : null;
      return { kind: 'completed', docId, receiptAccepted: receipt?.data()?.status === 'accepted' };
    }
    const identityKey = typeof data.ownerUserId === 'string' ? data.ownerUserId : '';
    const subject = typeof data.subject === 'string' ? data.subject : '';
    if (!identityKey || !subject) return { kind: 'unknown' };
    return { kind: 'pending', docId, identityKey, subject };
  }

  async markRedeeming(docId: string, identityKey: string): Promise<void> {
    const ref = this.firestore.collection(ACCOUNT_DELETION_CODES).doc(docId);
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.ownerUserId !== identityKey) return;
      if (snap.data()?.status === 'active') {
        tx.update(ref, { status: 'redeeming', redeemStartedAt: Timestamp.fromMillis(this.now()) });
      }
    });
  }
}

/** The tombstone a code becomes when its account deletion is accepted. */
export function deletionCodeTombstone(identityKey: string, completedAtMs: number): Record<string, unknown> {
  return {
    schemaVersion: 1,
    status: 'completed',
    receiptId: accountDeletionReceiptId(identityKey),
    completedAt: Timestamp.fromMillis(completedAtMs),
    expiresAt: Timestamp.fromMillis(completedAtMs + DELETION_CODE_TOMBSTONE_TTL_MS),
  };
}
