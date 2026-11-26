# ORACLY Final Night — ChatGPT devir raporu (17/17)

Tarih: 26 Kasım 2026. Çalışma alanı: `C:\ORACLY\ORACLY_REVIEW_ACCESS_P0`. Dal: `integrate/single-source-20261125`. HEAD: `85512481f781e69a1f96dd619f0e0332ee5889a6`. Bu dosya gece kaydının tamamıdır. Aşağıdaki kararlar kodun varlığından değil, çalıştırılan testten ve Git diff’ten çıkar. Erişim kodu, token ve kullanıcı verisi yoktur.

## 1. Yönetici özeti

| Soru | Cevap |
|---|---|
| Genel ürün | **BLOCKED**. Yerel kod mağaza yayını değildir |
| Gece başı | Intent ve Home Master kaynağı yazılmaya başlamış, commit yok. Telefon daha sonra eski derlemeyle açıldı |
| Gece sonu | Aynı HEAD. Değişiklikler commit edilmedi. Yorum motorları duruyor. Telefon hâlâ o eski debug sürecinde |
| Tam kapsamı biten görev | 3 (01 denetim, 16 kanıt denetimi, bu 17 raporu) |
| Kısmen biten görev | 17 |
| Hiç çalıştırılmayan görev | 0 |
| Yayın kararı olarak BLOCKED kalan | 1 (08 yayın adayı) |
| İzlenen dosya diff’i | 61 dosya, +451 / −443 satır. Bu sayı izlenmeyen yeni dosyaları içermez |
| Yeni test dosyası | 8 (aşağıda listeli). Benzersiz toplam test sayısı bütün `test/` ağacı olmadığı için verilmez |
| Kanıtlı kod düzeltmesi | 9 (aşağıda). Yüzde veya kalite puanı yok |
| Açık kritik | Canlı satın alma, canlı SSV, canlı Review Access, iOS IPA, telefonun güncel kaynak olmaması |
| Açık yüksek | Gradle 9.1.0, kapalı reklam bayrakları, mücevher defteri, gizlilik manifestosu |
| Android cihaz | TECNO KN8 bağlıydı. Debug süreci duruyor. Ekran güncel kaynağı göstermiyor |
| iOS | IPA yok. Codemagic workflow duruyor, çalıştırılmadı |
| Production backend | Bu gecede deploy yok. Canlı revizyon yeniden okunmadı: **NOT VERIFIED** |
| App Store gönderimi | **HAYIR** |

Gece boyunca ana ekran tek sayfada sıkılaştırıldı, sekiz niyet yerel ve deterministik bağlandı, Luna’ya niyet yalnızca kullanıcı mesaj gönderince yazılıyor, dün biten keşif yarım kalmış sayılmıyor, fotoğraf kararı aynı boyutta yeni dosyayı yeniden okuyor ve hesap değişince siliniyor, premium hata yeniden denemesi 48 px, üst üste tarot kapanışı tek settle. Fal metinleri, fiyatlar, reklam birimleri ve production değişmedi.

## 2. Kesin final kararı

| Karar | Sonuç | Gerekçe |
|---|---|---|
| LOCAL CODE READY | **YES**, kapsanan testlerde | Son kapı 25 test + yolculuk 3 test geçti. `lib`+`test` analizinde 0 error |
| ANDROID DEVICE READY | **NO** | Süreç eski derlemeyi çalıştırıyor. Hot reload yok |
| BACKEND READY | **NOT VERIFIED** | Canlı Cloud Run bu gecede okunmadı ve deploy edilmedi |
| PAYMENT SYSTEM READY | **NOT VERIFIED** | Yerel mock settle tek düşüşü kanıtladı. Play/App Store yok |
| SECURITY READY | **NOT VERIFIED** | Yerel sahip ve dönem testleri var. Canlı 401/App Check yok |
| IOS BUILD READY | **NO** | Windows. IPA üretilmedi |
| APP STORE SUBMISSION READY | **NO** | Build 10 doğrulanmadı. Manifest yok. Gönderim kapalı |
| PRODUCTION RELEASE READY | **NO** | Kritik canlı kontroller eksik. Genel durum **BLOCKED** |

## 3. Görev envanteri

Süreler güvenilir duvar saati değil. Yalnızca terminal kaydı olan telefon süreci 2026-11-25T23:43:08Z’de başladı ve bu rapor yazılırken hâlâ `running` idi.

### Home Master V3 — PARTIAL

Amaç: tek sayfalık ana ekran, yedi keşif, niyet, duo, nav. Kaynak yazıldı. Roboto ekran görüntüleri `artifacts/home-master-v2` altında Flutter test runtime. Telefon doğrulamadı. Ücretli okuma yok.

### Final Visual Polish — PARTIAL

Luna hizası, tekrar “Konuş”un kalkması, niyet sheet’i, “Tümünü Gör” ayrımı kaynakta. `artifacts/device-polish-check.png` eski ikiliyi gösterdi: ikinci “Konuş” ve kesik niyet duruyordu. Hot reload yapılamadı. Süreç enjeksiyonu reddedildi ve tekrarlanmadı.

### Canlı telefon önizlemesi — PARTIAL

`flutter run -d 1700848656001190` development define ile açıldı. İlk deneme Gradle 9.1.0 yüzünden düştü. İkinci deneme `--android-skip-build-dependency-validation` ile sürdü. Oturum dosyası: Cursor terminal `746666`. Güncel kaynak yüklenmedi.

### 01/08 denetim — COMPLETE (kapsamı denetimdi)

24 sistem okundu. Ürün kodu yazılmadı. Çelişen ticari kural değiştirilmedi.

### 02/08 görsel — PARTIAL

Yeni kanıtlı görsel kusur çıkmadığı için ürün kodu yazılmadı. Taşma turu +94 geçti. Ev dışı ekranların çoğu cihazda **NOT VERIFIED**.

### 03/08 Luna ve niyet — PARTIAL

Yeni motor yok. Sekiz eşleşme ve Luna notunun yalnızca gönderimde gitmesi test edildi. Canlı sohbet ve uçak modu **NOT VERIFIED**. Palm ve Yıldızname, Luna kısayol satırında yok; ana ekran ve niyet kapıları onları açar.

### 04/08 yedi keşif — PARTIAL

16 mevcut test dosyası, +114 geçti. Motor ve prompt diff’i yok. Canlı kamera, canlı model ve ağ kopması **NOT VERIFIED**.

### 05/08 gelir — PARTIAL

Dokuz dosya, +72 geçti. `grantsCredit` false. `serverSixStepReady` false. `adsV1` false. Fiyat uydurulmadı. Canlı AdMob/Play **NOT VERIFIED**.

### 06/08 güvenlik — PARTIAL

İzolasyon +62, Review Access/App Check +33 geçti. Firestore kuralları istemci SDK için deny-all okundu. Emülatör **çalıştırılmadı**. Canlı token **NOT VERIFIED**.

### 07/08 regresyon — PARTIAL

`flutter analyze lib test` o turda 0 error. Tüm `test/` tek komut değil. Release profil yok. Telefon ekranı eski derleme.

### 08/08 yayın adayı — BLOCKED

Doğru karar buydu. IPA, TestFlight ve gönderim yok. Kaderin Yolu eklenmedi.

### Derin düzeltme — PARTIAL

Await ve `context.mounted` yazıldı. On iş alanının hepsi bitmedi.

### 09/16 borç — PARTIAL

Analyzer 2019 → 1999 (o anki ağaç). 14 import silindi. 3 donmuş tarot warning duruyor. Satın alma example/pigeon hataları uygulama derlemesi değil.

### 10/16 Luna yolculuğu — PARTIAL

`priorSaved` eklendi. `intent_journey_test` 3 geçti. Sonuçtan Luna’ya otomatik gönderim yok. Tam widget zinciri ve canlı sohbet **NOT VERIFIED**.

### 11/16 işlem — PARTIAL

Aynı boy fotoğraf önbelleği önce testi düşürdü, anahtar mtime alınca 1+6 geçti. V3 açılmadı. Canlı polling **NOT VERIFIED**.

### 12/16 gelir dayanıklılığı — PARTIAL

Üst üste settle: 1 istek, bakiye 100→80. Altıncı deneme gelmezse reklam açılmaz, sayım 5 yazılmaz. Canlı SSV **NOT VERIFIED**.

### 13/16 ürün hissi — PARTIAL

Yalnızca premium yeniden deneme hedefi 48 px. Test 1 geçti. Bütün ekranlar elden geçmedi. Cihaz **NOT VERIFIED**.

### 14/16 güvenlik enjeksiyonu — PARTIAL

Hesap dönemi fotoğraf kararını siler. Günlük sağlayıcısı dönemi izler. Eski günlüğün ekranda kaybolduğu ayrı widget turu yok. Canlı 401 **NOT VERIFIED**.

### 15/16 performans — PARTIAL

20 yerel gezinme, her turda pause/resume. Exception yok. Tek ana ekran. Gövde yaklaşık 4 sn. Bellek grafiği yok. 20–30 dk tur yok. Ağ kapalıydı.

### 16/16 kanıt denetimi — COMPLETE (kapsamı denetimdi)

Zayıf PASS’ler düşürüldü. Kapı testi 25 geçti. Analyzer 2003 bildirim, 0 error. Yolculuk dosyasındaki kullanılmayan import silindi, o dosya temiz, 3 test yine geçti.

### 17/17 bu rapor — COMPLETE

Yeni ürün kodu yok. Commit yok.

## 4. Sistem karşılaştırması

Ortak sonuç sütunu kısaltıldı. “Değişiklik yok” motor ve fiyat için geçerlidir.

Sistem: Ana ekran. Başlangıç: dağınık veya henüz sıkılaşmamış yerleşim, çalışma ağacında. Yapılan: tek sayfa, niyet, yedi kart, duo, nav boşluğu. Mevcut: kaynakta duruyor. Test: home testleri ve 20 gezinme. Kalan: telefon eski. Yayın: yerel. Sonuç: **PARTIAL**.

Sistem: Görsel kalite. Değişiklik: Luna kırpımı ve sheet. Asset baytları değişmedi. Kanıt: test runtime PNG. Cihaz PNG eski. Sonuç: **PARTIAL**.

Sistem: Responsive. Değişiklik: ölçülü ızgara, küçük ekranda kaydırma. Test: home boy testleri. Cihaz **NOT VERIFIED**. Sonuç: **PARTIAL**.

Sistem: Luna. Değişiklik: niyet yalnızca gönderimde `styleHint`. Prompt değişmedi. Canlı tur yok. Sonuç: **PARTIAL**.

Sistem: Niyet. Değişiklik: yeni yerel motor. Test: motor, ev, yolculuk. Sonuç: **PARTIAL** (çevrimdışı seçim kanıtlı, canlı sohbet değil).

Sistem: Kahve, El, Tarot, Astroloji, Yıldızname, Ruh Eşi, Rüya. Değişiklik: yorum motoru yok. Kahve/el fotoğraf önbelleği ve intake await var. Test: önceki sözleşme turu +114 ve bu gecenin fotoğraf testleri. Canlı model **NOT VERIFIED**. Sonuç: her biri **NOT VERIFIED** canlıda, yerel sözleşme **PARTIAL**.

Sistem: Günün İzi ve Keşif Günlüğü. Değişiklik: ikinci hafıza yok. Günlük sağlayıcısı hesap dönemini izler. İz doluysa niyet cümlesi üstüne yazılmaz (önceki test). Sonuç: **PARTIAL**.

Sistem: Fal geçmişi. Değişiklik yok (import temizliği hariç). Sonuç: **NOT VERIFIED** bu gecede yeniden.

Sistem: Premium. Değişiklik: yeniden deneme 48 px. Fiyat store’dan. Test: 1 widget. Canlı satın alma **NOT VERIFIED**. Sonuç: **PARTIAL**.

Sistem: Ücretli paket, altı reklam, SSV, hak, restore. Değişiklik: davranış bayrağı açılmadı. Test: mock. Canlı **NOT VERIFIED**. Sonuç: **BLOCKED** yayın için.

Sistem: Mücevher. Değişiklik: kullanılmayan ana sayfa bandı silindi. Bakiye ve defter duruyor. `GemEconomy.surfaced` false. Sonuç: **PARTIAL**. Migrasyon açık.

Sistem: Firebase, App Check, Review Access. Değişiklik yok (await dışında). Canlı **NOT VERIFIED**. Sonuç: **NOT VERIFIED**.

Sistem: Hesap ve silme. Değişiklik: niyet anahtarı silme adımında. Dönem fotoğraf kararını düşürür. Test: niyet store izolasyonu ve fotoğraf dönemi. Sonuç: **PARTIAL**.

Sistem: TR/EN. Niyet metinleri üç dilde tabloda. RU satırı var, gece widget’ı yeniden doğrulamadı. Sonuç: **PARTIAL**.

Sistem: Performans. 20 tur yaklaşık 4 sn, debug widget. Release ölçü yok. Sonuç: **NOT VERIFIED**.

Sistem: Android yayın. Gradle wrapper yükseltilmedi. Sonuç: **BLOCKED**.

Sistem: iOS / Codemagic. Workflow duruyor, çalışmadı. Sonuç: **BLOCKED**.

## 5. Git

Aktif dal `integrate/single-source-20261125`. HEAD `85512481f781e69a1f96dd619f0e0332ee5889a6`. Yeni commit yok. Push yok.

