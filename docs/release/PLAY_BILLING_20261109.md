# Google Play satın alma hazırlığı — 9 Kasım 2026

Durum: **BLOCKED / YAYINA HAZIR DEĞİL**. Gerçek mağaza satın alma testi yapılmadı.
Bu çalışma satın alma kurtarma altyapısı ve güvenli kapatma düzeltmesidir;
tamamlanmış bir üretim satın alma entegrasyonu değildir.

## Kaynak ve korunan çalışma

Hedef depo: `D:\oracly_integrate_20261109`.
Başlangıç HEAD: `8a9f98ba`; önceki commitler `3175dd56`, `aab41790`, `fbf1d942` doğrulandı.
Başlangıçtaki Linux/macOS/Windows generated plugin değişiklikleri ve
`android/build/` kayıtsız dosyaları silinmedi ve bu çalışma commitine alınmadı.
Yorumlama motoru, promptlar, model ayarları ve onaylı Luna/paket görselleri değiştirilmedi.
Sürüm bildirimi hâlâ `1.0.0+26093001`; yeni Play test sürümü yüklenmedi.

## Ürünler ve gerçek test sonuçları

- `app.oracly.fortune.single`: sözleşme 1 hak. Play etkinlik durumu, etkin `buy`
  seçeneği, bölgesel gerçek fiyat ve lisans satın alma testi **DOĞRULANMADI**.
- `app.oracly.fortune.three`: sözleşme 3 hak. Aynı dört mağaza kontrolü **DOĞRULANMADI**.
- `app.oracly.fortune.ten`: sözleşme 10 hak. Aynı dört mağaza kontrolü **DOĞRULANMADI**.

Gerçek satın alma/order kanıtı: yok. Test kanalı sürümü: yok.
Üç paket için gerçek Play → backend → bakiye → consume → yeniden açılış sonucu: **NOT RUN**.
Emülatör `emulator-5556` bağlı ve `com.android.vending` kurulu; bu, lisans test
hesabı, mağazadan kurulum veya başarılı satın alma kanıtı değildir.
Play Console UI erişimi, bilgisayar kullanım aracının `failed to write kernel assets`
başlatma hatası nedeniyle incelenemedi. Ürünlerin aktif veya pasif olduğu varsayılmadı.

## Uygulanan güvenli hazırlık

- Kahve paket ekranı önizleme fiyatları yerine mevcut sunucu/mağaza bağlamasını kullanır.
  Gerçek ürün/etkin `buy` fiyatı olmadığında satın alma kapalı kalır.
- `ORACLY_FORTUNE_PACK_CHECKOUT_READY` varsayılanı false. Live binding, bu derleme
  koruması ve sunucu izni olmadan ödeme başlatmaz. Bayrak açılmadı.
- Uygulama kökünden başlayan, yalnız üç paket kimliğini işleyen kalıcı mağaza dinleyicisi;
  hesap başına güvenli depolanan doğrulanmamış kanıt; açılışta/hesap geldikten sonra
  restore; 30 saniyelik yeniden deneme; bekleyen → tamamlanan ve restored olayları.
- Kanıt sunucu doğrulamasından önce yazılır. Sunucu hak yazıp consume ettikten sonra
  yanıt kaybolsa bile kanıt yeniden doğrulanabilir. İstemci bakiye üretmez.
- Sunucu consume tamamlandığını bildirmeden istemci işlemi tamamlamaz.
  Sunucudaki mevcut işlem anahtarı aynı ödemeye iki kez hak yazılmasını önler.
- Eski reading-commerce dinleyicisi kendi ürünleri dışındaki işlemleri işlemez.
- Release kahve ekranında QA düğmeleri oluşturulmaz. Mevcut test reklamı widgetlarının
  release korumaları korundu. Üretim AAB'si olmadığı için binary düzeyinde genel QA/
  test reklamı yokluğu henüz doğrulanmış sayılmaz.
