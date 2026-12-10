/// Premium membership service — grants only after verification policy.
///
/// HONESTY: Local cache and debug overrides are not production receipt
/// validation. Apple/Google payment security is not solved here.
library;

import 'package:flutter/foundation.dart';

import '../../features/premium/models/premium_purchase_result.dart';
import '../../features/premium/models/review_access_result.dart';
import '../../features/premium/services/local_cache_entitlement_verifier.dart';
import '../../features/premium/services/premium_entitlement_verifier.dart';
import '../../features/premium/services/premium_purchase_port.dart';
import '../../features/premium/services/review_access_service.dart';
import '../../features/premium/services/store_premium_purchase.dart';
import '../../features/premium/services/unavailable_premium_purchase.dart';
import '../auth/account_deletion_pending_state.dart';
import '../auth/user_local_data_isolation.dart';
import '../config/ios_review_session_router.dart';
import '../data/repositories/review_access_repository.dart';
import '../domain/models/premium_plan.dart';
import '../domain/repositories/premium_repository.dart';
import '../domain/repositories/user_repository.dart';
import 'premium_entitlement_reconciler.dart';
import 'premium_grant_policy.dart';

class PremiumService {
  PremiumService(
    this._premium,
    this._user, [
    this._purchase = const UnavailablePremiumPurchase(),
    PremiumEntitlementVerifier? verifier,
    ReviewAccessRepository? reviewAccessRepository,
    ReviewAccessService? reviewAccessService,
  ]) : _verifier = verifier ?? const LocalCacheEntitlementVerifier(),
       _reviewAccessRepository = reviewAccessRepository,
       _reviewAccessService = reviewAccessService;

  final PremiumRepository _premium;
  final UserRepository _user;
  final PremiumPurchasePort _purchase;
  final PremiumEntitlementVerifier _verifier;
  final ReviewAccessRepository? _reviewAccessRepository;
  final ReviewAccessService? _reviewAccessService;

  /// Test-only: block unverified grants as release would.
  @visibleForTesting
  bool forceReleaseMode = false;

  PremiumEntitlementVerifier get verifier => _verifier;
  bool get purchaseConfigured => _purchase.isConfigured;
  bool get canAttemptRestore => _purchase.canAttemptRestore;
  bool get isActiveNow => AccountDeletionPendingState.allowsOwnerBoundExperience
      ? _premium.isActiveNow
      : false;
  bool get wasAuthoritativelyVerified => _premium.wasAuthoritativelyVerified;
  bool get ownerAccessReady => _premium is PremiumOwnerBoundary
      ? (_premium as PremiumOwnerBoundary).ownerAccessReady
      : true;

  Future<bool> isActive() async {
    if (!AccountDeletionPendingState.allowsOwnerBoundExperience) return false;
    return _premium.isPremiumActive();
  }

  Future<PremiumPlanKind?> activePlan() => _premium.activePlan();

  PremiumGrantPolicy get _grants => PremiumGrantPolicy(
    premium: _premium,
    user: _user,
    verifier: _verifier,
    forceReleaseMode: forceReleaseMode,
  );

  Future<void> preparePurchase() async {
    await _purchase.prepare();
    final late = await _purchase.consumeUnsolicitedGrant();
    if (late != null && late.granted && late.plan != null) {
      await _finishVerifiedAndroid(await _grants.applyStoreOutcome(late));
    }
  }

  Future<List<PremiumPlanModel>> getPlans() async {
    final plans = await _premium.getPlans();
    return [
      for (final plan in plans)
        PremiumPlanModel(
          kind: plan.kind,
          label: plan.label,
          price: _purchase.priceLabel(plan.kind) ?? plan.price,
          subtitle: plan.subtitle,
          isActive: plan.isActive,
        ),
    ];
  }

  /// The store port exposes a price only for products it actually returned.
  bool storeReturned(PremiumPlanKind kind) =>
      _purchase.isConfigured && _purchase.priceLabel(kind) != null;

  Future<PremiumPurchaseResult> purchase(PremiumPlanKind plan) async {
    final result = await _grants.applyStoreOutcome(await _purchase.purchase(plan));
    await _finishVerifiedAndroid(result);
    return result;
  }

  Future<PremiumPurchaseResult> restore() async {
    final result = await _grants.applyStoreOutcome(await _purchase.restore());
    await _finishVerifiedAndroid(result);
    return result;
  }

  Future<void> _finishVerifiedAndroid(PremiumPurchaseResult result) async {
    if (!result.granted) return;
    final purchase = _purchase;
    if (purchase is! StorePremiumPurchase) return;
    await purchase.finishVerifiedAndroid(result.credentials);
  }

  Future<PremiumReconcileSnapshot> reconcile({bool forceReleaseMode = false}) {
    return PremiumEntitlementReconciler(
      premium: _premium,
      purchaseConfigured: purchaseConfigured,
      canAttemptRestore: canAttemptRestore,
      verifier: _verifier,
      forceReleaseMode: forceReleaseMode || this.forceReleaseMode,
    ).reconcile();
  }

