import 'package:flutter/widgets.dart';

import '../../../core/l10n/l10n.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../shared/widgets/oracly_quiet_link.dart';

/// Opens Privacy, where third-party AI sharing can be turned back on.
/// It never sends anything; a new send waits for the person's own tap.
class ReadingAiConsentLink extends StatelessWidget {
  const ReadingAiConsentLink({super.key});

  @override
  Widget build(BuildContext context) {
    return OraclyQuietLink(
      label: OraclyL10n.t(L10nKeys.privacy),
      onTap: () => OraclyNavigationService.openPrivacy(context),
    );
  }
}
