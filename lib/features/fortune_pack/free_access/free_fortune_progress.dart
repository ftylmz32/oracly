/// Six rewarded steps. A client observation never opens a reading.
library;

enum FreeFortuneAdsBlock { premium, paid }

enum FreeFortuneStepState { done, current, waiting }

class FreeFortuneProgress {
  const FreeFortuneProgress({
    required this.completed,
    required this.confirmed,
    required this.preview,
    required this.readingOpen,
    required this.adsBlocked,
  });

  static const total = 6;

  /// Production SSV and the six-completion contract are not ready.
  /// Leave this false. A true value must not be shipped from the client.
  static const serverSixStepReady = false;

  final int completed;
  final bool confirmed;
  final bool preview;
  final bool readingOpen;
  final FreeFortuneAdsBlock? adsBlocked;

  bool get grantsCredit => false;

  FreeFortuneStepState stateFor(int index) {
    if (index <= completed) return FreeFortuneStepState.done;
    if (index == completed + 1) return FreeFortuneStepState.current;
    return FreeFortuneStepState.waiting;
  }

  static FreeFortuneProgress resolve({
    required bool releaseMode,
    int? previewCompleted,
    required bool premium,
    required bool paidReading,
    bool serverReady = serverSixStepReady,
    int serverCompleted = 0,
  }) {
    final blocked = premium
        ? FreeFortuneAdsBlock.premium
        : paidReading
        ? FreeFortuneAdsBlock.paid
        : null;
    if (!releaseMode && previewCompleted != null) {
      return FreeFortuneProgress(
        completed: _bound(previewCompleted),
        confirmed: false,
        preview: true,
        readingOpen: false,
        adsBlocked: blocked,
      );
    }
    if (serverReady) {
      final completed = _bound(serverCompleted);
      return FreeFortuneProgress(
        completed: completed,
        confirmed: true,
        preview: false,
        readingOpen: blocked == null && completed >= total,
        adsBlocked: blocked,
      );
    }
    return FreeFortuneProgress(
      completed: 0,
      confirmed: false,
      preview: false,
      readingOpen: false,
      adsBlocked: blocked,
    );
  }

  static int _bound(int value) {
    if (value < 0) return 0;
    if (value > total) return total;
    return value;
  }
}