İzlenen diff: 61 dosya, +451 / −443. Tek silinen izlenen dosya: `lib/features/home/reference/home_reference_gems_banner.dart`. `pubspec.yaml` tek satır: mevcut `splash_oracle_awakening.webp` asset kaydı.

Bu diff gece başındaki kirli ağaçla gece içi işi ayırmaz. Gece başı çalışma ağacının ayrı bir snapshot’ı yoktur. HEAD farkının tamamı “bu saatte commit edilmemiş her şey”dir. Bir kısmı gece başlamadan niyet ve ana ekran olarak yazılmıştı. Aşağıdaki ayrım konuşma kaydına göredir, Git tarihine göre değil.

Gece içinde eklenen veya değişen davranışlar: niyet `priorSaved`, fotoğraf mtime anahtarı, hesap döneminde önbellek temizliği, günlük dönem izi, premium 48 px, await/`mounted`, import temizliği, ilgili testler.

İzlenmeyen yeni ürün dosyaları: `lib/features/intent_engine/` (17 dosya), `lib/core/l10n/tables/table_intent.dart`, `lib/features/home/master/home_master_duo.dart`, `home_master_priority.dart`, `lib/features/premium/presentation/reference/premium_reference_store_retry.dart`.

İzlenmeyen yeni testler: `test/features/intent_engine/`, `test/features/coffee/coffee_palm_photo_recheck_test.dart`, `account_switch_photo_cache_test.dart`, `test/features/home/home_repeat_navigation_test.dart`, `home_master_shot_support.dart`, `home_master_v2_shots_test.dart`, `test/features/premium/premium_store_retry_target_test.dart`.

İzlenmeyen ve ürün teslimi olmayanlar: `android/build/`, `tool/qa/coffee_v2/`. Yeni proje veya worktree açılmadı. Bunlar silinmedi.

Önemli dosya notları:

- `intent_engine.dart` `recommend`: sekiz sabit çift. `priorSaved` true ise dünkü başlangıç `continuePrior` olmaz. Test: `intent_journey_test.dart`.
- `intent_store.dart`: anahtar `oracly_intent_v1`. Sahip uyuşmazsa boş. Silme `user_local_data_wipe.dart` içinde. Test: `intent_engine_test.dart`.
- `intent_luna_note.dart` ve `or_context_selection_engine.dart`: not yalnızca seçili niyette ve mesaj gönderiminde. Seçim model çağırmaz.
- `coffee_image_validator.dart` / `palm_image_validator.dart`: anahtar yol+boy+mtime. Sıkıştırma yok. Test önce düştü.
- `coffee_providers.dart` / `palm_providers.dart`: hesap dönemi önbelleği siler.
- `discovery_journal_providers.dart`: `localDataOwnerEpochProvider` izler. Ekranda satır kaybı ayrıca test edilmedi.
- `premium_reference_store_retry.dart`: 48 px, tam genişlik.
- `firebase_auth_service.dart`, doğum deposu, kahve/el intake, paylaşım görseli: `return await` ile hata catch’e düşer.
- `deletion_gate_recovery_router.dart`, `splash_screen.dart`, `profile_sign_out.dart`: async sonrası `mounted`.
- Yorum servisleri ve `lib/assets/images` bu name-status listesinde yok.

## 6. Niyet ve Luna

Niyet yereldir. Sekiz değer: love, peace, future, direction, selfDiscovery, beginning, dreams, open.

Eşleşme (birincil / alternatif): love soulMate/tarot. peace coffee/dream. future astrology/starMap. direction tarot/starMap. selfDiscovery palm/starMap. beginning tarot/coffee. dreams dream/tarot. open coffee/palm.

Saklama: `oracly_intent_v1`, sahip etiketli. Geçmiş bayrağı varsayılan kapalı. `lastFeature` ve `lastDay` yalnızca öneri kapısı `markStarted` ile yazılır. Ana ızgaradan serbest giriş bu alanı zorunlu kılmaz.

Luna: sistem promptu değişmedi. `IntentLunaNote.forStorage` seçim yoksa null. `complete()` notu yalnızca kullanıcı mesajında `styleHint` içine koyar. Seçim, ana ekran ve öneri hesabı ücretli AI çağırmaz. Son kapıda proxy `configured=false`.

Bitiş: günlükte aynı keşfin başlangıç günü veya sonrası kaydı varsa `priorSaved`. Dün biten iş bugün yarım görünmez. Kayıt yoksa `continuePrior`. Daha eski kayıt yeni başlangıcı kapatmaz. Alternatif kapı, kaydedilene kadar devam kapısıdır. Sonra çiftin normal birincili döner. Öneri zorunlu değildir.

Yarım kalan: tarih önceki gün, kayıt yok. Soğuk açılış aynı JSON’u okur. Ayrı bir “devam” veritabanı yok.

Hesap: sahip uyuşmazsa snapshot boş. Silme anahtarı kaldırır. Luna notu seçim yokken yoktur. Test store izolasyonu `intent_engine_test` içindedir.

Çevrimdışı: seçim, öneri hesabı ve kayıt yereldir. Yorum üretmek sunucu ister. Bu gece uçak modu cihaz turu yok.

Yedi keşif: sonuçlarda mevcut sor düğmesi kullanıcı basınca Luna’ya gider. Otomatik fal postası yok. Palm ve Yıldızname Luna kısayol şeridinde yok. Ana ekran karoları yedisini açar. Günlük, ana ekran duo ve mevcut devam linkleriyle açılır. Her sonuç ekranına bu gecede yeni günlük düğmesi eklenmedi.

Zincir: Niyet → öneri → keşif kapısı yerel ve testli. Sonuç ekranı → Luna dokunuşu kodda duruyor, bu gecede uçtan uca widget turu yok. Günlük yazısı niyet cümlesini dolu bir güne yazmaz. Apple 4.3(b) için doğrulanan fark: yerel niyet, gerekçeli iki kapı, serbest yedi keşif, isteğe bağlı Luna, günlük. Oyun eklenmedi. Kabul garantisi yok.

## 7. Yedi keşif

Ortak: yorum motoru ve prompt diff’i yok. Canlı model **NOT VERIFIED**. Ücretli gerçek fal çalıştırılmadı.

Kahve: V2 iki fincan + tabak, V3 bayrağı kapalı. Fotoğraf 8 KB–12 MB, bozuk dosya okunamaz sayılır. Galeri iptali önceki fotoğrafı silmez. Hak sunucu kotası. Sonuçta sor düğmesi var. Önbellek mtime ve hesap dönemi bu gecenin kanıtı. Canlı kamera **NOT VERIFIED**. Sonuç: **PARTIAL**.

El: aynı fotoğraf kapısı ve önbellek düzeltmesi. Çift gönderim önceki testte. Sonuç: **PARTIAL**.

Tarot: oturum, autosave ve tekillik önceki testlerde. Settle mock’u bu gecede 100→80 bir kez. Prompt donuk. Sonuç: **PARTIAL**.

Astroloji: günlük okuma sahip anahtarıyla. Bu gece yeni test yok. Sonuç: **NOT VERIFIED** bu turda.

Yıldızname: sahip ve eser değişmezliği önceki testte. Bu gece yeni test yok. Sonuç: **NOT VERIFIED** bu turda.

Ruh Eşi: Premium. Düşen premium portreyi silmez, yeni yorum üretmez. Bu gece yeni test yok. Sonuç: **NOT VERIFIED** bu turda.

Rüya: kısa metin sağlayıcı çağırmaz. Çift dokunuş tek analiz. Gönderilmemiş metin kaydolmaz. Önceki test. Bu gece yeni tur yok. Sonuç: **NOT VERIFIED** bu turda.

## 8. Gelir

Kod kararı, canlı mağaza değil.

`FreeFortuneProgress.grantsCredit` her zaman false. `serverSixStepReady` false. `adsV1` false. İstemci doğrulanmamış hak yazmaz. Altı reklam fal açmaz. Reklam bulunamazsa `settleFreeFortuneWatch` sayıyı düşürmez ve reklamı açmadan not döner. Test bunu 5 sayımı için doğruladı. SSV canlıda **NOT VERIFIED**.

Satın alınan falın reklamsız açılışı canlı işlemle doğrulanmadı. Premium fiyatı store etiketidir. Katalog yedeği “bekleyen fiyat” metnidir. Günlük kota `ritualQuota` confirmed değilse sayı göstermez. Yenileme `renews`: İstanbul UTC+3, aksi UTC. Cihaz gece yarısı hak basmaz.

Server-first acknowledge yeniden yazılmadı. Restore canlıda **NOT VERIFIED**. Pending/cancel bu gecede yeniden kurulmadı.

Mücevher bandı ana ekranda yok. Cüzdan, defter ve `GemEconomy.surfaced = false` duruyor. Migrasyon yapılmadı. Kullanıcı bakiyesi silinmedi.

Luna maliyeti: niyet seçimi çağrı açmaz. Mesaj mevcut sohbet yolundadır. Yeni kota konulmadı.

Üst üste iki tarot `completeAfterProvider`: tek POST, bakiye 80. Bu `FakeGemAuthority` mock’udur.

## 9. Güvenlik ve backend

Yerel: sahip değişince niyet boşalır, okuma göndericisi eski sahibi susturur, fotoğraf kararı düşer, günlük sağlayıcısı yeniden okunur. Firestore kuralları dosyada istemciye kapalı. Emülatör çalışmadı. App Check kaldırılmadı. Debug token yazılmadı.

Review Access: kalıcı sunucu grant. Kod bu rapora yazılmadı. Üretilmedi. İptal edilmedi.

Hesap silme: niyet anahtarı mevcut wipe adımında. Gerçek hesap silinmedi. `accountDeletionCodeEnabled` false.

Canlı Cloud Run, Tasks, 401/403/429 bu gecede vurulmadı. Backend deploy yok. Yayınlanmamış backend diff’i bu çalışma ağacında ayrıca üretilmedi.

## 10. Analyzer ve testler

Gece içi bir ölçüm `lib`+`test` için 2019 bildirimden 1999’a indi: 0 error, 3 warning, 1789 `material.dart` info. Son kapı aynı ağacı yeniden saydı: **2003** bildirim, **0 error**, warning’ler donmuş tarot `unawaited_return_in_try_block` (üç satır) artı o an yolculuk testindeki kullanılmayan import. Import silindi. `flutter analyze test/features/intent_engine/intent_journey_test.dart` sonra “No issues found”. Tam ağaç yeniden sayılmadı. Kalan 3 warning duruyor. `material.dart` bilgileri SDK. Pigeon/example hataları `third_party/in_app_purchase_android` içindedir. Uygulama `lib` derlemesi değildir. Kural gevşetilmedi.

Test koşuları üst üste biner. Toplamı benzersiz test sayısı değildir.

| Koşu | Komut kabaca | Sonuç | Ortam |
|---|---|---|---|
| Home+niyet | `flutter test` home ve intent | +201, 0 düşen | widget, mock |
| Keşif sözleşmeleri | mevcut 16 dosya | +114 | mock, ücretli çağrı yok |
| Taşma | home overflow | +94 | widget |
| Gelir | monetization dosyaları | +72 | mock |
| İzolasyon | isolation | +62 | yerel |
| Review / App Check | ilgili dosyalar | +33 | yerel, canlı değil |
| Silme kapısı | deletion gate destinations | +14 | widget |
| Reklam/konuşma | üç dosya | +15 | mock |
| Fotoğraf | recheck + quality | 1 düştü, düzeltme sonra 1+6 geçti | dosya, codec |
| Settle | idempotency | 5 geçti, bakiye kanıtı | FakeGemAuthority |
| Reklam istemcisi | free fortune client | 4 geçti | fonksiyon |
| Premium hedef | store retry | 1 geçti | widget |
| Hesap fotoğrafı | account switch cache | 1 geçti | ProviderContainer |
| 20 gezinme | home repeat | 1 geçti, ~4 sn | widget, proxy kapalı |
| Son kapı | bu dosyaların bir arada | **25 geçti, 0 düşen** | mock |
| Import sonrası | intent journey | **3 geçti** | birim |

Tam `test/` ağacı tek komutla **koşulmadı**. Atlanan test diye işaretlenen dosya bu kapıda yok. Başarısız kalan test yok. Fotoğraf testi düzeltmeden önce düşmüştü. Çıktı kalıcı log dosyasına yazılmadı. Analyzer dökümü bu oturumun araç çıktısındadır.

## 11. Cihaz ve görüntüler

Cihaz: TECNO KN8, seri `1700848656001190`. Süreç: `flutter run` pid 30464, durum bu rapor anında `running`. Başlangıç 2026-11-25T23:43:08Z. Hot reload yok. Yeni APK kurulmadı. Uygulama verisi silinmedi.

Telefon PNG: `artifacts/device-stage07.png`, `artifacts/device-polish-check.png`. İkisi de fiziksel ekran yakalamasıdır ve ciladan önceki arayüzü gösterir. İkinci “Konuş” ve kesik niyet orada görüldü.

Flutter test runtime, Roboto yüklü, `artifacts/home-master-v2/`: `320x568.png`, `320x568-scrolled.png`, `375x667.png`, `375x667-scrolled.png`, `390x844.png`, `414x896.png`, `430x932.png`, `intent-selected.png`, `home-en.png`. Bunlar cihaz değildir. Güncel kaynak yerleşimini gösterir. Yapay zeka mockup’ı değildir.

Telefon üzerinde doğrulanan: uygulamanın açıldığı ve eski ana ekranın göründüğü. Doğrulanmayan: cilalı yerleşim, niyet sheet, yedi sonuç, Luna canlı, satın alma.

## 12. iOS ve App Store

