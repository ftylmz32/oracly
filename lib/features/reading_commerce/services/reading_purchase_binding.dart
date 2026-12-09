import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../reading_operation/providers/reading_live_provider.dart';
import '../../reading_operation/services/reading_operation_gateway.dart';
import 'reading_account_tag.dart';
import 'reading_commerce_buyer.dart';
import 'reading_purchase_disk.dart';
import 'reading_purchase_monitor.dart';
import 'reading_purchase_orphans.dart';
import 'reading_purchase_tracker.dart';

final readingPurchaseMonitorProvider = Provider<ReadingPurchaseMonitor>((ref) {
  String? uid() => ref.read(authServiceProvider).currentUserId;
  // D-209: server-issued tag, confirmed against this device's derivation.
  final server = ServerReadingAccountTag(() => ref.read(readingOperationSenderProvider));
  final tags = ReadingAccountTags(issuer: server, currentUid: uid);
  // D-211: server Apple token, behind the backend-first iOS gate.
  final apple = ReadingAppleAccountTokens(issue: server.appleAccountToken, currentUid: uid);
  final buyer = ReadingCommerceBuyer(
    accountTag: tags.confirmed,
    appleAccountToken: readingAppleTokenSource(apple),
    android: !kIsWeb && defaultTargetPlatform == TargetPlatform.android,
  );
  final tracker = ReadingPurchaseTracker(
    memory: DiskReadingPurchases(),
    orphans: DiskReadingOrphans(),
    currentUid: uid,
    accountTag: tags.confirmed,
    verify: (update) => verifyReadingPurchase(ref.read(readingOperationSenderProvider), update),
    complete: (update) => buyer.complete(update.purchaseId),
    // Android only: Play re-sends owned purchases only on query. iOS
    // re-delivers unfinished transactions by itself; its restore is not used.
    restore: !kIsWeb && defaultTargetPlatform == TargetPlatform.android
        ? buyer.restore
        : null,
  );
  final monitor = ReadingPurchaseMonitor(
    tracker: tracker,
    updates: buyer.updates,
    buyProduct: buyer.buy,
    storePrices: buyer.storePrices,
  );
  ref.onDispose(monitor.dispose);
  unawaited(monitor.start());
  return monitor;
});

Future<ReadingVerifyOutcome> verifyReadingPurchase(
  ReadingOperationSender? send,
  ReadingPurchaseUpdate update,
) async {
  // No sender: this build cannot verify (internal). The record stays.
  if (send == null) return ReadingVerifyOutcome.unverifiable;
  final platform = defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android';
  final wire = await send('POST', '/v1/reading-entitlements/verify', {
    'platform': platform,
    'productId': update.productId,
    'purchaseToken': update.token,
  });
  // Only an explicit 200 answer may drop the record; 4xx/5xx keep it.
  if (wire == null || wire.statusCode != 200) return ReadingVerifyOutcome.unavailable;
  final data = wire.json?['data'];
  if (data is Map && data['granted'] == true) {
    // The server's answer is the only credit count; `idempotent` grants nothing new.
    return platform == 'android' && data['consumeState'] == 'done'
        ? ReadingVerifyOutcome.grantedStoreFinished
        : ReadingVerifyOutcome.granted;
  }
  if (data is! Map || _transient.contains(data['reason'])) {
    return ReadingVerifyOutcome.unavailable;
  }
  // D-210: the server keeps a review record; the device keeps its record.
  if (_ownership.contains(data['reason'])) return ReadingVerifyOutcome.ownershipUnverified;
  return ReadingVerifyOutcome.rejected;
}

/// Server answers that say "not now", not "not valid".
const _transient = {'pending', 'commerce_closed', 'provider_unavailable'};

/// D-210: "not provably this account's purchase" — never "not paid".
const _ownership = {
  'account_mismatch',
  'account_unverified',
  'purchase_bound_to_other_account',
};
