/// D-207 — user-led actions for a purchase the store has not settled:
/// "check again" (asks the store once more) and, only after a check of a
/// stuck start, a two-step "let go" with the double-payment warning.
/// Quiet links only; the gold button stays the buy action.
library;

import 'package:flutter/widgets.dart';

import '../../../shared/widgets/oracly_quiet_link.dart';
import '../copy/reading_commerce_copy.dart';
import '../services/reading_purchase_models.dart';

class ReadingPendingActions extends StatefulWidget {
  const ReadingPendingActions({
    super.key,
    required this.kind,
    required this.onRecheck,
    required this.onRelease,
    required this.onNote,
  });

  final ReadingBuyKind kind;
  final Future<ReadingBuyKind?> Function() onRecheck;
  final Future<ReadingBuyKind?> Function() onRelease;

  /// The line to show and the state it stands for (null: nothing waits).
  final void Function(String? message, ReadingBuyKind? kind) onNote;

  static bool shows(ReadingBuyKind? kind) => const {
        ReadingBuyKind.awaitingStore,
        ReadingBuyKind.pending,
        ReadingBuyKind.failed,
        ReadingBuyKind.unattributed,
        ReadingBuyKind.storeUnreachable,
        ReadingBuyKind.ownershipUnverified, // D-210: user-led re-ask only
      }.contains(kind);

  @override
  State<ReadingPendingActions> createState() => _ReadingPendingActionsState();
}

class _ReadingPendingActionsState extends State<ReadingPendingActions> {
  bool _busy = false;
  bool _checked = false;
  bool _confirming = false;

  Future<void> _recheck() async {
    if (_busy) return;
    setState(() => _busy = true);
    final kind = await widget.onRecheck();
    if (!mounted) return;
    setState(() {
      _busy = false;
      // D-208: only a check that reached the store offers a let-go.
      _checked = kind != ReadingBuyKind.storeUnreachable;
      _confirming = false;
    });
    widget.onNote(
      kind == ReadingBuyKind.awaitingStore
          ? ReadingCommerceCopy.recheckEmpty
          : (kind == null ? null : ReadingCommerceCopy.of(kind)),
      kind,
    );
  }

  Future<void> _release() async {
    if (_busy) return;
    if (!_confirming) {
      setState(() => _confirming = true);
      widget.onNote(ReadingCommerceCopy.releaseWarning, widget.kind);
      return;
    }
    setState(() => _busy = true);
    final kept = await widget.onRelease();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _confirming = false;
      _checked = false; // D-208: one check, one let-go
    });
    widget.onNote(
      kept == null ? ReadingCommerceCopy.released : ReadingCommerceCopy.of(kept),
      kept,
    );
  }

  @override
  Widget build(BuildContext context) {
    final canRelease = _checked && widget.kind == ReadingBuyKind.awaitingStore;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        OraclyQuietLink(label: ReadingCommerceCopy.recheck, onTap: _recheck, muted: _busy),
        if (canRelease)
          OraclyQuietLink(
            label: _confirming
                ? ReadingCommerceCopy.releaseConfirm
                : ReadingCommerceCopy.release,
            onTap: _release,
            muted: !_confirming,
          ),
      ],
    );
  }
}