Sürüm `pubspec`: `1.0.1+26112501`. Codemagic `ios-release`: `flutter build ipa --build-name=1.0 --build-number=10`, bundle `app.oracly`, `submit_to_testflight: false`, `submit_to_app_store: false`. Bu gece workflow çalışmadı. İmza ve provisioning bu Windows makinede doğrulanmadı. Firebase iOS ve IAP canlı kontrolü yok. `ios/` altında `PrivacyInfo.xcprivacy` yok ve uydurulmadı. Kamera, fotoğraf ve mikrofon kullanım cümleleri Info.plist’te önceki denetimde vardı. Bu rapor onları yeniden açmadı. iOS mağaza görseli yok. Android PNG iOS görseli değildir. TestFlight yok. Gönderim yok.

### App Review Notes

ORACLY is a private reflection place. Home asks what the person wants to sit with. Choosing an intention is stored on the device. It does not start a paid reading and it does not call the model.

The app then offers one discovery and one alternative from a fixed map. The person can ignore both and open any of the seven discoveries from the home grid. A saved discovery from a previous day is not shown as unfinished. An unfinished start can be continued. Choosing another discovery does not lock the suggestion.

After a result, Luna is available only if the person taps the existing ask control. The reading is not sent until that tap. The journal is optional.

Use the review access already issued for this app. This note has no code. Ads and purchases stay behind their current gates. Acceptance is not promised.

Path: open the app, stay on Home, choose an intention, read the suggestion, open either door or any discovery card, then use the ask control only if you want to talk with Luna.

## 13. Açık sorunlar

P0-1. iOS IPA yok. Kök: Windows ve workflow çalışmadı. Yayın engeli. Çözüm: PO onayıyla Codemagic, build numarasını App Store Connect’ten kontrol ederek. Kabul: IPA ve TestFlight.

P0-2. Build 10 çakışması **NOT VERIFIED**. Aynı numarayı yeniden kullanma.

P0-3. `PrivacyInfo.xcprivacy` yok. Uydurma. Yayın engeli.

P0-4. Canlı satın alma, restore ve SSV doğrulanmadı. Yayın engeli. Gerçek işlem PO ve mağaza hesabı ister.

P0-5. Telefon eski derleme. Kök: standart attach bağlanamadı, enjeksiyon yapılmadı. Kullanıcı Flutter terminalinde `r` basmalı. Veri silinmeden.

P0-6. Gradle 9.1.0, Play dokümanı Flutter 3.44.8. Wrapper yükseltilmedi. AAB yok.

P1-1. `adsV1` ve `serverSixStepReady` false. Altı reklam hak açmaz. Bayrak PO kararı.

P1-2. Mücevher defteri duruyor, migrasyon yok. Bakiye silinmez.

P1-3. Günlük dönem izi var, eski satırın ekrandan gittiği widget testi yok.

P1-4. Tam `test/` ağacı ve release profil yok.

P1-5. Firestore emülatörü ve canlı App Check yok.

P2. Luna kısayolunda palm ve yıldızname yok. Ana ekran açar. 17 test importu duruyor. RU widget yeniden doğrulanmadı.

P3. Ahem olmayan test görüntüleri cihaz kanıtı değildir. Bunu karıştırma.

Aşama 01 engellerinin bugünkü hali: Gradle, kapalı reklam, mücevher, telefon, iOS build, privacy manifest, release profil, tam test ağacı, canlı IAP. Hepsi açık. Hiçbiri bu gecede production’a gitmedi.

## 14. Korunanlar

Git name-status yorum servislerini, prompt dosyalarını ve `lib/assets/images` baytlarını içermez. Kahve V3 bayrağı açılmadı. Review Access kodu yazılmadı. Reklam birimi eklenmedi. Kullanıcı verisi silinmedi. Önceki commit edilmemiş niyet ve ana ekran duruyor. `analysis_options.yaml` ve `pubspec.lock` araç gürültüsü geri alındı. Yeni worktree yok. İzinsiz commit, push, deploy, TestFlight yok.

## 15. Sabah yolu

1. Flutter terminalinde `r`. Neden: telefon eski. Kim: PO veya terminalin başındaki kişi. Bağımlılık: pid 30464 süreci. Yayın engeli değil, cihaz kanıtı. Kabul: cilalı ana ekran, veri duruyor.

2. `r` olmazsa veri silmeden yeni debug kurulumunu ayrıca onayla. Yayın engeli değil.

3. App Store Connect’te son build numarasını oku. 10 doluysa yükselt. Kim: PO. Yayın engeli. Kabul: çakışmayan numara.

4. Gizlilik manifestosunu mağaza beyanıyla yaz. Uydurma. Kim: PO + hukuk. Yayın engeli.

5. Codemagic `ios-release` yalnızca PO onayıyla. IPA. Yayın engeli.

6. Play Gradle hattını 3.44.8 dokümanıyla çöz. Wrapper’ı gece yükseltme. Yayın engeli.

7. Reklam bayrağı ve mücevher migrasyonu ayrı PO kararı. İkisini de kendiliğinden açma.

8. Canlı satın alma, restore, SSV, Review Access ancak test hesabıyla. Yayın engeli.

9. Tam `flutter test` ve release profil, commit’ten önce. Yayın engeli değil ama 08’in boşluğu.

10. Commit yalnızca PO isterse. Bu ağaç commit edilmedi.

## 16. Önceki gece kaydı

Aşağıdaki bölümler gece içi yazılan ham kayıttır. Üstteki karar onlarla çelişirse üstteki karar geçerlidir.

## Yönetici özeti — 16/16 denetim

Bu özet önceki “tamam” satırlarını yeniden sınıflar. Kanıtı olmayan madde PASS değildir.

| Konu | Durum |
|---|---|
| Genel ürün | **BLOCKED** |
| Yerel kod | **PASS** kapsanan testlerde. Tüm `test/` ağacı **NOT VERIFIED** |
| Gerçek cihaz | **NOT VERIFIED**. Debug oturumu açık. Ekrandaki derleme cilalamadan önceki kaynak. Hot reload yapılmadı |
| Android yayın | **BLOCKED**. Gradle 9.1.0, Play’in Flutter 3.44.8 hattı. AAB yüklenmedi |
| iOS yayın | **BLOCKED**. Windows’ta IPA yok. Codemagic `ios-release` build **10**, `submit_to_app_store: false`. Build 10 App Store Connect’te doğrulanmadı. `PrivacyInfo.xcprivacy` yok |
| Açık kritik | Canlı satın alma, canlı SSV, canlı Review Access, iOS derlemesi, telefonun güncel kaynak olmaması |
| Açık yüksek | Mücevher defteri migrasyonu. `serverSixStepReady` ve `adsV1` kapalı. Altı reklam fal açmaz |
| Bu denetimin testi | **25 geçti, 0 düşen**, sonra yolculuk testi **3 geçti** |
| Analyzer `lib` + `test` | **0 error**. 2003 uyarı/bilgi. 3 warning donmuş tarot dosyasında. Bu turda eklenen kullanılmayan import silindi; o dosya temiz |
| Çözülen borç | Await edilen Future’lar, async sonrası `mounted`, 14 gereksiz import |
| Çözülen deneyim | Premium yeniden deneme hedefi 48 px. Ana ekran kaynağı kompakt. Telefonda değil |
| Çözülen finans | Üst üste tarot kapanışı bir kez düşer: 100 → 80. Altıncı reklam denemesi gelmezse sayım yazılmaz |
| Çözülen güvenlik | Hesap dönemi fotoğraf kararını ve günlük sağlayıcısını düşürür. Canlı token reddi bu turda yeniden kurulmadı |
| Doğrulanamayan | Canlı mağaza, canlı SSV, release bellek, cihaz FPS, yedi sonucun cihaz turu, 20–30 dk dayanıklılık |
| Production deploy | Gerekli değişiklik yok. Deploy yapılmadı |
| Product Owner | Commit, push, TestFlight, App Store, Gradle yükseltmesi, reklam bayrağı, mücevher migrasyonu |

HEAD `85512481`. Yorum motorlarının diff’i boş. Fotoğraf doğrulayıcıları yorum motoru değildir; yalnızca önbellek anahtarı değişti. Güvenlik bypass yok. Yeni bağımlılık yok. `analysis_options.yaml`, `pubspec.lock` ve üretilen registrant dosyaları geri alındı.

### Bu turda yeniden koşulanlar

Niyet motoru, niyet ana ekranı, yolculuk ayrımı, tarot tekil kapanış, reklam istemcisi, premium dokunma yüksekliği, fotoğraf yeniden kontrol, hesap değişiminde fotoğraf kararı, 20 yerel gezinme. Hepsi geçti. Proxy kapalıydı.

### Kanıtı daraltılan iddialar

- Yedi keşfin bütün hata senaryoları bu gecede yeniden kurulmadı. Çift dokunuş ve sahip testleri önceki dosyalarda duruyor. Canlı sunucu kopması **NOT VERIFIED**.
- 20 gezinme exception ve tek ana ekranı doğrular. Bellek grafiği ve ağ sayısı ölçülmedi.
- Günlük sağlayıcısı hesap dönemini izler. Eski kullanıcının satırlarının ekranda kaybolduğu ayrı bir widget turu yoktur.
- iOS notu bir derleme kanıtı değildir.

## App Review Notes (English)

ORACLY is a private reflection place. The home screen asks what the person wants to sit with. Choosing an intention is stored on the device. It does not start a paid reading and it does not call the model.

The app then offers one discovery and one alternative from a fixed map. The person can ignore both and open any of the seven discoveries from the home grid: coffee, palm, astrology, star map, soul mate, tarot, and dream. A saved discovery from a previous day is not shown as unfinished. An unfinished start can be continued. Choosing a different discovery does not lock the person to the suggestion.

After a result, Luna is available only if the person taps the existing ask control. The reading is not sent until that tap. The journal is optional.

Reviewers can use the existing server-verified review access already issued for this app. This note does not contain a code. Ads and purchases stay behind their current gates. This note does not promise acceptance.

How to look: open the app, stay on Home, choose an intention, read the suggestion, open either door or any discovery card, finish or leave, then use the ask control only if you want to talk with Luna.

## Arşiv — 08/08 özeti

**1. Genel yayın durumu: BLOCKED.**

Kaynak, yerel testlerin kapsadığı yerde duruyor. Mağaza yayını hazır değil. Canlı satın alma, canlı Review Access, iOS derlemesi ve App Store Connect build numarası doğrulanmadı. Yerel kodun derlenmesi yayın izni değildir. Apple’ın kabul edeceği söylenmez.

**2. Sekiz görev**

| Aşama | Durum |
|---|---|
| Cilalama | Kaynak tamam. Telefonda değil. |
| 01 denetim | Tamam. Ürün kodu yazılmadı. |
| 02 görsel | Tamam. Yeni kusur çıkmadı. |
| 03 Luna ve niyet | Tamam. Yeni motor yok. |
| 04 yedi keşif | Tamam. Motorlara dokunulmadı. |
| 05 gelir | Tamam. Bayraklar kapalı kaldı. |
| 06 güvenlik | Tamam. Production yazılmadı. |
| 07 regresyon | Tamam. Tüm `test/` ağacı tek turda koşulmadı. |
| 08 yayın | Bu özet. Commit, push, deploy yok. |

**3. Testler**

Düşen test, tamamlanan koşumlarda **0**. Sayılar üst üste biner; benzersiz toplam değildir.

- Home + niyet, son tur: **201 geçti**.
- Keşif sözleşmeleri: **114**.
- Taşma ve hiyerarşi: **94**.
- Reklam, hak, premium: **72**.
- İzolasyon: **62**. Review Access ve App Check turu: **33**.
- Niyet birimi: **9**. Gerçek fontlu kareler: **8**.

Tüm `test/` ağacı: **NOT RUN**. Firebase Rules emülatörü: **NOT RUN**.

**4. Çözülenler**

- Kompakt ana ekran, niyet seçimi, sekiz niyetlik sheet, Luna kırpımı ve “Tümünü Gör” ayrımı kaynakta.
- Kullanılmayan ana sayfa mücevher bandı silindi. Bakiye silinmedi.
- Kullanılmayan test importları temizlendi.
- Flutter aracının yazdığı `analysis_options.yaml` exclude’u, `pubspec.lock` SDK kayması ve macOS/Windows registrant gürültüsü geri alındı. Ürün dosyalarına dokunulmadı.

**5. Açık kritikler**

- Telefondaki süreç cilalamadan önceki derlemeyi gösteriyor. Standart `flutter attach` VM adresine bağlanamadı. Süreç enjeksiyonu kullanılmadı.
- `serverSixStepReady` ve `adsV1` kapalı. Altı reklam fal açmaz.
- iOS build **10** App Store Connect’te doğrulanmadı.
- `ios/` altında `PrivacyInfo.xcprivacy` yok. Beyan uydurulmadı.
- Yerel Flutter 3.50, Gradle 9.1.0 ile Play’in 3.44.8 hattına takılıyor.
- Mücevher defteri duruyor. Dönüşüm ayrı onay ister.
- `lib`/`test` analizinde 0 error. Kalan 3 warning donmuş tarot yorum dosyalarında (`unawaited_return_in_try_block`). 1789 info `material.dart` deprecation. 227 info stil. Analyzer kuralı gevşetilmedi.

## Derin düzeltme — kod

