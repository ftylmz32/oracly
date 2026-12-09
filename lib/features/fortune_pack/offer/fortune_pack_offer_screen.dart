/// Fortune-pack offer. Coffee and palm open it only while the flag is on.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/oracly_app_bar.dart';
import '../../../core/feature_flags/feature_flag_runtime.dart';
import '../../../core/feature_flags/product_feature_flags.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import 'fortune_pack_atmosphere.dart';
import 'fortune_pack_card.dart';
import 'fortune_pack_chamber.dart';
import 'fortune_pack_offer.dart';
import 'fortune_pack_offer_copy.dart';
import 'fortune_pack_offer_header.dart';
import 'fortune_pack_offer_variant.dart';
import 'fortune_pack_sample_link.dart';
import 'fortune_pack_trust_block.dart';

class FortunePackOfferScreen extends StatelessWidget {
  const FortunePackOfferScreen({
    super.key,
    this.flagEnabled,
    this.preview = false,
    this.offers,
    this.onPurchase,
    this.atmosphere,
    this.notice,
    this.onHelp,
    this.heldStatus,
    this.verifiedBalance,
    this.footer,
    this.variant,
  });

  final bool? flagEnabled;
  final bool preview;
  final List<FortunePackOffer>? offers;
  final ValueChanged<FortunePackOffer>? onPurchase;
  final Gradient? atmosphere;
  final String? notice;
  final VoidCallback? onHelp;
  final Widget? heldStatus;
  final String? verifiedBalance;
  final Widget? footer;

  /// Replaces the fortune-right copy and packs; purchase stays closed.
  final FortunePackOfferVariant? variant;

  bool get _open {
    return flagEnabled ??
        FeatureFlagRuntime.isEnabled(ProductFeatureFlags.fortunePackOffers.key);
  }

  @override
  Widget build(BuildContext context) {
    return OraclyScaffold(
      backgroundGradient: atmosphere ?? FortunePackChamber.background,
      child: Stack(
        children: [
          const Positioned.fill(child: FortunePackAtmosphere()),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(AppSpacing.s12, AppSpacing.s4, AppSpacing.s20, 0),
                child: !_open
                    ? OraclyAppBar.back(title: '')
                    : variant == null
                        ? const FortunePackOfferHeader()
                        : FortunePackOfferHeader(title: variant!.title, intro: variant!.intro),
              ),
              Expanded(
                child: ListView(
                  physics: CraftsmanshipRhythm.scrollPhysics,
                  padding: const EdgeInsets.fromLTRB(
                    AppSpacing.s20,
                    AppSpacing.s8,
                    AppSpacing.s20,
                    AppSpacing.s24,
                  ),
                  children: _open ? _offer() : _closed(),
                ),
              ),
              if (footer != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(
                    AppSpacing.s20,
                    AppSpacing.s8,
                    AppSpacing.s20,
                    AppSpacing.s16,
                  ),
                  child: footer!,
                ),
            ],
          ),
        ],
      ),
    );
  }

  List<Widget> _closed() {
    return [
      Text(variant?.closed ?? FortunePackOfferCopy.closed, style: ReadingTypography.body()),
    ];
  }

  List<Widget> _offer() {
    final variant = this.variant;
    final packs = variant?.offers ??
        offers ??
        (preview
            ? FortunePackOfferCatalog.preview()
            : FortunePackOfferCatalog.unavailable());
    return [
      if (heldStatus != null) ...[
        heldStatus!,
        const SizedBox(height: AppSpacing.s8),
      ],
      if (verifiedBalance != null && verifiedBalance!.trim().isNotEmpty) ...[
        Text(verifiedBalance!, style: ReadingTypography.secondary()),
        const SizedBox(height: AppSpacing.s8),
      ],
      if (notice != null && notice!.trim().isNotEmpty) ...[
        const SizedBox(height: AppSpacing.s8),
        Text(notice!, style: ReadingTypography.secondary()),
        if (onHelp != null)
          FortunePackSampleLink(atmosphere: atmosphere, label: FortunePackOfferCopy.helpLink, onOpen: onHelp),
      ],
      const SizedBox(height: AppSpacing.s8),
      if (variant == null) ...[
        FortunePackSampleLink(atmosphere: atmosphere),
        const SizedBox(height: AppSpacing.s8),
      ],
      for (final offer in packs) ...[
        FortunePackCard(
          offer: offer,
          onPurchase: (selected) {
            if (!selected.buyOpen || (variant != null && selected.text?.buyOpen != true)) return;
            onPurchase?.call(selected);
          },
        ),
        const SizedBox(height: AppSpacing.s8),
      ],
      FortunePackTrustBlock(notes: variant?.trust ?? FortunePackOfferCopy.trust),
    ];
  }
}
