/**
 * D-211 — record-level Coffee kind proof (`coffeeReadingKindProof`).
 *
 * LOCAL ONLY: synthetic records parsed through the real `parseStoredRecord`.
 * No Firestore, no emulator, no route, no production data.
 */
import { describe, expect, it } from 'vitest';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  coffeeReadingKindProof,
  parseStoredRecord,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';

const OWNER = 'sub:kind-proof-owner-a';
const OTHER = 'sub:kind-proof-owner-b';
const OP = 'd'.repeat(32);
const OTHER_OP = 'e'.repeat(32);
const T0 = Date.parse('2026-12-06T09:00:00Z');

function stored(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    operationId: OP,
    ownerUserId: OWNER,
    readingType: 'coffee',
    language: 'tr',
    status: 'waiting',
    createdAtMs: T0,
    readyAtMs: T0,
    updatedAtMs: T0,
    sourceRequestId: 'src-kind-0001',
    resultId: null,
    failureCode: null,
    acceleratedAtMs: null,
    gemDebitId: null,
    executionStartedAtMs: null,
    executionMode: 'durable',
    coffeeIntention: null,
    coffeeInputContract: null,
    coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    ...extra,
  };
}

function record(extra: Record<string, unknown> = {}): ReadingOperationRecord {
  const parsed = parseStoredRecord(stored(extra));
  if (!parsed) throw new Error('fixture did not parse');
  return parsed;
}

describe('D-211 coffeeReadingKindProof', () => {
  it('owner + operationId + coffee + three-view V3 → frozen coffee proof', () => {
    const proof = coffeeReadingKindProof(record(), OWNER, OP);
    expect(proof).toEqual({ kind: 'coffee', contract: 'three_view_v3' });
    expect(Object.isFrozen(proof)).toBe(true);
    expect(() => {
      (proof as { kind: string }).kind = 'palm';
    }).toThrow(TypeError);
    expect(proof?.kind).toBe('coffee');
  });

  it('retired four_view_v3, legacy / V2 (null), missing contract → null', () => {
    expect(coffeeReadingKindProof(record({ coffeeCaptureContract: 'four_view_v3' }), OWNER, OP)).toBeNull();
    expect(coffeeReadingKindProof(record({ coffeeCaptureContract: null }), OWNER, OP)).toBeNull();
    const missing = stored();
    delete missing.coffeeCaptureContract;
    const parsedMissing = parseStoredRecord(missing);
    expect(parsedMissing).not.toBeNull();
    expect(coffeeReadingKindProof(parsedMissing!, OWNER, OP)).toBeNull();
  });

  it('unknown contract never yields a proof (parser refuses; a forged in-memory value is refused too)', () => {
    expect(parseStoredRecord(stored({ coffeeCaptureContract: 'three_view_v4' }))).toBeNull();
    const forged = { ...record(), coffeeCaptureContract: 'three_view_v4' } as unknown as ReadingOperationRecord;
    expect(coffeeReadingKindProof(forged, OWNER, OP)).toBeNull();
  });

  it('another uid → null; another operationId → null', () => {
    expect(coffeeReadingKindProof(record(), OTHER, OP)).toBeNull();
    expect(coffeeReadingKindProof(record({ ownerUserId: OTHER }), OWNER, OP)).toBeNull();
    expect(coffeeReadingKindProof(record(), OWNER, OTHER_OP)).toBeNull();
    expect(coffeeReadingKindProof(record({ operationId: OTHER_OP }), OWNER, OP)).toBeNull();
    expect(coffeeReadingKindProof(record(), '', OP)).toBeNull();
    expect(coffeeReadingKindProof(record(), OWNER, 'not-an-operation-id')).toBeNull();
  });

  it('other reading types (palm, soulmate, tarot) → null', () => {
    for (const readingType of ['palm', 'soulmate']) {
      const parsed = record({ readingType, coffeeCaptureContract: null });
      expect(coffeeReadingKindProof(parsed, OWNER, OP), readingType).toBeNull();
    }
    // A non-coffee record cannot even be parsed with the V3 contract.
    expect(parseStoredRecord(stored({ readingType: 'palm' }))).toBeNull();
    // Tarot is not a reading-operation type; a forged in-memory record is refused.
    for (const readingType of ['tarot', 'palm', 'soulmate']) {
      const forged = { ...record(), readingType } as unknown as ReadingOperationRecord;
      expect(coffeeReadingKindProof(forged, OWNER, OP), readingType).toBeNull();
    }
  });

  it('client-declared fields have no effect: only the server record decides', () => {
    // Extra client-ish fields on the stored document are dropped by the parser.
    const withClient = parseStoredRecord(stored({ coffeeCaptureContract: null, clientKind: 'coffee', declaredContract: 'three_view_v3' }));
    expect(withClient).not.toBeNull();
    expect(coffeeReadingKindProof(withClient!, OWNER, OP)).toBeNull();
    // The helper takes exactly three parameters (record, uid, operationId): no client input slot.
    expect(coffeeReadingKindProof.length).toBe(3);
    // A legacy record carrying a client-style kind field still has no proof.
    const legacy = { ...record({ coffeeCaptureContract: null }), kind: 'coffee', contract: 'three_view_v3' } as unknown as ReadingOperationRecord;
    expect(coffeeReadingKindProof(legacy, OWNER, OP)).toBeNull();
  });

  it('non-record / wrong schema → null', () => {
    expect(coffeeReadingKindProof(null as unknown as ReadingOperationRecord, OWNER, OP)).toBeNull();
    const wrongSchema = { ...record(), schemaVersion: 2 } as unknown as ReadingOperationRecord;
    expect(coffeeReadingKindProof(wrongSchema, OWNER, OP)).toBeNull();
  });
});
