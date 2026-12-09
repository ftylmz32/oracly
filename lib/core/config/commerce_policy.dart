/// D-202 — may this build START a new paid in-app purchase?
///
/// One decision, derived only from the D-201 policy signal
/// [OraclyRuntimeConfig.isAiDisabledByPolicy]: the internal build has no AI,
/// so selling it Premium, fortune packs or reading credits would charge for
/// a service it cannot deliver. Every purchase service checks this BEFORE
/// it asks the store to buy anything; screens may hide buttons too, but the
/// service gate is the guarantee.
///
/// Not affected: restoring purchases, managing an existing subscription,
/// showing owned entitlements / balances, and settling or recovering a
/// purchase that was already made (the user paid; it must still be
/// credited). Production and QA always allow new purchases.
library;

import 'oracly_runtime_config.dart';

abstract final class CommercePolicy {
  CommercePolicy._();

  /// Live decision for this process.
  static bool get allowsNewPurchase => evaluate(OraclyRuntimeConfig.resolve());

  /// Pure decision over the resolved runtime config.
  static bool evaluate(OraclyRuntimeConfig config) =>
      !config.isAiDisabledByPolicy;
}
