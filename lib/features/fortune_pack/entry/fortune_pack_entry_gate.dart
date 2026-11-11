library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/navigation/oracly_routes.dart';
import '../offer/fortune_pack_offer.dart';
import '../offer/fortune_pack_offer_copy.dart';
import '../offer/fortune_pack_offer_screen.dart';
import '../purchase/fortune_pack_store_query.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_entry_binding.dart';
import 'fortune_pack_entry_provider.dart';
import 'paid_fortune_create_mode.dart';
import '../../reading_operation/models/reading_operation_status.dart';
import 'fortune_pack_held_panel.dart';
import 'fortune_pack_verified_balance.dart';

class FortunePackEntryGate extends ConsumerStatefulWidget {
  const FortunePackEntryGate({
    super.key,
    required this.child,
    this.readingType = ReadingType.coffee,
  });

  final Widget child;
  final ReadingType readingType;

  @override
  ConsumerState<FortunePackEntryGate> createState() =>
      _FortunePackEntryGateState();
}

class _FortunePackEntryGateState extends ConsumerState<FortunePackEntryGate> {
  FortunePackAccess _access = FortunePackAccess.blocked;
  FortunePackStoreListing _store = const FortunePackStoreListing();
  String? _notice;
  var _entered = false;
  var _buying = false;
  var _account = '';
  Object? _paidChoice;
  late final _choice = ref.read(selectedFortuneReadingProvider.notifier);
  @override
  void dispose() {
    final choice = _paidChoice;
    Future.microtask(() {
      if (choice != null && identical(_choice.state, choice)) {
        _choice.state = null;
      }
    });
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load({bool allowEntry = true}) async {
    final binding = ref.read(fortunePackEntryBindingProvider);
    final account = binding.accountId;
    try {
      final access = await binding.loadAccess();
      final store = access.purchaseOpen
          ? await binding.loadStore()
          : const FortunePackStoreListing();
      if (!mounted ||
          account != ref.read(fortunePackEntryBindingProvider).accountId) {
        return;
      }
      final decision = decideFortuneGate(
        accountId: account,
        access: access,
        allowEntry: allowEntry,
      );
      ref.read(verifiedFortuneAccessProvider.notifier).state =
          decision.verification;
      if (decision.entered) {
        ref.read(selectedFortuneReadingProvider.notifier).state = (
          accountId: account,
          readingType: widget.readingType,
        );
        _paidChoice = _choice.state;
      }
      ref.read(fortuneCreditDeniedProvider.notifier).state = false;
      setState(() {
        _account = account;
        _access = decision.access;
        _store = decision.verification == null
            ? const FortunePackStoreListing()
            : store;
        _entered = decision.entered;
        _notice = decision.notice;
      });
    } catch (_) {
      if (!mounted ||
          account != ref.read(fortunePackEntryBindingProvider).accountId) {
        return;
      }
      ref.read(verifiedFortuneAccessProvider.notifier).state = null;
      setState(() {
        _account = account;
        _access = FortunePackAccess.blocked;
        _entered = false;
        _notice = FortunePackOfferCopy.unavailableNotice;
      });
    }
  }

  Future<void> _buy(FortunePackOffer offer) async {
    if (_buying || !offer.canPurchase || !_access.purchaseOpen) return;
    final product = fortunePackListedProduct(
      productId: offer.productId,
      products: _store.products,
      notFoundIds: _store.notFoundIds,
    );
    if (product == null) return;
    setState(() => _buying = true);
    final outcome = await ref
        .read(fortunePackEntryBindingProvider)
        .buy(
          product: product,
          platform: Theme.of(context).platform == TargetPlatform.iOS
              ? 'ios'
              : 'android',
        );
    if (!mounted) return;
    final granted =
        outcome.units > 0 &&
        (outcome.status == 'granted' || outcome.status == 'replayed');
    setState(() => _buying = false);
    if (granted) {
      await _load();
      return;
    }
    setState(() => _notice = fortunePurchaseNotice(outcome.status));
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(fortunePackBalanceEpochProvider, (_, _) => _load());
    final account = ref.watch(fortunePackEntryBindingProvider).accountId;
    if (_account.isNotEmpty && account != _account) {
      _account = account;
      _access = FortunePackAccess.blocked;
      _notice = null;
      _entered = false;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _load();
      });
    }
    final denied = ref.watch(fortuneCreditDeniedProvider);
    if (_entered && !denied) {
      return FortunePackVerifiedBalance(access: _access, child: widget.child);
    }
    final waiting = _access.held > 0 || _access.heldOperations.isNotEmpty;
    final offers = _access.purchaseOpen
        ? FortunePackOfferCatalog.fromStore(
            products: _store.products,
            notFoundIds: _store.notFoundIds,
          )
        : FortunePackOfferCatalog.unavailable();
    return FortunePackOfferScreen(
      flagEnabled: true,
      offers: offers,
      notice: _notice,
      verifiedBalance: waiting ? null : fortuneVerifiedBalance(_access),
      heldStatus: waiting
          ? FortunePackHeldPanel(
              accountId: account,
              operations: _access.heldOperations,
              available: _access.available,
              reserved: _access.reserved,
              onCheck: (operation) =>
                  ref.read(fortunePackEntryBindingProvider).recover(operation),
              onReload: () async {
                await _load(allowEntry: false);
                return _access;
              },
              onOpenResult: (operation) {
                final route = operation.readingType == 'palm'
                    ? OraclyRoutes.palm
                    : OraclyRoutes.coffee;
                Navigator.of(context).pushNamed(
                  route,
                  arguments: {'operationId': operation.operationId},
                );
              },
              onContinue: () {
                ref.read(selectedFortuneReadingProvider.notifier).state = (
                  accountId: account,
                  readingType: widget.readingType,
                );
                _paidChoice = _choice.state;
                setState(() => _entered = true);
              },
              onHelp: () => Navigator.of(context).pushNamed(OraclyRoutes.help),
              onSettled: (message, available) => setState(() {
                _notice = available == null
                    ? message
                    : '$message ${FortunePackOfferCopy.heldBalance}: $available';
              }),
            )
          : null,
      onPurchase: _buy,
    );
  }
}
