# ORACLY Gizlilik Politikası

**Yürürlük tarihi: [YAYINDA DOLDURULACAK]**

> İnceleme TASLAĞI — yayınlanmadı. 18 Eylül 2026 sürümüne göre değişen bölümler "(yeni)" veya "(değişti)" ile işaretlidir.

## ORACLY nedir

ORACLY kişisel düşünme ve eğlence amaçlı bir uygulamadır. Tarot, kahve falı, el falı, astroloji, rüya yorumu, Soulmate deneyimleri, günlük ritüel, günlük/geçmiş ve OR/Luna asistanını içerebilir.

ORACLY tıbbi, hukuki, mali, psikolojik, acil durum ya da başka bir profesyonel danışmanlık hizmeti değildir. Yapay zekâ ile üretilen yorumlar düşünme ve eğlence içindir.

## İşlenen bilgiler

Kullandığınız özelliklere göre ORACLY şunları işleyebilir:

| Kategori | Örnekler | Nerede işlenebilir |
|---|---|---|
| Sağladığınız içerik | Sorular, sohbet mesajları, rüya anlatımları, niyetler, profil/tercihler, girdiğiniz astroloji bilgileri ve sesle yazdırdığınız metin | Cihaz; ORACLY sunucusu; özellik gerektirdiğinde yapay zekâ sağlayıcıları |
| Gönderdiğiniz görseller | Kahve fincanı ve avuç fotoğrafları; Soulmate portre girdileri/çıktıları | Cihazda geçici; ORACLY sunucusu / Google Cloud Storage; istenen özellik için yapay zekâ sağlayıcıları |
| Hesap kimlikleri | Anonim Firebase Authentication kullanıcı kimliği; App Check / istek doğrulama bilgisi | Cihaz; Firebase / Google Cloud |
| Fal ve işlem verisi | Bir falı çalıştırmak için gereken kullanım bilgisi; işlem durumu ve yakın zamanda teslim edilen sonuçlar; günlük ücretsiz fal sayaçları | Cihaz ve ORACLY sunucusu (Firestore, sınırlı kısa süreli saklama) |
| Yerel geçmiş ve kişiselleştirme | Kayıtlı fal geçmişi/günlük, favoriler, profil/kişiselleştirme, OR/Luna hafıza özetleri | Yalnızca cihaz |
| Bildirim verisi | Bildirimler açıksa cihaz bildirim token'ı | Cihaz; ORACLY sunucusu |
| Satın alma / hak verisi (değişti) | Ürün kimlikleri, mağaza işlem / satın alma token'ları, Premium durumu, fal paketi satın alımları ve fal hakkı kayıtları, mücevher bakiyesi | Cihaz; ORACLY sunucusu; Google Play Faturalandırma / Apple App Store |
| Luna sesli yanıtları (yeni) | Dinlemeyi seçtiğiniz Luna yanıtının metni ve onun için üretilen ses | ORACLY sunucusu (Firestore, Google Cloud Storage); ses sentezi sağlayıcısı |
| Teknik / operasyonel üst veri | Güvenilirlik, kötüye kullanımı önleme ve hata ayıklama için istek ve işlem kimlikleri | ORACLY sunucusu / altyapı kayıtları |

ORACLY uygulamada kart numarası **toplamaz**. Ödemeleri Google Play veya Apple App Store alır.

ORACLY kişisel bilgileri **satmaz**.

## Fallar için gönderilen görseller ve içerik

Kahve, el, Soulmate veya benzeri bir fal istediğinizde:

- gönderdiğiniz görsel ve metin, özelliğin çalışabilmesi için ORACLY sunucusuna iletilir;
- kahve ve el falı için geçici olarak yüklenen görsellerin yaklaşık **24 saat** içinde silinmesi hedeflenir; güvenlik ağı olarak bir depolama kuralı `reading-staging/` altındaki dosyaları **1 gün** sonra siler;
- Soulmate portreleri sınırlı bir süre (yaklaşık **30 gün**; depolama kuralı **30 gün** sonra siler) saklanır, hesap silindiğinde daha erken kaldırılır;
- teslim edilen fal sonuçları ve ilgili işlem kayıtları başarılı teslimlerde genellikle en fazla yaklaşık **30 gün** saklanır; bazı hata/geçici kayıtlar için süre daha kısadır.

Süre alanı (TTL) taşıyan Firestore belgeleri süre dolduktan sonra kaldırılır; bu her zaman anında olmaz.

## Mikrofon ve sesle yazma (yeni)

Bazı ekranlarda (Luna sohbeti, rüya girişi) yazmak yerine sesle yazdırabilirsiniz. Uygulama mikrofon iznini yalnızca bunun için ister.