`flutter analyze` tüm ağaçtaki satın alma hatalarının kökü: `third_party/in_app_purchase_android/example` ve `pigeons/messages.dart`. Bunlar `integration_test` ve `pigeon` paketlerini ister; uygulama bağımlılığı değiller. Kütüphanenin `lib` klasörü 0 error. Kütüphane değiştirilmedi. Yeni bağımlılık eklenmedi.

Düzeltilen gerçek uyarılar: `try` içinde dönen Future artık bekleniyor. Böylece kimlik oturumu, doğum kaydı, kahve ve el fotoğraf değerlendirmesi ve paylaşım görseli hataları catch bloğuna düşer.

- `lib/core/auth/firebase/firebase_auth_service.dart`
- `lib/core/data/repositories/local_birth_chart_repository.dart`
- `lib/features/coffee/services/coffee_image_intake.dart`
- `lib/features/palm/services/palm_image_intake.dart`
- `lib/features/discovery_share/services/discovery_share_card_image.dart`

Async sonrası context: hesap silme kapısı, açılış önizlemesi ve çıkış. `context.mounted` kontrolü eklendi. Tarot yorum servisine dokunulmadı.

Test: `account_deletion_gate_destination_test.dart` **14 geçti, 0 düşen.**

Flutter aracı `analysis_options.yaml` ve `pubspec.lock` dosyasını yine yazdı. İkisi de geri alındı. Ürün diff’ine karışmadı.

## Aşama 09 / 16 — teknik borç

Önceki await ve `context.mounted` düzeltmeleri duruyor. Tarot yorum dosyalarına ve satın alma kütüphanesine yazılmadı.

### Analyzer karşılaştırması, yalnız `lib` ve `test`

| | Önce | Sonra |
|---|---|---|
| Error | 0 | 0 |
| Warning | 3 | 3 |
| `material.dart` info | 1789 | 1789 |
| Kullanılmayan import | 31 | 17 |
| Diğer info | 196 | 190 |
| Toplam | 2019 | 1999 |

Kalan 3 warning donmuş `tarot_interpretation_service.dart` ve `tarot_narrative_quality_budget.dart` içinde. Prompt ve kalite kapısı değiştirilmedi. Kalan 17 kullanılmayan import test dosyalarında; davranış değiştirmez, bu turda silinmedi.

Tam ağaçtaki `async` / `FlutterApi` / `creation_with_non_type` hataları `third_party/in_app_purchase_android/pigeons/messages.dart` ve example içindedir. Uygulama derlemesi bu dosyaları kullanmaz. `lib` klasörü 0 error. Pigeon paketi eklenmedi. Kural kapatılmadı. `material.dart` notları için UI kütüphanesi taşınmadı.

### Bu turda silinen gereksiz importlar

Çizim katmanlarındaki tekrar `dart:ui`, konuşma sayılarındaki tekrar locale, doğum haritası sadakat importu, kahve ve rüya hata görünümündeki tekrar anahtar importu, günlük tarot köprüsü ve tarot deste ekranındaki tekrar foundation, reklam yapılandırmasındaki tekrar widgets, tarot geçmişindeki tekrar format importu.

Home niyet ölçümü `setState` öncesi `mounted` kontrolünü zaten taşıyor. Yeni bir dispose hatası kanıtlanmadı.

Test: reklam birimi, reklam servisi ve konuşma metni **15 geçti, 0 düşen.** `analysis_options.yaml` ve `pubspec.lock` yine geri alındı.

## Aşama 10 / 16 — Luna yolculuğu

Yeni depo yok. Luna sistem promptu değişmedi. Niyet seçimi model çağırmaz. Fal sonucu Luna’ya yalnızca kullanıcının mevcut “sor” düğmesine basmasıyla gider. Kahve, el, tarot, astroloji, yıldızname, rüya ve ruh eşi sonuçlarında bu düğme zaten vardı. İkinci bir düğme eklenmedi.

Eksik olan ayrım tamamlandı. Dün başlayan keşif, mevcut Keşif Günlüğü’nde aynı gün veya sonrası kayıtlıysa bugün yarım kalmış sayılmaz. Kayıt yoksa `continuePrior` durur. Daha eski bir kayıt yeni başlangıcı kapatmaz. Alternatif kapı, kaydedilinceye kadar devam kapısıdır; kayıttan sonra zorunlu öneri olmaz, çiftin normal kapısı döner. Geçmiş bayrağı kapalı kalır.

Test: `intent_journey_test.dart` **3 geçti**. Önceki niyet paketi **12 geçti**. Hesap değişimi ve silme önceki `intent_engine_test` içinde duruyor. Canlı sohbet turu ve sonuç ekranının cihaz turu **NOT VERIFIED**.

## Aşama 11 / 16 — işlem güvenilirliği

Yorum promptları değişmedi. V3 kahve bayrağı açılmadı. Ücretli fal çalıştırılmadı. İkinci işlem motoru yok.

### Kanıtlanan kusur

Kahve ve el fotoğraf doğrulaması sonucu yalnızca yol ve boyuta göre önbelleğe alıyordu. Aynı boyutta yeni bir dosya eski kararı kullanıyordu. Test önce düştü (`debugDecodeCount` 1 kaldı). Anahtar artık son değişiklik zamanını da taşır. Sıkıştırma eklenmedi.

Aynı test yeniden koşuldu: **1 geçti**. Mevcut kalite testleri **6 geçti**.

### Senaryo matrisi

| Keşif | Çift dokunuş | Geç sonuç / sahip | Kayıtlı sonucu yeniden açma | Fotoğraf |
|---|---|---|---|---|
| Kahve | Mevcut test, ikinci istek yok | V2 sahip uyuşmazlığı testi var | Eski ekran kayıtlı sonucu açar | Bu turda önbellek düzeltildi. V3 kapalı |
| El | Mevcut test, ikinci istek yok | Okuma göndericisi sahip değişince susar | Mevcut sonuç akışı | Aynı önbellek düzeltmesi |
| Tarot | Oturum tekilliği testi var | Geç sonuç izolasyon testi var | Otomatik kayıt testi var | Yok |
| Astroloji | Günlük okuma sahibi anahtarıyla saklanır | Sahip değişince önbellek uyuşmaz | Yerel geçmiş | Yok |
| Yıldızname | Sahip izolasyon sözleşmesi var | Eser değişmez | Yeniden açılış testi var | Yok |
| Ruh Eşi | Kesinti sırasında gözlem sürer | Premium düşünce yeni yorum yok | Kayıtlı portre okunur | Yok |
| Rüya | Çift dokunuş tek analiz | Sahip yarışı testi var | Gönderilmemiş metin kaydolmaz | Yok |

Ortak gönderici, istek sırasında sahip değişirse veya başlıklar hazır olduktan sonra sahip değişirse isteği bırakır. Bu sözleşme `reading_operation_backend_origin_test.dart` içinde duruyor.

Canlı sunucu kabul edip istemcinin yanıtı kaçırması, polling gecikmesi ve düşük bellek bu turda cihaz üzerinde **NOT VERIFIED**.

## Aşama 12 / 16 — gelir dayanıklılığı

Yeni acknowledge yolu yok. Fiyat, kota ve Premium avantajı değiştirilmedi. Bakiye silinmedi. Gerçek reklam ve mağaza **NOT VERIFIED**.

Üst üste iki tarot kapanışı sunucuya **bir** settle gönderir ve bakiyeyi bir kez düşürür: 100 → 80. Altıncı reklam denemesi sunucudan gelmezse reklam açılmaz ve 5 olan sayım yeniden yazılmaz. `grantsCredit` false duruyor. Doğrulanmamış gövde ilerleme sayılmaz.

Test: ödeme tekilliği **5 geçti**. Reklam istemcisi **4 geçti**.

Mücevher kartı hiçbir ekranda kurulmuyor. Bakiye ve defter duruyor. Defter migrasyonu ayrı yayın engeli. Server-first acknowledge bu turda yeniden yazılmadı. Canlı SSV ve Play **NOT VERIFIED**.

## Aşama 13 / 16 — ürün hissi

Ana ekran ve fal metinleri duruyor. Fiyat uydurulmadı. Onboarding sıfırlanmadı.

Premium mağaza hatasındaki yeniden deneme, metin satırı kadar bir hedefe basılıyordu. Hedef artık tam genişlikte 48 px. Metin ve renk aynı. Test **1 geçti**.

Cihazda hot reload atlandı. Bu düğmenin telefon görüntüsü **NOT VERIFIED**.

## Aşama 14 / 16 — oturum izolasyonu

Production’a istek yok. Reviewer kodu yazılmadı. Güvenlik kontrolü gevşetilmedi.

Kahve ve el fotoğraf kararı, hesap değişince bellekte kalıyordu. Mağaza sağlayıcısı hesap dönemini izleyince karar siliniyor. Aynı dosya yeniden incelenir. Test **1 geçti**.

Keşif günlüğü aynı dönemi izler. Eski listenin yeni oturumda durması kapanır. Niyet, Luna notu, fal kaydı ve silme sözleşmesi önceki izolasyon testlerinde duruyor. Canlı 401/403 ve gerçek hesap **NOT VERIFIED**.

## Aşama 15 / 16 — tekrarlı gezinme

Ücretli işlem yok. Proxy bu testte kapalı: `configured=false`.

Yerel kabuk 20 kez Keşfet, Luna, günlük, profil ve ana ekran arasında gezdi. Her turda uygulama arka plana alınıp geri geldi. Exception yok. Ana ekran bir tane kaldı. Test gövdesi yaklaşık 4 saniye. 20–30 dakikalık tur koşulmadı; süre doldurmak için bekletme yok.

Release bellek profili ve cihaz FPS **NOT VERIFIED**. Görsel dosyalar değişmedi. Yeni istek ölçülmedi çünkü bu turda ağ kapalıydı.

**6. Fiziksel cihaz**

TECNO KN8 bağlı. Debug oturumu açık, pid 30464, `exit_code` yok. Veri silinmedi. Uygulama kaldırılmadı. Güncel kaynak yüklenemedi: standart `r` bu oturumun terminalinde. Kare `artifacts/device-stage07.png` eski derlemeyi gösterir.

**7. Yedi keşif**

Kahve yeni çekim V2, üç fotoğraf; V3 bayrağı kapalı. El çift isteği keser. Tarot tekillik ve kayıt testleri geçti. Astroloji günlük ve kalıcılık geçti. Yıldızname sahip ve eser testleri geçti. Ruh Eşi premium kapısında; düşen üyelikte kayıtlı portre okunur. Rüya kısa metin ve çift dokunuş testleri geçti. Canlı kamera, canlı model ve ağ kopması **NOT VERIFIED**.

**8. Luna ve niyet**

Sekiz niyet ve eşleşme yerel ve sabit. Seçim model çağırmaz. Luna notu yalnızca seçili niyette ve mesaj gönderilirken girer. Yedi keşif mevcut kapılardan açılır. Luna şeridinde El ve Yıldızname yok. Canlı sohbet **NOT VERIFIED**.

**9. Reklam ve ödeme**

İstemci hak uydurmaz. Paket vitrini kapalı. Premium zaman aşımı hak vermez. Server-first acknowledge yeniden yazılmadı. Canlı Play işlemi **NOT VERIFIED**. Ölçülmüş gelir yok.

**10. Güvenlik**

Hesap izolasyonu, niyet wipe ve doğum bilgisi testleri geçti. Firestore istemci kuralları deny-all. Review Access sunucu grant’ı duruyor; kod rapora yazılmadı. Auth ve App Check kaldırılmadı.

**11. Firebase ve backend**

Canlı revizyon, OIDC ve Cloud Run karşılaştırması **NOT VERIFIED**. Deploy yok.

**12. Görseller ve motorlar**

`git diff --name-only` kahve, el, tarot, astroloji, yıldızname, ruh eşi, rüya ve `lib/assets/images` ile `lib/assets/brand` için boş. Fotoğraf baytları değişmedi. `pubspec.yaml` yalnızca mevcut `splash_oracle_awakening.webp` satırını ekler.

**13. iOS ve Codemagic**

`ios-release`: `mac_mini_m2`, bundle `app.oracly`, `flutter build ipa`, sürüm **1.0**, build **10**, TestFlight ve App Store gönderimi kapalı. Deployment target **13.0**. Info.plist kamera, fotoğraf ve mikrofon açıklamalarını taşır. Windows’ta IPA üretilmedi. Workflow başlatılmadı. Build 10 çakışması **NOT VERIFIED**.

**14. Apple 4.3(b) kanıtı**

Kaynakta çalışanlar: niyet seç veya atla; yerel gerekçeli keşif ve alternatif; yedi keşif aynı ana ekranda; Günün İzi ve Keşif Günlüğü; dün yarım kalan keşif `continuePrior`; Luna bağlamı yalnızca gönderimde. Öneri satın alınmış hak değildir. Kaderin Yolu eklenmedi. Sahte inceleme akışı yok. Kabul garantisi yok.

İnceleme notu taslağı, kodsuz:

Türkçe: ORACLY bir fal listesi değildir. Kişi niyetini seçer veya atlar. Uygulama yerel bir keşif ve alternatif önerir. Kişi isterse Luna ile konuşur, Günün İzi’ni açar veya günlüğe not bırakır. Öneri ücretli hakkı açmaz. İnceleme erişimi mevcut Review Access ekranındadır. Kod bu dosyada değildir.

English: ORACLY is not a list of fortune modules. A person chooses an intention or skips it. The app suggests one discovery and an alternative from that choice, on the device. They may talk with Luna, open today’s trace, or write in the journal. A suggestion does not unlock a paid reading. Review access uses the existing Review Access screen. The code is not in this file.

