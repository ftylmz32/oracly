/// Product flags for real implemented variants — no speculative toggles.
library;

import 'feature_flag_definition.dart';
import 'feature_flag_type.dart';

abstract final class ProductFeatureFlags {
  ProductFeatureFlags._();

  static const tarot7Card = FeatureFlagDefinition(
    key: 'tarot_7_card',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  /// Phase 6F — Classical single/three/five Narrative V2 live path.
  /// Remote `false` restores legacy AI Tarot without migration.
  static const tarotNarrativeV2 = FeatureFlagDefinition(
    key: 'tarot_narrative_v2',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  static const tarotAnimation = FeatureFlagDefinition(
    key: 'tarot_animation',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  static const newOrVoice = FeatureFlagDefinition(
    key: 'new_or_voice',
    type: FeatureFlagType.boolean,
    defaultValue: true,
    minAppVersion: '1.0.0',
  );

  static const coffeeResult = FeatureFlagDefinition(
    key: 'coffee_result',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  static const astrologyVisual = FeatureFlagDefinition(
    key: 'astrology_visual',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  static const newDailyEngine = FeatureFlagDefinition(
    key: 'new_daily_engine',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  /// Shipping Narrative V1. Remote `false` restores the local archive.
  static const yildiznameNarrativeV1 = FeatureFlagDefinition(
    key: 'yildizname_narrative_v1',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  /// Sends the saved preferred name with a Yıldızname narrative request.
  /// Remote `false` is the kill switch for a backend without the field.
  static const yildiznameAddressName = FeatureFlagDefinition(
    key: 'yildizname_address_name',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  /// Coffee V3 three-photo client capture (two cup views + saucer; Turkish
  /// only). Gates starting a NEW capture only — an existing V3 draft stays
  /// reachable and an already-created V3 operation always recovers. Dark by
  /// default. A new key on purpose: a value ever set for the retired
  /// four-view key can never switch this flow on.
  /// Store fortune packs. The chamber is open again.
  /// A purchase still needs ORACLY_FORTUNE_PACK_CHECKOUT_READY.
  static const fortunePackOffers = FeatureFlagDefinition(
    key: 'fortune_pack_offers',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  static const coffeeV3ThreeView = FeatureFlagDefinition(
    key: 'coffee_v3_three_view',
    type: FeatureFlagType.boolean,
    defaultValue: false,
  );

  /// Ad SDK and consent. Open for the existing test units.
  /// Release ads still need ORACLY_ADS_RELEASE_APPROVED.
  static const adsV1 = FeatureFlagDefinition(
    key: 'ads_v1',
    type: FeatureFlagType.boolean,
    defaultValue: true,
  );

  /// v13 web account deletion code tile in the Privacy Control Center.
  ///
  /// HARD-OFF release gate, deliberately NOT a [FeatureFlagDefinition] and NOT
  /// in [catalog]: remote config, debug overrides and defaults can never turn
  /// it on. The backend issue/redeem endpoints and the web form do not exist
  /// yet (release blockers RB-001, RB-002); enabling requires a reviewed code
  /// change after both close. Hides only that tile — in-app account deletion
  /// and the data deletion link are unaffected.
  static const bool accountDeletionCodeEnabled = false;

  static const catalog = <FeatureFlagDefinition>[
    tarot7Card,
    tarotNarrativeV2,
    tarotAnimation,
    newOrVoice,
    coffeeResult,
    astrologyVisual,
    newDailyEngine,
    yildiznameNarrativeV1,
    yildiznameAddressName,
    fortunePackOffers,
    coffeeV3ThreeView,
    adsV1,
  ];

  static Map<String, bool> defaults() => {
    for (final flag in catalog) flag.key: flag.defaultValue,
  };

  static FeatureFlagDefinition? definitionFor(String key) {
    for (final flag in catalog) {
      if (flag.key == key) return flag;
    }
    return null;
  }
}
