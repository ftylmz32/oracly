/// K10 create-refusal lines for Coffee V2 (TR / EN / RU). Existing keys
/// only: a refusal is never worded as a lost connection, and nothing here
/// offers a purchase (the credit route is the existing quiet link).
library;

import '../../../../core/copy/transparency_copy.dart';
import '../../../../core/l10n/l10n.dart';
import '../../../reading_commerce/copy/reading_commerce_copy.dart';
import '../controllers/coffee_v2_flow_controller.dart';

String? coffeeV2CreateBlockLine(CoffeeV2CreateBlock? block) => switch (block) {
  CoffeeV2CreateBlock.unavailable => OraclyL10n.t('coffee.analysis_unavailable'),
  CoffeeV2CreateBlock.creditRequired => ReadingCommerceCopy.creditNeeded,
  CoffeeV2CreateBlock.connectionLost => OraclyL10n.t('resilience.offline'),
  CoffeeV2CreateBlock.aiConsentRequired => TransparencyCopy.aiConsentRequired,
  null => null,
};
