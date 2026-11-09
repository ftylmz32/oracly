/// Copy for the fortune-pack offer. No price is a production constant.
library;

abstract final class FortunePackOfferCopy {
  FortunePackOfferCopy._();

  static const screenTitle = 'Fal hakları';
  static const intro =
      'Bir hak, bir kahve falı veya bir el falıdır. Premium üyelik ayrıdır.';
  static const closed = 'Fal paketleri şu an kapalı.';
  static const previewMark = 'Önizleme';
  static const priceWaiting = 'Mağaza fiyatı henüz yok';
  static const buy = 'Satın al';
  static const buyClosed = 'Satın alma kapalı';
  static const sampleLink = 'Örnek yorumu incele';
  static const heldTitle = 'Yorumun kontrol ediliyor';
  static const heldNotice =
      'Yorumun sonucu henüz kesinleşmedi. Bu hak şu anda başka bir fal için kullanılamaz. İade edilmiş sayılmaz.';
  static const heldCheck = 'Durumu kontrol et';
  static const heldChecking = 'Kontrol ediliyor';
  static const heldHelp = 'Yardım al';
  static const heldContinue = 'Kullanılabilir hakla devam et';
  static const heldBalance = 'Kullanılabilir hak';
  static const heldRefunded = 'Kalıcı hata doğrulandı. Hak yeniden kullanılabilir.';
  static const heldRevoked = 'Mağaza bu satın almayı geri aldı. Hak kullanılamaz.';
  static const heldNetwork = 'Bağlantı kurulamadı. Hak durumu değişmedi. Yeniden denenebilir.';
  static const pendingNotice = 'Ödeme bekliyor. Yorum başlamaz.';
  static const unavailableNotice = 'Fal hakkı doğrulanamadı. Yorum başlamaz.';
  static const budgetNotice =
      'Yorum hizmeti bugün geçici olarak kapalı. Satın alınan hak durur. Yeni ödeme başlatılmaz.';
  static const helpLink = 'Yardım';
  static const sampleTitle = 'Luna\'dan Sana Bir Not';
  static const sampleReadingTitle = 'Örnek yorum';
  static const sampleBanner =
      'Temsili örnek yorum. Bu bir müşteri falı değildir. Kişisel veri içermez. Ödeme ve yapay zekâ çağrısı başlatmaz.';

  static const trust = <(String, String)>[
    (
      'Hak nerede durur?',
      'Mağaza ödemesi doğrulandıktan sonra hak bu hesaba yazılır. Bekleyen ödeme hak yazmaz.',
    ),
    (
      'Hangi falda kullanılır?',
      'Her hak bir kahve falında veya bir el falında kullanılır.',
    ),
    (
      'Yorum sonucunda ne olur?',
      'Tamamlanan yorum hakkı kullanır. Sonuç belirsiz kalırsa hak beklemeye alınır ve kendiliğinden iade edilmez.',
    ),
  ];
}