**15. Ekran görüntüleri**

Gerçek Roboto kareler, Android widget ölçüsü: `artifacts/home-master-v2/` (320, 375, 390, 414, 430, niyet seçili, İngilizce). Telefon karesi eski derleme: `artifacts/device-stage07.png`. Bunlar iOS mağaza görseli değildir.

Çekim listesi, iOS cihaz gerekir:

1. Ana ekran. 2. Niyet sheet’i. 3. Seçili niyet ve gerekçe. 4. Luna sohbet. 5. Kahve ve El giriş. 6. Tarot. 7. Astroloji ve Yıldızname. 8. Ruh Eşi. 9. Rüya. 10. Günün İzi ve Keşif Günlüğü.

**16. Dosya değişiklikleri**

Ürün: niyet motoru, ana ekran, Luna bağlamı, gizlilik kutusu, wipe adımı, bir splash asset satırı, kullanılmayan mücevher bandının silinmesi, home testleri. Araç gürültüsü geri alındı. `android/build/` ve `tool/qa/coffee_v2/` bu işin parçası değil; silinmedi.

**17. Git**

Dal `integrate/single-source-20261125`. HEAD `85512481f781e69a1f96dd619f0e0332ee5889a6`. Commit yok. Push yok.

**18. Product Owner onayı**

Commit. Push. Play’e AAB. Codemagic veya TestFlight. `adsV1` veya `serverSixStepReady` açmak. V3 kahve bayrağını açmak. Gradle wrapper yükseltmek. Mücevher bakiyesini silmek veya dönüştürmek. iOS build numarasını 10 yapmak.

**19. Doğrulanamayanlar**

Canlı model, kamera, satın alma, SSV, Review Access canlı oturumu, uçak modu, release profili, App Store Connect, Cloud Run revizyonu, tüm test ağacı, telefonda son kaynak.

**20. Sabah**

1. Flutter terminalinde `r`. Yeni APK yok. Veriyi silme.
2. Ana ekranda tek Luna başlığı, “Niyet seç”, sağda “Tümünü Gör” ve yedi keşif.
3. Commit ve mağaza gönderimi bu onaydan sonra.
4. iOS build numarasını App Store Connect’te kontrol etmeden 10’u kullanma.

---

## Görsel cilalama (FINAL VISUAL POLISH) — tamamlandı, telefona yansımadı

Kaynak değişiklikleri duruyor. Geri alınmadı.

- Luna kartı: mevcut `splash_oracle_awakening.webp` baytı aynı. Kompakt kart hizası `Alignment(-0.08, -0.46)`, soldaki örtü kısaltıldı. Küçük kartta ikinci “Konuş” yazısı yok; kartın kendisi sohbeti açar. Büyük karttaki altın düğme duruyor.
- Niyet: ana satırda tam görünen “Niyet seç” ve “Şimdi değil”. Sekiz niyet mevcut `OraclyBottomSheet` içinde. Zorunlu popup yok. Seçim yine yerel depo; model çağrısı eklenmedi.
- Keşfet bandı: “Tümünü Gör” sağda, `Spacer` ile ayrıldı. Keşif sırası, fotoğraflar ve ızgara yüksekliği aynı.
- Günün İzi, Keşif Günlüğü, Premium ve alt navigasyon yeniden tasarlanmadı.

Test: `flutter test test/features/intent_engine/intent_home_test.dart test/features/home/home_responsive_a11y_test.dart test/features/home/home_master_zero_scroll_test.dart test/features/home/home_product_contract_test.dart` — **All tests passed** (bu koşumda 23’ten fazla sayaç, 0 düşen).

Hot Reload: **SKIPPED**. `flutter attach -d 1700848656001190` “Waiting for a connection”de kaldı ve debug oturumunu bölmemek için durduruldu. Süreç enjeksiyonu kullanılmadı. Telefondaki açık debug süreci, cilalamadan önceki derlemeyi göstermeye devam eder. Standart yol: o Flutter terminalinde `r`.

Telefon oturumu: **PASS** süreç olarak. `flutter run` kaydı `exit_code` yazmadı. Veri silinmedi. Üretim dart-define ve satın alma dosyaları değişmedi.

---

## Aşama 01 / 08 — denetim ve tek kaynak

Başlangıç Git: dal `integrate/single-source-20261125`, HEAD `85512481f781e69a1f96dd619f0e0332ee5889a6`. Beklenen HEAD ile aynı.

Commit edilmemiş iş korundu. Yorum motoru dizinlerinde (`coffee`, `palm`, `tarot`, `astrology`, `yildizname`, `soulmate`, `dream`) `git diff --name-only` boş. **PASS** — bu gece o motorlara yazılmadı.

Disk: C: yaklaşık 583 GB boş. Yeni build ağacı veya cache üretilmedi.

### İncelenen sistemler

| # | Sistem | Durum | Kanıt |
|---|---|---|---|
| 1 | Flutter mobil | PASS kaynak, NOT VERIFIED mağaza derlemesi | Tek ağaç `ORACLY_REVIEW_ACCESS_P0`. Bu makinede Flutter 3.50. Play belgesi 3.44.8 ile `1.0.1+26112501` anlatıyor. |
| 2 | Ana ekran ve son görsel düzen | PASS kaynak, NOT VERIFIED telefonda son kare | Cilalama yukarıda. Modern ölçü kaydırmasız testleri geçti. |
| 3 | Niyet Algoritması | PASS birim | `intent_engine` yerel, sekiz niyet, hesap izolasyonu testleri daha önce ve bu geceki home/intent koşumunda geçti. Canlı ağ izi yok. |
| 4 | Luna sohbet ve ses | NOT VERIFIED canlı | `newOrVoice` varsayılanı açık. Sohbet bağlamı niyeti yalnızca mesajda kullanacak şekilde bağlı. Ses cihazı bu aşamada açılmadı. |
| 5 | Yedi keşif | PASS kapı, NOT VERIFIED yorum kalitesi | Home navigasyon testleri Kahve, El, Tarot, Premium kapısını geçti. Motor diff’i boş. |
| 6 | Keşif geçmişi | NOT VERIFIED bu aşamada | Mevcut history yolu duruyor; yeni bir geçmiş sistemi eklenmedi. |
| 7 | Günün İzi | PASS kapı | Duo, günün kartını mevcut servisle açar. Ayrı skor yok. |
| 8 | Keşif Günlüğü | PASS kapı | Mevcut `openDiscoveryJournal`. |
| 9 | Premium | PASS kapı | Header hapı Premium ekranını açan testten geçti. Satın alma canlı doğrulanmadı. |
| 10 | Ücretli fal paketleri | NOT VERIFIED | `fortunePackOffers` varsayılanı `false`. Fiyat veya kota değiştirilmedi. |
| 11 | Altı ödüllü reklam | NOT VERIFIED canlı | `FreeFortuneProgress.total = 6`. `adsV1` varsayılanı `false`. |
| 12 | SSV ve reklam ilerlemesi | FAIL hazır olma, kasıtlı kapı | `serverSixStepReady = false`. Yorum: üretim SSV sözleşmesi hazır değil; istemci bunu true yapmamalı. Bu gece açılmadı. |
| 13 | Satın alma ve sunucu onayı | NOT VERIFIED | Canlı Play / sunucu çağrısı yok. Üretim define dosyasına dokunulmadı. |
| 14 | Mücevher ekonomisi | FAIL “kaldırıldı” iddiası | Home başlığında mücevher yok. Cüzdan, silme anahtarları ve gem görselleri kodda duruyor. Ticari kural kendiliğinden değiştirilmedi. |
| 15 | Profil | NOT VERIFIED bu aşamada | Mevcut profil kökü navigasyonda duruyor. |
| 16 | Kimlik doğrulama | NOT VERIFIED canlı | Firebase Auth kodu duruyor. Bu oturum geliştirme define ile açıldı. |
| 17 | Firebase ve App Check | NOT VERIFIED | Canlı konsol kontrolü yok. |
| 18 | Hesap ve veri silme | PASS kod kapısı, NOT VERIFIED canlı | Uygulama içi silme yolu var. Web silme kodu kutusu `accountDeletionCodeEnabled = false` ve uzaktan açılamaz. Bayrak çevrilmedi. |
| 19 | Review Access | NOT VERIFIED canlı | İstemci ve testler duruyor. Reviewer kodu veya token rapora yazılmadı. Mekanizma değiştirilmedi. |
| 20 | Cloud Run sözleşmesi | NOT VERIFIED | Production üzerinde işlem yok. Geliştirme oturumu yerel vekil `127.0.0.1:8787` kullanıyor. Sözleşme farkı bu aşamada kanıtlanmadı. |
| 21 | Android yayın | NOT VERIFIED yükleme | Sürüm kaynağı `1.0.1+26112501`, paket `app.oracly`. Yerel `flutter run` bu makinede Gradle 9.1.0 ile Flutter 3.50’nin 9.3.1 alt sınırına takılıyor. Atlama bayrağıyla debug açıldı. Wrapper yükseltilmedi: Play belgesi Flutter 3.44.8 kullanıyor; wrapper değişimi o derlemeyi riske atar. |
| 22 | iOS ve Codemagic | NOT VERIFIED | `ios-release` duruyor, build numarası 10, gönderim kapalı. Workflow başlatılmadı. App Store çakışması kontrol edilmedi. |
| 23 | TR ve EN | PASS niyet ve home testleri | Üretim dilleri `tr`, `en`, `ru`. RU bu aşamada widget ile yeniden koşulmadı. |
| 24 | Otomatik testler | PASS dar küme | Yukarıdaki dört dosya. Tüm depo testi bu aşamada koşulmadı. |

### Tespit edilen hatalar

1. Yerel debug, mevcut Gradle 9.1.0 ile Flutter 3.50’de bayrak olmadan derlenmiyor. Release ağacını bozmamak için wrapper değiştirilmedi.
2. Altı adımlı reklamın sunucu sözleşmesi istemcide bilerek kapalı.
3. Mücevher kodu duruyor; “ekonomi kaldırıldı” ifadesi kaynakla çelişiyor.
4. Son görsel cilalama telefonda değil, yalnızca kaynakta ve widget testinde.

### Yapılan düzeltmeler

Bu aşamada yeni ürün kodu yazılmadı. Açık bütünlük sorunu, ticari bayrak veya donmuş motor gerektiriyordu. Hiçbiri güvenli ve tek anlamlı düzeltme değildi.

`analysis_options.yaml`, `pubspec.lock` ve macOS/Windows plugin kayıtları Flutter aracı tarafından kirletildi. Geri alınmadı; ürün dosyası değiller. Sonraki aşama bunları, ürün diff’ine karıştırmadan eski haline getirebilir.

### Değişen dosyalar

Aşama 01 ürün dosyası değiştirmedi. Yeni dosya: `artifacts/ORACLY_FINAL_NIGHT_REPORT.md`.

### Sonraki aşamaya

- Telefonda son kare için Flutter terminalinde `r`. Yeni APK yok.
- Gradle wrapper’ı Play’in Flutter 3.44.8 hattı doğrulanmadan yükseltme.
- `serverSixStepReady` ve `adsV1` kapalı kalsın; SSV hazır olunca ayrı görev.
- Mücevher kaldırma ayrı ürün kararı. Bu gece silme.
- Donmuş yedi motorun promptlarına dokunma.
- `tool/qa/coffee_v2/` ve `android/build/` bu işin parçası değil; silinmedi.

### Açık yayın engelleri

- Play’e yükleme bu gece yok. Belge, 26112501 paketinin yüklendiğini değil, derlendiğini söylüyor. Bu gece yeniden doğrulanmadı.
- iOS build 10 çakışması NOT VERIFIED.
- Üretim SSV altı adımı hazır değil.
- Fiziksel telefonda son Home cilalaması NOT VERIFIED.

---

## Aşama 02 / 08 — görsel tutarlılık

Başlangıç Git aynı: `integrate/single-source-20261125`, HEAD `85512481`. Ürün dosyası bu aşamada değişmedi. Onaylı ana ekran yapısı korundu. Yorum motorları, reklam bayrakları ve satın alma değiştirilmedi.

Telefon: TECNO KN8 bağlı. Debug oturumu hâlâ açık, `exit_code` yok. Cihaz günlüğünde `RenderFlex` veya Flutter exception satırı yok. Bu günlük, cilalamadan önceki derlemeye aittir. `flutter attach` bir önceki aşamada bağlanamadığı için Hot Reload tekrar denenmedi. Yeni APK alınmadı.

### Kanıt

Overflow ve hiyerarşi testleri, 0 düşen:

`flutter test` şu dosyalar: `reference_layout_overflow_test.dart`, `epic030_layout_overflow_test.dart`, `epic032_layout_overflow_test.dart`, `home_responsive_a11y_test.dart`, `home_master_zero_scroll_test.dart`, `settings_choice_sheet_overflow_test.dart`, `profile_overflow_guarantee_test.dart`, `epic031_layout_overflow_test.dart`, `phase7f_overflow_matrix_test.dart`. Sonuç: **All tests passed**, son sayaç +94.

`flutter analyze lib/features/home lib/features/intent_engine --no-fatal-infos` çıkış 0. 189 issue, hepsi `material.dart` deprecation info. Hata yok. Import’lar taşınmadı.

Gerçek fontlu ana ekran kareleri yenilendi (Roboto + Material Icons, Ahem değil):

