/// Explicit intentions the user may name. Never inferred.
library;

enum UserIntent {
  love,
  peace,
  future,
  direction,
  selfDiscovery,
  beginning,
  dreams,
  open,
}

enum IntentStatus { unset, skipped, selected }

enum IntentReason { fresh, afterCompleted, revisit, continuePrior }
