/**
 * Local QA only. Accepts purchase tokens shaped as:
 *   qa-<64-hex-android-tag>-<nonce>
 * Never wired in production or staging entrypoints.
 */
import type { FortunePackVerifier, FortuneVerification } from './fortune-pack-store.js';

const QA_TOKEN = /^qa-([0-9a-f]{64})-([A-Za-z0-9._:-]{4,128})$/i;

export function createFortunePackQaVerifier(): FortunePackVerifier {
  return {
    async verify(input): Promise<FortuneVerification> {
      const token = input.purchaseToken.trim();
      const match = QA_TOKEN.exec(token);
      if (!match) return { kind: 'rejected', reason: 'invalid_store_purchase' };
      const storeAppId =
        input.platform === 'android'
          ? input.expectedPackageName
          : input.expectedBundleId;
      if (!storeAppId?.trim()) {
        return { kind: 'rejected', reason: 'store_app_unconfigured' };
      }
      return {
        kind: 'purchased',
        canonicalId: token,
        productId: input.productId,
        storeAppId,
        externalAccountId: match[1]!.toLowerCase(),
        alreadyFinished: false,
      };
    },
    async finish() {
      return 'finished';
    },
  };
}
