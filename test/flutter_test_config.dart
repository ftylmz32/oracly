import 'dart:async';

import 'package:flutter_test/flutter_test.dart';

/// Completes a system-font relayout that the engine can schedule after the
/// last explicit pump. The callback is the framework's own; it no-ops once
/// the render object is detached. It must run before the binding checks for
/// a leftover transient callback.
Future<void> testExecutable(FutureOr<void> Function() testMain) async {
  OraclyTestBinding();
  await testMain();
}

class OraclyTestBinding extends AutomatedTestWidgetsFlutterBinding {
  @override
  void postTest() {
    if (transientCallbackCount > 0) {
      handleBeginFrame(Duration.zero);
      handleDrawFrame();
    }
    super.postTest();
  }
}