  /// Clock for reviewer-grant expiry (tests inject a fixed one).
  @visibleForTesting
  DateTime Function() reviewClock = DateTime.now;

  Future<void> _clearReview(ReviewAccessRepository repo) async {
    IosReviewSessionRouter.clear();
    if (!_reviewOwnerReady) return;
    await UserLocalDataIsolation.runOwnerScopedMutation(() async {
      if (!_reviewOwnerReady) return;
      await repo.clear();
    });
  }

  /// Google Play / App Store reviewer entitlement — entirely separate from
  /// commerce Premium; never reads or writes [_premium]'s purchase
  /// credentials or active-plan state, so its end never affects a purchase.
  ///
  /// Lifecycle (server-authoritative, no code re-sent):
  /// * no local grant, or a grant recorded for another account → false;
  /// * locally known expiry passed → cleared, false (works offline);
  /// * `GET /status` active → expiry refreshed, true;
  /// * `GET /status` definitive inactive (none / expired / revoked /
  ///   disabled / not_configured) → cleared, false;
  /// * unknown (network, 503, 401, 429, older backend) → keeps ONLY an
  ///   already-proven, unexpired grant; never creates or extends one.
  Future<bool> reviewAccessActive() async {
    final repo = _reviewAccessRepository;
    if (repo == null || !repo.isGrantedLocally) {
      IosReviewSessionRouter.clear();
      return false;
    }
    if (!repo.belongsToCurrentOwner) {
      await _clearReview(repo);
      return false;
    }
    final nowMs = reviewClock().millisecondsSinceEpoch;
    final knownExpiry = await repo.readExpiresAtMs();
    if (knownExpiry != null && nowMs >= knownExpiry) {
      await _clearReview(repo);
      return false;
    }
    await repo.forgetLegacyCode();
    final keptOnUnknown = knownExpiry != null && nowMs < knownExpiry;
    final service = _reviewAccessService;
    if (service == null || !service.isConfigured) return keptOnUnknown;

    final status = await service.status();
    if (status.active && status.expiresAtMs != null) {
      if (nowMs >= status.expiresAtMs!) {
        await _clearReview(repo);
        return false;
      }
      if (status.reviewSessionOrigin != null) {
        IosReviewSessionRouter.activate(
          origin: status.reviewSessionOrigin,
          expiresAtMs: status.expiresAtMs!,
        );
      } else {
        IosReviewSessionRouter.clear();
      }
      if (_reviewOwnerReady) {
        await UserLocalDataIsolation.runOwnerScopedMutation(() async {
          if (!_reviewOwnerReady) return;
          await repo.confirmActive(expiresAtMs: status.expiresAtMs!);
        });
      }
      return true;
    }
    if (status.definitive) {
      await _clearReview(repo);
      return false;
    }
    return keptOnUnknown;
  }

  /// Submits a reviewer-entered code — the ONLY time a code is sent. On
  /// success persists the grant's server expiry (never the code). Returns the
  /// full [ReviewAccessResult] so a caller can tell a real "wrong code"
  /// denial (definitive) apart from a transient failure (not definitive).
  /// Reports non-definitive when the server said yes but gave no expiry
  /// (older backend) or the client could not persist it — the UI must not
  /// claim a grant that would not survive a restart or never end.
  Future<ReviewAccessResult> activateReviewAccessResult(String code) async {
    final service = _reviewAccessService;
    final repo = _reviewAccessRepository;
    if (service == null || repo == null) {
      return ReviewAccessResult.denied('not_configured');
    }
    final result = await service.activate(code);
    if (!result.granted) return result;
    final expiresAtMs = result.expiresAtMs;
    if (expiresAtMs == null ||
        expiresAtMs <= reviewClock().millisecondsSinceEpoch) {
      return ReviewAccessResult.denied('expiry_unknown', definitive: false);
    }
    if (!_reviewOwnerReady) {
      return ReviewAccessResult.denied('owner_changed', definitive: false);
    }
    final persisted = await UserLocalDataIsolation.runOwnerScopedMutation(
      () async {
        if (!_reviewOwnerReady) return false;
        return repo.markGranted(expiresAtMs: expiresAtMs);
      },
    );
    if (!persisted) {
      return ReviewAccessResult.denied(
        'local_persist_failed',
        definitive: false,
      );
    }
    if (result.reviewSessionOrigin != null) {
      IosReviewSessionRouter.activate(
        origin: result.reviewSessionOrigin,
        expiresAtMs: expiresAtMs,
      );
    } else {
      IosReviewSessionRouter.clear();
    }
    return result;
  }

  bool get _reviewOwnerReady {
    final premium = _premium;
    if (premium is PremiumOwnerBoundary) {
      return (premium as PremiumOwnerBoundary).ownerAccessReady;
    }
    return true;
  }

  /// Convenience wrapper over [activateReviewAccessResult] for callers that
  /// only care whether access was granted.
  Future<bool> activateReviewAccess(String code) async {
    return (await activateReviewAccessResult(code)).granted;
  }
}