- `artifacts/home-master-v2/320x568.png` ve `320x568-scrolled.png`
- `artifacts/home-master-v2/375x667.png` ve `375x667-scrolled.png`
- `artifacts/home-master-v2/390x844.png`
- `artifacts/home-master-v2/414x896.png`
- `artifacts/home-master-v2/430x932.png`
- `artifacts/home-master-v2/intent-selected.png`
- `artifacts/home-master-v2/home-en.png`

390 ve 414 karelerinde yapı duruyor: Premium, tek Luna başlığı, “Niyet seç” ile “Şimdi değil” ayrı, Keşfet ile Tümünü Gör ayrı, yedi keşif, yan yana Günün İzi ve Keşif Günlüğü, beşli gezinme. Fotoğraf dosyalarına yazılmadı.

### Ekran matrisi

| Ekran | Durum |
|---|---|
| Ana ekran | PASS widget ve kare. Telefonda son derleme NOT VERIFIED. |
| Ayarlar seçim sheet’i | PASS overflow testi, 320 ve metin 1.3. |
| Profil | PASS dar telefon overflow testi. |
| Tarot giriş | PASS overflow testi. |
| Yıldızname sonuç | PASS overflow matrisi, 1.0 ve 1.3. |
| Açılış, onboarding, giriş, Keşfet, Luna sohbet, ses, kahve/el çekim ve sonuç, tarot açılım, astroloji, yıldızname giriş, ruh eşi, rüya, izin, günlük, geçmiş, Premium, paket, reklam hakkı, gizlilik, Review Access | NOT VERIFIED bu aşamada tek tek cihaz turu yok. Mevcut testler düşmediği için yeniden tasarlanmadı. |

### Düzeltme

Yeni görsel kusur kanıtı çıkmadı. Onaylı deneyimler yeniden yazılmadı.

### Sonraki aşama

- Telefonda `r` hâlâ gerekli.
- Diğer odaların cihaz turu aşama 03 ve sonrasına kalır; kanıtsız düzenleme yok.
- Aşama 01 engelleri duruyor: Gradle 9.1.0, kapalı SSV, mücevher kodu.

---

## Aşama 03 / 08 — Luna ve Niyet

Başlangıç Git aynı. Yeni niyet motoru yok. Yorum promptları ve ödeme kapıları değişmedi. Ürün dosyasına bu aşamada yazılmadı.

`flutter test test/features/intent_engine` — **All tests passed**, 9 test, 0 düşen.

### Doğrulanan akış

| Kontrol | Durum |
|---|---|
| Sekiz niyet ve sabit eşleşme | PASS. Aşk→Ruh Eşi/Tarot, Huzur→Kahve/Rüya, Gelecek→Astroloji/Yıldızname, Yön→Tarot/Yıldızname, Kendini keşfetme→El/Yıldızname, Başlangıç→Tarot/Kahve, Rüya→Rüya/Tarot, Açık→Kahve/El. |
| Aynı girdi aynı plan, model yok | PASS. `intent_engine` ağ veya AI import etmiyor. |
| Dün yarım kalan keşif | PASS. `continuePrior` birim testi. |
| Atla, değiştir, sil, hesap izolasyonu, wipe | PASS. `IntentStore.key` silme adımında. |
| Luna notu seçilmeden yok | PASS. Not yalnızca `styleHint` içine, mesaj gönderilirken girer. Seçim `complete()` çağırmaz. |
| Yedi keşif rotası | PASS. `OraclyRouteGenerator` yedi kapıyı döndürür. Niyet kabulü `OraclyFeatureNavigation.open` kullanır; kapıyı atlamaz. |
| Ana ekranda sekiz niyet | PASS widget. “Niyet seç” sheet’i açar; “Şimdi değil” atlar. |
| Günün İzi | PASS kod. Boşsa tek cümle yazar; doluysa üzerine yazmaz. İkinci günlük yok. |
| Çevrimdışı motor | PASS yapı. Cihazda uçak modu NOT VERIFIED. |
| Sonuç sonrası canlı Luna konuşması | NOT VERIFIED. Mevcut `or_chat_handoff` duruyor; bu gece sohbet turu açılmadı. |
| Ses ve ücretli kota | NOT VERIFIED canlı. Sohbet gönderimi mevcut `OrOperationId` / `PaidAiOperationBinder` ile tek anahtara bağlanır. Kota değiştirilmedi. |
| Luna kısayol şeridi | NOT VERIFIED eksik kapı. Şerit Tarot, Kahve, Rüya, Astroloji, Ruh Eşi. El ve Yıldızname ana ekran ve niyet kapısından gider. Yeni ikon çizilmedi. |

### Apple 4.3(b) kanıtı

Farklılık görsel bir kabuk değil. Kullanıcı niyetini seçer veya atlar; uygulama yerel ve tekrarlanabilir bir keşif ve alternatif verir; kullanıcı isterse Luna ile konuşur. Öneri, satın alınmış veya reklamsız hak anlamına gelmez. Mevcut kapılar durur. İnceleme ekibine ayrı bir sahte akış yok.

Kareler: `artifacts/home-master-v2/390x844.png`, `414x896.png`, `intent-selected.png`, `home-en.png`.

### Sonraki aşama

- El ve Yıldızname’yi Luna şeridine eklemek ayrı görsel iş; prompt gerekmez.
- Canlı sohbet turu ve uçak modu cihaz işi.
- Aşama 01 engelleri duruyor.

---

## Aşama 04 / 08 — yedi keşif

Başlangıç Git aynı. Yorum promptları, motorlar ve bayraklar değişmedi. Ücretli fal başlatılmadı. Canlı model sonucu yok. Ürün dosyasına yazılmadı.

Komut, 16 mevcut test dosyası. Sonuç: **All tests passed**, son sayaç +114, 0 düşen.

Dosyalar: kahve giriş kapısı, kahve V2 doğrulama, kahve V3 sözleşme, el sonuç ve çift istek, tarot oturum tekilliği ve otomatik kayıt, astroloji günlük ve kalıcılık, yıldızname sahip izolasyonu ve değişmez eser, ruh eşi hak ve kesinti toparlanması, rüya giriş koruması ve istek tekilliği, ücretsiz fal hakkı.

### Ortak

Canlı ağ kopması, timeout ve Türkçe/İngilizce ekran turu bu aşamada cihaz üzerinde NOT VERIFIED. Luna’ya sonuç aktarımı aşama 03’teki mevcut el sıkışmada duruyor; canlı sohbet açılmadı.

### 1. Kahve

| Kontrol | Durum |
|---|---|
| Etkin yeni çekim | PASS kod. `coffee_v3_three_view` varsayılan **false**. Yeni okuma, taşıma varsa V2: iki fincan + bir tabak. |
| V3 sözleşmesi | PASS test. `three_view_v3`, iki fincan görünümü + bir tabak. Bayrak kapalıyken yeni V3 başlamaz. Aktif V3 kaydı bayraktan bağımsız toparlanır. |
| Eski tek fotoğraf | PASS kapı. Yalnızca kayıtlı sonuç, süren eski işlem veya V2 taşıması yokken. |
| Dört fotoğraflık emekli akış | PASS. Eski işaret yorumlanmaz. Bayrak açılmadı. |
| Hak ve reklam | PASS birim. `ads_v1` false. `serverSixStepReady` false. Altı adım sunucu doğrulamadan fotoğraf hakkı açılmaz. |
| Canlı yorum, kamera, galeri | NOT VERIFIED. |

### 2. El

| Kontrol | Durum |
|---|---|
| Çift analiz | PASS. Süren analiz ikinci isteği keser. Tekrar gönderim ikinci istek açmaz. |
| Hata ve yeniden dene | PASS. Ağ hatası hata durumuna düşer; görüntü yeniden kullanılır. |
| Motor | Değişmedi. |
| Canlı kamera ve hak tüketimi | NOT VERIFIED. |

### 3. Tarot

| Kontrol | Durum |
|---|---|
| Oturum tekilliği ve otomatik kayıt | PASS seçilen testler. |
| Deneyim | Yeniden tasarlanmadı. `tarot_narrative_v2` ve animasyon varsayılan true; dokunulmadı. |
| Canlı açılım, Deep Tarot, geçmiş turu | NOT VERIFIED. |

### 4. Astroloji

| Kontrol | Durum |
|---|---|
| Günlük okuma ve kalıcılık | PASS. Burç notu doğum haritasından ayrı. |
| Yeni motor | Yok. |
| Eksik profil ve tarih yenileme cihaz turu | NOT VERIFIED. |

### 5. Yıldızname

| Kontrol | Durum |
|---|---|
| Sahip izolasyonu | PASS. |
| Kayıtlı eser | PASS. Yeniden açılış anlatı, olgu ve sürümleri korur. |
| Onaylı dosyalar | Değiştirilmedi. `yildizname_narrative_v1` varsayılan true, dokunulmadı. |
| Canlı hesap | NOT VERIFIED. |

### 6. Ruh Eşi

| Kontrol | Durum |
|---|---|
| Hak | PASS. Premium özelliği; mücevher fiyatı yok. Premium düşünce kayıtlı portre okunur, yeni yorum üretilmez. |
| Kesinti | PASS. Beklerken kopma, portre hazır olana kadar gözlemi sürdürür. |
| Motor | Değişmedi. |
| Canlı üretim ve yeniden ücret | NOT VERIFIED. Satın alma başlatılmadı. |

### 7. Rüya

| Kontrol | Durum |
|---|---|
| Kısa metin | PASS. İpucu var; istek, sağlayıcı ve kayıt yok. |
| Çift dokunuş | PASS. Tam bir analiz. |
| Gönderilmemiş metin | PASS. Kaydedilmez. |
| Prompt | Değişmedi. |
| Canlı klavye ve sonuç | NOT VERIFIED. |

### Sonraki aşama

- Canlı model, kamera ve ağ kopması cihaz turuna kalır.
- Bayraklar kapalı kaldı: V3, reklam, SSV, paket satın alma.
- Aşama 01 engelleri duruyor.

---

## Aşama 05 / 08 — gelir, hak, reklam

Fiyat, kota, mağaza ürünü ve sunucu onayı yeniden yazılmadı. Gerçek satın alma, canlı reklam ve deploy yok.

Test: mücevher emekli sözleşmesi, günlük hak yenileme, gün değişimi, reklam ödül istemcisi, reklam istek politikası, ödüllü birim, premium hak durumu, HTTP faturalama doğrulayıcı, paket toparlanması. **All tests passed**, son sayaç +72, 0 düşen.

### Altı reklam ve SSV

| Kontrol | Durum |
|---|---|
| Adım sayısı | PASS kod. `FreeFortuneProgress.total = 6`. Yeni birim yok. |
| İstemci hakkı | PASS. `grantsCredit` her zaman false. `serverSixStepReady` false. `adsV1` varsayılan false. İstemci altı adımı tamamlandı sayıp fal açmaz. |
| Sunucu günü | PASS test. Doğrulanmamış sayı gösterilmez. Ağ hatası sayıyı sıfırlamaz. Hesap değişince yeniden okunur. Fotoğraf adımı yalnızca sunucunun bugünkü doğrulanmış 6/6 cevabında açılır. |
| Canlı AdMob ve SSV | NOT VERIFIED. Reklam gösterilmedi. AdMob’un altı reklam vereceği iddia edilmez. |

### Premium kahve ve el

İstemci “günde bir kahve, iki el” sayısını kendisi yazmıyor. Kalan hak `ritualQuota` cevabındaki `coffee.remaining` ve `palm.remaining`. Sunucu `confirmed: true` demeden sayı yok. Bu yüzden yeni ücretsiz hak tanımlanmadı. Canlı kota cevabı NOT VERIFIED.

Gün sınırı: `renews` yoksa UTC. `Europe/Istanbul` ise UTC+3; Türkiye saatinde 03.00. Cihaz gece yarısı sayıyı kendisi yenilemez.

### Paketler ve satın alma

`fortunePackOffers` varsayılan false. Paket odası satın almayı fiyat doğrulanmadan açmaz. Premium zaman aşımı hak uydurmaz (test PASS). Server-first acknowledge dokunulmadı. Canlı Play işlemi, iptal, geri yükleme ve sahte istemci reddi NOT VERIFIED.

### Mücevher

`GemEconomy.surfaced` false. Kapsül gizlenir. Kahve, el, rüya, tarot ve ruh eşi mücevher fiyatı yok. Derin tarot premium kapısında. Başlangıç hibesi verilmez.

Kullanılmayan `HomeReferenceGemsBanner` silindi. Hiçbir ekran onu çağırmıyordu. Cüzdan, defter ve silme anahtarları duruyor. Bakiye silinmedi, dönüştürülmedi.

Yayın engeli: eski bakiyenin kaldırılması veya hakka çevrilmesi ayrı onay ister. Birçok eski başlık hâlâ gizli kapsülün `openGems` çağrısını taşır; görünür değildir. Toplu söküm bu gece yapılmadı.

### Gelir

Bu ağaçta ölçülmüş reklam geliri, keşif başına AI faturası, Luna ses maliyeti veya mağaza kesintisi yok. Altı reklamın fal maliyetini karşılayıp karşılamadığı hesaplanmadı. Varsayılan gelir yazılmadı.

### Sonraki aşama

- SSV ve `adsV1` kapalı kalsın.
- Bir kahve / iki el yalnızca sunucu sözleşmesi doğrulanınca bağlanır.
- Mücevher defteri ayrı karar.
- Aşama 01 engelleri duruyor.

---

## Aşama 06 / 08 — güvenlik ve veri

Production, IAM, Cloud Run, kuyruk ve canlı hesap silme yok. Auth ve App Check kaldırılmadı. Debug token eklenmedi. Reviewer kodu yazılmadı, üretilmedi, iptal edilmedi.

