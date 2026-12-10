/// Google Play / App Store reviewer-access outcome — never a Premium purchase.
library;

class ReviewAccessResult {
  const ReviewAccessResult({
    required this.granted,
    this.reason,
    this.definitive = true,
    this.expiresAtMs,
    this.reviewSessionOrigin,
  });

  final bool granted;
  final String? reason;

  /// True only when a reachable server explicitly answered `granted: false`
  /// (wrong/disabled code, or the feature not configured). False for network
  /// errors, timeouts, and malformed/unexpected responses — those must never
  /// be treated the same as a real revocation.
  final bool definitive;

  /// Server-side end of the grant (epoch ms). Null when the server did not
  /// say (older backend) — the client then never keeps the grant on its own.
  final int? expiresAtMs;

  /// IOS-REL-03: Server-authorized isolated Apple Review HTTPS origin, or null.
  final String? reviewSessionOrigin;

  factory ReviewAccessResult.granted({
    int? expiresAtMs,
    String? reviewSessionOrigin,
  }) => ReviewAccessResult(
    granted: true,
    expiresAtMs: expiresAtMs,
    reviewSessionOrigin: reviewSessionOrigin,
  );

  factory ReviewAccessResult.denied(String reason, {bool definitive = true}) =>
      ReviewAccessResult(granted: false, reason: reason, definitive: definitive);
}
