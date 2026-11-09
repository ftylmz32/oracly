/// Last server-verified spendable balance. Held and pending credits stay out.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../offer/fortune_pack_offer_copy.dart';
import 'fortune_pack_access.dart';

String? fortuneVerifiedBalance(FortunePackAccess access) {
  if (access.status != 'ready' || !access.creditsRequired) return null;
  return '${FortunePackOfferCopy.heldBalance}: ${access.available}';
}

class FortunePackVerifiedBalance extends StatelessWidget {
  const FortunePackVerifiedBalance({
    super.key,
    required this.access,
    required this.child,
  });

  final FortunePackAccess access;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final label = fortuneVerifiedBalance(access);
    if (label == null) return child;
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(AppSpacing.s16, AppSpacing.s8, AppSpacing.s16, 0),
          child: Text(label, textAlign: TextAlign.center, style: ReadingTypography.secondary()),
        ),
        Expanded(child: child),
      ],
    );
  }
}