- Konuşmanız **cihazınızın konuşma tanıma hizmeti** (Android'de genellikle Google) tarafından metne çevrilir. Bu hizmet sesi cihazda ya da kendi sağlayıcısının sunucularında, o sağlayıcının koşullarına göre işleyebilir.
- **ORACLY ses kaydınızı almaz ve saklamaz.** Yalnızca oluşan metin, yazdığınız metin gibi ve yalnızca siz gönderdiğinizde kullanılır.
- Her zaman yazarak devam edebilirsiniz; mikrofon izni isteğe bağlıdır.

## Luna sesli yanıtları (yeni)

Bir Luna yanıtını dinlemeyi seçerseniz:

- ses üretmek için yanıt metni, ORACLY adına çalışan bir ses sentezi sağlayıcısına (şu an OpenAI) gönderilir;
- tekrar dinleyebilmeniz için ORACLY sunucusu yanıtın kaydını (metni dâhil) ve üretilen ses dosyasını tutar;
- dinleme süresi **6 saattir**; kayıt bu sürenin sonunda dolacak şekilde işaretlenir ve süre dolduktan sonra Firestore TTL ile silinir (TTL silmesi genellikle süre dolduktan sonra yaklaşık bir gün içinde tamamlanır);
- üretilen ses dosyaları bir depolama kuralıyla oluşturulduktan **2 gün** sonra silinir;
- günlük sesli önizleme sayısını tutan küçük bir sayaç yaklaşık **2 gün** sonra silinir;
- bu kayıtlar ve ses dosyaları hesap silme işlemi başarılı olduğunda silinir.

## Fal paketleri ve fal hakları (yeni)

Fal paketleri, kahve veya el falında kullanılan tek seferlik uygulama içi satın alımlardır (1, 3 veya 10 fal).

- Mağaza satın alımı onayladıktan sonra ORACLY sunucusu satın alımı doğrular ve hesabınıza **fal hakları** yazar. Her hak kaydı durumunu (kullanılabilir, ayrılmış, kullanılmış, beklemede, iptal edilmiş), paket büyüklüğünü ve kullanıldıysa hangi falda kullanıldığını tutar.
- Satın alma kaydı platformu, ürünü, mağaza işlemine bir referansı ve oluşturduğu hakları tutar. Aynı satın alımın iki kez hak yazmasını önlemek ve mağaza iadelerini uygulamak için kullanılır.
- Mağaza bir iade veya iptal bildirirse o satın alımın kullanılmamış hakları iptal edilir.
- Fal haklarının süresi dolmaz ve başka bir hesaba aktarılamaz.

Hakların nasıl harcandığı Kullanım Şartları'nda anlatılır.

## Yapay zekâ işleme / hizmet sağlayıcıları

Bazı özellikler metin veya görselleri analiz etmek, yanıt veya ses üretmek için yapay zekâ hizmetleri kullanır. İstenen özellik için gereken veri ORACLY sunucusuna ve ORACLY adına çalışan yapay zekâ sağlayıcılarına güvenli bağlantıyla (HTTPS/TLS) gönderilebilir. Production'daki yapay zekâ yanıtları ve ses sentezi ORACLY'nin API'si üzerinden OpenAI hizmetleriyle yapılır.

ORACLY ayrıca şunları kullanabilir:

- **Google Firebase / Google Cloud** — kimlik doğrulama, App Check, Firestore, Cloud Storage, Cloud Run / Tasks ve ilgili altyapı;
- **Google Play Faturalandırma / Apple App Store** — satın alma işlemleri ve doğrulama.

Bu sağlayıcılar bilgiyi kendi koşullarına göre ve yalnızca ilgili hizmet için gerektiği kadar işler. İşleme ülkeniz dışında gerçekleşebilir.

## Hesap / anonim kimlikler

ORACLY genellikle **anonim Firebase Authentication** kullanır. Premium hakları, fal hakları, sunucudaki fallar, mücevherler, bildirim token'ları ve silme işlemi bu kimliğe bağlıdır.

## Satın alma doğrulaması

Premium ve fal paketi satın alımları, herhangi bir hak verilmeden önce Google Play veya Apple üzerinden **sunucuda** doğrulanır. ORACLY; tekrar hak verilmesini önlemek, geri yükleme akışlarını desteklemek, iadeleri ve dolandırıcılık/itiraz süreçlerini yürütmek için gereken satın alma kayıtlarını saklar. ORACLY kart bilgisi toplamaz.

## Bildirimler

Bildirimleri açarsanız ORACLY, seçtiğiniz hatırlatmaları gönderebilmek için cihazınızın bildirim token'ını sunucuya kaydedebilir. Token'lar hesap silindiğinde ve desteklenen çıkış/hesap değiştirme/temizlik yollarında kaldırılır.

## Cihazda saklanan veriler

Cihazınızda şunlar saklanabilir: keşif/fal geçmişi ve favoriler; profil ve kişiselleştirme / hafıza özetleri; ayarlar, tanıtım, günlük ritüel durumu ve benzeri tercihler; önbelleğe alınmış Premium / hak durumu; hassas yerel değerler için güvenli depolama kayıtları. Yerel veriler, uygulama içi kontrollerle silene, hesabı silene ya da uygulamayı kaldırana kadar cihazda kalır.

## Sunucuda saklanan veriler (değişti)

Sunucuda şunlar saklanabilir:

- fal işlemleri, sonuçları, girdileri, geçici görsel üst verisi, sağlayıcı ara kayıtları, Soulmate portre üst verisi;
- günlük ücretsiz fal sayaçları;
- fal hakları, fal paketi satın alma kayıtları ve eski fal hakkı kayıtları;
- mücevher bakiyeleri ve ilgili defter/tekrar önleme kayıtları;
- Luna sesli yanıt kayıtları ve üretilen ses (kısa süreli, yukarıya bakın);
- bildirim token kayıtları;
- satın alma bağları (silmeden sonra anonimleştirilmiş sahiplik geçmişiyle);
- kısa süreli yapay zekâ yanıt tekrarı kayıtları (yaklaşık **10 dakika**, TTL ile silinir);
- hesap silme makbuzları (yaklaşık **30 gün**).

## Saklama süreleri (değişti)

- geçici fal görselleri: yaklaşık **24 saate** kadar (depolama güvenlik ağı: 1 gün);
- Soulmate portreleri: yaklaşık **30 güne** kadar (daha önce silinmezse);
- teslim edilen fal sonuçları / birçok işlem kaydı: yaklaşık **30 güne** kadar;
- bazı hatalı/geçici kayıtlar: daha kısa süreler;
- yapay zekâ yanıt tekrarı: yaklaşık **10 dakika**;
- Luna sesli yanıtları: dinleme **6 saat**, kayıt süre dolduktan sonra TTL ile silinir; ses dosyaları **2 gün**;
- fal hakları, mücevher bakiyesi / defteri: hesap süresince; hesap silme başarılı olduğunda silinir;
- satın alma kayıtları ve satın alma bağları: hesap silindikten sonra **hesabınızla bağı kaldırılarak** saklanır (Hesap silme bölümüne bakın);
- silme makbuzları: yaklaşık **30 gün**.

## Hesap silme (değişti)

Uygulamada: **Ayarlar → Gizlilik (Verilerim) → Hesabı kalıcı olarak sil → Hesabı sil**.

İşlem başarılı olduğunda ORACLY sunucuda kimliği doğrulanmış bir silme isteği gönderir, Firebase kimliğini siler, cihazdaki kullanıcıya bağlı yerel verileri temizler ve yeni bir anonim oturum başlatır.

Sunucu silmesi, ORACLY'nin hesabınıza bağlayabildiği şu kayıtları siler:
- fal işlemleri, girdileri ve sonuçları;
- geçici görseller ve Soulmate portreleri;
- günlük ücretsiz fal sayaçları;
- fal hakları ve geçmişleri;
- eski fal hakkı bakiyeleri ve ayırmaları;
- Tarot ayırmaları ve Derin Tarot geçiş hakları;
- mücevherler;
- Luna sesli yanıt kayıtları ve ses dosyaları;
- bildirim token'ları ve ilgili diğer kayıtlar.

**Hesap bağı kaldırılarak saklananlar (zorunlu istisnalar):**

- **satın alma kayıtları** (fal paketleri ve eski fal satın alımları) ve **satın alma bağları** mağaza işlem referansını, ürünü ve platformu korur, hesabınızla bağı kaldırılır. Bu, aynı mağaza satın alımının yeniden hak yazmasını önler, iade ve dolandırıcılık itirazlarının yürütülmesini sağlar. Google veya Apple'ın tuttuğu ödeme kayıtları onların kurallarına tabidir;
- iade/iptal ile ilgili mağaza bildirimleri (hesap kimliği içermez);
- yaklaşık **30 gün** saklanan, hash'lenmiş bir silme makbuzu.

Hesap silindiğinde kullanılmamış fal hakları ve mücevherler kaybolur; nakit değerleri yoktur. Satın alma iadeleri mağaza üzerinden yürür (Kullanım Şartları'na bakın).

Kısa süreli yapay zekâ yanıt tekrarı kayıtları hesaba göre aranamaz; yaklaşık **10 dakika** içinde kendiliğinden silinir.

Uygulamayı kullanamıyorsanız [Veri Silme](https://github.com/ftylmz32/oracly/blob/main/docs/data-deletion.md) sayfasına bakın.

## Güvenlik

ORACLY sunucusuyla iletişimde HTTPS/TLS kullanır. Hassas uçlar kimlik doğrulama ve App Check ile korunur. Hiçbir yöntem tam güvenli değildir. ORACLY, fal ve sohbet içerikleri için uçtan uca şifreleme **iddia etmez**.

## Çocuklar

ORACLY **18 yaş ve üzeri** kullanıcılar içindir ve çocuklara yönelik değildir.

## Uluslararası işleme

ORACLY'nin sunucu altyapısı Google Cloud üzerinde çalışır. Yapay zekâ ve mağaza sağlayıcıları veriyi başka bölgelerde işleyebilir.

## Politikadaki değişiklikler

ORACLY veya hukuki/platform gereklilikleri değiştikçe bu politikayı güncelleyebiliriz. Güncel sürüm, yürürlük tarihiyle bu herkese açık adreste kalır.

## İletişim

**E-posta:** destek@oracly.app — şifre, kart bilgisi, satın alma token'ı, API anahtarı veya kimlik doğrulama token'ı göndermeyin.
