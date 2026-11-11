/// Scripted server pass count for widget/unit tests (no network).
library;

import 'package:oracly_new/features/tarot/economy/deep_tarot_pass_service.dart';

class FakeDeepTarotPassService implements DeepTarotPassService {
  FakeDeepTarotPassService([this.available]);

  /// null = server unknown (offline / 503 / older backend).
  int? available;
  int calls = 0;

  @override
  Future<int?> fetchAvailable() async {
    calls += 1;
    return available;
  }
}
