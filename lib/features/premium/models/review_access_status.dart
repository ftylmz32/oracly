/// Server answer of `GET /v1/review-access/status` for the signed-in account.
///
/// Three shapes only:
/// * active — the server holds a current grant until [expiresAtMs];
/// * inactive + [definitive] — the server explicitly said no (none, expired,
///   revoked, disabled, not_configured): local review state must be dropped;
/// * unknown — network error, 503, 401/429, an older backend without the
///   route (404) or a malformed body. Never a new grant, never a revocation.
library;

class ReviewAccessStatus {
  const ReviewAccessStatus._({
    required this.active,
    required this.definitive,
    this.expiresAtMs,
    this.reason,
  });

  final bool active;
  final bool definitive;
  final int? expiresAtMs;
  final String? reason;

  factory ReviewAccessStatus.active(int expiresAtMs) => ReviewAccessStatus._(
    active: true,
    definitive: true,
    expiresAtMs: expiresAtMs,
  );

  factory ReviewAccessStatus.inactive(String reason) =>
      ReviewAccessStatus._(active: false, definitive: true, reason: reason);

  factory ReviewAccessStatus.unknown(String reason) =>
      ReviewAccessStatus._(active: false, definitive: false, reason: reason);
}
