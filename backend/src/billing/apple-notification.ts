/**
 * App Store Server Notifications V2.
 * The payload is trusted only after SignedDataVerifier checks the JWS.
 * Reading the middle segment is not verification.
 */
import {
  Environment,
  SignedDataVerifier,
  VerificationException,
} from '@apple/app-store-server-library';
import type { AppConfig } from '../config.js';

export type VerifiedAppleNotice = {
  notificationUUID: string;
  notificationType: string;
  bundleId: string;
  environment: string;
  productId: string;
  transactionId: string;
  /** RP-02a — from the verified signed transaction; null when Apple sent none. */
  originalTransactionId?: string | null;
  revocationDate: number | null;
  /**
   * IOS-REL-06A — `expiresDate` of the verified signed transaction; present
   * only when Apple sent a number. Read only by the JWS-only (review) Premium
   * reflection, which has no Server API read.
   */
  expiresDate?: number;
  appAccountToken: string | null;
  signedDate: number;
};

export type AppleNoticeResult =
  | { ok: true; notice: VerifiedAppleNotice }
  | { ok: false; reason: 'provider_not_configured' | 'signature_invalid' | 'missing_transaction' | 'bundle_mismatch' };

export function createAppleNotificationVerifier(
  config: AppConfig,
): (signedPayload: string) => Promise<AppleNoticeResult> {
  if (!config.appleBundleId || config.appleRootCertificates.length === 0) {
    return async () => ({ ok: false, reason: 'provider_not_configured' });
  }
  const environment = config.applePreferEnvironment === 'Sandbox'
    ? Environment.SANDBOX
    : Environment.PRODUCTION;
  if (environment === Environment.PRODUCTION && config.appleAppAppleId == null) {
    return async () => ({ ok: false, reason: 'provider_not_configured' });
  }
  const bundleId = config.appleBundleId;
  return async (signedPayload) => {
    try {
      const verifier = new SignedDataVerifier(
        config.appleRootCertificates,
        true,
        environment,
        bundleId,
        config.appleAppAppleId ?? undefined,
      );
      const decoded = await verifier.verifyAndDecodeNotification(signedPayload);
      const signedTransaction = decoded.data?.signedTransactionInfo;
      if (!signedTransaction || !decoded.notificationUUID || !decoded.notificationType) {
        return { ok: false, reason: 'missing_transaction' };
      }
      const transaction = await verifier.verifyAndDecodeTransaction(signedTransaction);
      if (transaction.bundleId !== bundleId) return { ok: false, reason: 'bundle_mismatch' };
      if (!transaction.transactionId || !transaction.productId) {
        return { ok: false, reason: 'missing_transaction' };
      }
      return {
        ok: true,
        notice: {
          notificationUUID: decoded.notificationUUID,
          notificationType: decoded.notificationType,
          bundleId: transaction.bundleId ?? bundleId,
          environment: transaction.environment ?? decoded.data?.environment ?? '',
          productId: transaction.productId,
          transactionId: transaction.transactionId,
          originalTransactionId: transaction.originalTransactionId ?? null,
          revocationDate: transaction.revocationDate ?? null,
          ...(typeof transaction.expiresDate === 'number' && Number.isFinite(transaction.expiresDate)
            ? { expiresDate: transaction.expiresDate }
            : {}),
          appAccountToken: transaction.appAccountToken ?? null,
          signedDate: transaction.signedDate ?? decoded.signedDate ?? 0,
        },
      };
    } catch (error) {
      if (error instanceof VerificationException) return { ok: false, reason: 'signature_invalid' };
      return { ok: false, reason: 'signature_invalid' };
    }
  };
}
