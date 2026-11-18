library;

import 'package:flutter/material.dart';

import '../../../core/brand/oracly_brand_mark.dart';
import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/app_icons.dart';
import '../../../core/design_system/oracly_header_action.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'free_fortune_access_copy.dart';

class FreeFortuneHeader extends StatelessWidget {
  const FreeFortuneHeader({
    super.key,
    required this.onBack,
    this.lines = const [],
  });

  final VoidCallback onBack;
  final List<String> lines;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth;
        return Column(
          children: [
            Row(
              children: [
                OraclyHeaderAction(
                  icon: AppIcons.back,
                  label: OraclyL10n.t(L10nKeys.back),
                  size: AppSpacing.s48,
                  onTap: onBack,
                ),
                const Expanded(child: _Wordmark()),
                const SizedBox(width: AppSpacing.s48),
              ],
            ),
            SizedBox(
              height: width * 0.46,
              child: Stack(
                children: [
                  Positioned(
                    left: 0,
                    bottom: 0,
                    width: width * 0.36,
                    height: width * 0.42,
                    child: const _Art(
                      asset: AppAssets.freeFortuneCup,
                      label: 'Kahve fincanı',
                      fit: BoxFit.cover,
                    ),
                  ),
                  Positioned(
                    right: 0,
                    bottom: 0,
                    width: width * 0.34,
                    height: width * 0.46,
                    child: const _Art(
                      asset: AppAssets.freeFortuneHand,
                      label: 'Tarot kartlı el',
                      fit: BoxFit.contain,
                      alignment: Alignment.bottomRight,
                    ),
                  ),
                  Align(
                    alignment: const Alignment(0, -0.08),
                    child: Padding(
                      padding: EdgeInsets.symmetric(horizontal: width * 0.32),
                      child: FittedBox(
                        fit: BoxFit.scaleDown,
                        child: Text(
                          FreeFortuneAccessCopy.title,
                          textAlign: TextAlign.center,
                          style: ReadingTypography.sectionTitle(fontSize: 22).copyWith(
                            color: AppColors.goldLight, height: 1.02, letterSpacing: 0.2),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: AppSpacing.s4),
            for (final line in lines)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s12),
                child: Text(
                  line,
                  textAlign: TextAlign.center,
                  style: ReadingTypography.secondary(color: AppColors.goldLight),
                ),
              ),
          ],
        );
      },
    );
  }
}

class _Wordmark extends StatelessWidget {
  const _Wordmark();

  @override
  Widget build(BuildContext context) {
    return FittedBox(
      fit: BoxFit.scaleDown,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const ClipOval(child: OraclyBrandMark(size: 28)),
          const SizedBox(width: AppSpacing.s8),
          Text(
            'ORACLY',
            style: ReadingTypography.sectionTitle(fontSize: 16).copyWith(
              color: AppColors.goldLight, letterSpacing: 3),
          ),
        ],
      ),
    );
  }
}

class _Art extends StatelessWidget {
  const _Art({
    required this.asset,
    required this.label,
    this.fit = BoxFit.contain,
    this.alignment = Alignment.center,
  });

  final String asset;
  final String label;
  final BoxFit fit;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) {
    return Image.asset(asset, fit: fit, alignment: alignment, semanticLabel: label);
  }
}
