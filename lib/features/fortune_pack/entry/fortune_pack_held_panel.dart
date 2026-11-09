/// Status for a held fortune credit. It checks stored evidence only.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../offer/fortune_pack_gold_button.dart';
import '../offer/fortune_pack_surface.dart';
import '../offer/fortune_pack_offer_copy.dart';
import '../offer/fortune_pack_sample_link.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_held.dart';

class FortunePackHeldPanel extends StatefulWidget {
  const FortunePackHeldPanel({
    super.key,
    required this.accountId,
    required this.operations,
    required this.available,
    required this.reserved,
    required this.onCheck,
    required this.onReload,
    required this.onOpenResult,
    required this.onContinue,
    required this.onHelp,
    required this.onSettled,
  });

  final String accountId;
  final List<FortunePackHeldOperation> operations;
  final int available;
  final int reserved;
  final Future<FortunePackHeldCheck> Function(FortunePackHeldOperation operation) onCheck;
  final Future<FortunePackAccess?> Function() onReload;
  final ValueChanged<FortunePackHeldOperation> onOpenResult;
  final VoidCallback onContinue;
  final VoidCallback onHelp;
  final void Function(String message, int? available) onSettled;

  @override
  State<FortunePackHeldPanel> createState() => _FortunePackHeldPanelState();
}

class _FortunePackHeldPanelState extends State<FortunePackHeldPanel> {
  var _checking = false;
  String? _message;
  int? _shownAvailable;

  @override
  void didUpdateWidget(FortunePackHeldPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.accountId == widget.accountId) return;
    _checking = false;
    _message = null;
    _shownAvailable = null;
  }

  Future<void> _check() async {
    if (_checking) return;
    final operation = widget.operations.isEmpty ? null : widget.operations.first;
    if (operation == null) return;
    final account = widget.accountId;
    setState(() {
      _checking = true;
      _message = null;
    });
    try {
      final result = await widget.onCheck(operation);
      if (!mounted || account != widget.accountId) return;
      if (result.opensResult && operation.opensResult) {
        widget.onOpenResult(operation);
        return;
      }
      final refreshed = result.returnsCredit || result.disposition == 'revoked'
          ? await widget.onReload()
          : null;
      if (!mounted || account != widget.accountId) return;
      final available = result.returnsCredit ? refreshed?.available : null;
      final message = _copy(result);
      setState(() {
        _message = message;
        _shownAvailable = available;
      });
      if (result.returnsCredit || result.disposition == 'revoked') {
        widget.onSettled(message, available);
      }
    } catch (_) {
      if (!mounted || account != widget.accountId) return;
      setState(() => _message = FortunePackOfferCopy.heldNetwork);
    } finally {
      if (mounted && account == widget.accountId) setState(() => _checking = false);
    }
  }

  String _copy(FortunePackHeldCheck result) {
    return switch (result.disposition) {
      'refunded' => FortunePackOfferCopy.heldRefunded,
      'revoked' => FortunePackOfferCopy.heldRevoked,
      'network' => FortunePackOfferCopy.heldNetwork,
      _ => FortunePackOfferCopy.heldNotice,
    };
  }

  @override
  Widget build(BuildContext context) {
    final waiting = _message ?? FortunePackOfferCopy.heldNotice;
    final usable = _shownAvailable ?? widget.available;
    return FortunePackSurface(
      padding: const EdgeInsets.all(AppSpacing.s12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(FortunePackOfferCopy.heldTitle, style: ReadingTypography.sectionTitle(fontSize: 15)),
          const SizedBox(height: AppSpacing.s4),
          Text(waiting, style: ReadingTypography.secondary()),
          const SizedBox(height: AppSpacing.s8),
          Text('${FortunePackOfferCopy.heldBalance}: $usable', style: ReadingTypography.secondary()),
          const SizedBox(height: AppSpacing.s8),
          FortunePackGoldButton(
            label: _checking ? FortunePackOfferCopy.heldChecking : FortunePackOfferCopy.heldCheck,
            enabled: !_checking && widget.operations.isNotEmpty,
            onTap: _check,
          ),
          if (widget.available > 0 || widget.reserved > 0)
            FortunePackSampleLink(label: FortunePackOfferCopy.heldContinue, onOpen: widget.onContinue),
          FortunePackSampleLink(label: FortunePackOfferCopy.heldHelp, onOpen: widget.onHelp),
        ],
      ),
    );
  }
}
