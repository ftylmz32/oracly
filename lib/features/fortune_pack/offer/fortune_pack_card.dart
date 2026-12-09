/// One compact pack card. Purchase stays closed until a store price exists.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/app_icons.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'fortune_pack_gold_button.dart';
import 'fortune_pack_surface.dart';
import 'fortune_pack_offer.dart';
import 'fortune_pack_offer_copy.dart';

class FortunePackCard extends StatelessWidget {
  const FortunePackCard({
    super.key,
    required this.offer,
    required this.onPurchase,
  });

  final FortunePackOffer offer;
  final ValueChanged<FortunePackOffer> onPurchase;

  bool get _featured => offer.emphasis == FortunePackEmphasis.steady;

  @override
  Widget build(BuildContext context) {
    return FortunePackSurface(
      featured: _featured,
      padding: const EdgeInsets.fromLTRB(AppSpacing.s12, AppSpacing.s8, AppSpacing.s12, AppSpacing.s8),
      child: _body(offer.buyOpen),
    );
  }

  Widget _body(bool open) {
    final quiet = ReadingTypography.secondary().copyWith(fontSize: 13, height: 1.3);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            if (_featured) ...[
              Icon(AppIcons.premium, size: 13, color: OraclyChrome.goldLight),
              const SizedBox(width: AppSpacing.s4),
            ],
            Text(_eyebrow, style: ReadingTypography.eyebrow(fontSize: 11)),
          ],
        ),
        Row(
          children: [
            Expanded(child: Text(offer.title, style: ReadingTypography.sectionTitle(fontSize: 18))),
            _badge(),
          ],
        ),
        Text(offer.detail, style: quiet),
        const SizedBox(height: AppSpacing.s4),
        Row(
          children: [
            Icon(AppIcons.gems, size: 14, color: OraclyChrome.goldLight.withValues(alpha: 0.8)),
            const SizedBox(width: AppSpacing.s4),
            Expanded(
              child: Text(
                _price,
                style: ReadingTypography.bodyCore(color: open ? OraclyChrome.goldLight : null).copyWith(fontSize: 15, height: 1.2),
              ),
            ),
          ],
        ),
        const SizedBox(height: AppSpacing.s8),
        _buy(open),
      ],
    );
  }

  Widget _badge() {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: AppColors.royalViolet.withValues(alpha: 0.8),
        borderRadius: OraclyChrome.pillRadius,
        border: Border.all(color: AppColors.gold.withValues(alpha: _featured ? 0.9 : 0.5)),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: 2),
        child: Text(offer.text?.badge ?? '${offer.units} hak', style: ReadingTypography.sectionLabel(fontSize: 11)),
      ),
    );
  }

  Widget _buy(bool open) {
    return FortunePackGoldButton(
      label: open ? FortunePackOfferCopy.buy : offer.text?.buyClosed ?? FortunePackOfferCopy.buyClosed,
      enabled: open,
      featured: _featured,
      onTap: open ? () => onPurchase(offer) : null,
    );
  }

  String get _price {
    if (offer.priceLine.isEmpty) return offer.text?.priceWaiting ?? FortunePackOfferCopy.priceWaiting;
    if (offer.showsPreview) return '${FortunePackOfferCopy.previewMark} · ${offer.priceLine}';
    return offer.priceLine;
  }

  String get _eyebrow {
    final text = offer.text;
    if (text != null) return text.eyebrow;
    return switch (offer.emphasis) {
      FortunePackEmphasis.quiet => 'Tek okuma',
      FortunePackEmphasis.steady => 'Ana seçenek',
      FortunePackEmphasis.lasting => 'On okuma',
    };
  }
}