İki koşum, ikisi de **All tests passed**, 0 düşen:

1. Yerel izolasyon, doğum bilgisi, hesap silme kodu bayrağı. Son sayaç +62.
2. Review Access oturum ve kalıcılık, App Check ortamı, sahip silme dumanı, wipe dayanıklılığı, niyet deposu. Son sayaç +33.

### Kimlik ve izolasyon

| Kontrol | Durum |
|---|---|
| Hesap A/B yerel veri | PASS. B, A’nın günlüğünü, profilini, premium belleğini ve doğum bilgisini görmez. Çıkıştan sonra eski oturum geri gelmez. |
| Niyet | PASS. Sahip değişince boş. Wipe `IntentStore.key` siler. |
| Firestore istemci | PASS kaynak. `firestore.rules` tüm istemci okuma ve yazmayı reddeder. Veri backend hizmet hesabından gider. Emülatör bu gece çalıştırılmadı. |
| App Check | PASS ortam testi. Production debug sağlayıcısına çevrilmedi. |
| Süresi dolmuş token, silinmiş hesap, canlı ağ kopması | NOT VERIFIED. Canlı Firebase çağrısı yok. |

### Review Access

Kalıcı sunucu grant’ı duruyor. Yeniden açılışta kod yeniden gönderilmez; durum sunucudan doğrulanır. Sunucu iptal derse yerel grant düşer. Geçici hata kanıtlanmış ve süresi dolmamış grant’ı tek başına düşürmez. Ticaret hakkı ile review grant ayrı. Ödeme kapısı gevşetilmedi. Canlı erişim değiştirilmedi. NOT VERIFIED: mağaza inceleme hesabının canlı oturumu.

### Silme

Mevcut wipe yeniden yazılmadı. Bayrak `accountDeletionCodeEnabled` false; uzaktan true gelse de kod kutusu kapalı. Uygulama içi silme yolu duruyor. Gerçek kullanıcı silinmedi.

### Backend

API, OIDC, timeout ve job sözleşmesi bu gece production’da okunmadı. Deploy ihtiyacı doğuran istemci farkı kanıtlanmadı. Canlı revision karşılaştırması NOT VERIFIED.

### Gizlilik

Niyet yerel depoda. Luna’ya yalnızca seçili niyet ve yalnızca mesaj gönderilirken gider. Fotoğraf, doğum ve sohbet için yeni bir analitik veya log satırı eklenmedi. App Store gizlilik beyanı canlı liste ile karşılaştırılmadı; yeni beyan yazılmadı.

### Sonraki aşama

- Canlı Auth, App Check ve Cloud Run turu ayrı.
- Firestore emülatörü bu gece koşulmadı; kural dosyası deny-all.
- Aşama 01 engelleri duruyor.

---

## Aşama 07 / 08 — regresyon ve performans

SDK ve bağımlılık yükseltilmedi. Analyzer kuralı gevşetilmedi. Test silinmedi, skip edilmedi. Üretim değişmedi. Telefon verisi silinmedi. Ücretli işlem başlatılmadı. Debug oturumu açık bırakıldı.

### Analyzer

`flutter analyze` tüm ağaç: yüzlerce hata `third_party/in_app_purchase_android` örnek ve pigeon dosyalarında. `integration_test` ve `pigeon` paketleri o örnek ağaçta yok. Uygulama kodu değil. Bağımlılık eklenmedi.

`flutter analyze lib test --no-fatal-infos`: **0 error**. 10 warning, hepsi `unawaited_return_in_try_block`. Yerleri: Firebase auth, doğum haritası deposu, kahve ve el fotoğraf alımı, tarot yorum servisi, paylaşım kartı. Yorum motorlarına dokunulmadığı için bu on uyarı duruyor. 2016 info. Önceki home/intent örneği `material.dart` deprecation idi; info’lar hata sayılmadı.

Kullanılmayan test importları ve ölü `scrollableInBody` yardımcısı silindi. Test gövdeleri duruyor. Home ve niyet yeniden koşuldu: **All tests passed**, son sayaç +201, 0 düşen.

### Bu gece koşulan paketler

Tüm `test/` ağacı tek komutta koşulmadı. Koşulanlar önceki aşamalar ve bu tur:

| Paket | Sonuç |
|---|---|
| Home + niyet | +201, 0 düşen |
| Keşif sözleşmeleri (aşama 04) | +114, 0 düşen |
| Reklam, hak, premium, mücevher (aşama 05) | +72, 0 düşen |
| İzolasyon ve Review Access (aşama 06) | +62 ve +33, 0 düşen |
| Firebase Rules emülatörü | NOT RUN. Repoda rules test dosyası yok. |
| Backend canlı | NOT RUN. |

### Telefon

TECNO KN8 bağlı. `flutter run` süreci `exit_code` yazmadı. Kare: `artifacts/device-stage07.png`. Bu, cilalamadan önceki derleme. Ekranda ikinci “Konuş”, kesik niyet satırı ve bitişik “Keşfet / Tümünü Gör” duruyor. Kaynak düzeltmesi telefonda değil. Veri silinmedi. Soğuk açılış yeniden başlatılmadı; sabah oturum açık kalsın diye süreç öldürülmedi.

Debug zaman damgaları, release değil: `RUNAPP` 65 ms, `ROOT_FIRST_BUILD` 1263 ms, `FINAL_SPLASH_INIT` 1359 ms. Dosya eşitleme 122 ms. Bir vsync uyarısı 368 ms. `mali_gralloc` format hataları var. Release profili yok.

### Ağ

Yeni bir 401/403/429/500 matrisi koşulmadı. Daha önceki testler: premium zaman aşımı hak vermez; hak okuması ağ hatasında sayıyı sıfırlamaz; el ve rüya çift dokunuşu ikinci istek açmaz. Sonsuz retry eklenmedi.

### Kapı

| Hedef | Kapsam |
|---|---|
| Analyzer error, `lib` ve `test` | 0 |
| Analyzer error, `third_party` örnekleri | Açık. Uygulama derlemesi değil. |
| Analyzer warning | 10, motor ve auth dosyalarında. Bilinçli bırakıldı. |
| Bu koşumlardaki test düşmesi | 0 |
| Yorum motoru değişikliği | 0 |
| Production değişikliği | 0 |
| Telefonda son kaynak | NOT VERIFIED. `r` gerekli. |
| Release performansı | NOT VERIFIED. |
| Tüm `test/` ağacı | NOT RUN. |

### Sonraki aşama

- Flutter terminalinde `r`, yeni APK yok.
- On `unawaited` uyarısı ayrı ve motor dışı bir iş.
- `third_party` örnek analizi yayın kapısı değil.
- Aşama 01 engelleri duruyor.

---

## Aşama 08 / 08 — yayın adayı

Durum **BLOCKED**. Ayrıntı dosyanın başındaki yönetici özetinde.

Birleşik diff: donmuş motorlar ve görsel baytlar boş. `pubspec.yaml` yalnızca mevcut splash webp satırı. Flutter’ın eklediği analyzer exclude, lock SDK kayması ve masaüstü registrant dosyaları geri alındı. Ürün diff’i duruyor.

`codemagic.yaml` ios-release okundu: mac_mini_m2, 1.0, build 10, gönderim kapalı. IPA üretilmedi. Play’e AAB gitmedi. Commit ve push yok.

Telefon oturumu sabaha açık bırakıldı. Görünen ekran eski derleme. Güncel kaynak için o terminalde `r`.

---

## Post Night Recovery — gelir bayrakları (salt okunur)

Tarih: 26 Kasım 2026. Bayraklar değiştirilmedi. Reklam birimleri, SSV ve satın alma yeniden yazılmadı. Commit, push, deploy ve mağaza gönderimi yok.

Dört değer, daha önce açık olup bu çalışma ağacında kaybolmuş bir commit değildir. Yayın adayı `e5599e54` üzerinde de aynı kapıdır.

| Değer | Bu ağaç | 1.0.1 adayı `e5599e54` |
|---|---|---|
| `adsV1` | `product_feature_flags.dart` `defaultValue: false` | Aynı satır, `defaultValue: false` |
| `fortunePackOffers` | Aynı dosya, `defaultValue: false` | Aynı, `defaultValue: false` |
| `serverSixStepReady` | `free_fortune_progress.dart` sabit `false` | Dosya bu commit’te yok |
| `grantsCredit` | Aynı dosyada getter her zaman `false` | Dosya bu commit’te yok |

`grantsCredit` ilk kez `192ed440` ile geldi ve o commit’te de `false` yazıldı. `4c2e65c5` (`release(android): prepare 1.0.1+26112501`) HEAD’in atasıdır ve o anda da `ads_v1` ile `fortune_pack_offers` varsayılanı `false` idi. `git diff` bu iki varsayılanı `true` iken `false` yapmamıştır. Bu dört dosya çalışma ağacında kirli değildir.

Ayrı anahtar: `ORACLY_FORTUNE_PACK_CHECKOUT_READY`. `fortunePackOffers` değildir. `e5599e54:tool/dart_defines.release_26112501.json` bunu `"true"` yazar. Aynı dosyada `ORACLY_ADS_RELEASE_APPROVED` ve `ORACLY_ADS_V1_ENABLED` yoktur. `ads_environment.dart` release’te bu onay tanımı yokken kapıyı `notConfigured` tutar; uzak `ads_v1` bunu açmaz. `4c2e65c5` Codemagic üretim tanımı da bu üç anahtarı içermez. Telefondaki debug süreci `tool/dart_defines.development.json` kullanır; o dosyada da yoktur, bu yüzden çalışan debug ikilide checkout tanımı kapalıdır.

Dal kanıtı: `git merge-base --is-ancestor e5599e54 HEAD` çıkış kodu 1. Ortak ata `ba07f793` (canlı Play 1.0.0 / 26111102). `e5599e54` yalnız `release/android-26112501` üzerindedir. O dalda olup bu HEAD’te olmayan üç commit: `2f5f5725`, `a2885b12`, `e5599e54`. HEAD’te olup o dalda olmayan commit sayısı 34. İnceleme jetonu dosyaları `2f5f5725` ile HEAD arasında boş diff verir; kod bu dalda vardır, commit karması yoktur. Bu ayrılık dört bayrağın kapalı olmasının nedeni değildir: aday commit’te de kapalıdırlar.

`docs/release/ANDROID_1.0.1_26112501.md` AAB’nin `e5599e54` kaynağından kurulduğunu ve yüklenmediğini yazar. Bu gece o AAB yeniden kurulmadı ve Play’deki ikili yeniden indirilmedi. Uzak Remote Config’in canlı `ads_v1` değeri bu oturumda okunmadı: **NOT VERIFIED**. Kaynak varsayılanı ile release tanımı yukarıdaki gibi ayrılır.

---

## Post Night Recovery P1 — gelir

Tarih: 26 Kasım 2026. Dal `integrate/single-source-20261125`, HEAD `85512481`. `release/android-26112501` merge edilmedi. Bayraklar, fiyatlar, ürün kimlikleri, yorum motorları ve mücevher bakiyeleri değişmedi. Commit, push, deploy ve mağaza gönderimi yok. Canlı reklam ve gerçek ödeme başlatılmadı.

Yerel düzeltme: ücretli kahve seçimi el falının ücretsiz kapısını kapatıyordu. `fortuneSelectionCovers` yalnız aynı hesap ve aynı keşif için doğru döner. Kahve odası ve el falı bunu kullanır. Hak yaratma yolu değişmedi: el falı isteği kahve kredisini tüketmez (`readPaidFortuneCreateMode` türü eşleşmezse `off`).

Bu oturumda geçen testler (çıkış kodu 0): `fortune_selection_scope_test.dart`, `fortune_paid_routing_test.dart`, `free_fortune_access_test.dart`, `free_fortune_reward_client_test.dart`, `fortune_pack_recovery_test.dart`.

