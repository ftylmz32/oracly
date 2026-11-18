/// A fullscreen ad pauses the Flutter activity after it is shown.
/// Pausing before that show is an interruption, not a completed ad.
library;

import 'package:flutter/widgets.dart';

class DebugAdAttempt {
  var showing = false;
  var abandoned = false;

  void onLifecycle(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) return;
    if (!showing) abandoned = true;
  }

  bool get abandonedBeforeShow => abandoned && !showing;

  void begin() {
    showing = false;
    abandoned = false;
  }
}
