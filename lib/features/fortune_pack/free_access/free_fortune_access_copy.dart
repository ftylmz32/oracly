/// Copy for the free-reading lobby. A number here is not a granted balance.
library;

import 'free_fortune_progress.dart';

abstract final class FreeFortuneAccessCopy {
  FreeFortuneAccessCopy._();

  static const entry = 'Ücretsiz fal erişimi';
  static const palmSession = 'Bu oturum el falı içindir.';
  static const title = 'BUGÜNKÜ ÜCRETSİZ\nFAL HAKKIN';
  static const allowance = 'Her gün 1 kahve falı ve 2 el falı hakkı.';
  static const adSupport = 'Ücretsiz yorumlar reklam desteğiyle açılır.';
  static const progressTitle = 'Fal erişimi için 6 ödüllü reklam';
  static const howTitle = 'Nasıl çalışır?';
  static const howSteps = [
    'Reklamları tamamla',
    'Ücretsiz hakkını aç',
    'Falına bak',
  ];
  static const watch = 'Sıradaki reklamı izle';
  static const openReading = 'Ücretsiz falı aç';
  static const premiumQuiet = 'Premium’da reklam yok';
  static const paidQuiet = 'Ücretli yorum reklam istemez';
  static const footnote =
      'Premium üyeliği reklamsızdır. Ücretli fal paketlerinde reklam yoktur.';
  static const previewCaption = 'Önizleme. Hak yazılmaz.';
  static const awaitingServer = 'Sunucu onayı bekleniyor.';
  static const quotaFull = 'Bugünkü ücretsiz hak doldu.';
  static const lockedUntilServer = 'Sunucu onayı olmadan açılmaz.';
  static const developer = 'Geliştirici reklamları';
  static const developerNote =
      'Banner, geçiş, açılış ve yerel testler altı adıma sayılmaz. Hak yazılmaz.';

  static String progressLabel(int completed) => 'İlerlemen: $completed / 6';

  static String stepTitle(int index) => '$index. Ödüllü reklam';

  static String stepStatus(FreeFortuneStepState state) => switch (state) {
    FreeFortuneStepState.done => 'Tamamlandı',
    FreeFortuneStepState.current => 'Sıradaki',
    FreeFortuneStepState.waiting => 'Bekliyor',
  };

  static String confirmedBalance({
    required int coffee,
    required int palm,
  }) => 'Bugün kalan: $coffee kahve, $palm el.';

  static String cta(FreeFortuneProgress progress) {
    return switch (progress.adsBlocked) {
      FreeFortuneAdsBlock.premium => premiumQuiet,
      FreeFortuneAdsBlock.paid => paidQuiet,
      null when progress.readingOpen || progress.completed >= FreeFortuneProgress.total =>
        openReading,
      null => watch,
    };
  }

  static String? statusFor(FreeFortuneProgress progress) {
    if (progress.adsBlocked != null) return null;
    if (progress.readingOpen) return null;
    if (progress.preview && progress.completed >= FreeFortuneProgress.total) {
      return lockedUntilServer;
    }
    if (progress.preview) return previewCaption;
    if (!progress.confirmed) return awaitingServer;
    return null;
  }
}
