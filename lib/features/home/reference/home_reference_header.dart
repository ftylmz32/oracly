/// Home header — emblem+wordmark left, Premium pill right (no menu/gems).
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/brand/oracly_brand_mark.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'home_header_crown.dart';
import 'home_reference_scope.dart';

class HomeReferenceHeader extends StatelessWidget {
  /// Legacy — not shown on master Home header.
  static const tagline = '';

  const HomeReferenceHeader({
    super.key,
    this.onPremiumTap,
  });

  final VoidCallback? onPremiumTap;

  @override
  Widget build(BuildContext context) {
    final layout = HomeReferenceScope.maybeOf(context);
    final titleSize = layout?.greetingTitleSize ?? 18;

    return LayoutBuilder(
      builder: (context, constraints) {
        final height = constraints.maxHeight.isFinite
            ? constraints.maxHeight
            : (layout?.headerHeight ?? 48);
        return SizedBox(
          height: height,
      child: Row(
        children: [
          Expanded(
            child: OraclyA11y.chromeTextScale(
              child: Row(
                mainAxisAlignment: MainAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  const ExcludeSemantics(
                    child: ClipOval(child: OraclyBrandMark(size: 28)),
                  ),
                  const SizedBox(width: 10),
                  Flexible(
                    child: Semantics(
                      header: true,
                      label: 'ORACLY',
                      child: Text(
                        'ORACLY',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: OraclyDisplayType.wordmark(size: titleSize),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          _HomePremiumPill(
            onTap: onPremiumTap ??
                () => OraclyNavigationService.openPremium(context),
          ),
        ],
      ),
    );
      },
    );
  }
}

class _HomePremiumPill extends StatelessWidget {
  const _HomePremiumPill({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final label = OraclyL10n.t('home.header.premium');
    return Semantics(
      button: true,
      label: label,
      child: OraclyPressable(
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: OraclyA11y.minTouchTarget),
          child: DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(999),
                color: const Color(0xFF140A24),
                border: Border.all(color: const Color(0xFFE8C872), width: 1),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    HomeHeaderCrown(color: OraclyPalette.brightGold),
                    const SizedBox(width: 6),
                    Text(
                      label,
                      maxLines: 1,
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0,
                        color: OraclyPalette.brightGold,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
    );
  }
}