| Madde | Karar | Kanıt | Kalan engel |
|---|---|---|---|
| Doğru kaynak kodu | **PASS** | P0: `e5599e54` HEAD’in atası değil. Ortak ata `ba07f793`. Dört kapalı değer adayda da kapalı veya dosya yok. Kör merge yok. | HEAD, yüklenmemiş AAB commit’i değil. |
| Altı reklam entegrasyonu | **BLOCKED** | İstemci `ApiEndpoints.ritualRewardedAttempt` çağırır. `backend/src` içinde `rewarded/attempt` rotası yok. `ritual-quota.ts` açıkça ödüllü yol olmadığını yazar ve `rewardAds: 0` döner. | Yeni backend servisi bu görevde yasak. |
| SSV | **BLOCKED** | Mevcut SSV `backend/src/routes/rewarded-ads.ts` mücevher kredisi içindir (`/v1/gems/rewarded-ad/ssv`). Altı kahve adımına bağlı değildir. | Canlı AdMob SSV bu oturumda yok. |
| Reklam ilerlemesi | **PASS** (istemci) | `settleFreeFortuneWatch`: görülmüş test ödülü sayıyı artırmaz; eksik altıncı deneme reklam açmaz ve 5 sayımını yeniden yazmaz; erken kapanış ve yüklenemeyen reklam hak yazmaz. `free_fortune_reward_client_test.dart` geçti. | Sunucu sayacı üretilmediği için gerçek 1–6 adım **BLOCKED**. |
| Altıncı reklam sonrası hak | **BLOCKED** | `FreeFortuneProgress.grantsCredit` her zaman false. `serverSixStepReady` false. Yorum: istemci true göndermemeli. `free_fortune_access_test.dart` bunu kilitler. | Sunucu altı doğrulanmış adımı bir hakka çevirmiyor. |
| Ücretli fal paketleri | **PASS** (yerel) | `fortune_pack_recovery_test.dart`: pending hak yazmaz; iptal doğrulamaz; kayıp yanıt ikinci hak açmaz; bitmemiş consume kanıtı tutar; başka hesap kanıtı oynatılmaz. | `fortunePackOffers` varsayılan false. `ORACLY_FORTUNE_PACK_CHECKOUT_READY` debug tanımında yok. Canlı Play **NOT VERIFIED**. |
| Satın alınmış falın reklamsız açılması | **PASS** (yerel) | Ücretli okuma reklam kapısını kapatır (`ads_request_policy`, `FreeFortuneAccessEntry`). Kahve kredisi el falını kapatmaz: `fortune_selection_scope_test.dart`. Palm create kahve seçiminde `off`: `fortune_paid_routing_test.dart`. | Canlı satın alma yok. |
| Premium | **NOT VERIFIED** | Aylık/yıllık sözleşme ve fiyatlar bu görevde değiştirilmedi. Canlı mağaza sorgusu yok. | Üyelik bitişinin bağımsız fal hakkını sildiğine dair yeni bir hata kanıtı çıkmadı; canlı doğrulama yok. |
| Günlük hak yenileme | **PASS** (kaynak) | `daily_ritual_allowance.dart`: gün anahtarı sunucunun `renews` alanından (`UTC` veya `Europe/Istanbul`). Cihaz gece yarısı sayacı yok. Test dosyaları `daily_ritual_allowance_day_change_test.dart` ve `daily_ritual_allowance_renewal_test.dart`. | Bu oturumda o iki dosya yeniden koşulmadı. |
| Server-first acknowledge | **PASS** (yerel) | `FortunePackRecovery` kanıtı doğrulamadan önce yazar. Android’de bitiş sunucu consume ile; istemci ikinci acknowledge eklemedi. Recovery testleri geçti. | Canlı Play acknowledge **NOT VERIFIED**. |
| Restore Purchases | **NOT VERIFIED** | Recovery, hesap değişince `restore` çağırır. Bu oturumda mağaza restore’u çalıştırılmadı. | Gerçek Play/App Store yok. |
| Hesap izolasyonu | **PASS** (yerel) | Recovery başka hesabın kanıtını oynatmaz. Seçim boş hesapta ve yabancı hesapta kapalı. Routing testi bob için `unverified`. | Canlı 401 yok. |
| Mücevher ekonomisi bağımlılıkları | **BLOCKED** (aktivasyon) | `GemEconomy.surfaced` false. İstemci tarot fiyatı 0 (`tarot_economy.dart`). Sunucu varsayılanı `legacy_gems` (`config.ts`, `tarot-premium-gate.ts`): migrasyon bayrağı yoksa Deep Tarot hâlâ 20 mücevher. Bakiye silinmedi, dönüşüm yok. | Onay olmadan `DEEP_TAROT_ACCESS_MODE` değiştirilmez. |
| Android uyumluluğu | **NOT VERIFIED** | Debug oturumu duruyor. Bu değişiklik ana ekran görüntüsü değil. Hot reload bağlanamadı; enjeksiyon yok. | Güncel telefon görüntüsü yok. |
| iOS uyumluluğu | **BLOCKED** | Windows. IPA yok. StoreKit yolu kodda duruyor (`storekit1_blocked`). | Mağaza derlemesi yok. |

### Onay listesi (production)

Bu maddeler kodla “açıldı” sayılmadı. Ayrı onay ister:

1. `ads_v1` ve `ORACLY_ADS_RELEASE_APPROVED` için yayın derlemesi.
2. Altı adımlı SSV’nin mevcut ritual-quota sunucusuna eklenmesi (bugün rota yok). Ancak ondan sonra `serverSixStepReady`. `grantsCredit` istemcide false kalır.
3. `fortune_pack_offers` ve `ORACLY_FORTUNE_PACK_CHECKOUT_READY` ile üç Play testi.
4. `DEEP_TAROT_ACCESS_MODE` için `migration_pause`, sonra `premium_or_pass`. Bakiye dönüşümü ayrı onay. Mevcut defter silinmez.
5. Play’e AAB ve App Store gönderimi.

### Mücevher geçiş planı (uygulanmadı)

1. Sunucu `legacy_gems` iken eski sürümler 20 mücevherle Deep Tarot okur. Yeni istemci fiyatı 0 gösterir ve settle etmez. Bu yüzden mod değişmeden yeni istemci Deep Tarot’u ücretsiz açmamalı; sunucu kapısı duruyor.
2. Onaylanınca kısa `migration_pause`: harcama durur, bakiyeler okunur.
3. `premium_or_pass`: aktif Premium üyelik ayrıcalığıdır. Üyeliksiz kalan hak, mevcut `DeepTarotPassLedger` içindeki sunucu pasıdır. Fal paketi kredisi ve Premium birbirinin bakiyesini silmez; paket erişimi `FortunePackAccess`, üyelik `PremiumStatusController`.
4. Üretim migrasyonu ve bakiye dönüşümü bu görevde çalıştırılmadı.

---

## Tek çalışma dizini — kaynak karşılaştırması

Tarih: 26 Kasım 2026. Kod aktarımı yapılmadı. 275 dosyanın içeriği iki ağaçta farklı. Üzerine yazmak, WORKSPACE’teki kaydedilmemiş kahve dalı düzenlemelerini ve dondurulmuş yorum dosyalarını değiştirirdi.

İki dizin aynı depoyu paylaşır. `git worktree list`:

| Dizin | Dal | HEAD |
|---|---|---|
| `C:\ORACLY\WORKSPACE` | `fix/coffee-c21-private-meaning-handoff-20261006` | `650223b9144a98dd3a736ff0e45b95faec5db250` |
| `C:\ORACLY\ORACLY_REVIEW_ACCESS_P0` | `integrate/single-source-20261125` | `85512481f781e69a1f96dd619f0e0332ee5889a6` |

`650223b9`, `85512481` atasındır. P0 bu atadan 79 commit ileridedir. WORKSPACE’in kendine ait commit’i yoktur. P0 klasörü 25 Kasım 2026 02:01’de bağlı worktree olarak açılmıştır. Aynı dal iki worktree’de aynı anda açık olamaz.

WORKSPACE kirli ağaç: 460 kayıt. HEAD’e göre gerçek içerik farkı 328 dosya. Bunların 33’ü P0 ile aynı baytta, 20’si WORKSPACE’te silinmiş ve P0’da duruyor, 275’i iki tarafta da var ve içeriği farklı (`lib` 142, `test` 117, `backend` 12, `docs` 2, `pubspec.yaml`, `android`). Farklı backend örnekleri yorum dosyalarıdır: `backend/src/ai/tarot-prompts.ts`, `coffee-style.ts`, `dream-prompts.ts`, `palm-style.ts`.

P0’daki kaydedilmemiş gece işi (Home Master, niyet, `fortuneSelectionCovers`, gece raporu, yarım P1B) bu daldadır. P1B testi `ritual-reward-ssv.test.ts` içinde 1 düşüşle bitti (`rewarded_ad_required` yerine günlük kota). O kod WORKSPACE’e kopyalanmadı.

Product Owner’ın ilan ettiği ana dizin `C:\ORACLY\WORKSPACE` olarak duruyor. Kasım entegrasyon dalının açık kopyası hâlâ P0 worktree’sindedir. Dal taşınmadı, merge edilmedi, dosya silinmedi.

## Kaynak kurtarma — uygulandı

Tarih: 26 Kasım 2026. Yeni klasör, worktree, `reset --hard`, `clean`, zorla checkout, push ve deploy yok. Geçmiş yeniden yazılmadı.

### Güvenlik commitleri

| Dal | Commit | İçerik |
|---|---|---|
| `safety/review-night-20261126` | `ddf27d1dd6c002fb742ed66d5f58e1d4e4d67442` | 110 dosya. Home Master, Niyet, Luna notu, `fortuneSelectionCovers`, gece güvenlik düzeltmeleri, P1B ve regresyon testleri. `android/build/`, `tool/qa/coffee_v2/` ve cihaz görüntüleri dışarıda. |
| `safety/workspace-coffee-20261126` | `2a88d67d94ccb8d61733e82a48ca59eea6fc60c7` | 425 dosya. Kahve dalının kaydedilmemiş ağacı, 20 silme kaydı ve takipsiz ürün kaynakları. |

Dışarıda bırakılan ve diskte duranlar: `backend_candidate_20261106/`, `tool/dart_defines.internal.json`, `tool/dart_defines.test_backend.json`, golden hata görüntüleri, `tool/qa/coffee_v2/`. Gizli anahtar commit’e girmedi.

`integrate/single-source-20261125` ucu bu işleme kadar `85512481f781e69a1f96dd619f0e0332ee5889a6` idi. WORKSPACE bu dala geçti ve review güvenlik commit’ine fast-forward etti. P0 worktree `safety/review-night-20261126` üzerinde kaldı. `fix/coffee-c21-private-meaning-handoff-20261006` ucu `650223b9144a98dd3a736ff0e45b95faec5db250` olarak duruyor.

### Seçici bütünleştirme

Gece geliştirmeleri fast-forward ile geldi: Niyet, Home Master, Luna notu, Review Access ağacı, `fortuneSelectionCovers`, P1B, gece testleri. `grantsCredit` ve `serverSixStepReady` sabiti `false` kaldı.

A sınıfı `feature_flag_debug_overrides.dart` ve `coffee_cup_hero.dart` satır sonu dışında gece HEAD ile aynı. Kopyalanmadı.

C sınıfı yedi dosyada gece metni duruyor. Kahve güvenlik commit’i bu dosyalarda gece eklerini siliyordu. Home Master’ın gece hali korundu. Kahve hali `2a88d67d` içinde duruyor.

20 silme kahve güvenlik commit’inde kayıtlı. Bunların 18’i `artifacts/true-10-10` görüntüsü. `oracly_gem_icon_painter.dart` ve `premium_reference_benefits_section.dart` entegrasyon ağacında duruyor; yeniden silinmedi. Gece silmesi `home_reference_gems_banner.dart` fast-forward ile geldi.

55 golden PNG kahve güvenlik commit’inde kaldı. Entegrasyon dalının görsellerinin üzerine yazılmadı.

Kahve ağacının Kasım satırlarını silen diğer metin farkları da alınmadı. Bunlar `chat-style.ts`, `service.ts`, astroloji gökyüzü dosyaları, palmiye iniş ekranı, `pubspec.yaml` ve Yıldızname dokümanlarını içerir. Güvenli otomatik birleşmeleri yok. Kaynak `2a88d67d` üzerinde.

### FROZEN

`5c1090a01393c9861df8ac152cf76467cad5f6e9` ile entegrasyon HEAD arasında `tarot-prompts.ts`, `coffee-style.ts`, `dream-prompts.ts`, `palm-style.ts`, `narrative-yildizname-prompts.ts`, `narrative-yildizname-limits.ts` ve `narrative-yildizname-prompt-rules.ts` için satır sonu dışı fark yok. Bu dosyalara 21 Ekim commit’inden sonra, `85512481` dahil, yeni commit değmedi. Onaylı davranış commit’teki testte duruyor: portre 320–440, `WORD ECONOMY`, `NO BACKSTORY`. Kahve çalışma kopyasındaki 400–550 ve kural silmeleri `2a88d67d` içinde kaldı, entegrasyon dalına girmedi.

### P1B

Eski düşüş, altı doğrulanmış reklamdan sonra ikinci kahve işleminin `rewarded_ad_required` beklemesindendi. Sözleşme ayrıdır: günlük kota önce bakılır, reklam hakkı ancak kota dolmadan aranır. Beş reklam `rewarded_ad_required` döner ve günlük sayacı artırmaz. Altıncı reklamdan sonra bir işlem tutar. Aynı kimlik, açık tutma sürerken `rate_limited` döner. İkinci kahve `coffee_daily_quota` döner. Başarısız fal hem kotayı hem reklam hakkını geri verir; yeni işlem yine tutar. İki eşzamanlı kabulden biri tutar. Palm, kendi altı reklamı olmadan `rewarded_ad_required` döner.

`ritual-reward-ssv.test.ts` 8, `ritual-daily-quota.test.ts` 11, `rewarded-ads.test.ts` 3 geçti. Backend `typecheck` ve `build` geçti.

### Son doğrulama

`flutter analyze lib test`: 2002 kayıt, 0 error. Üç uyarı dondurulmuş tarot dosyalarında. Flutter regresyonu 18 test geçti: fal seçim kapsamı, ödül istemcisi, niyet, yirmi yerel ana sayfa geçişi. Analyzer’ın yeniden yazdığı `analysis_options.yaml`, `pubspec.lock` ve üretilmiş registrant dosyaları ürün commit’ine alınmadan geri alındı.

Telefon TECNO KN8 bağlı. Üzerinde P0 dizininden açılmış debug oturumu duruyor. İkinci kurulum başlatılmadı. Telefon WORKSPACE ikilisine geçmedi.

P1C başlatılmadı.

Aktif dal `integrate/single-source-20261125`. P1B sözleşme testi `03522324927b3bd76e17c75bbc5ad43687d638c6` içindedir. Üstü gece güvenlik commit’i `ddf27d1dd6c002fb742ed66d5f58e1d4e4d67442`.