- Production TypeScript derlemesi sahte doğrulayıcıyı ve local QA entrypointini dışlar.
  Docker build ayrıca bu dosyalar varsa durur.
- `backend/config/fortune-pack.production.dark.env.example` kapalı bir billing
  yapılandırma taslağıdır; dağıtılmadı. Model/prompt ayarları içermez. Ücretsiz hak
  sayıları değişmez; release için test reklamı zorunluluğu 0 bırakılır.

## Yerel doğrulama

- Flutter `test/features/fortune_pack`: **8 test geçti**.
  Kapalı paket ekranı/önizleme fiyatı yokluğu; bekleyen ödemenin geç tamamlanması;
  iptal; başka ürünün yok sayılması; sunucu commitinden sonraki kayıp yanıt ve
  yeniden başlatma; consume yeniden denemesi; hesap ayrımı; yinelenen teslimat.
- Backend: `fortune-pack-fulfillment.test.ts` **6 test**, `ritual-daily-quota.test.ts`
  **11 test** geçti. Üç paket için bir kez hak yükleme, eşzamanlı tekrar, consume
  tekrarı, bekleyen/iptal edilen işlem ve başka hesap sahipliği test edildi.
  Bu testlerde mağaza doğrulayıcısı kontrollü fixture'dır; gerçek Play testi değildir.
- Backend typecheck ve build:prod geçti. Üretim çıktısı QA kontrolü geçti.
- Değişen Flutter satın alma alanlarının statik analizi ayrıca çalıştırıldı.
- İlk Flutter denemesi C: geçici disk alanı nedeniyle başarısız oldu. Yalnız test
  işleminin TEMP/TMP yolu D: üzerindeki build dizinine alınarak 8 test yeniden geçti.

## Kalan engeller ve yayın sırası

1. **Ücretli fal yaşam döngüsü hâlâ tamamlanmalı.** Mevcut `PaidReadingCreate`
   istemci akışında çağrılmıyor. Paylaşılan runner'a açık ücretsiz/ücretli seçim
   bağlanmalı; ücretsiz seçim satın alınan hakları tüketmemeli. Ücretli fal için
   ücretsiz kota/reklam kapısı atlanmalı ve backend rezervasyon → sonuç → tüketim/
   belirsiz durumda tutma bağlantısı entegrasyon testleriyle kanıtlanmalı.
   Sadece satın alma fixture testlerinin geçmesi bu eksikliği kapatmaz.
2. **Play Console ve çalışan backend kanıtı gerekli.** Üç ürünün aktif `buy`
   seçenekleri, fiyatları/bölgeleri; servis kimliğinin Android Publisher yetkileri;
   kalıcı Firestore; gerçek kimlik doğrulama/App Check; bütçe ve RTDN kurulumu
   canlı olarak kontrol edilmedi. Kapalı env taslağı dağıtıma hazır kanıt değildir.
3. **Lisans test hesabıyla Play test kanalı.** Yetkili test buildinde, önce backend
   hazır olduktan sonra checkout koruması açılmalı. Her pakette satın alma, tam
   1/3/10 hak, consume ve tekrar satın alabilme; pending/iptal; ağın verify yanıtı
   sırasında kesilmesi; uygulamayı kapatıp açma; başka hesap ve çift teslimat;
   ücretsiz 1 kahve/2 el falında satın alınan bakiyenin değişmemesi ve ücretli falda
   reklam gerekmemesi kaydedilmeli. Her kanıtta sürüm/commit, Play test order,
   ürün, önceki/sonraki bakiye ve sunucu sonucu bulunmalı; tokenlar yayımlanmamalı.

Gerçek mağaza testleri geçmeden üretim bayrakları açılmadı, deploy/upload yapılmadı.
İstenen imzalı yayın AAB'si **üretilmedi**: kullanıcı koşulu olan gerçek Play
doğrulaması sağlanmadı. Eski bir AAB yeni teslimat olarak sunulmadı.
