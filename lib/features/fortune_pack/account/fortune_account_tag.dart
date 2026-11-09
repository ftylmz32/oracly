/// Account tags for a fortune-pack purchase.
///
/// Android Play `setObfuscatedAccountId` accepts at most 64 characters.
/// SHA-256 hex of the Firebase uid is exactly 64.
/// Apple StoreKit 2 `Product.PurchaseOption.appAccountToken` is a UUID.
/// `in_app_purchase_storekit` 0.4.11+1 drops any other string in
/// `UUID(uuidString:)`.
library;

import 'dart:convert';

import 'package:crypto/crypto.dart';

final RegExp androidAccountTagPattern = RegExp(r'^[0-9a-f]{64}$');

/// Same acceptance as Swift `UUID(uuidString:)`.
final RegExp appleAccountTokenPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

String? androidObfuscatedAccountId(String firebaseUid) {
  final uid = firebaseUid.trim();
  if (uid.isEmpty) return null;
  return sha256.convert(utf8.encode(uid)).toString();
}

bool isAndroidAccountTag(String value) =>
    androidAccountTagPattern.hasMatch(value.trim());

bool isAppleAccountToken(String value) =>
    appleAccountTokenPattern.hasMatch(value.trim());

/// StoreKit 2 attaches the token only when this is true.
bool storeKit2AttachesAccountToken(String? value) =>
    value != null && isAppleAccountToken(value);
