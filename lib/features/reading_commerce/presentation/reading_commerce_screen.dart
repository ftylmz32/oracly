import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/widgets/chamber_waiting_orb.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import '../../reading_operation/providers/reading_live_provider.dart';
import '../copy/reading_commerce_copy.dart';
import '../models/reading_commerce_view.dart';
import '../services/reading_purchase_binding.dart';
import '../services/reading_purchase_monitor.dart';
import '../services/reading_purchase_tracker.dart';
import 'reading_commerce_body.dart';
import 'reading_pending_actions.dart';

class ReadingCommerceScreen extends ConsumerStatefulWidget {
  const ReadingCommerceScreen({super.key, this.view});

  /// Test seam. Production loads the server catalog and the store.
  final ReadingCommerceView? view;

  @override
  ConsumerState<ReadingCommerceScreen> createState() =>
      _ReadingCommerceScreenState();
}

class _ReadingCommerceScreenState extends ConsumerState<ReadingCommerceScreen> {
  ReadingCommerceView? _view;
  String? _message;
  ReadingBuyKind? _standing;
  ReadingPurchaseMonitor? _monitor;

  @override
  void initState() {
    super.initState();
    _view = widget.view;
    if (widget.view != null) return;
    _monitor = ref.read(readingPurchaseMonitorProvider);
    _monitor!.addListener(_settled);
    Future.microtask(_load);
  }

  @override
  void dispose() {
    _monitor?.removeListener(_settled);
    super.dispose();
  }

  void _settled(ReadingBuyKind kind, String productId) {
    if (!mounted || kind != ReadingBuyKind.granted) return;
    if (Navigator.of(context).canPop()) Navigator.of(context).pop(true);
  }

  Future<void> _load() async {
    final send = ref.read(readingOperationSenderProvider);
    final monitor = _monitor;
    // D-205: every open retries this account's saved purchases, so the
    // "reopen this screen" line is true. No sender: the record is kept and
    // the screen says this build cannot verify it.
    final standing = monitor == null ? null : await monitor.retry();
    final note = standing == null ? null : ReadingCommerceCopy.of(standing);
    if (mounted) setState(() => _standing = standing);
    final wire = send == null || monitor == null
        ? null
        : await send('GET', '/v1/reading-entitlements/catalog', null);
    final data = wire?.json?['data'];
    if (data is! Map || monitor == null) {
      if (mounted) setState(() => _view = ReadingCommerceView.closed().withMessage(note));
      return;
    }
    if (!mounted) return;
    final open = data['commerce'] == 'open';
    final ios = Theme.of(context).platform == TargetPlatform.iOS;
    final platformAdmitted = ios
        ? data['iosAdmitted'] == true
        : data['androidAdmitted'] == true;
    final prices = open && data['purchasable'] == true && platformAdmitted
        ? await monitor.storePrices()
        : const <String, String>{};
    final balance = data['balance'];
    final coffee = balance is Map ? balance['coffee'] : 0;
    final palm = balance is Map ? balance['palm'] : 0;
    if (!mounted) return;
    setState(() {
      _view = ReadingCommerceView.decide(
        commerceOpen: open,
        purchasable: data['purchasable'] == true,
        platformAdmitted: platformAdmitted,
        storePrices: prices,
        coffeeCredits: coffee is int ? coffee : 0,
        palmCredits: palm is int ? palm : 0,
        billingQa: data['billingQa'] == true,
        message: note ??
            (prices.isEmpty && open && data['purchasable'] == true
                ? ReadingCommerceCopy.unavailable
                : null),
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final view = _view;
    final monitor = _monitor;
    return OraclyScaffold(
      child: view == null
          ? const Center(child: ChamberWaitingOrb())
          : ReadingCommerceBody(
              view: view.withMessage(_message),
              onBuy: view.showCoffee || view.showPalm || view.showPack
                  ? _buy
                  : null,
              actions: monitor != null && ReadingPendingActions.shows(_standing)
                  ? ReadingPendingActions(
                      kind: _standing!,
                      onRecheck: monitor.recheck,
                      onRelease: monitor.release,
                      onNote: _note,
                    )
                  : null,
            ),
    );
  }

  void _show(String? message, ReadingBuyKind? kind) => setState(() {
        _message = message;
        _standing = kind;
      });

  /// D-207: a line from the check-again / let-go actions.
  void _note(String? message, ReadingBuyKind? kind) {
    if (!mounted) return;
    _show(message, kind);
    if (message == null) unawaited(_load()); // nothing waits: fresh balance
  }

  Future<void> _buy(String productId) async {
    final monitor = _monitor;
    if (monitor == null) return;
    final result = await monitor.buy(productId);
    if (!mounted || result == ReadingBuyKind.granted) return;
    _show(ReadingCommerceCopy.of(result), result);
    // Granted but not finished at the store: reload the server balance.
    if (result == ReadingBuyKind.finishPending) await _load();
  }
}
