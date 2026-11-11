# ORACLY Veri Silme

**Yürürlük tarihi: [YAYINDA DOLDURULACAK]**

> İnceleme TASLAĞI — yayınlanmadı. 18 Eylül 2026 sürümüne göre değişen bölümler "(yeni)" veya "(değişti)" ile işaretlidir.

ORACLY hesapla ilgili ve kişisel verileri silmenin yollarını sunar.

## Uygulama içinden silme

1. **ORACLY**'yi açın
2. **Ayarlar**'ı açın
3. **GİZLİLİK** bölümünde **Gizlilik**'i açın
4. **Verilerim** ekranında **Hesabı kalıcı olarak sil**'i seçin
5. **Hesabı sil** ile onaylayın

## Silme ne yapar

### 1. Sunucu silmesi (önce kabul)

ORACLY sunucuya kimliği doğrulanmış bir silme isteği gönderir. Sunucu önce bir silme kilidi yazar, sonra temizliği yapar ve ancak bundan sonra silmeyi **kabul eder**. Bir adım başarısız olursa silme kabul edilmez; sonraki deneme temizliğe kaldığı yerden devam eder.

Sunucu temizliği, mevcut hesaba bağlı şu kayıtları **siler** (değişti):

- fal işlemleri, sonuçları, girdileri, geçici görsel üst verisi ve geçici görseller, sağlayıcı ara kayıtları;
- Soulmate portre üst verisi ve portre görselleri;
- günlük ücretsiz fal sayaçları ve Luna ücretsiz mesaj sayacı;
- fal paketlerinden gelen **fal hakları** ve geçmişleri; eski fal hakkı bakiyeleri, deneme hakları ve ayırmaları (yeni);
- Tarot fal ayırmaları ve **Derin Tarot geçiş hakları** (yeni);
- mücevher bakiyeleri ve mücevher defteri / tekrar önleme kayıtları;
- **Luna sesli yanıt kayıtları ve ses dosyaları** (yeni);
- bildirim token kayıtları;
- varsa inceleme erişimi kayıtları (yeni).

OR/Luna sohbet geçmişi, hafıza/kişiselleştirme özetleri, fal geçmişi/günlük ve favoriler yalnızca cihazınızda tutulur; aşağıdaki yerel temizlik adımında silinir.

### 2. Hesap bağı kaldırılarak saklanan kayıtlar (değişti)

Bunlar silinmez, ancak hesabınızla bağı kaldırılır:

- Fal paketleri ve eski fal satın alımlarına ait **satın alma kayıtları** mağaza işlem referansını, ürünü ve platformu korur. Aynı mağaza satın alımının yeniden hak yazmasını önler, iade ve dolandırıcılık itirazlarının yürütülmesini sağlar.
- Premium bütünlüğü için kullanılan **satın alma bağları** hash'lenmiş eski sahip geçmişini korur.
- İade veya iptallere ilişkin **mağaza bildirimleri** hesap kimliği içermez ve saklanır.

**Google Play ve Apple App Store**'un tuttuğu ödeme kayıtları bu mağazaların denetimindedir ve ORACLY hesap silmesinden ayrıdır.

Hesap silindiğinde kullanılmamış fal hakları ve mücevherler kaybolur.

### 3. Firebase kimliği ve yerel temizlik

Sunucu kabulünden sonra Firebase kimliği silinir, cihazdaki kullanıcıya bağlı yerel veriler temizlenir, yerel bildirim token'ı temizliği denenir ve yeni bir anonim oturum başlatılır.

### 4. Silme makbuzları

Silmenin kabul edildiğini gösteren hash'lenmiş bir makbuz yaklaşık **30 gün** kalabilir.

### 5. Kısa ömürlü kayıtlar ve güvenlik ağları (değişti)

- Yapay zekâ yanıt tekrarı kayıtları hesaba göre aranamaz; yaklaşık **10 dakika** içinde kendiliğinden silinir (Firestore TTL).
- Firestore TTL, süresi dolan kayıtları süre dolduktan sonra siler; fiziksel silme her zaman anında olmaz.
- Cloud Storage yaşam döngüsü kuralları geçici fal görsellerini **1 gün**, Luna ses dosyalarını **2 gün**, Soulmate portrelerini **30 gün** sonra siler.

ORACLY, silmeyi onayladığınız anda her baytın fiziksel olarak silineceğini **taahhüt etmez**.

## Yalnız cihazdaki verileri temizleme (hesabı silmeden)

**Verilerim** ekranında ayrıca **Keşif geçmişimi temizle**, **Favorilerimi temizle** ve **Hafıza özetini sıfırla** seçenekleri vardır. Bunlar yalnızca bu cihazdaki verileri siler.

## Uygulamaya erişemiyorsanız

**destek@oracly.app** adresine **ORACLY Veri Silme Talebi** konulu e-posta gönderin. Şifre, kart bilgisi, satın alma token'ı, API anahtarı, kimlik doğrulama token'ı veya başka gizli bilgi **göndermeyin**.

Gizlilik Politikası: https://github.com/ftylmz32/oracly/blob/main/docs/privacy-policy.md
