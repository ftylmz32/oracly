/// Test-only Premium status for widget tests that need an ACTIVE (or
/// explicitly inactive) membership without running the commerce stack.
/// Any call into the underlying service throws, so a test can never
/// accidentally exercise real membership logic through this fake.
library;

import 'package:oracly_new/core/services/premium_service.dart';
import 'package:oracly_new/features/premium/controllers/premium_status_controller.dart';

class _NoServicePremium implements PremiumService {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw StateError('FakePremiumStatus: membership service must not be called');
}

class FakePremiumStatus extends PremiumStatusController {
  FakePremiumStatus({this.active = true}) : super(_NoServicePremium());

  final bool active;

  @override
  bool get loaded => true;

  @override
  bool get isPremium => active;
}
