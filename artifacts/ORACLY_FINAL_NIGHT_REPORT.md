# ORACLY — TECNO QA cihaz turu

Tarih: 27 Kasım 2026, 01:59. Production `oracly-api-00153-now` yüzde 100. Production env ve trafik değişmedi. Telefon verisi silinmedi. Jeton bu rapora yazılmadı. Gerçek satın alma, reklam ve ücretli model çağrısı yok. HOME MASTER V4 ve FROZEN motorlara dokunulmadı.

## QA izin listesi

Uygulanan servis yalnızca `oracly-api-play-qa`. Trafik yüzde 100 `oracly-api-play-qa-00022-47m`. Etiket `secgate1126` bu revision’da. İmaj `sha256:2715d32b384cf70c40352533e70bd1db62f03d8e991d64ba2f37b7ee61ce70a1`. Ücretsiz V3 pin’i aynı etiket adresi. `AI_APP_CHECK_BYPASS=false`.

Allowlist, iki mağaza kimliğini korur ve debug kimliği yalnızca QA’de ekler:

- `1:1075374196330:android:200bc15b1e43a8a2ef2c13`
- `1:1075374196330:ios:5b526f23f001847eef2c13`
- `1:1075374196330:android:2d4c11d195dedad9ef2c13`

## Cihaz

Paket `com.example.oracly_new`. QA turu bu paketi `APP_ENV=qa` ve QA adresine bağladı. Tur bitince aynı paket development yapılandırmasına döndü. Proxy kapalı. Ana ekran açık bırakıldı.

| Kontrol | Sonuç |
|---|---|
| Firebase Auth | PASS. QA `GET /v1/ritual-quota` 200. Consent yazıları da oturumla 200. |
| App Check | FAIL. Telefondaki mevcut debug jetonu Firebase değişiminde 403 `App attestation failed`. Doğru uygulama `1:1075374196330:android:2d4c11d195dedad9ef2c13`. SDK aynı reddi verdi. Yeni jeton üretilmedi. |
| AI izin kaydı | PASS. `POST /v1/privacy/ai-consent` 200. Anahtar açıldı. |
| İzin geri çekme | PASS. Aynı uç ikinci kez 200. Anahtar kapalı kaldı. |
| Account-tag | BLOCKED. Tek yol satın alma. Mağaza sayfası açılmadı. Play sayfası açılmadı. |
| Review Access | BLOCKED. İnceleme sayfası açıldı. Kod girilmedi. Sunucuya istek gitmedi. Hak verilmedi. |
| Premium hak okuma | PASS. Ekran hak yok dedi. Mağaza kapalı. Satın alma başlamadı. |
| Luna girişi | PASS. Sohbet kapısı açıldı. Mesaj gönderilmedi. |
| Yedi keşif | PASS. Kahve notu, El, Astroloji, Yıldızname, Ruh Eşi, Tarot ve Rüya açıldı. Fotoğraf, kart çekimi, rüya metni ve satın alma yok. |
| Kahve V3 worker | BLOCKED. Kahve kapısı ücretli fal notunu açtı. Gönderim yok. Worker isteği yok. |

App Check ile izin kaydı ayrı kapılar. Consent ucu bu imajda auth ister. App Check istemez. Consent 200, App Check başarısı değildir.

## Tekrar doğrulama — 27 Kasım 2026, 02:19

Aynı debug jeton, `com.example.oracly_new` / `1:1075374196330:android:2d4c11d195dedad9ef2c13` üzerinde değişimde 200. `getToken(true)` uzunluk 944. Yeni jeton yok. Deploy yok. Bypass kapalı. Production hâlâ yüzde 100 `oracly-api-00153-now`.

| Kontrol | Sonuç |
|---|---|
| App Check | PASS. QA `POST /v1/reading-notifications/token` 200. |
| Review Access | PASS. Gerçek olmayan kod reddedildi. `POST /v1/review-access/activate` 200. Hak verilmedi. |
| Account-tag | BLOCKED. Satın alma açılmadı. |
| Kahve V3 worker | BLOCKED. Fal gönderilmedi. Worker çağrısı yok. |

Yanlış kayıt `TECNO-KN8-QA-20261127` yalnızca `app.oracly` altında. Kayıt kimliği `f25d534c-3bf2-4a58-92aa-ccda1a4f7134`. Bu kimlik telefon jetonu değildir. Silinmedi.

## Kayıt silme doğrulaması — 27 Kasım 2026, 02:30

Production `app.oracly` listesinde `TECNO-KN8-QA-20261127` yok. Kalan yedi kayıt duruyor. Aynı isim `com.example.oracly_new` altında duruyor; o uygulamada yedi kayıt var. Jeton yazılmadı.

Aynı telefon jetonu debug uygulamada `exchangeDebugToken` 200, jeton verildi, App ID eşleşti. `app.oracly` üzerinde aynı jeton 403. Yeni jeton yok.

QA App Check tekrar PASS. `POST /v1/reading-notifications/token` 200. `AI_APP_CHECK_BYPASS=false`. Production yüzde 100 `oracly-api-00153-now`.

Review Access aktivasyonu BLOCKED. Servis veren QA revision `oracly-api-play-qa-00022-47m` üzerinde `REVIEW_ACCESS_ENABLED` ve kod özeti yok. `00021-mtn`, `00033-doy` ve `00031-sep` için de yok. Mevcut kod gönderilmedi. Hak verilmedi. Deploy yapılmadı. Kod rapora yazılmadı.

## Review Access karşılaştırması — 27 Kasım 2026, 07:22

App Check’e dokunulmadı. Production yüzde 100 `oracly-api-00153-now`. Yeni kod, yeni gizli kayıt, deploy ve production kopyası yok. Kod ve özet rapora yazılmadı.

| | Production `00153-now` | QA, bütün revision’lar |
|---|---|---|
| Secret Manager | Review kaydı yok. Özet düz ortam değişkeni. | Review kaydı yok. |
| `REVIEW_ACCESS_ENABLED` | `true` | Yok |
| `REVIEW_ACCESS_TTL_DAYS` | `30` (kayan pencere) | Yok |
| Kod özeti | Bir SHA-256 özeti | Yok |

Mevcut korumalı kod, production release kapısından geçti. Sözleşme duruyor: kod hesabı ve cihazı yeniden kullanır, kendisi süresizdir; hesap penceresi 30 gündür ve aynı kodla yenilenir. Production değeri değiştirilmedi.

QA’de yeniden kullanılacak inceleme yapılandırması yok. Aktivasyon yapılmadı. QA’ye production özeti kopyalanmadı. Yeni gizli kayıt açılmadı; açılması için onay bekleniyor.

Sözleşme testleri `backend/tests/review-access.test.ts`: 20 geçti. Rastgele test kodu kullanır. Geçerli kod hak verir. Geçersiz kod reddedilir. Tekrarlı aktivasyon tek kayıt bırakır. Hesaplar ayrıdır. Normal kullanıcı ödeme duvarını ve 402’yi korur. İnceleme kredisi `review_access` kaynağıdır; satın alma bağlamına yazılmaz.

Yedi keşif: Kahve ve El inceleme fal kredisiyle açılır. Ruh Eşi, Luna ve derin Tarot üyelik kapısından geçer; inceleme bu üyeliği açar. Astroloji, Yıldızname ve Rüya bu ödeme duvarının arkasında değil; inceleme olmadan da açıktır. Genel kullanıcının satın alma yolu değişmedi.

## QA Review Access — 27 Kasım 2026, 07:42

Production kodu, özeti ve sözleşmesi değişmedi. Production yüzde 100 `oracly-api-00153-now`. Yeni servis yok. Kod ve özet rapora yazılmadı.

QA gizli kaydı `oracly-review-access-code-hash-qa`. Secret Manager. Okuma izni yalnızca `oracly-api-qa-runtime`. Proje genelinde secret erişimi yok. Servis veren revision `oracly-api-play-qa-00024-zt6`, trafik yüzde 100, etiket `secgate1126`. `REVIEW_ACCESS_ENABLED=true`, `REVIEW_ACCESS_TTL_DAYS=30`, özet gizli başvurudur. `AI_APP_CHECK_BYPASS=false`. Ücretsiz V3 pini aynı etikette. `00023-ts9` trafik almıyor.

| Kontrol | Sonuç |
|---|---|
| Geçerli QA kodu | PASS. Ekranda erişim açıldı. `POST /v1/review-access/activate` 200. Sunucu sonucu `review_granted`. |
| Tekrarlı aktivasyon | PASS. İkinci çağrı `review_granted_idempotent`. |
| Hesap izolasyonu | PASS. QA veritabanında bir aktif inceleme kaydı ve bir sahip var. Üç izin kaydının ikisi bu hakka sahip değil. Satın alma bağlamı başka hesapta ve incelemeye bağlı değil. |
| Yedi keşif | PASS. Kahve, El, Astroloji, Yıldızname, Ruh Eşi, Tarot ve Rüya açıldı. Satın alma duvarı çıkmadı. Fotoğraf, kart, rüya metni ve mesaj yok. |
| Premium | PASS. Ruh eşi akışı `GET /v1/reading-flow/active` 200. Satın alma başlamadı. |
| Fal hakları | FAIL. Canlı QA’de inceleme kredisi yok. Ayrıntı aşağıdaki kapanışta. |
| Reklam veya ek ödeme | PASS. Reklam izlenmedi. Ödeme yapılmadı. |
| AI izin | PASS. Anahtar değiştirilmedi. Ücretli model çağrısı yok. Onay atlanmadı. |

## Review Access kapanış — 27 Kasım 2026, 07:47

`oracly-api-play-qa-00024-zt6` ve `oracly-review-access-code-hash-qa` duruyor. Production yüzde 100 `oracly-api-00153-now`. Yeni kod, gizli kayıt ve servis yok. Kimlik ve kod yazılmadı.

### Gerçek QA

Hesap izolasyonu PASS. `reviewEntitlements` içinde bir kayıt var, türü `review_access`, süresi açık, tek sahip. `aiConsentRecords` içinde üç sahip var; ikisinin inceleme kaydı yok. `purchaseBindings` içindeki tek abonelik bu incelemeye ait değil. İnceleme kredisi başka hesapta yok.

Fal hakları FAIL. `readingCredits`, `readingCreditGrants` ve `readingCreditPools` boş. `ORACLY_PAID_READING_CREDITS` bu revision’da yok, bu yüzden erişim yolu kredi vermeden kapanıyor. Kahve ve El için sunucuda harcanabilir inceleme kredisi oluşmadı. Reklam izlenmedi, ödeme yapılmadı, model çağrılmadı. Bayrak açılmadı; bu yeni revision olurdu.

### Fixture

`tests/review-access.test.ts` ve `tests/paid-fortune-p0.test.ts`: 41 test geçti. Model çağrısı yok. Kahve ve El aynı kişisel fal kredisini kullanır. Hak tüketilir, başarılı teslim tekrar düşmez, başarısız okuma hakkı bir kez iade eder. İnceleme kaynağı `review_access` satın alma kaydı değildir. Normal hesap ödeme duvarında ve 402’de kalır. Onay kapısı kapatılmadı.

Emülatör paketinde bu hak tüketimi, teslim ve iade senaryosu yok. Yeni emülatör testi eklenmedi.

Review Access konusu burada kapanır.

## Review Access fal kredisi — 27 Kasım 2026, 08:01

07:47 kapanışı fal hakları için erken kaldı. `ORACLY_PAID_READING_CREDITS` yalnız `oracly-api-play-qa` üzerinde açıldı. Production yüzde 100 `oracly-api-00153-now`. Yeni servis, kuyruk, gizli kayıt ve proje yok. `oracly-review-access-code-hash-qa` duruyor. App Check izin listesi üç kimlikte. `AI_APP_CHECK_BYPASS=false`. Ücretsiz V3 pini `secgate1126`.

Bayrak kişisel kahve ve el falı defterini açar. Premium, ruh eşi, tarot, astroloji, yıldızname ve rüya bu bayrakla değişmez. Satın alma kataloğu listelenmedi; mağaza kapalı kaldı. Geçersiz bildirim kredi vermez. Ücretli okuma yolu önce AI veri paylaşım onayını ister. Onay atlanmadı. Reklam, satın alma ve ücretli model çağrısı yok.

Servis veren revision `oracly-api-play-qa-00025-8cg`. Trafik yüzde 100. Etiket `secgate1126` bu revision’da. `00023-ts9` ve `00031-sep` trafik almıyor.

### Gerçek QA

Aynı inceleme hesabı aynı QA koduyla yeniden açıldı. Ekranda erişim açıldı. Yeni QA hesabının ilk aktivasyonu 200 ve `granted=true`. İkinci aktivasyon yine 200 ve `granted=true`. İki erişim çağrısında da `available=1`, `reserved=0`, `held=0`. Normal hesapta `available=0`.

QA veritabanı `oracly-play-qa`: `readingCredits` 2. İkisi de `origin=review_access`, `state=available`, `scope=coffee_or_palm`. Okuma türü henüz bağlanmadı; bir hak kahvede veya elde harcanır. İki sahip var, her birinde bir hak. Birden fazla hak taşıyan sahip yok. `readingCreditGrants` 2, kaynak `review_access`. İnceleme hakkı, inceleme kaydı olmayan hesapta yok. `purchaseBindings` içindeki abonelik incelemeye ait değil. Üç izin kaydı duruyor. Tekrarlı aktivasyon yeni hak üretmedi.

Erişim yanıtındaki `blocked`, listelenmemiş fal paketi kataloğudur. Defterdeki hak `available` durumundadır.

### Emülatör

Mevcut Firestore emülatörü, proje `demo-oracly`. Aynı defter: kahve rezervasyonu bir kez `consumed` oldu, ikinci tüketim ikinci hak açmadı. El rezervasyonu iade sonrası `available=1` kaldı; ikinci iade bunu değiştirmedi. Model çağrılmadı. Onay kapısı kapatılmadı. Geçici kontrol dosyası bırakılmadı. Bu çalıştırma 07:47 fixture koşusundan ayrıdır.

Review Access CLOSED.

## Production Review Access — 27 Kasım 2026, 08:20

Bu bölüm QA’den ayrıdır. QA kredileri ve QA kodu burada kullanılmadı. Kod, özet ve kimlik yazılmadı. Deploy yok. Yeni AAB yok.

Production yüzde 100 `oracly-api-00153-now`. Sürüm kapısı bu revision için PASS: inceleme açık, bir kod özeti, süre 30 gün. `ORACLY_PAID_READING_CREDITS=true`. Fal paketleri listeleniyor. `AI_APP_CHECK_BYPASS=false`. App Check izin listesi iki kimlik.

Diskteki Play paketi `ORACLY-1.0.1-26112501.aab` debuggable değil. Production sunucusuna bakar, inceleme yolunu içerir, QA sunucusunu içermez.

Telefondaki `app.oracly` sürüm kodu 26112501, sürüm adı 1.0.1. Kurulum kaynağı Play değil. Paket debuggable ve çekirdek anlık görüntüsü taşıyor; Play paketi bu değil. Bu kurulumda production kodu girildi. Ekran “Bu kod şu anda geçerli değil” dedi. Son 15 dakikada production `oracly-api` hiçbir istek almadı. Canlı aktivasyon production’a ulaşmadığı için ödeme duvarsız kapsam bu telefonda doğrulanmadı.

## Google Play durduruldu — 27 Kasım 2026, 08:27

Production Review Access kodu ve yapılandırması değiştirilmedi. Yeni kod, AAB ve backend deploy yok.

Telefondaki `app.oracly` imzası Android Debug, SHA-256 `c3ba7fe5…`. Kurulum kaynağı boş. Play paketi `ORACLY-1.0.1-26112501.aab` yükleme sertifikası SHA-256 `E7:89:56:1F…`. İmzalar farklı. Play’den inen kopya ayrıca Play App Signing ile imzalanır ve kurulum kaynağı `com.android.vending` olur. Bu telefonda o kopya yok. Üstüne kurmak imza uyuşmazlığı verir. Kaldırma gerekir. Kaldırma yapılmadı. Gerçek Play 26112501 bu telefonda test edilmedi.

Google Play geliştirmesi burada durur.

## App Store — kalan zorunlu iş

Android işleri bu listeye girmez. Codemagic, imza, App Store Connect ve satın alma altyapısı değiştirilmedi. HOME MASTER V4, niyet, Luna ve yedi yorum motoruna dokunulmadı.

Mevcut `ios-release` IPA üretip durur. `submit_to_testflight` ve `submit_to_app_store` false. Gönderilecek sürüm workflow içinde `1.0` build `10`. `pubspec` ise `1.0.1+26112501`. Bu makinede IPA yok. App Store Connect’te build 10’un kullanılıp kullanılmadığı okunamadı.

`ios/Flutter/Release.xcconfig` içinde `ORACLY_ADMOB_APP_ID=disabled`. Info.plist bunu `GADApplicationIdentifier` yapar. Workflow bu değeri değiştirmiyor. `Runner.entitlements` push ortamı `development`, App Attest `production`. Uygulama `PrivacyInfo.xcprivacy` içermiyor. Gizlilik, koşullar ve veri silme sayfaları 200.

Zorunlu sıra: release AdMob kimliğini mevcut iOS kimliğiyle düzeltmek, dağıtım arşivinde push ortamının production olduğunu görmek, mevcut workflow ile IPA almak, build numarasının Connect’te boş olduğunu doğrulamak, aylık ve yıllık aboneliği sürüme bağlamak, beslenme etiketini yayındaki gizlilik sayfasıyla doldurmak, inceleme notuna mevcut production kodunu yazmak. Yeni inceleme kodu yok.

# ORACLY — geçiş kilidi

Tarih: 26 Kasım 2026, 23:50. Production `oracly-api-00153-now` yüzde 100. Production deploy yok.

## Geçiş

Aynı servis, iki revision. Yeni servis yok. İzin gevşetilmedi. Otomatik kayıt yok. Başlık ve sürüm kanıt değil.

Eski istemcinin sunucuda açık izni yok. Bu gizlenmedi. Nihai revision trafiğe alınırsa eski ikili AI alamaz. Eski ikili yeni hata kodunu tanımaz. Tasarlanmış metin yalnızca yeni ikilidedir.

Yeni ikili, `ai_consent_required` cevabını gizlilik cümlesine çevirir. Ham 403 metni gösterilmez. Eski sürüm bu izni kaydedemez. Anahtar bu sürümde açılmadan metin ve görsel gitmez.

Sıra:

1. Production `00153-now` kalır. Eski kullanıcı bugünkü davranışı sürdürür. Bu bir izin kaydı değildir.
2. QA `oracly-api-play-qa-00021-mtn` consent ve account-tag uçlarını taşır. Mağaza iç testi bu QA adresine bakabilir. Production adresi bakmaz.
3. Yeni ikili mağazada yayınlanır. Kullanıcı günceller ve gizlilik anahtarını açar. Kayıt o zaman yazılır.
4. Ancak ondan sonra aynı `oracly-api` servisinde bu kaynak production trafiğine alınır. Güncellemeyen kullanıcı AI alamaz. Play güncellemesi yönlendirmedir. `min_app_version` ekran açmaz. Ayrı bir zorunlu güncelleme ekranı kurulmadı.
5. Satın alınmış haklar `purchaseBindings` içinde kalır. Etiketsiz jeton, kullanıcı dönünce verify ile bağlanır.

Geri dönüş: production trafiği `oracly-api-00153-now=100`. QA’de `00033-doy` pin’i eski `candidate` adresine döner. O revision’a dönmek ücretsiz V3 deliğini yeniden açar.

## Ücretsiz Kahve V3

QA trafiği yüzde 100 `oracly-api-play-qa-00021-mtn`. Etiket `secgate1126` bu revision’da. Ücretsiz V3 pin’i bu etiket adresi. Ücretli yol servis kökü. İkisi farklı adres, aynı imaj, aynı kuyruk `oracly-reading-qa`. Audience ikisinde de `https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app`. Aynı adrese pin, kodda `reading_task_unavailable` olur. Bu test geçti.

Yetkisiz worker ve consent ucu etiket adresinde 401. `candidate` üzerindeki `00031-sep` consent ucu 404. O worker izin kontrolü taşımaz. Yeni görev oraya gitmez. Platform bayrakları değişmedi. OpenAI çağrılmadı. İzin geri çekilince sağlayıcı çağrısı yapılmadığı yerel worker testinde duruyor. Bu imaj o testi içeren kaynaktan üretildi. Production worker env değişmedi.

## App Check

QA App Check kapalı değil. Allowlist mağaza Android kimliği ve iOS kimliği. TECNO’daki debug paketi `com.example.oracly_new`, app id `2d4c11d195dedad9ef2c13`. Bu kimlik listede yok. Debug derleme Play Integrity alamaz. Debug sağlayıcı jetonu Firebase Console’a yazılmadan ve bu app id QA listesine eklenmeden cihaz doğrulaması tamamlanamaz. Telefon verisi silinmedi. Cihaz bu turda QA’ya bağlanmadı.

19:42 UTC’de iki anonim Auth kullanıcısı oluştu ve silinemedi. Kimlikleri burada yok. Production verisine yazılmadı.

## Test

Backend consent, scheduler ve worker: 10 geçti. Flutter hata eşlemesi: 4 geçti.

Sıradaki tek işlem: Firebase Console’da TECNO debug App Check jetonunu kaydetmek. Production’a ve mağazaya dokunulmaz.

---

# ORACLY — güvenli sürüm geçişi

Tarih: 26 Kasım 2026, 22:45. Production `oracly-api-00153-now` yüzde 100. Bu turda production deploy, trafik, Scheduler, Pub/Sub, site ve mağaza yok. Production davranışı değişmedi.

## Kesinti gerçeği

Eski istemcinin sunucuda AI izin kaydı yok. İzin yalnızca cihazda, sahip anahtarıyla duruyor. Remote Config `min_app_version` uygulamayı durdurmuyor. Zorunlu güncelleme ekranı yok. Başlık ve sürüm başlığı kanıt değil. Önceden verilmiş sunucu izni kanıtlanamıyor. Bu yüzden yeni backend production’a alınırsa eski istemcide kesintisiz AI garanti edilmez. Eski istemci 403 alır. Otomatik izin yazılmadı. Eski istemci izin vermiş sayılmadı.

Yeni istemci bugünkü production’a giderse `POST /v1/privacy/ai-consent` 404 olur. Toggle, kayıt yazılamazsa izni açmaz. Yeni kullanıcı da AI açamaz.

## Sıra

1. Production `00153-now` kalır. Eski kullanıcı bugünkü AI davranışını sürdürür. Bu bir izin kaydı değildir.
2. Yeni istemci mağazaya, consent ve account-tag uçları production’da yokken çıkmaz. Çıkarsa izin açılamaz.
3. Uçları production’a, yeni istemci mağazada değilken almak eski kullanıcıyı 403’e düşürür. Product Owner bunu kabul etmiyor.
4. Kabul edilirse sıra şudur: yeni istemci mağazada olur, kullanıcı günceller ve gizlilik anahtarından açık izin verir, ancak ondan sonra bu backend production trafiğine alınır. Güncellemeyen kullanıcı AI alamaz. Satın alınmış hak `purchaseBindings` içinde kalır. Etiketsiz jeton, kullanıcı dönünce verify ile bağlanır.
5. Geri dönüş: production trafiği `oracly-api-00153-now=100`. QA geri dönüşü `oracly-api-play-qa-00031-sep=100`.

Product Owner kararı: eski istemcide AI kesintisini kabul etmek. Kabul yoksa bu revision production’a alınmaz.

## QA oturumu

TECNO KN8 bağlıydı. Üzerindeki derleme QA istemcisi değil. Veri silinmedi, uygulama QA adresine alınmadı. Açık oturum production’a veya ücretli çağrıya gitmesin diye cihaz kullanılmadı.

İki anonim Firebase oturumu QA’ya yazdı. Bu fixture değil. Cihaz testi de değil. Sonuçlar 19:42 UTC istek günlüğünden:

| Çağrı | HTTP |
|---|---|
| AI consent, üç yazma | 200 |
| Account-tag, iki oturum | 200 |
| Günlük kota | 200 |
| Fal hakkı okuma | 200 |
| Sahte satın alma verify | 200. Günlük nedeni `play_http_400`. Hak yazılmadı |
| Review Access, Luna `chat`, okuma oluşturma | 401. Auth’tan sonraki App Check. Model çağrısı yok |

Kayıt gövdeleri süreç koptuğu için ayrıca okunmadı. İki anonim Auth kullanıcısı silinemedi. 19:42:51Z civarında oluştular. Production Firestore’a yazılmadı.

## Kahve V3

`00031-sep` imajı 22 Kasım, `sha256:6917e49c…`. Consent ucu bu revision’da 404. Worker’da yeni izin kontrolü yok. `candidate` etiketi hâlâ bu revision’a gidiyor. Ücretsiz V3 pin’i oraya bağlı. İzin geri çekilse de o worker kaydı okumaz.

En küçük QA düzeltmesi, yeni kuyruk olmadan: `READING_TASK_PINNED_TARGET_URL` değerini `https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process` yapmak. Ücretli yol aynı QA kökünde kalır. Android ve iOS bayrakları değişmedi. Bu env değişikliği uygulanmadı.

---

# ORACLY — QA dağıtımı

Tarih: 26 Kasım 2026, 21:58. Üretim servisi `oracly-api` değiştirilmedi. Trafik dağıtımından önce ve sonra latest revision `oracly-api-00153-now`, yüzde 100.

## Dağıtım

Kaynak: HEAD `a091749eccc672890e96346b45a89f85418f20e0` artı commitlenmemiş backend farkı `843887c47df116cf83045e1e4ce151c571a81b83`.

QA servisi `oracly-api-play-qa`. Yeni revision `oracly-api-play-qa-00033-doy`, etiket `secgate1126`. Adres `https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app`. QA trafiği yüzde 100 bu revision’da. Servis hesabı `oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com`.

İzolasyon: Firestore `oracly-play-qa`. `roles/datastore.user` koşulu yalnızca `projects/oracly-7f613/databases/oracly-play-qa`. Kuyruklar `oracly-reading-qa` ve `oracly-billing-ack-qa`. Kova `oracly-7f613-reading-staging-qa-ew1`. Üretim veritabanına ve üretim kuyruğuna bağlanmıyor.

Geri dönüş:

```
gcloud run services update-traffic oracly-api-play-qa --project oracly-7f613 --region europe-west1 --to-revisions oracly-api-play-qa-00031-sep=100
```

Eski revision etiketleri duruyor: `ackfix-024fb113`, `candidate`.

## QA uçları

Yetkisiz istekler. Gerçek satın alma yok. OpenAI çağrısı yok.

| Uç | Sonuç |
|---|---|
| `/health`, `/ready` | 200 |
| Premium verify, account-tag, ai-consent, sweep, Review Access, günlük kota, fal hakkı, okuma oluşturma, worker, Play bildirimi | 401 |
| SSV, ödüllü reklam SSV | 400, hak yazılmadı |
| `POST /v1/ai/complete` boş gövde | 200 `invalid_request`. Doğrulama auth’tan önce döner. Model yok |
| Aynı uç, sahte başlık ve sahte token, gövde `chat` / `qa` | 401 `unauthorized` |
| Eski QA revision `00031-sep` account-tag, consent, sweep | 404 |

App Check, auth 401 verdiği için ayrı gözlenmedi. Auth sırası auth, sonra App Check.

Premium atomik hak, pending, mükerrer token, başka hesap ve kesilen ilk doğrulama bu QA çağrılarında yok. Bunlar fixture ve emülatör kanıtı. QA’de kanıtlanan, yetkisiz sweep ve yetkisiz verify’ın 401 olması.

AI kayıt senaryoları da QA kullanıcısı olmadan çalıştırılmadı. Yerel fixture: kayıtsız red, sahte başlık yok sayılır, geçerli kayıt, geri çekme, hesap değişimi, worker’dan önce geri çekme, `failFinal` iadesi, `ready` işlem geri çağrılmaz.

## İstemci matrisi

Cihaz QA’ya bağlanmadı. Matris kaynak ve API sözleşmesi.

| | 1.0.0 / 26111102 | 1.0.1 / 26112501 | Güncel WORKSPACE |
|---|---|---|---|
| Oturum | Firebase | Firebase | Firebase |
| Mevcut hak | Uygulamaya dönünce verify | Aynı | Aynı. Etiketsiz jeton bağlanır |
| Premium | Verify. Account-tag yok | Aynı | Satın almadan önce account-tag |
| AI kayıt | Oluşturamaz | Oluşturamaz | `POST /v1/privacy/ai-consent`. Başlık tek başına yetmez |
| Luna ve yedi keşif | Bugünkü üretimde sürer | Bugünkü üretimde sürer | Bu QA revision’da kayıt yoksa 403 |
| Review Access | Token yok, 401 | Token gönderir | Token gönderir |
| Reklam | Kapalı, hak yazmaz | Kapalı | Kapalı. `serverSixStepReady` false |
| Kahve V3 | İstemci kapalı | Release tanımı kapalı | Android release tanımı kapalı. iOS production tanımı açık |

Product Owner, eski kullanıcının AI’sinin aniden kesilmesini kabul etmiyor. `min_app_version` yalnızca özellik bayrağını varsayılana döndürür. Varsayılanı boş. Zorunlu güncelleme duvarı yok. Sürüm başlığı güvenlik kanıtı değil. Sahte consent başlığına güvenilmez.

Bu revision production’a alınırsa eski ikili AI yazamaz ve 403 alır. Yeni istemci bugünkü production’a giderse consent ucu 404 olur ve toggle izni açmaz. İki taraf da tek başına kesinti yaratır. Geçiş: bu revision QA’de kalır, production `00153-now` kalır, mağaza ikilisi yüklenmez. Zorunlu güncelleme olmadan güvenli kesişme yoktur.

## Kahve V3

Bayraklar değişmedi. QA backend `ORACLY_COFFEE_V3_ENABLED=true`. Ücretsiz V3, mevcut pin ile `candidate` etiketine gider. O etiket hâlâ `00031-sep`. Ücretli V3, QA kökündeki yeni revision’a gider. Ücretsiz pin, reklam hakkı, ücretli hak ve iade bu turda canlı worker’a iş verilmeden doğrulanmadı. Ayrım kodda duruyor: ücretsiz V3 pinli hedef, ücretli işlem bu servisin okuma kuyruğu.

## Sonraki kaynaklar, oluşturulmadı

Scheduler API kapalı. İş, yeni kod production trafiğine girdikten sonra kurulabilir. Audience `https://oracly-api-uya7zqzwra-ew.a.run.app`. Hesap `oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com`. URI `.../v1/billing/premium-ack/sweep`. Tahmini ek maliyet ayda 1 ABD dolarının altında. Şimdi kurulursa canlı sweep 404 döner.

RTDN: Pub/Sub topic ve subscription yok. Canlı audience ve push hesabı boş. Gerekli minimum: topic, push subscription, OIDC audience, push servis hesabına `iam.serviceAccountTokenCreator` olmadan push’un kendi OIDC’si, Play Console’un topic’e yayın izni. Bunlar açılmadı. QA Play bildirimi yetkisizde 401.

AdMob SSV canlıda secret adı duruyor. QA’de imzasız SSV 400. Altı reklam istemcide kapalı.

Sıradaki tek işlem: bu QA revision’ını production’a veya mağazaya taşıma. Production `oracly-api-00153-now` yüzde 100 kalsın.

---

# ORACLY — yayın öncesi geçiş denetimi

Tarih: 26 Kasım 2026, 21:43. Dizin: `C:\ORACLY\WORKSPACE`. Bu tur salt okunur. Push, deploy, Scheduler, site yayını, finansal işlem ve mağaza gönderimi yok.

## İlk işlem

Üretim trafiğine dokunmadan, mevcut `oracly-api-play-qa` servisine bu kaynağın revizyonunu koy. Eski istemci sözleşmesini orada doğrula. Üretim `oracly-api` trafiği `oracly-api-00153-now` üzerinde kalsın.

## Eski ve yeni istemci

Belgelenmiş mağaza ikilisi 1.0.0 (26111102), commit `ba07f793`. Yerel 1.0.1 AAB (26112501) 25 Kasım’da üretildi ve yükleme durumu doğrulanmadı. İkisi de bu gecenin izin kaydını ve `account-tag` çağrısını içermiyor. 21:27 Flutter koşusundan sonra `lib`, `backend/src`, `test` ve `backend/tests` içinde daha yeni dosya yok. O koşu bu kaynak ağacına aittir: 7324 geçti, 0 başarısız, 31 atlandı, çıkış 0.

| Sözleşme | Eski ikili, bu backend canlı olursa |
|---|---|
| AI | Durur. Sunucu kaydı bağlıyken başlık yok sayılır. Eski ikili `POST /v1/privacy/ai-consent` yazamaz. Kayıt yoksa kişisel AI 403 döner. |
| Premium doğrulama | Sürer. Etiketsiz jeton, oturum açmış kullanıcı uygulamaya dönünce mevcut `/v1/billing/verify` ile bağlanır. |
| RTDN kurtarma | Eski ikili için yok. Etiket kaydı olmadığı için hak yazılmaz ve acknowledge edilmez. |
| Satın alınmış hak | Durur. `purchaseBindings` taşınmaz ve silinmez. |
| Account-tag | Eski ikili çağırmaz. Yeni uç canlıda 404 değil, ancak yeni ikili yazabilir. |
| P1B altı reklam | Kapalı kalır. `adsV1` varsayılan false. `grantsCredit` ve `serverSixStepReady` false. |
| Review Access | 26111102 token göndermez, 401 sürer. 26112501 token gönderir. Uç aynıdır: `POST /v1/review-access/activate`. |
| Kahve V3 | Android release tanımı kapalı. Canlı backend `ORACLY_COFFEE_V3_ENABLED=true`. Eski Android istemci V3 göndermez. |

Gizlilik gevşetilmedi. Eski ikilinin AI’sini açık tutmanın yolu başlığa güvenmek olurdu. Bu kabul edilmedi. Eski kullanıcı, yeni ikiliyi kurup izni sunucuya yazana kadar AI alamaz.

## Güncel Cloud, salt okunur

| | |
|---|---|
| Üretim adres | `https://oracly-api-uya7zqzwra-ew.a.run.app` |
| Trafik | yüzde 100 `oracly-api-00153-now`, etiket `review-p2` |
| Servis hesabı | `oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com` |
| QA | `oracly-api-play-qa` revizyon `oracly-api-play-qa-00031-sep`, hesap `oracly-api-qa-runtime`. Ayrıca fortune-qa, test, openai-mock |
| Cloud Tasks | `reading-operations` ve dört QA kuyruğu RUNNING. Yeni kuyruk gerekmez |
| Okuma görevi | kuyruk `reading-operations`, hedef ve audience üretim kökü |
| Sabitlenmiş Kahve | `rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app`, revizyon `oracly-api-00071-bb2` |
| Pub/Sub | API açık. Topic ve subscription yok |
| RTDN | Canlı revizyonda audience ve push hesabı boş. Push gelse de kapalı kalır |
| Scheduler API | kapalı |
| Canlı uçlar | `/health` 200. Sweep, account-tag ve ai-consent 404 |

Scheduler, ancak yeni kod trafiği aldıktan sonra şu değerlerle kurulur. Bu turda çalıştırılmadı:

```
gcloud scheduler jobs create http oracly-premium-ack-sweep --project oracly-7f613 --location europe-west1 --schedule "*/15 * * * *" --time-zone Europe/Istanbul --uri "https://oracly-api-uya7zqzwra-ew.a.run.app/v1/billing/premium-ack/sweep" --http-method POST --message-body "{}" --oidc-service-account-email oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com --oidc-token-audience "https://oracly-api-uya7zqzwra-ew.a.run.app" --max-retry-attempts 2 --min-backoff 300s
```

Önceki aday kök `fr26110601f` güncel değil. Şimdi kurulsa sweep 404 döner.

## Yayın sırası

1. QA revizyonu. Ön koşul: üretim trafiği değişmez. Doğrulama: eski istemci AI 403, etiketsiz verify sürer, yabancı etiket hak almaz, mevcut bağ durur. Geri dönüş: QA trafiğini `oracly-api-play-qa-00031-sep` üzerinde bırak.
2. AI izin kararı. Ön koşul: Product Owner, güncellenmemiş ikililerde AI’nin durmasını kabul eder. Doğrulama: QA’de başlık `1` kayıt yokken 403. Geri dönüş: üretim trafiğine geçme.
3. Premium acknowledge ve RTDN. Ön koşul: QA’de atomik hak ve outbox. Doğrulama: etiketsiz ve bekleyen jeton acknowledge edilmez. Geri dönüş: RTDN topic’i bağlama. Pub/Sub şu an boş.
4. Scheduler. Ön koşul: yeni kod üretim kökünde ve sweep yetkisiz istekte 401. Doğrulama: bir tur `pending` işi kapatır, jeton loglanmaz. Geri dönüş: işi sil. API hâlâ kapalı.
5. Gizlilik metni. Ön koşul: metin sunucu izin kaydıyla aynı sürümü anlatır. Doğrulama: sayfa 200 ve üçüncü taraf aktarımını geri alınabilir demez. Geri dönüş: önceki sayfayı yeniden yayınla.
6. Altı reklam ve SSV. Ön koşul: ayrı karar. Bugün `adsV1` ve `serverSixStepReady` kapalı. Doğrulama: beş reklam hak yazmaz, aynı SSV işlemi bir kez yazar. Geri dönüş: bayrakları false bırak.
7. Kahve V3. Ön koşul: Android ve iOS aynı release tanımını kullanır. Bugün Android kapalı, iOS production tanımı açık, canlı backend açık. Doğrulama: iki platform aynı. Geri dönüş: ikisini de kapat.
8. Üretim trafik geçişi. Ön koşul: 1–3 QA’de geçti ve AI kararı yazılı. Doğrulama: `/health` 200, sweep 401, account-tag ve ai-consent 401, eski verify sürer. Geri dönüş: trafik yüzde 100 `oracly-api-00153-now`.
9. Canlı Review Access. Ön koşul: token gönderen ikili. 26111102 bunu yapmaz. Doğrulama: status ucu kodsuz, süreli hak. Geri dönüş: `REVIEW_ACCESS_ENABLED` kapatılmaz, eski revizyona dönülür.
10. Android mağaza testi. Ön koşul: 8 canlı ve yeni ikili en az iç teste çıkmış. Doğrulama: lisans kullanıcısı satın alır, uygulamayı kapatır, RTDN hakkı yazar. Etiketsiz eski ikili hakkı ancak geri dönünce alır.
11. İmzalı AAB. Ön koşul: 10’daki ikili bu kaynak ve güncel upload anahtarı. 26112501 bu kaynağı içermez ve üzerine yazılmaz. Doğrulama: sürüm kodu, paket `app.oracly`, sertifika `E7:89:56:1F…`.
12. iOS. Ön koşul: Mac’te pod ve birleşik gizlilik manifesti. Windows bunu doğrulayamaz. Geri dönüş: iOS workflow’u çalıştırma.

## Emülatör

İlk zaman aşımı, eşzamanlı hak testinin 5 saniyelik varsayılan sınırına takıldı. Soğuk emülatörde önceki transaction 3,4 saniye sürdü. Sonuç yanlış sahip değildi. Aynı test hemen sonra 3249 ms ve bu turda 2898 ms ile geçti. Üç koşunun ikisi temiz, sonuncusu 7/7.

---

# ORACLY — ödeme ve AI izin güvenlik kapısı

Tarih: 26 Kasım 2026, 21:27. Dizin: `C:\ORACLY\WORKSPACE`. Push, deploy, Scheduler, Play Console, gerçek satın alma ve mağaza gönderimi yok. HOME MASTER V4, golden dosyalar, yedi yorum motoru ve Luna sistem promptu duruyor.

## Satın alma kesintisi

Google Play hesabı, Firebase kimliğinin SHA-256 özetiyle eşleşir. Aynı özet fal paketlerinde de kullanılıyor. Özet geri çözülemez. Kullanıcı satın alma sayfasından önce `POST /v1/billing/account-tag` çağırır. Sunucu, oturumdaki kullanıcı için etiketi, kimliği ve sunucu saatini `billingAccountTags` kaydına yazar. Play isteğine bu etiket `applicationUserName` olarak gider. Play bunu `obfuscatedExternalAccountId` olarak döner.

İlk doğrulama commit olmadan uygulama kapanırsa RTDN aynı jetonu getirir. Bağlı bir sahip varsa yalnızca mevcut acknowledge taraması çalışır. Sahip yoksa sunucu satın almayı Play’den doğrular. Durum aktifse, etiketin kayıtlı kullanıcıya ait olduğu yeniden hesaplanır ve hak ile acknowledge işi aynı transaction’da yazılır. Bekleyen satın alma, etiketsiz jeton, kayıtsız etiket ve başka hesaba ait etiket hak vermez ve acknowledge edilmez. Eski istemci etiket göndermez. Uygulamaya dönüp oturum açarsa mevcut doğrulama yolu durur. Etiket varsa ve oturumdaki kullanıcıya ait değilse hak verilmez.

## AI izni

`x-oracly-ai-consent` başlığı, sunucu kaydı bağlıyken yok sayılır. Kayıt `aiConsentRecords` içindedir: kullanıcı kimliği, izin durumu, metin sürümü `2026-11-26`, sunucu saati. Kayıt yoksa izin kapalıdır. Worker, sağlayıcı çağrısından hemen önce kaydı okur. İzin geri çekildiyse çağrı yapılmaz ve mevcut `failFinal` iadesi çalışır. Durumu `ready` olan işlem geri çağrılmaz. Daha önce OpenAI’a giden veri geri alınmış sayılmaz.

## Doğrulama

| | |
|---|---|
| Backend | 4056 geçti, 2 atlandı, 0 başarısız. 220 dosya geçti, 1 atlandı |
| Backend typecheck ve build | çıkış 0 |
| Firestore emülatörü | ikinci koşu 7 geçti. İlk soğuk koşuda eşzamanlı hak testi 5 saniyede zaman aşımına düştü, kod değişmeden tekrar geçti |
| Flutter | 04:14, 7324 geçti, 0 başarısız, 31 atlandı, çıkış 0. Toplam 7355 |
| Analyzer | 0 error. Üç donmuş uyarı duruyor. 2005 issue, çıkış 1 |

## Canlıda kalanlar

Cloud Scheduler hâlâ kapalı. İş oluşturulmadı. Yeni istemcinin hesap etiketi ve izin kaydı, bu kod canlıya alındıktan sonra çalışır. Eski yayınlanmış istemci etiket yazamaz. Onun satın alması, kullanıcı uygulamaya dönmeden RTDN ile kurtarılamaz. Play Console ve mağaza gönderimi yapılmadı.

---

# ORACLY — onaylı golden tabanı

Tarih: 26 Kasım 2026, 20:40 sonrası. Dizin: `C:\ORACLY\WORKSPACE`. Push, deploy, Scheduler ve mağaza gönderimi yok.

65 golden farkının tamamı, onaylanan örneklerle aynı sınıftı: aynı piksel boyutu, iç dolgu yok, kenar ve yazı pikseli. İçerik kaybı, yerleşim kayması veya metin bozulması çıkmadı. 65 PNG güncellendi. Tolerans, assertion, skip ve silinen test yok.

Kahve test görselindeki kareler, test fontunun Türkçe glif taşımamasından. TECNO KN8’deki kahve notu doğru: “LUNA'DAN SANA BİR NOT”, “Merhaba, ben Luna…”, “Peki neden ücretli?”, “Fal haklarına geç”. Kare karakter yok. Ekran görüntüsü: `artifacts/coffee-landing-device.png`. Uygulama tasarımı değiştirilmedi.

PNG güncellemesinden sonraki ilk tam ağaç, hash kayıtları eski kaldığı için 4 test kırdı: Tarot manifesti, Yıldızname 7A, Yıldızname 7G bağlama ve 7G negatif kontrol. Assertion duruyor. Yalnızca değişen dosyaların SHA-256 satırları yazıldı. Değişmeyen golden hash’leri duruyor.

İkinci tam ağaç, hash düzeltmesinden sonra:

| | |
|---|---|
| Süre | 04:14 |
| Başarılı | 7324 |
| Başarısız | 0 |
| Atlanan | 31 |
| Çıkış | 0 |

Toplam 7355. Önceki 7354’ten bir fazla: önceki tam ağaçtan sonra eklenen sahip bazlı izin testi bu koşuya girdi. 65 golden kapanınca beklenen 7323’e bu bir test ekleniyor. Skip sayısı 31’de kaldı.

`flutter analyze lib test`: 0 error. Üç donmuş uyarı duruyor: `tarot_interpretation_service.dart` 124 ve 195, `tarot_narrative_quality_budget.dart` 55. Bu dosyalara dokunulmadı. 2002 info, çoğu `material.dart` uyarısı. Çıkış 1, bu info ve üç uyarı yüzünden.

Bu güncelleme `lib/` ve ana ekranı değiştirmedi. Çalışma ağacındaki eski ana ekran ve avuç farkı bu turda yazılmadı.

Debug oturumu telefonda açık. Ana Sayfa seçili.

---

# ORACLY — yerel engel kapanışı

Tarih: 26 Kasım 2026, akşam. Dizin: `C:\ORACLY\WORKSPACE`. Commit yok. Push yok. Deploy yok. Mağaza gönderimi yok. Canlı siteye yazılmadı. Cloud Scheduler işi oluşturulmadı. HOME MASTER V4 ve yedi yorum motoru duruyor: APPROVED, FINAL, FROZEN.

## 65 golden

Tam ağaç aynı: 7258 geçti, 65 kaldı, 31 atlandı. Golden dosyası güncellenmedi.

| Sınıf | Test | Görünen fark |
|---|---|---|
| Kahve iniş | 1 | Başlık harfleri ve iki hap düğmenin kenarı |
| Tarot kart yüzü | 6 | İnce kart çerçevesinin saç teli kenarı |
| Tarot ekran | 11 | Liste, masa, ritüel ve sonuç kartlarının kenarı ve yazı pikseli |
| Yıldızname | 47 | Yuvarlak kart kenarı ve yazı pikseli |

Dört karşılaştırma, solda önceki golden, ortada güncel render, sağda fark:

- `C:\ORACLY\WORKSPACE\artifacts\golden-review\coffee_landing_compare.png` — 1 test
- `C:\ORACLY\WORKSPACE\artifacts\golden-review\tarot_compact_card_compare.png` — 6 kart testi
- `C:\ORACLY\WORKSPACE\artifacts\golden-review\tarot_history_edge_compare.png` — 11 Tarot ekranı
- `C:\ORACLY\WORKSPACE\artifacts\golden-review\yildizname_hub_edge_compare.png` — 47 Yıldızname testi

Fark görüntülerinde iç dolgu yok. Kaybolan kart, kayan yerleşim veya değişen metin yok. Bu, anti-alias, font rasterizasyonu ve piksel kenarı. Ürün kusuru değil. Product Owner bakmadan golden toplu güncellenmedi.

## Profile ölçümü

TECNO KN8, `1700848656001190`. `flutter run --profile`. Görev adı Release içermediği için paket `com.example.oracly_new` kaldı. Profile APK debug sertifikasıyla imzalı: SHA-256 `c3ba7fe5e724eb95ab36c17e96cd679cf8427ef7c032ff86a4a321cc50651b02`. Kaldırma ve veri silme yok.

İlk açılışta ART, `performTraversals` derlerken 61 kare atladı. Bu profile’ın ilk çalışması. İkinci soğuk açılışta atlanan kare satırı yok.

| Ölçü | Değer |
|---|---|
| Soğuk açılış, `am start -W` | COLD, TotalTime 1756 ms, WaitTime 1763 ms |
| Sistem `Displayed` | +1s756ms |
| Dart ilk kare | 9 ms |
| Splash görseli | 126 ms |
| Splash kapanışı | 1926 ms |
| Sekme ve kaydırma, SurfaceFlinger | 123 kare, p50 16.6 ms, p90 16.7 ms, p99 33.4 ms, 32 ms üstü 5 kare, en uzun 49.7 ms |
| Bellek, ikinci açılış | PSS 316625 KB, grafik 87072 KB, 1 Activity |

1926 ms, splash’in kendi süresi. Ana ekran yerleşimi değiştirilmedi. 3200 ms’lik eski satır debug `gfxinfo` kovasıydı; profile’da yok. Ölçümden sonra debug oturumu geri kuruluyor.

## Yapay zeka izni

İzin artık `or_local_data_owner_uid` sahibine bağlı. Sahip yoksa veya anahtar yoksa kapalı. Aynı sahip yeniden açınca izin duruyor. Başka hesaba geçince o hesabın anahtarı yok, kapalı. Geri çekme `false` yazar. Gönderim anında yeniden okunur; geç gelen istek kapalıysa model çağrısı ve başlık gitmez.

Sunucu: `x-oracly-ai-consent: 1` yoksa üretimde `POST /v1/ai/complete`, okuma oluşturma, ücretli oluşturma, fotoğraf, girdi ve claim 403. Başlık `0` testte de reddedilir. Test ortamında başlıksız eski fixture’lar durur. Yeni aktarım, izin geri çekilince bu kapılarda durur. Daha önce kuyruğa girmiş bir worker işi bu başlığı taşımaz; o iş uçuştaki iştir.

Kanıt: `test/features/privacy/third_party_ai_consent_test.dart` geçti. `backend/tests/third-party-consent.test.ts` 2 geçti. `tsc --noEmit` çıkış 0.

Kopya:

- TR: Yapay zeka ile paylaşma. Kapalıyken kahve ve el fotoğrafı, Luna mesajı, rüya ve doğum bilgisi OpenAI’ye gitmez. Okuma bu izin olmadan başlamaz.
- EN: Sharing with the model. While off, coffee and palm photos, Luna messages, dreams, and birth details are not sent to OpenAI. A reading does not start without this permission.
- RU: Передача модели. Пока выключено, фото кофе и ладони, сообщения Luna, сны и данные рождения не уходят в OpenAI. Чтение без этого разрешения не начинается.

## Gizlilik politikası taslağı

Canlı siteye yazılmadı. Aşağıdaki metin onay taslağıdır.

ORACLY, yavaşlamak, bir kart veya ritüel seçmek ve kendi sözlerin üzerine düşünmek için bir alandır. Yorum bir gerçeği veya geleceği bildirmez.

Cihazda kalanlar: okuma geçmişin, günlük notun, niyetin ve gizlilik tercihlerin. Bunlar uygulamanın yerel kaydındadır.

Hesabın: Firebase kimliğin, oturumun ve App Check doğrulaması ORACLY sunucusuna gider. Bu, isteğin senden geldiğini anlamak içindir.

İzin vermezsen kişisel kahve fotoğrafın, el fotoğrafın, Luna mesajın, rüya metnin ve doğum bilgin OpenAI’ye gönderilmez. Okuma bu izin olmadan başlamaz. İzni Gizlilik ekranından kapatırsan yeni aktarım durur. İzin, açık olan hesaba bağlıdır. Hesap değişince yeni hesap yeniden izin vermedikçe aktarım başlamaz.

İzin verirsen bu içerik HTTPS ile ORACLY sunucusuna gider. Sunucu, yapılandırılmışsa içeriği OpenAI’ye iletir. Kullanılan model ailesi metin için gpt-4o, görüntü için gpt-image-2’dir. İstekte OpenAI anahtarı bulunmaz. Anahtar sunucudadır.

Satın alma: Google Play veya App Store fişi sunucuda doğrulanır. Premium hakkı ve fal kredisi bu doğrulamadan sonra yazılır. Fiyat ve ürün kimliği mağaza kaydındadır.

Eski mücevher bakiyesi saklanmaya devam eder. Yeni ekonomide mücevher yüzeyi kapalıdır. Bu cümle, eski bakiyeyi sildiğimiz anlamına gelmez.

Reklam: ücretsiz bir hak reklamla açılırsa Google AdMob gösterimi çalışır. Reklam kişiselleştirmesi, cihazın reklam kimliği izniyle sınırlıdır.

Bildirim izni ayrıdır. Token, yalnızca bildirim açıldıysa saklanır.

Hesabını ve cihazdaki verini silme kontrolleri Gizlilik ekranındadır. Silinen bir okuma geri getirilmez.

ORACLY bu veriyi satmaz. Üçüncü bir modele gidiş, yukarıdaki izin kapalıyken yapılmaz.

İletişim ve silme adresleri: https://oracly-7f613.web.app/privacy-policy/ , https://oracly-7f613.web.app/terms-of-use/ , https://oracly-7f613.web.app/data-deletion/ . Bu taslak o sayfalara yazılmadı.

## Cloud Scheduler

Salt okunur bakıldı. Proje `oracly-7f613`. Hesap `ftylmz32@gmail.com`. Cloud Scheduler API kapalı. İş listesi yok. API bu turda açılmadı.

Cloud Tasks, `europe-west1`, RUNNING: `reading-operations` (eşzamanlı 1, deneme 100), `oracly-billing-ack-qa`, `oracly-billing-ack-fortune-qa`, `oracly-reading-qa`, `coffee-v3-test`.

Sweep adresi: `POST /v1/billing/premium-ack/sweep`. OIDC, mevcut okuma görev hesabı `oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com`. Audience, canlı Cloud Run kökü. Son kayıtlı aday kök `https://fr26110601f---oracly-api-uya7zqzwra-ew.a.run.app`. Canlı kök, oluşturmadan önce `gcloud run services describe` ile doğrulanmalı.

Zaman: `*/15 * * * *`, `Europe/Istanbul`. Gövde `{}`.

Maliyet: Scheduler API’yi açmak iş başına ücret yazmaz. İlk 3 iş Google’ın ücretsiz katmanında. Ayda yaklaşık 2880 çağrı. Cloud Tasks ücretsiz katmanı 1 milyon işlemdir. Ek ücret, kısa bir Cloud Run uyanmasıdır. Beklenen ek maliyet ayda 1 ABD dolarının altında. Bu bir fatura okuması değil, çağrı sayısından tahmindir.

Retry: Scheduler denemesi 2, en az 5 dakika. Sweep kendisi outbox’ı 8 deneme, 5 dakikadan 6 saate, 72 saatte duracak şekilde zaten taşır. Mükerrer sweep aynı işi ikinci kez acknowledge etmez.

Bekleyen outbox: entitlement commit olmuş, görev uyanmamış. Sweep bu belgeyi acknowledge eder.

İlk satın alma hiç commit olmadıysa: purchaseBindings sahibi yoktur. RTDN sweep başlatmaz, hak yazmaz, acknowledge etmez. Kullanıcı uygulamasından doğrulama yeniden gerekir.

Aktivasyon, çalıştırılmadı:

```
gcloud services enable cloudscheduler.googleapis.com --project oracly-7f613
gcloud scheduler jobs create http oracly-premium-ack-sweep --project oracly-7f613 --location europe-west1 --schedule "*/15 * * * *" --time-zone Europe/Istanbul --uri "https://CANLI_KOK/v1/billing/premium-ack/sweep" --http-method POST --message-body "{}" --oidc-service-account-email oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com --oidc-token-audience "https://CANLI_KOK" --max-retry-attempts 2 --min-backoff 300s
```

Doğrulama:

```
gcloud scheduler jobs describe oracly-premium-ack-sweep --project oracly-7f613 --location europe-west1
```

Geri dönüş:

```
gcloud scheduler jobs delete oracly-premium-ack-sweep --project oracly-7f613 --location europe-west1
```

## Play Console RTDN

Product Owner’ın uygulayacağı adımlar. Bu turda açılmadı.

1. Play Console, ORACLY, Monetize, Monetization setup, Real-time developer notifications.
2. Topic adı, Cloud projesindeki mevcut Pub/Sub topic. Yeni topic uydurulmadı. Mevcut push aboneliğinin hedefi, sunucudaki Play bildirim adresidir.
3. Bildirimler: subscription ve one-time product. One-time premium SKU, mevcut kodda fal kredisi yazmadan `premium_ack` döner. Sahibi yoksa sweep yok.
4. Gönderen hesap, `ORACLY_PLAY_RTDN_PUSH_SERVICE_ACCOUNT` ile aynı olmalı. Audience, `ORACLY_PLAY_RTDN_AUDIENCE`. İkisi boşsa sunucu kapalıdır.
5. Test notification gönder. 200 ve `ignored / premium` beklenir. Token loglanmaz.
6. Üç gün acknowledge süresi ancak satın alma PURCHASED olduktan sonra başlar. PENDING acknowledge edilmez.

## Kahve V3

iOS production define `true`. Android release dosyasında anahtar yok, yani `false`. Türkçe iOS kullanıcısı üç fotoğraflı yeni falı başlatabilir. Android release kullanıcısı V2’de kalır. Aynı kişi iki platformda farklı çekim görür. Bayrak çevrilmedi.

Ücretli V3, kredisi bu sürümün worker’ında kapanır. Ücretsiz V3, ayrı sabitlenmiş worker’a gider. Ledger okunamazsa görev yazılmaz. `reading-task-scheduler` ve `paid-fortune-p0`: 24 test geçti. Üç fotoğraf sözleşmesi, ücretli hak, başarısız falda tek iade ve günlük inceleme kotası bu fixture’larda duruyor. Reklamla kazanılmış hak, mevcut ücretsiz okuma sözleşmesinde. Bu turda yeni hak kuralı yazılmadı.

Ortak yayın: Android define’ı da `true` yapılmadan iOS production’ı `true` bırakmak iki deneyim bırakır. Güvenli ortak adım, ikisini aynı sürümde açmak veya ikisini de kapalı tutmaktır. Ücretsiz V3’ün sabit worker’ı canlıda doğrulanmadan Android açılmamalı. Bu turda değer değişmedi.

## iOS Privacy Manifest

Flutter motorunun `PrivacyInfo.xcprivacy` dosyası ayrıdır. `NSPrivacyTracking` false, toplanan veri dizisi boş, FileTimestamp `0A2A.1` ve `C617.1`, SystemBootTime `35F9.1`. Bu, motorun gerekçesidir. Uygulamanın veri beyanı değildir. Kopyalanmadı.

ORACLY’nin kendi `ios/` ağacında `PrivacyInfo.xcprivacy` yok. Uygulama Dart kaynağı bu Required Reason API’lerini doğrudan çağırmaz. Firebase, AdMob, image_picker, shared_preferences, path_provider, StoreKit ve messaging bildirimleri eklentinin kendi pod’undadır.

Windows’ta `pod install`, birleşik manifest ve App Store beslenme etiketi doğrulanamaz. Bu yüzden uygulama manifesti yazılmadı. Boş “veri toplamıyoruz” etiketi de yazılmadı.

## Kalan gerçek engeller

Android NO-GO. iOS NO-GO. Product Owner: golden kenarlarını kabul edip etmeme, gizlilik metninin yayını, Scheduler komutunun canlı kök ile çalıştırılması, Play RTDN topic’i, Kahve V3’ün iki platformda birlikte açılması, iOS manifestinin Mac’te doğrulanması, `26112501`. Yeni AAB üretilmedi.

---

# ORACLY — yayın engeli kapanışı

Tarih: 26 Kasım 2026. Dizin: `C:\ORACLY\WORKSPACE`. Commit yok. Push yok. Deploy yok. Mağaza gönderimi yok. HOME MASTER V4 = APPROVED, FINAL, FROZEN. Normal ekrandaki onaylı yerleşim duruyor.

## Flutter

Tam ağaç, consent düzeltmesinden sonra: `04:14`, çıkış 1.

| | |
|---|---|
| Toplam | 7354 |
| Başarılı | 7258 |
| Başarısız | 65 |
| Atlanan | 31 |

81’den kapananlar: 320 px / 1.3 yazı ölçeğindeki 9.1 px taşma, Yıldızname sistem fontu callback’i, kahve akışının yeni izin kapısına takılması. Golden dosyası güncellenmedi.

Kalan 65, kahve inişi, Tarot ve Yıldızname golden’ları. İncelenen farklar kart ve düğme kenarında saç teli anti-alias. Onaylı bir yerleşim değişikliği değil. Yeni golden yazılmadı. Örnekler: `artifacts/golden-review/`.

31 atlama canlı ağ, gerçek fotoğraf veya döküm testleri. `ORACLY_COFFEE_V3_LIVE_HANDSHAKE` ve yerel backend yokken atlanıyorlar. Silinmedi, gevşetilmedi.

Yıldızname callback: test bitmeden `test/flutter_test_config.dart` kareyi tamamlıyor. Yorum motoru ve 320–440 portre sözleşmesi duruyor.

## Responsive taşma

Keşif bandı 278 px’te taşıyordu. Sığdığında satır 22 px ve “Tümünü Gör” sağda. Sığmayınca aynı puntoyla yatay kayıyor. `reference_layout_overflow_test` 18/18 geçti.

## Acknowledge

Entitlement ve outbox aynı transaction. Sahibi olmayan RTDN token’ı sweep etmiyor ve hak yazmıyor. `POST /v1/billing/premium-ack/sweep` Cloud Tasks OIDC’siz 401. Mevcut okuma kuyruğu, commit sonrası sweep adresine görev bırakabiliyor. Kuyruk ayarı yoksa görev yazılmaz, outbox belgesi kalır.

Cloud Run sıfır instance iken, görev hiç oluşmadan süreç kapanırsa belge durur ama kimse uyandırmaz. Bunu kapatan minimum kaynak: mevcut servis hesabıyla, aynı sweep adresine, yaklaşık 15 dakikada bir Cloud Scheduler işi. Yeni kuyruk değil. Ücretsiz katmanda bir HTTP işi. Bu turda oluşturulmadı. Play Console RTDN bağlantısı da açılmadı. Transaction commit olmadıysa kimlik yoktur, acknowledge yapılmaz.

## Emülatör ve backend

`demo-oracly`, Android Studio JBR. 7 emülatör testi geçti: yetkisiz 403, atomik claim, eşzamanlı tek sahip, başarısız transaction, outbox zamanı, SSV tekilliği, silme belgesi. Production’a bağlanılmadı.

Backend: 4047 geçti, 2 atlandı, 1 dosya atlandı. `tsc --noEmit` ve `npm run build` geçti.

## Gizlilik taslağı

Canlı siteye yazılmadı. Sağlayıcı kodda OpenAI: `OPENAI_MODEL` varsayılanı `gpt-4o`, görüntü modeli `gpt-image-2`, istek `openaiBaseUrl` üzerinden. Kahve ve el fotoğrafı, Luna metni, rüya ve doğum bilgisi bu yola gidebilir. Başka sağlayıcı adı kodda yok.

Eski mücevher kaydı saklanıyor. Yeni ekonomide mücevher yüzeyi kapalı. Gizlilik cümlesi silinmedi.

İzin: Gizlilik’te “Yapay zeka ile paylaşma”, varsayılan kapalı. Kapalıyken okuma oluşturma, fotoğraf yükleme ve model çağrısı gitmiyor. Kahve testleri izni açık tutarak akışı doğruladı. Assertion gevşetilmedi.

iOS: uygulamada `PrivacyInfo.xcprivacy` yok. Motorun bildirimi dosya zamanı ve açılış süresini taşıyor. Toplanan veri dizisi boş yazılmadı. Rastgele reason code yok.

## Kahve V3

`tool/dart_defines.production.json` içinde `ORACLY_COFFEE_V3_ENABLED` = `true`. iOS Codemagic bu dosyayı kullanıyor. `tool/dart_defines.release_26112501.json` anahtarı taşımıyor. Android release’de `bool.fromEnvironment` false. Yorum motoru ve ücretli/ücretsiz worker ayrımı duruyor. Bayrak çevrilmedi.

## Performans

3200 ms, 15 karelik debug `gfxinfo` kovası. Ardından örnek boş kalınca araç 4950 ms yer tutucu basmıştı. Bu release karesi değil. Profile ölçümü bu turda alınmadı. Telefon bağlıydı. Flutter aracı tam test ağacındaydı. Debug paket ve veri silinmedi.

## AAB ve karar

Önceki AAB bu kaynaktan eski. Yeni AAB üretilmedi. `26112501` Play’de doğrulanmadı.

| | |
|---|---|
| Android | NO-GO |
| iOS | NO-GO |

Product Owner: golden kenar farkları, gizlilik metninin yayını, Cloud Scheduler ve Play RTDN, Kahve V3’ün Android’de de açılıp açılmayacağı, `26112501`.

---

# ORACLY — kritik yayın engeli düzeltmesi

Tarih: 26 Kasım 2026. Dizin: `C:\ORACLY\WORKSPACE`. Commit yok. Push yok. Deploy yok. Mağaza gönderimi yok. HOME MASTER V4 duruyor: APPROVED, FINAL, FROZEN. Bu turda ana ekran widget’ı değiştirilmedi.

## Flutter tam ağaç

`flutter test --reporter compact`. Çıkış 1. Süre 04:14.

| | |
|---|---|
| Toplam | 7354 |
| Başarılı | 7242 |
| Başarısız | 81 |
| Atlanan | 31 |

Golden dosyası güncellenmedi. Onaylı ana ekran golden’ı bu 81’in içinde yok. Kalanlar:

- Kahve iniş golden’ı: eski piksel tabanı. Gerçek taşma değil.
- Yıldızname ve Tarot golden’ları: eski görsel taban. Yorum motoru ve portre sınırı değiştirilmedi.
- Yıldızname sonuç testleri: dispose sonrası `RelayoutWhenSystemFontsChangeMixin` sistem fontu karesi. Yorum metni veya portre sınırı değil. Test assertion’ı gevşetilmedi.
- Ana ekran `reference_layout_overflow_test`: 320 px ve 1.3 yazı ölçeğinde sağa 9.1 px taşma. Donmuş yerleşime dokunulmadığı için açık bırakıldı.

Firebase kimliği, yasal HTTPS adresleri, astronomia lisansı ve donmuş ana ekranın eski kart beklentileri bu ağaçta artık kırmızı değil.

## Premium acknowledge

Google’ın güncel belgesi, satın alma `PURCHASED` olduktan sonra üç gün içinde acknowledge ister. `PENDING` bu süreyi başlatmaz ve acknowledge edilmez. Kaynak: developer.android.com/google/play/billing/integrate.

Entitlement ile `billingAckOutbox` artık aynı Firestore transaction içinde yazılıyor. Transaction hata verirse ikisi de kalmaz. Başka hesaba ait token acknowledge kuyruğuna girmez. Aynı token pending veya done ise sıfırlanmaz. İstemci yerel fişle Premium açmaz. Tüketilebilir fal paketinin kredi ve consume yolu değiştirilmedi.

Kesinti testleri: transaction öncesi ve sırası kayıt bırakmıyor. Commit sonrası iş pending kalıyor. Sweep, kullanıcı uygulamayı açmasa da bu işi acknowledge edebiliyor. Eşzamanlı sweep işi `done` bırakıyor. Mükerrer token ikinci sahip olamıyor.

Otomatik çalışma: süreç ayaktayken beş dakikada bir sweep. Mevcut Play bildirim yolu, abonelik bildirisinde fal kredisine dokunmadan sweep çağırıyor. Okuma Cloud Tasks kuyruğu kullanılmadı. Yeni Cloud Scheduler veya production servisi oluşturulmadı.

Canlıda hâlâ gerekli olan: Cloud Run örneğinin uyanık kalması veya Play Console’da mevcut bildirim adresinin abonelik RTDN’ine bağlı olması. Bu konsol ayarı bu turda açılmadı. Transaction hiç commit olmadıysa kimlik olmadığı için hak yazılmaz ve acknowledge yapılmaz.

## Firestore emülatörü

Android Studio JBR kullanıldı: OpenJDK 25.0.4. Yeni Java kurulmadı. Firebase CLI yoktu. `firebase-tools@14.11.0` npx ile, proje `demo-oracly`, yalnızca emülatör. Production Firestore’a bağlanılmadı.

Üç emülatör testi geçti: yetkisiz istemci okuma ve yazma 403, entitlement ile outbox birlikte commit, ikinci sahip reddi, silme belgesinin istemci okuması 403. SSV tekilliği ve hesap silme yetkisi bu emülatör dosyasında değil, backend birim ağacında duruyor.

## Backend

Vitest: 217 dosya, 216 geçti, 1 atlandı. Test 4042 geçti, 2 atlandı. Çıkış 0. `tsc --noEmit` çıkış 0. `npm run build` çıkış 0.

## Gizlilik ve iOS

Canlı sayfa yayımlanmadı. Metin, gerçek akışla karşılaştırıldı. Eski mücevher kaydı kodda durduğu için metinden silinmedi. Kahve ve el görselleri, rüya metni, doğum bilgisi, Luna mesajı ve satın alma bağı sunucuya gidebiliyor. Sayfa bunu kısmen anlatıyor. Model sağlayıcısının adı ve üçüncü taraf paylaşımı için ayrı izin cümlesi yok. Bu cümle Product Owner metni olmadan uydurulmadı. iOS beslenme etiketine boş “veri toplamıyor” yazılmadı. Flutter motorunun kendi bildirimi dosya zamanı ve açılış süresini taşıyor. Rastgele reason code eklenmedi. IPA yok.

## Cihaz

`com.example.oracly_new` süreç `12958`. Debug ölçüm: 15 kare, ortanca 12 ms, üç kare 3200 ms. Bu release performansı değildir. Profile derlemesi bu turda alınmadı. Çökme kaydı yok.

## AAB

Önceki imzalı dosya bu kaynaktan eski. SHA-256 `C3D334E8…` güncel kaynak değildir. Yeni AAB üretilmedi. `26112501` Play’de doğrulanmadı.

## Karar

| | |
|---|---|
| Android | NO-GO |
| iOS | NO-GO |

Product Owner: gizlilikteki model ve izin cümlesi, Play RTDN konsol bağlantısı, donmuş ekrandaki 9.1 px taşma için istisna, `26112501` durumu, Kahve V3 tanım farkı.

---

# ORACLY — HOME MASTER V4 onaylandı, yayın engelleri

Tarih: 26 Kasım 2026. Dizin: `C:\ORACLY\WORKSPACE`. Dal: `integrate/single-source-20261125`. HEAD: `a091749e`. Commit yok. Push yok. Deploy yok. Mağaza gönderimi yok.

## HOME MASTER V4

Product Owner fiziksel cihaz görüntüsünü onayladı.

- HOME MASTER V4 = APPROVED
- HOME MASTER V4 = FINAL
- HOME MASTER V4 = FROZEN

Bu karardan sonra ana sayfanın görsel tasarımı, yerleşimi, tipografisi, renk sistemi, kart oranları ve keşif ızgarası değiştirilmez. Yalnızca ileride çıkan kritik bir bug için hedefe yönelik düzeltme yapılabilir. Bu turda ana ekran widget’larına dokunulmadı.

## Test sınıflandırması

P5 tam ağacı 7354 test, 7235 geçti, 88 kaldı, 31 atlandı. Bu turda tam ağaç yeniden koşulmadı. Aşağıdaki sekiz kayıt o 88’in içinden kapatıldı ve odaklı olarak yeniden geçti. Kalan sınıflandırılmış sayı: **80**.

Kapatılanlar:

- Firebase: `google-services.json` zaten `app.oracly` ve `oracly-7f613` içeriyordu. Test, kaldırılmış Gradle cümlesini arıyordu. Beklenti, release’in `app.oracly` kullanması ve karışık debug/release görevinin reddedilmesi olarak güncellendi. Kimlik gevşetilmedi.
- Yasal adresler: production ve `release_26112501` tanımları GitHub blob yerine `https://oracly-7f613.web.app/` altındaki gizlilik, koşullar ve veri silme sayfalarına alındı. Üç sayfa bu turda HTTP 200 döndü. Kahve V3 bayrağı çevrilmedi.
- Lisans: astronomia 1.1.1 MIT ve yerli kod yok. Test, `PUB_CACHE` boşken Windows pub önbelleğine bakmıyordu. Denetim aynı kaldı.
- Ana ekran: donmuş tasarım tekrarlayan devam kartını ve eski kozmik katmanı taşımıyor. Dört test bu sözleşmeye çekildi. Ekran geri alınmadı.

Kalan 80:

- Gerçek ürün kırığı olarak ayrılan yok. Yıldızname ve Tarot görsel tabanları piksel farkı. Yıldızname sonuç testlerinin bir bölümü, dispose sonrası Flutter sistem fontu geri çağrısı (`animation still running`) ile düşüyor. Bu bir taşma ölçümü değil. Kahve iniş golden’ı tek bir piksel farkı. Golden dosyaları yenilenmedi. FROZEN yorum motorlarına yazılmadı.

## Premium acknowledge

Kaynak sırası duruyor: kalıcı kanıt, sunucu doğrulama, hak kaydı, ancak ondan sonra Play acknowledge. Android ve `active` ve `acknowledgementPending` birlikte değilse acknowledge yok. Aynı token pending veya done iken yeniden kuyruğa girince sıfırlanmıyor. İstemci, yerel fişle Premium açmıyor. Release, uzak doğrulama `active` demeden hak yazmıyor. Debug override release’te yok.

Kalan gerçek risk: `runPremiumAckSweep` hiçbir route veya zamanlayıcıya bağlı değil. Süreç, hak kaydı ile outbox yazımı arasında ölürse ve kullanıcı üç gün içinde uygulamayı açmazsa Play iade penceresi duruyor. iOS bu Play yoluna girmez.

## Firestore emülatörü

BLOCKED. Repoda emülatöre bağlanan bir test yok. `firebase` komutu yok. `java` PATH’te yok. Yeni bir emülatör paketi kurulmadı.

## Cihaz

`com.example.oracly_new` süreç `12958`. Ana Sayfa, Luna, Keşfet, Günlük ve Profil açıldı. Geri ile ana ekrana dönüldü. Ana Sayfa seçili, yedi keşif görünür. Bu pencerede `AndroidRuntime` veya Flutter çökmesi yok. Kare süresi ölçülmedi. Gözle ayrı bir takılma kaydı yok. Bu, bütün cihazlarda sıfır çökme değildir.

## iOS

Gönderim yok. Ücretli build yok. IPA yok. Flutter motorunun kendi gizlilik bildirimi dosya zamanı ve açılış süresi nedenlerini taşır. Uygulama düzeyinde boş bir “veri toplamıyor” bildirimi yazılmadı: yayındaki gizlilik sayfası metin, görsel, satın alma bağı ve yapay zekâ iletimini anlatıyor. Sayfa hâlâ mücevher kaydını anıyor ve model sağlayıcısını adlandırmıyor. Üçüncü taraf yapay zekâ için ayrı izin cümlesi Product Owner metni olmadan uydurulmadı.

İnceleme notu, gönderilmedi: ORACLY yedi keşfi tek bir yansıma günlüğünde tutar. Okuma kesinlik iddia etmez. Premium sunucu doğrulamasından sonra açılır. Kahve V3, Android release tanımında yok, `tool/dart_defines.production.json` içinde duruyor. Çevrilmedi.

## Karar

| Karar | Sonuç |
|---|---|
| HOME MASTER V4 | APPROVED, FINAL, FROZEN |
| Android mağaza | NO-GO |
| iOS / App Store | NO-GO |

Android NO-GO: 80 test duruyor, Play `26112501` durumu doğrulanmadı, acknowledge sweep canlıya bağlı değil, gizlilik sayfası mücevher ve model boşluğunu taşıyor. iOS NO-GO: IPA yok, Xcode derlemesi yok, beslenme etiketi hukuk metni bekliyor, Kahve V3 tanım farkı duruyor.

---

# ORACLY — FINAL DEVELOPMENT QUEUE 11/11 — P8

Tarih: 26 Kasım 2026. Dizin: `C:\ORACLY\WORKSPACE`. Dal: `integrate/single-source-20261125`. HEAD: `a091749e`. Commit yok. Push yok. Bu blok güncel teslimdir. Aşağıdaki eski başlık `ORACLY_REVIEW_ACCESS_P0` ve HEAD `85512481` gecenin ilk kaydıdır; güncel karar değildir.

## Product Owner özeti

Uygulama mağazaya gönderilmeye hazır değil. Yerel kaynak çalışıyor, imzalı bir Android dosyası var, canlı yayın yok.

Ana ekran, onaylı referansla aynı iskeleti gösteriyor. Luna kırpımı, hero üzerindeki Konuş, Premium ikonu ve niyet düğmesinin dolgusu referanstan farklı. Görsel onay bekliyor.

Telefonda `com.example.oracly_new` açık ve ana ekran görünüyor. Süreç bu teslimde `26020` idi. Hot reload bu turda tamamlanamadı. Ekrandaki debug paket, imzalı AAB ile aynı kaynak diye doğrulanmadı. Eski attach oturumu duruyor. Veri silinmedi.

Yedi keşif kodda ve testlerin büyük bölümünde duruyor. Uçtan uca telefon turu yok. Yorum motorlarının prompt dosyaları `5c1090a0` ile satır sonu dışında aynı. Canlı model kalitesi bu kuyrukta yeniden ölçülmedi.

Satın alınmış falın reklamsız açılması yerel sözleşmede var. Canlı mağaza satın alması yok. Altı reklamın yerel kuralı duruyor: beş reklam hak yazmaz, altıncı doğrulanmış reklam bir kahve hakkı yazar. Canlı AdMob doluluk ve gerçek SSV yok. Premium acknowledge kaynakta sunucu kaydından sonra. Sweep canlıya bağlı değil. Mücevher yeni arayüzde zorunlu değil. Eski bakiye silinmedi. Finansal geçiş yapılmadı. Luna kısayollarında el falı ve yıldızname var. Niyet modeli çağırmaz.

Google Play’e yüklenecek nihai gönderim dosyası yok. Yerel imzalı AAB var ve mağaza adayı değildir. Backend canlıya alınmadı. iOS kaynak kimliği `app.oracly`. IPA yok.

## Nihai kararlar

| Karar | Sonuç |
|---|---|
| Yerel kaynak | NO-GO |
| Android debug, güncel kaynak | NO-GO |
| İmzalı yerel AAB | GO, yalnızca artifact |
| Backend production | NO-GO |
| Google Play | NO-GO |
| iOS kaynak | NO-GO |
| iOS build | NO-GO |
| App Store | NO-GO |

HOME MASTER V4 — PENDING OWNER APPROVAL. Mağaza GO’su yok.

## On bir görev

| Görev | Son durum | Kalan engel |
|---|---|---|
| 01 Ana ekran | PENDING OWNER APPROVAL | Referansla kırpım ve düğme farkı |
| 02 Premium acknowledge | PASS kaynakta, canlı NOT VERIFIED | Sweep zamanlayıcı yok |
| 03 İmza | PASS | Play upload sertifikası konsolda NOT VERIFIED |
| 04 Mücevher | PASS arayüz, geçiş BLOCKED | PO oranı yok, migrasyon yok |
| 05 Luna ve niyet | PASS kaynak ve birim test | Telefon turu yok |
| 06 Güvenlik | PASS yerel test, canlı NOT VERIFIED | Emülatör yok |
| 07 Derleme | PASS | Gradle uyarısı duruyor, yükseltilmedi |
| 08 Kalite | FAIL test ağacı | 88 Flutter testi duruyor |
| 09 iOS | NO-GO | Manifest, IPA, 4.3(b) kabulü yok |
| 10 Yayın adayı | NO-GO mağaza, AAB yerel GO | versionCode konsolda NOT VERIFIED |
| 11 Bu teslim | PASS rapor | Yayın yetkisi değil |

## Kanıt

Flutter, P5 sonrası kaynak değişmediği için: 7354 test, 7235 geçti, 88 kaldı, 31 atlandı. Backend: 4041 geçti, 2 atlandı. Firestore emülatörü NOT VERIFIED. Analyzer: 0 error, 3 FROZEN warning, 1999 info. Debug APK bu turda yeniden üretilmedi. Release AAB bu turda yeniden üretilmedi; hash duruyor.

AAB: `C:\ORACLY\WORKSPACE\build\app\outputs\bundle\release\app-release.aab`. SHA-256 `C3D334E82CA7BE537B1771964DB51CCA3DC806669779A32130CD24933A204ED0`. 139434341 bayt. `1.0.1` / `26112501`. Paket `app.oracly`. Sertifika `E7:89:56:1F:AC:94:0D:25:24:42:F9:8E:1D:6C:7D:BA:4E:EF:C0:BB:36:1F:17:CF:FF:F5:43:09:D6:00:7A:D5`. 64-bit LOAD en az 16384. Kaynak bu dosyadan sonra değişmedi.

Performans: release ölçümü yok. Debug `gfxinfo` 10 kareydi ve kullanılmadı. Bellek anı sızıntı kanıtı değil. 30 dk yok. Bu oturumda crash veya ANR görülmedi. Bu, bütün cihazlarda sıfır crash değildir.

Güvenlik dalları duruyor. FROZEN prompt farkı yok. Reviewer kodu yazılmadı. Canlı Review Access NOT VERIFIED.

## Sizin sıranız

1. Ana ekranı scrcpy ile görün ve onaylayın ya da farkı söyleyin.
2. Mücevher bakiyesinin akıbetine karar verin. Migrasyon yapılmadı.
3. iOS Kahve V3 define farkına karar verin. Çevrilmedi.
4. Gizlilik metnindeki mücevher cümlesini ve yapay zekâ izin cümlesini onaylayın.
5. Play Console’da `26112501` kullanıldı mı bakın. Kullanıldıysa yeni kod gerekir. Bu turda seçilmedi.
6. Ancak ondan sonra QA backend, canlı reviewer, satın alma ve SSV. Bunlar bu kuyrukta yapılmadı.
7. Play yüklemesi, Codemagic, TestFlight ve App Store ayrı onaydır. Yapılmadı.

Rollback, ileride: trafik eski revision’a döner. Hak, defter ve günlük silinmez. Canlı revision bu turda okunmadı. Gerçek rollback yok.

Yeni kuyruk yok.

---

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

## Son doğrulama ve cihaz — 26 Kasım 2026

HEAD `a091749eccc672890e96346b45a89f85418f20e0`, dal `integrate/single-source-20261125`. Takip edilen kirli dosya yalnızca `android/app/build.gradle.kts`: debug derlemesi, eksik yükleme anahtarı yüzünden durmasın diye anahtar denetimi release görevine alındı. Commit edilmedi. Güvenlik dalları duruyor: `safety/review-night-20261126` `ddf27d1d`, `safety/workspace-coffee-20261126` `2a88d67d`.

`release/android-26112501` ucu `59682fae`. HEAD’te olmayan dört commit dokümantasyon, sürüm satırı ve Review Access jetonu. Jeton dosyası, sağlayıcı, testi, `tool/dart_defines.release_26112501.json` ve yayın notu HEAD ile aynı içeriğe sahip. Sürüm her iki tarafta `1.0.1+26112501`. HEAD’in pubspec’i splash ve free-fortune varlık klasörlerini de listeler. `google-play-acknowledge.ts`, `ack-outbox.ts`, `ack-recovery.ts`, `ritual-reward-ads.ts` ve `fortune-access-gate.ts` HEAD’te yok. Bunlar yayın dalının yeni işi değil; `3fecf80b` dağıtımdaki v13 backend’i geri alırken çıktı. Play doğrulama `google-play.ts` ve paket kaydı `fortune-pack-store.ts` içinde duruyor.

Yedi motorun prompt kaynakları `5c1090a0` ile satır sonu dışında aynı: tarot, narrative tarot, coffee, dream, palm, astrology, yıldızname, soulmate. Dosyalara yazılmadı.

55 golden PNG `test/goldens` ve `test/features/coffee/goldens` altında. pubspec onları paketlemez. HEAD’te kendi kopyaları var; kahve güvenlik commit’indeki farklı baytlar ürün ikilisi için gerekli değil. Üzerine yazılmadı.

Flutter 3.50.0, Gradle sarmalayıcı 9.1.0, Android Gradle Plugin 9.0.1. Flutter’ın AGP 9.0 aralığı Gradle 9.1.0 ile uyumlu. Flutter yine de genel alt sınır olarak 9.3.1 istiyor. Sarmalayıcı yükseltilmedi. Derleme `--android-skip-build-dependency-validation` ile geçti.

P0 debug oturumu kapatıldı. Yeni APK kurulmadı: `com.example.oracly_new` imzası uyuşmadı (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`). Flutter eski sürümü kaldırmaya başladı; süreç uygulama kalkmadan durduruldu. `pm path` paketi yerinde görüyor. Veri silinmedi. Hot reload WORKSPACE’e bağlı değil çünkü oturum açık bırakılmadı. Güncel ana ekran telefonda yok. Yeni ekran görüntüsü kaydedilmedi.

P1C başlatılmadı. Push ve deploy yok.

## İmza, Gradle ve satın alma bütünlüğü — 26 Kasım 2026

HEAD `a091749eccc672890e96346b45a89f85418f20e0`. Yeni dal, worktree, imza anahtarı, kaldırma, veri silme, push ve mağaza gönderimi yok.

### İmza uyuşmazlığı — PASS

Telefondaki `com.example.oracly_new` tabanı, WORKSPACE `app-debug.apk`, P0 `app-debug.apk` ve `%USERPROFILE%\.android\debug.keystore` (`androiddebugkey`) aynı Android debug sertifikasını taşıyor. SHA-256 `c3ba7fe5e724eb95ab36c17e96cd679cf8427ef7c032ff86a4a321cc50651b02`. Üç APK v2, tek imza, `versionCode` 26112501, `versionName` 1.0.1. Debug anahtar bulundu. Yeni anahtar üretilmedi. `adb install -r` mevcut paketin üzerine geçti. `firstInstallTime` 26 Kasım 2026 13:38, `lastUpdateTime` 13:43. `pm clear` ve `adb uninstall` yok. Paket kimliği değişmedi. Önceki `INSTALL_FAILED_UPDATE_INCOMPATIBLE` bu sertifika farkından gelmiyor; aynı APK sonradan yerinde kuruldu.

### Release upload key — BLOCKED

`android/key.properties` içindeki `storeFile` yolu `C:\OraclyKeys\oracly-upload-key.jks`. Dosya yok. Yeni upload anahtarı oluşturulmadı. Parola rapora yazılmadı. Debug derlemesi bu dosya olmadan yapılandırılıyor. Release `signingConfig` yalnızca dosya varken bağlanıyor. Bu çalışma kopyasında `oracly.debugApplicationId` durduğu için `:app:assembleRelease` yapılandırma anında `The local debug applicationId override cannot be used for release tasks.` ile duruyor. Release APK oluşmadı. Eksik anahtar denetiminin kendisi bu görevde ayrıca çalıştırılmadı: debug paket kimliği kapatılırsa üretim paket kimliğine geçersiz imzalı bir release çıkabilirdi. Upload key ile debug key aynı değildir. Upload key yerinde değil.

### Gradle — PASS

Önceki yayın dalı `release/android-26112501` sarmalayıcıyı Gradle 9.1.0, AGP 9.0.1 ve Kotlin 2.3.20 ile bırakmış. Flutter 3.50.0 sert alt sınırları Gradle 9.3.1, AGP 9.1.1, Kotlin 2.4.10. Uyarı eşikleri Gradle 9.5.0, AGP 9.3.1, Kotlin 2.4.20. Sarmalayıcı 9.3.1, AGP 9.1.1 oldu. Kotlin eklenti satırı 2.3.20 kaldı; doğrulayıcı 2.4.10 görüp 2.4.20 için uyardı. Yeni SDK kurulmadı. `flutter build apk --debug` atlama bayrağı olmadan bitti: `build\app\outputs\flutter-apk\app-debug.apk`. Uyarılar duruyor, derlemeyi kesmiyor. Release imzası gevşetilmedi.

### Server-first acknowledge

`qa/billing-pending-resolution-20261024` ucu `e089745b894889a846c49af347c659c40068c5b2`. `qa/premium-server-ack-20261026` ucu `3bfa02c85785efdc4dec3ffeb611f45b7be0e1cb`. İkisi de HEAD’in atası değil. `google-play-acknowledge.ts`, `ack-outbox.ts` ve `ritual-reward-ads.ts` `3fecf80b` ile v13 kaynağına dönüşte çıktı. Eski dosyalar geri konmadı. İkinci satın alma yığını eklenmedi.

Tüketilebilir fal paketleri — PASS. `fulfillFortunePack` krediyi yazar, ardından Play consume çağırır. `purchaseState` 2 kredi vermez. Aynı mağaza anahtarı ikinci paket açmaz. Hesap etiketi uyuşmazsa reddeder. Consume askıda kalırsa kredi durur. İstemci `complete` çağrısı doğrulamadan sonra yapılır. `fortune-pack-fulfillment.test.ts` 6 test geçti.

Premium Play acknowledge — FAIL. Güncel backend’de `acknowledgementState` ve `:acknowledge` yok. Outbox, zamanlanmış sweep ve abonelik acknowledge’i v13’te yok. İstemci, kurtarma kimliğini yerel olarak yazdıktan sonra `completePurchase` çağırır; sunucu entitlement kaydından önce. Cihaz Premium vermez. Sunucu `claim()` başarısız olursa sessiz hak yazmaz. Bu sıra mevcut kurtarma testlerinin sözleşmesi. Eski outbox’ı geri koymak ikinci bir satın alma yolu olurdu. Değiştirilmedi.

Restore, ağ kesintisinde fal kredisi ve satın alınmış falın reklamsız yolu tüketilebilir kayıtta duruyor. Gerçek mağaza satın alması yapılmadı. Mock başarı canlı mağaza başarısı değildir.

### Testler — PASS

Yerel, mağazaya bağlanmadan:

| Küme | Sonuç |
|---|---|
| `billing.test.ts` | 67 geçti |
| `ritual-daily-quota.test.ts` | 11 geçti |
| `ritual-reward-ssv.test.ts` | 8 geçti |
| `fortune-pack-fulfillment.test.ts` | 6 geçti |
| `rewarded-ads.test.ts` | 3 geçti |
| Backend typecheck ve build | geçti |
| Flutter satın alma, kurtarma, fal erişimi | 91 geçti |

P1B altı reklam ve günlük kota aynı çalıştırmada geçti. `grantsCredit` ve `serverSixStepReady` değiştirilmedi.

### Telefon — PASS

TECNO KN8, `1700848656001190`, `com.example.oracly_new` açık ve önde. Ana ekranda tek Luna başlığı (`LUNA’YLA KONUŞ`), niyet sorusu, sekiz niyet, yedi keşif kartı (Kahve, El, Astroloji, Yıldızname, Ruh Eşi, Tarot, Rüya), Premium, Bugünün İzi, Keşif Günlüğü ve alt gezinme görüldü. Görüntü `artifacts/device-workspace-home.png`. `flutter attach -d 1700848656001190` WORKSPACE kaynağına bağlı ve açık bırakıldı. VM servisi `127.0.0.1:56851`.

### Kalan engeller

- Upload keystore yok. İmzalı release BLOCKED.
- Premium abonelikte sunucu acknowledge / outbox / sweep yok. FAIL, kod değişmedi.
- Flutter bir sonraki alt sınır için Gradle 9.5.0, AGP 9.3.1 ve Kotlin 2.4.20 uyarısı veriyor. Bugünkü debug derlemesi bunlara takılmadı.
- P1C başlatılmadı. Push ve deploy yok.

## Home Master V4 — görsel uygulama, 26 Kasım 2026

Onaylı referans `artifacts/home-master-v4-approved-reference.png.png`. Bu bir final veya frozen ilan değildir. Product Owner cihaz görüntüsünü henüz onaylamadı.

### Değişen dosyalar

- `lib/features/home/master/home_master_body.dart`
- `lib/features/home/master/home_master_composition.dart`
- `lib/features/home/master/home_master_page.dart`
- `lib/features/home/master/home_master_duo.dart`
- `lib/features/home/reference/home_reference_or_flagship.dart`
- `lib/features/home/reference/home_reference_or_flagship_copy.dart`
- `lib/features/home/reference/home_reference_or_flagship_cta.dart`
- `lib/features/home/reference/home_reference_module_grid.dart`
- `lib/features/home/theme/home_ritual_visuals.dart`
- `lib/features/intent_engine/widgets/intent_picker.dart`
- `lib/features/intent_engine/widgets/intent_recommendation_view.dart`
- `test/features/home/home_oracle_next_action_responsive_test.dart`

Gradle, AGP ve imza düzeltmeleri duruyor. Yorum motorları, Luna promptu, satın alma ve P1B’ye dokunulmadı.

### Kaydırma

Kök neden, sığdırılmış ızgaranın duo ile bittiğini varsaymasıydı. Duo’nun altında ikinci bir alt boşluk, günlük mesaj, ikinci kahraman plakası (`HomeMasterPriority`) ve `HomeOracleNextActionCard` vardı. Bu bloklar kaydırınca ikinci bir Luna görseli ve “İyi günler” selamını açıyordu. Ana sütundan çıkarıldı. Günlük kart çekme Bugünün İzi’nde, günlük ekranı Keşif Günlüğü’nde duruyor. Tanışma kartı ve reklam şeridi kendi koşullarında duruyor.

### Görsel

Ana zemin derin gece moruna çekildi. Öğleden sonra yıkamasının gri-mavi örtüsü azaltıldı. Luna kartı `splash_oracle_awakening.webp` ile yüzü sağda bırakacak hizada. Başlık solda, Konuş sağ altta, ince altın çerçeveli. Niyet seç altın dolgulu, Şimdi değil ayrı. Keşfet solda, Tümünü Gör sağda. Rüya kartı iki kare sıradan daha alçak. Bugünün İzi ve Keşif Günlüğü farklı ikonlarla yan yana. Yedi keşif orijinal assetleriyle duruyor. Dosyaların üzerine yazılmadı.

### Kalan farklar

Referans başlığı iki satır. Telefonda başlık tek satır okunuyor. Premium ikonu taç değil, mevcut üyelik ikonu. Konuş çerçevesi referanstaki kadar belirgin durmuyor. Seçili niyet satırı referansta yok; mevcut dilde sarıyor, yeni bir motor yok. Alt gezinme mevcut beş sekme. Bu ekran final ilan edilmedi.

### Test

Home, niyet ve gezinme testleri 61 geçti. Analyzer dokunulan dosyalarda yeni error vermedi. `material.dart` info kayıtları duruyor; `package:material_ui` geçişi yapılmadı.

### Cihaz

`com.example.oracly_new` önde, ana ekran açık. Görüntü `artifacts/home-master-v4-actual-device.png`. `flutter attach` WORKSPACE’e bağlı. Yeni APK üretilmedi. P1C, push ve deploy yok.

## FINAL DEVELOPMENT QUEUE 02/11 — Premium server-first acknowledge

Ana ekran dosyalarına bu turda dokunulmadı. Home Master V4 final ilan edilmedi.

### Kök neden — PASS

Android Premium akışında istemci, kurtarma kanıtını yazdıktan hemen sonra `completePurchase` çağırıyordu. `in_app_purchase_android` bu çağrıyı Play `acknowledgePurchase` olarak uyguluyor. Sunucu `POST /v1/billing/verify` içinde hakkı `claim` ile yazıyor, fakat acknowledge çağırmıyordu. Acknowledge, entitlement kaydından önce gerçekleşebiliyordu. İstemci yerel kanıtla kendi başına Premium açmıyordu; açık, Play acknowledge zamanındaydı.

### Git geçmişi — PASS

`qa/billing-pending-resolution-20261024` (`e089745b`) ve `qa/premium-server-ack-20261026` (`3bfa02c8`) salt okundu. Acknowledge `fca6f408`, outbox `6cd72ee0`, kuyruk/sweep `e089745b`, istemcide doğrulama sonrası acknowledge `0318a147` ile gelmişti. Bu dosyalar HEAD’in atası değil. `3fecf80b` v13 backend’i geri yüklerken `ack-outbox.ts`, billing acknowledge ve iç retry rotasını çıkardı. Eski `billing.ts` geri konmadı. Davranış, bugünkü `google-play.ts` ve `fortune-pack-store.ts` üzerine yeniden bağlandı.

### Yeni sıra

1. Play satın almayı bildirir.
2. İstemci kurtarma kanıtını yazar ve Android’de `completePurchase` çağırmaz.
3. İstemci mevcut `/v1/billing/verify` yoluna gider.
4. Sunucu token’ı Play ile doğrular, ürünü ve durumu okur, sahipliği `claim` ile yazar.
5. `claim` başarılıysa ve Play `acknowledgementState` hâlâ bekliyorsa sunucu `:acknowledge` çağırır.
6. Acknowledge geçici olarak düşerse hak silinmez; iş outbox’ta kalır.
7. Sunucu `active` dönerse istemci tuttuğu Android işlemini tamamlar.
8. Doğrulama pending veya hata ise istemci acknowledge etmez, kanıt durur, sahte Premium gösterilmez.

iOS StoreKit tamamlama bu beklemeye alınmadı. Tüketilebilir fal paketleri kendi consume yolunda kaldı.

### Resmi süre — PASS

Google’ın güncel belgesi: satın alma `PURCHASED` olduktan sonra üç gün içinde acknowledge edilmezse Play iade edip hakkı kaldırır. Pending süre bu saati başlatmaz. Yenileme yeni token üretmiyorsa yeniden acknowledge istemez; ilk satın alma, plan değişimi ve yeniden abonelik ister. Kaynak: developer.android.com/google/play/billing/integrate. Retry en fazla 8 deneme, 5 dakikadan başlayıp ikiye katlanan ve 6 saatte duran bekleme, 72 saatte kapanış. Kalıcı Play hatası ve iptal/süre sonu acknowledge edilmez. Kapanan iş entitlement’ı silmez.

### Outbox — PASS

`billingAckOutbox`. Belge kimliği token’ın SHA-256 özeti. Token yalnızca retry için saklanır, loglanmaz. Aynı iş ikinci kez açılmaz. `entitlementDurableRequired` ve `FIREBASE_PROJECT_ID` varken mevcut Firestore kullanılır. Aksi halde süreç içi bellek kullanılır; yeniden başlatmada o kuyruk düşer, sonraki verify aynı işi yeniden kurar. Yeni veritabanı yok.

`claim` ile outbox arasına kalan pencere: süreç tam o anda ölürse ve istemci bir daha verify çağırmazsa iş oluşmaz. İstemci uygulamayı açınca reconcile verify’ı bunu kapatır. Kullanıcı üç gün hiç açmazsa Play iade edebilir. Bu pencere için yeni bir webhook eklenmedi.

### Retry — PASS

Başarısız acknowledge aynı verify’ın tekrarında ve `runPremiumAckSweep` ile denenir. Süre dolunca, kalıcı hatada, iptalde ve zaten acknowledge edilmiş işlemde iş kapanır.

### Sweep — BLOCKED

Fonksiyon ve testleri var. HEAD’de eski `billing-task-auth` ve acknowledge kuyruğu yok. Yeni Cloud Tasks, scheduler, Cloud Run veya IAM açılmadı. Gözetimsiz tarama canlıda bağlı değil. Uygulama açılışındaki verify, üç gün içinde gelen kullanıcı için retry’dır.

### Eski istemci — PASS

Yayındaki istemci acknowledge’i erken yapabilir. Yeni sunucu, Play zaten acknowledge etmiş olsa da hakkı ancak doğrulanmış sahip ve aktif durum için yazar. Yalnızca acknowledge edilmiş diye Premium verilmez. Güvenlik kontrolü kaldırılmadı.

### Android / iOS — PASS / NOT VERIFIED

Android ve iOS yerelde ayrıldı. iOS’a Play acknowledge uygulanmadı. Canlı StoreKit ve canlı Play satın alması yapılmadı: NOT VERIFIED.

### P1B ve fal paketleri — PASS

Reklam kodu ve fal consume sırası değişmedi. `ritual-daily-quota` 11, `ritual-reward-ssv` 8, `rewarded-ads` 3, `fortune-pack-fulfillment` 6 geçti. Flutter fal kurtarma, erişim ve seçim testleri geçti. `fortuneSelectionCovers` duruyor.

### Testler — PASS

`backend/tests/premium-play-ack.test.ts` 14 geçti. Kapsam: entitlement yokken acknowledge yok, claim sonrası acknowledge, geçici acknowledge hatası ve sweep ile kurtarma, pending, pending sonrası aktif, iptal, zaten acknowledge, başka kullanıcı, eşzamanlı ikinci hak yok, mükerrer iş, depolama hatasında acknowledge yok, iOS’ta Play çağrısı yok, 72 saat sonra kapanışın hakkı silmemesi.

`billing.test.ts` 67 geçti. Backend typecheck ve `npm run build` geçti.

Flutter: yeni server-first test 3, orphaned recovery (sözleşme acknowledge’i doğrulamadan sonraya aldığı için güncellendi), iOS StoreKit işlemleri, honesty, transient verify ve fal erişim testleri geçti. Eski “önce persist sonra hemen complete” beklentisi, erken acknowledge’i sürdürdüğü için değiştirildi; assert tek başına çevrilmedi, finish ancak `finishVerifiedAndroid` veya aktif verify sonrasında bekleniyor.

### Canlıya geçiş

Deploy yapılmadı. Bayrak çevrilmedi. Finansal kayıt silinmedi.

Gerekli olan mevcut sıranın kendisi: bu backend’i mevcut Cloud Run servisine almak, Play kimliği için duran `googlePlayCredentials` veya ADC’yi korumak, dayanıklı entitlement açıksa aynı Firebase projesinin `billingAckOutbox` yazmasına izin vermek. Yeni ortam değişkeni yok. Yeni istemci, Android `completePurchase` gecikmesini taşır. Eski istemci verify sözleşmesiyle çalışır. Geri dönüş: settle çağrısını geri almak yazılmış hakları silmez; acknowledge düşmüş işlemler sonraki verify ile sürer.

Deploy sonrası doğrulama lisanslı bir test satın alması ister. O yapılmadı.

### Kalan

Canlı Play satın alması NOT VERIFIED. Canlı iOS NOT VERIFIED. Gözetimsiz sweep BLOCKED. Üç gün hiç açılmayan ve sunucunun acknowledge’i yazamadan düştüğü işlem Play tarafından iade edilebilir. Cihazda hot reload yapılmadı; önceki `flutter attach` oturumu bu turda ayakta değildi. Gerçek satın alma başlatılmadı.

Sıradaki kuyruk maddesi bu talimatta adı verilmediği için yeni bir işe geçilmedi.

## FINAL DEVELOPMENT QUEUE 03/11 — Release signing recovery

Home Master V4 ve 02/11 satın alma dosyalarına dokunulmadı. Yeni anahtar üretilmedi. Parola, private key ve reviewer kodu yazılmadı.

### Upload key — PASS

`C:\OraclyKeys` yok. Anahtar orada kaybolmamış; `C:\ORACLY\oracly-upload-key.jks` duruyor (28 Ağustos 2026, 2744 bayt). Alias `oracly`, PrivateKeyEntry, 2048-bit RSA, geçerlilik 28 Ağustos 2026 – 13 Ocak 2054. SHA-256 `E7:89:56:1F:AC:94:0D:25:24:42:F9:8E:1D:6C:7D:BA:4E:EF:C0:BB:36:1F:17:CF:FF:F5:43:09:D6:00:7A:D5`. Bu, `docs/RELEASE_LEDGER.md` içindeki upload sertifikası ve `C:\ORACLY\RELEASE_26112501\ORACLY-1.0.1-26112501.aab` içindeki `META-INF/ORACLY.RSA` ile aynı. Eski AAB SHA-256 hâlâ `8437c57c18ffe33f7b5490bb02e8fb19e915ae067dc5ac89969c7d7fcdc284c5`; dosya değiştirilmedi. `jarsigner -verify` jar verified.

Gitignored `android/key.properties` içindeki `storeFile` bu gerçek yola alındı. Anahtar kopyalanmadı. `*.jks` ve `key.properties` ignore’da.

### Play Console — NOT VERIFIED

Konsola girilmedi. Upload key reset başlatılmadı. Yerel AAB ve defter upload sertifikasını doğrular. Play App Signing sertifikası ayrıdır; defter onu ayrıca istiyor ve bu turda görülmedi.

### Debug ve release — PASS

Debug anahtar `%USERPROFILE%\.android\debug.keystore` duruyor. Yeni debug APK paketi `com.example.oracly_new`, sürüm 1.0.1 / 26112501, imza SHA-256 `c3ba7fe5e724eb95ab36c17e96cd679cf8427ef7c032ff86a4a321cc50651b02`. Upload sertifikasından farklı. `flutter build apk --debug` dependency bypass olmadan geçti. Gradle 9.3.1 ve AGP 9.1.1 duruyor.

Kök neden: `oracly.debugApplicationId` `defaultConfig` içine yazılıyordu ve release görevi bu yüzden daha başlarken düşüyordu. Release-only çağrı artık `app.oracly` kullanıyor. Debug görevi override’ı koruyor. Debug ile release aynı çağrıda istenirse eski ret duruyor. Eksik keystore ile `bundleRelease` `Release keystore not found` ile durdu; yol geri alındı. Release, debug imzasına düşmüyor.

### Doğrulama AAB — PASS, mağaza adayı değil

`C:\ORACLY\WORKSPACE\build\app\outputs\bundle\release\app-release.aab`

SHA-256 `12bcbc5d5c452876ab0efb24b8cf77134d4defb2117c96274f19bf0ab383adca`. 139400334 bayt. Paket `app.oracly`, versionName 1.0.1, versionCode 26112501. Aynı upload sertifikası. `jarsigner` jar verified. Flutter 3.50.0, Gradle 9.3.1, AGP 9.1.1. Kaynak HEAD `a091749e` artı commit edilmemiş çalışma ağacı. `com.example.oracly_new` ikili içinde yok. Production API hostu var. `127.0.0.1` ve `localhost` ayrı Dart simgeleri olarak geçiyor; `http://127.0.0.1` yapılandırması değil. Manifest debuggable değil.

Bu dosya imza kanıtıdır. P1C bitmediği ve ağaç birleşmediği için Play adayı değildir. 26112501’in konsola yüklenip yüklenmediği NOT VERIFIED; 25 Kasım belgesi yüklenmedi diyor. Yeni sürüm numarası verilmedi. Play’e yüklenmedi.

### iOS — PASS / NOT VERIFIED

`codemagic.yaml` içindeki `ios-release` ve bundle `app.oracly` duruyor. Sertifika, profil ve secret değişmedi. Ücretli Mac build yok. Canlı iOS imza sonucu P6’ya kaldı.

### Regresyon

Premium server-first test 3 geçti. Home tekrar gezinme geçti. `home_navigation_scroll_test` içindeki palm açılışı FAIL: `PalmReferenceBody` `AppConfig.initialize()` öncesinde okuyor. Bu imza değişikliğinden gelmiyor; home ve palm dosyalarına dokunulmadı.

### Kalan

Product Owner Play Console’da upload sertifikasının bu SHA-256 ile aynı olduğunu görmeli. App Signing sertifikası hâlâ ayrı. `C:\OraclyKeys` boş; anahtarın tek bulunan kopyası `C:\ORACLY\oracly-upload-key.jks`. Şifreli yedek hâlâ belgede yok. Anahtar reset’i başlatılmadı. Telefon verisi silinmedi.

## FINAL DEVELOPMENT QUEUE 04/11 — P1C Gem economy retirement

Yeni kullanıcı deneyiminde mücevher zorunlu değil. Eski defter, bakiyeler ve eski istemci yolu duruyor. Gerçek migrasyon yapılmadı. Finansal geçiş tamamlandı denmez.

### Önceki durum — PASS

`GemEconomy.surfaced` zaten false. Ana ekran mücevher bandı yok. İstemci Deep Tarot fiyatı 0; bir kart ücretsiz, birden fazla kart Premium veya sunucu pass. Cüzdan, defter ve endpointler kaynakta duruyor. Sunucu varsayılanı `legacy_gems` idi: Premium kullanıcı da `/v1/ai/complete` içinde 20 mücevher düşebiliyordu.

### Aktif arayüz — PASS

Mücevher kapsülü `keepForTarot` ile yeniden açılamaz. Satın alma, kazanma ve harcama ekranları `surfaced == false` iken kapalı. HOME MASTER V4’e mücevher kartı eklenmedi. Paywall silinmedi.

### Deep Tarot — PASS (yerel kural), canlı bayrak NOT VERIFIED

`admitDeepTarot`: aktif Premium, legacy modda da mücevher yoluna girmez. Üye olmayan eski istemci `legacy` kalır ve mevcut 20 mücevher debiti durur. Bir kart hâlâ `skip`. `DEEP_TAROT_ACCESS_MODE` değiştirilmedi. `floor(bakiye/20)` dönüşümü çalıştırılmadı. Yeni istemci ücretsiz gösterip sonuçta mücevher düşürmez: Premium okuma debit yapmaz, üye olmayan Deep Tarot istemcide Premium sayfasına gider.

### Yedi keşif

| Keşif | Ücretsiz | Paket | Premium | Reklam | Reviewer | Eski mücevher |
|---|---|---|---|---|---|---|
| Kahve | Günlük kota | Satın alınan hak | Kota mücevherden ayrı | 6. doğrulanmış reklam 1 hak | Mevcut kapı | Dönüşüm yok |
| El | Günlük kota | Satın alınan hak | Kota mücevherden ayrı | Kendi 6 reklamı yok | Mevcut kapı | Dönüşüm yok |
| Astroloji | Günlük kota | Ayrı ürün kararı yok | Genişletilmedi | Mücevher değil | Mevcut kapı | Dönüşüm yok |
| Yıldızname | Mevcut ücretsiz keşif | Yeni fiyat yok | Genişletilmedi | Yok | Mevcut kapı | Dönüşüm yok |
| Ruh eşi | Yok | Yok | Sunucu Premium kapısı | Yok | Reviewer Premium sayılmaz | Yok |
| Tarot | Tek kart | Yok | Deep Tarot | Yok | Reviewer debit yapmaz | Eski istemci 20 |
| Rüya | Günlük kota | Ayrı ürün kararı yok | Genişletilmedi | Mücevher değil | Mevcut kapı | Dönüşüm yok |

Yeni fiyat, ürün kimliği ve kota üretilmedi.

### Tarot settle — PASS

Maliyet 0 veya null ise istemci `settleTarot` çağırmaz. Premium sunucu yolu `admitPaidTarot` açmaz. Üye olmayan legacy istek aynı idempotent debit anahtarını kullanır. İkinci tarot motoru yok.

### P1B ve Premium acknowledge — PASS

Bu turda reklam birimi, SSV ve acknowledge kodu değişmedi. `ritual-reward-ssv` ve `ritual-daily-quota` bu kaynakta yeniden geçti. Premium ack Flutter testi 3 geçti. iOS StoreKit yolu ayrı.

### Eski istemci ve kayıtlar — PASS / migrasyon BLOCKED

Bakiye sıfırlanmadı. Defter yazılmadı. Yeni cüzdan yok. Eski üye olmayan uygulama legacy debiti kullanmaya devam eder. Kullanılmamış bakiyenin fal hakkına çevrilmesi Product Owner kararıdır. Taslak kod `deep-tarot-pass-migration.ts` duruyor ve çalıştırılmadı.

### Test

Backend: `deep-tarot-premium-no-gem` 3, `tarot-billing-gate`, `ritual-reward-ssv`, `ritual-daily-quota` birlikte 34 geçti. `tsc --noEmit` geçti. Flutter: `tarot_premium_economy_test` 5 ve `premium_server_first_ack_test` 3 geçti. Canlı Firestore, gerçek satın alma ve gerçek reklam yok.

### Cihaz — NOT VERIFIED

Bu turda bağlı Flutter oturumu yoktu. Hot reload yapılmadı. Satın alma, reklam ve veri silme yok.

### Yayın

Deploy yok. Bayrak değişmedi. Sıra: eski istemci legacy modda kalır, yeni istemci Premium/pass kullanır, P1B ve acknowledge durur, bakiye dönüşümü PO onayından sonra dry-run ile ayrıdır. Geri dönüş: Premium debit atlamasını geri almak yeter; defter bu turda yazılmadığı için finansal rollback gerekmez.

### Product Owner

Kalan bakiyenin Deep Tarot pass karşılığı onaylanmadan dönüşüm çalışmaz. Mevcut taslak oran `floor(bakiye/20)` varsayılan olarak açılmadı. Sıradaki kuyruk maddesi mesajda yok; uydurulmadı.

## FINAL DEVELOPMENT QUEUE 05/11 — P2 Luna, Intent ve keşif

Sekiz niyet ve eşleşmeler duruyor. Yeni niyet motoru, ikinci günlük ve yeni Luna motoru yok. HOME MASTER V4 kartı yeniden çizilmedi. FROZEN yorum motorlarına dokunulmadı.

### Niyet — PASS

`IntentEngine.pairs` aynı: Aşk→Ruh Eşi/Tarot, Huzur→Kahve/Rüya, Gelecek→Astroloji/Yıldızname, Kararsızlık→Tarot/Yıldızname, Kendini keşfetme→El/Yıldızname, Yeni başlangıç→Tarot/Kahve, Rüyalar→Rüya/Tarot, Açık→Kahve/El. Öneri yerel ve deterministik. Seçim, atlama, değiştirme ve silme mevcut store’da. Hesap sahibi uyuşmazsa kayıt boş döner. `intent_engine_test` 5 ve `intent_home_test` bu turda geçti.

### Luna kısayolları — PASS

Yatay şeride El Falı ve Yıldızname eklendi. Yedi keşif `OraclyFeatureNavigation.open` ile kendi ekranına gider. Hepsi aynı anda zorunlu gösterilmez; şerit kayar. Yeni sohbet motoru ve sistem promptu yok. `or_v1` ve `or_v2` kısayol testleri 7 ikon ve El Falı / Yıldızname metnini doğruladı.

### Yarım kalan keşif — PASS, oturum devamı sınırlı

Başlangıçta o keşfin mevcut günlük kimlikleri `baseline` olarak saklanır. Aynı gün daha eski bir kayıt, yeni başlamış keşfi bitmiş saymaz. Yeni günlük kimliği gelince biter. Kimliği olmayan eski kayıtlar gün karşılaştırmasında kalır. Devam metni artık “yarım falı sürdürür” demez; aynı girişe dönüşü söyler. Keşiflerin kendi oturumları varsa onlar durur. Yeni global işlem motoru yok.

### Günlük ve Bugünün İzi — PASS (mevcut), otomatik yazım yok

İkinci günlük yok. Niyet izi yalnızca kullanıcı dokunursa ve o günün düşüncesi boşsa yazılır; dolu notun üzerine yazılmaz. Günlük kart üretimi değişmedi.

### Hesap ve gizlilik — PASS (yerel kayıt)

Store testi hesap değişiminde niyeti göstermez. Silme `IntentStore.key` ile mevcut wipe listesinde. Niyet seçimi model çağrısı açmaz; Luna notu niyet seçilmeden boştur. Geç gelen ağ yanıtının yanlış hesaba yazılması bu turda yeniden koşulmadı: NOT VERIFIED.

### Yedi yolculuk — kısmi

Eşleşme ve kapı testleri geçti. Kahve, el, astroloji, yıldızname, ruh eşi, tarot ve rüya için sonuç ekranından Luna’ya ve günlüğe kadar widget yolculuğu bu turda pompalanmadı: NOT VERIFIED. Öneri bir hakkı tüketmez; ödeme ve reklam kodu değişmedi.

### Test

Intent engine, intent home, intent journey, Luna v1 ve Luna v2 birlikte 35 geçti. Home tekrar gezinme aynı çağrıda geçti. Backend bu turda değişmedi; typecheck yeniden koşulmadı. Canlı model ve mağaza yok.

### Cihaz — NOT VERIFIED

Bağlı Flutter oturumu yoktu. Hot reload yapılmadı. Satın alma, reklam ve veri silme yok.

### Apple 4.3(b) kanıtı — garanti değil

Niyet, kullanıcının seçtiği sekiz kapıdan birini ve alternatifini yerelde önerir; tahmin veya tanı üretmez. Luna şeridi yedi keşfin girişine gider. Sonuç paylaşımı kullanıcının mevcut Luna kontrolündedir; niyet seçimi mesaj göndermez. Önceki gün açılan kapı ertesi gün aynı giriş olarak durur. Günlük notu kullanıcı yazarsa kalır. Kabul garantisi yok.

### Kalan

Eski niyet kayıtlarında günlük kimliği yoktur. Her keşfin yarım oturumu kendi ekranındadır; niyet katmanı yalnızca girişe döner. Yedi sonucun Luna ve günlük bağının canlı cihaz turu yapılmadı. Sıradaki kuyruk maddesi mesajda yok.

## FINAL DEVELOPMENT QUEUE 06/11 — P3 Güvenlik

Yayın hazır değil. Canlı Cloud Run, Firestore emülatörü ve telefon bu turda doğrulanmadı. Yeni servis, kuyruk, anahtar ve debug bypass yok. FROZEN motorlar, HOME MASTER V4, P1B, P1C, acknowledge ve imza duruyor.

### SEC-06-01 — Günlük ekranı, hesap değişimi — PASS (yerel), ürün kodu değişmedi

Önceki raporda günlük ekranının eski hesabı kısa süre gösterebileceği açıktı. Yeniden üretim: hesap dönemi artınca yükleme bitmeden önceki başlık ekranda kalmıyor. `discovery_journal_test` içindeki yeni widget testi bunu kilitler ve geçti. Ekran dosyası geri alındı; davranış zaten yükleme durumunda eski satırı tutmuyordu.

### Bu turda kapanan kritik ürün kusuru yok

Auth bypass production/staging kilidinde kapalı (`config.ts`: locked iken `devAuthBypass` ve `appCheckBypass` false, App Check zorunlu). Worker `verifyTask` başarısızsa 401. İstemci Firestore kuralları deny-all. Bu kurallar Admin SDK’yı kapsamaz. Emülatör yok: Firebase CLI makinede yok. Kurallar dosyası okundu, emülatör testi NOT VERIFIED.

### Yerel test

Backend 10 dosya, 99 test geçti: App Check, auth, premium acknowledge, SSV, günlük kota, review access, hesap silme hedefi, Deep Tarot premium, tarot settle. `tsc --noEmit` ve `npm run build` geçti. Flutter: günlük dosyası, niyet motoru ve premium acknowledge komutu geçti. `npm audit --omit=dev`: critical 0, high 0, moderate 7, low 1. Toplu güncelleme yapılmadı.

### Matris

| Alan | Sonuç |
|---|---|
| Firebase Auth / App Check | Yerel test PASS. Canlı token NOT VERIFIED |
| Firestore Rules | Dosya deny-all. Emülatör NOT VERIFIED |
| Backend yetkisi / worker | Kod 401. Bu turda ayrı worker testi NOT VERIFIED |
| Günlük izolasyonu | Yerel widget PASS |
| Niyet / Luna | Önceki yerel testler duruyor. Canlı NOT VERIFIED |
| P1B / SSV / kota | Yerel PASS. Canlı NOT VERIFIED |
| Premium acknowledge / pending | Yerel PASS. Play NOT VERIFIED |
| P1C / eski mücevher | Yerel kapı PASS. Migrasyon BLOCKED |
| Review Access | Yerel test PASS. Canlı NOT VERIFIED. Kod yazılmadı |
| Hesap silme | Hedef bağlama testi PASS. Canlı silme yok |
| Secret / imza | `key.properties` ve `local.properties` ignore’da. Parola yazılmadı |
| Bağımlılık | Critical/high yok. Moderate paketler duruyor |
| Eski istemci | Bayraklar açılmadı. Canlı sürüm karşılaştırması NOT VERIFIED |
| Cihaz | NOT VERIFIED. Oturum yok |
| FROZEN | Bu turda yorum dosyası değişmedi |
| Yayın | BLOCKED |

### Veri akışı (koddan, beyan değil)

Niyet yerel ve hesap anahtarlı; seçim model çağırmaz. Günlük yerel depolardan okunur. Fal sonucu ve satın alma sunucu kimliğiyle. Fotoğraf okuma işine gider. Analitik hedefini bu turda uçtan uca izlemedim: NOT VERIFIED. App Store etiketleri doldurulmadı.

### Yayın sırası (deploy yok)

1. QA’da bu kaynak derlenir. Auth ve App Check 401 beklenir. Olmazsa dur.
2. Premium acknowledge ve P1B aynı revizyonda. Eski istemci legacy mücevher yolu durur.
3. P1C dönüşümü bu sıraya girmez; Product Owner oranı olmadan yok.
4. Rollback: önceki Cloud Run revizyonuna trafik. Defter bu turda yazılmadı.

Sıradaki kuyruk maddesi mesajda yok.

## FINAL DEVELOPMENT QUEUE 07/11 — P4 Derleme altyapısı

Araç zinciri yükseltilmedi. Yeni anahtar, yeni klasör ve mağaza yüklemesi yok. HOME MASTER V4 FINAL değil.

### Araçlar — PASS

Flutter 3.50.0, Dart 3.14.0. JDK Android Studio JBR 25.0.4; `java` PATH’te yok, derleme JBR kullanıyor. Node 26.13.1, npm 11.20.0. Gradle 9.3.1, AGP 9.1.1, Kotlin eklenti satırı 2.3.20. Flutter derleme uyarısı Kotlin’i 2.4.10 görüyor; bu bir hata değil, sürüm yükseltilmedi. NDK 28.2.13676358. compileSdk ve targetSdk 36, minSdk 24. Disk boşluğu yaklaşık 583 GB. Firebase CLI yok. Emülatör NOT VERIFIED.

### Debug — PASS

`flutter build apk --debug` bypass olmadan geçti. Paket `com.example.oracly_new`, 1.0.1 / 26112501, compileSdk 36. Telefona kurulmadı. Release anahtarı debug’ı engellemedi.

### Release — PASS, mağaza adayı değil

03/11 doğrulama AAB’si `build/app/outputs/bundle/release/app-release-0311-verification.aab` olarak duruyor. SHA-256 `12BCBC5D5C452876AB0EFB24B8CF77134D4DEFB2117C96274F19BF0AB383ADCA`, 139400334 bayt. Kasım arşivi `C:\ORACLY\RELEASE_26112501\ORACLY-1.0.1-26112501.aab` duruyor, 130253438 bayt.

Güncel kaynak: `build/app/outputs/bundle/release/app-release.aab`. SHA-256 `B16B1D75D1899C4368561ACF86ED70BF802D4D18AE1C2E6E4A03B230899B2B4D`, 139407334 bayt. `jarsigner` jar verified. Upload sertifikası SHA-256 `E7:89:56:1F:AC:94:0D:25:24:42:F9:8E:1D:6C:7D:BA:4E:EF:C0:BB:36:1F:17:CF:FF:F5:43:09:D6:00:7A:D5`. Manifestte `app.oracly`, `1.0.1`, `26112501` var; `com.example.oracly_new` yok. Play’e yüklenmedi. 26112501’in konsoldaki hali NOT VERIFIED.

### 16 KB ve Play — PASS (ELF), konsol NOT VERIFIED

Resmi hedef: 31 Ağustos 2026’dan beri yeni gönderimler API 36. Kaynak Flutter zaten 36. Yeni AAB’deki 64-bit `.so` LOAD hizası arm64 ve x86_64 için en az 16384. Kaynak: developer.android.com/google/play/requirements/target-sdk ve developer.android.com/guide/practices/page-sizes. Play Console bundle explorer NOT VERIFIED.

### Analyzer — PASS (uygulama), üçüncü taraf ayrı

`flutter analyze lib test`: 0 error, 3 FROZEN warning (`tarot_interpretation_service.dart` 124 ve 195, `tarot_narrative_quality_budget.dart` 55), toplam 2002 bildirim. FROZEN dosyalar değişmedi. `third_party/in_app_purchase_android` kendi analyze’inde 345 error: `pigeons/` ve `example/` geliştirme kaynakları. Pigeon yeniden üretilmedi. Satın alma kütüphanesi değiştirilmedi.

### Backend — PASS

`tsc --noEmit` ve `npm run build` geçti. Deploy yok.

### iOS — kaynak PASS, derleme NOT VERIFIED

Bundle `app.oracly`, deployment target 13.0. Kamera, fotoğraf, mikrofon ve konuşma metinleri duruyor. `Podfile` bu Windows ağacında yok. Codemagic `ios-release`, `mac_mini_m2`, `flutter: stable`, `xcode: latest`, `cocoapods: default`, build-name 1.0, build-number 10, gönderim kapalı. Apple, 28 Nisan 2026’dan beri App Store Connect için Xcode 26 ve iOS 26 SDK istiyor. `latest` imajının Xcode 26 olduğu NOT VERIFIED. Ücretli Mac build yok.

### Telefon — NOT VERIFIED (görüntü)

TECNO bağlı. Debug paketi süreçteydi. Hot reload yapılmadı. Yeni APK kurulmadı. Veri silinmedi. Ana ekran görüntüsü bu turda alınmadı. FINAL değil.

### Değişen kaynak

Bu turda Gradle, Kotlin, AGP, pubspec ve imza dosyası değişmedi. Ürün kodu değişmedi.

Sıradaki kuyruk maddesi mesajda yok.

## FINAL DEVELOPMENT QUEUE 08/11 — P5

HEAD `a091749e`. Eski HEAD’e dönülmedi. Yeni worktree, proje veya test altyapısı yok. FROZEN prompt dosyaları değişmedi. Yayın hazır değil. HOME MASTER V4 FINAL değil.

### Flutter testleri — FAIL (bilinen sözleşme ve golden)

Düzeltme sonrası tam ağaç, `flutter test --reporter compact`, çıkış 1, rapor süresi 04:20. Toplam 7354. Başarılı 7235. Başarısız 88. Atlanan 31. Timeout yok. Önceki 7183 / 140 sayısı bu kaynağın sonucu değil; palm düzeltmesinden önceki koşuydu.

Kalan 88, bu turda gizlenmedi ve golden’lar yenilenmedi:

- Tarot, Yıldızname ve Kahve iniş golden’ları. Kahve `approved_landing_390.png` farkı %0,56, 1829 px.
- `home_optional_cards_layout_test`: V4, tekrarlayan devam / sonraki kartlarını kaldırdı. Test hâlâ onları arıyor. Kartlar geri konmadı.
- `home_performance_test`: `OraclyCosmicBackground` bulunamadı. V4 atmosferi geri alınmadı.
- `home_responsive_a11y_test`: azaltılmış harekette `HomeMasterOr` var; başlık metin bulucusu `HomeReferenceOrFlagship.title` ile eşleşmedi. Çökme değil.
- Yıldızname phase 7 widget testleri. En az birinde dispose sonrası süren animasyon bildirimi var. Altın dosya yenilenmedi.
- `android_firebase_config_test`: `google-services.json` kimliği. Dosya yazdırılmadı.
- `legal_policy_readiness_test`: production HTTPS yasal belgeler.
- `phase4_dependency_license_test`: astronomia LICENSE.

### Bu turda kapanan kusur — P1

Palm ve fal paketi bağını kuran ekranlar, `AppConfig.initialize()` olmadan `ApiEndpoints` okuyordu. `StateError` ile açılış düşüyordu. Kök neden: `fortunePackEntryBindingProvider` yapılandırma yokken canlı mağaza bağını kuruyordu. Düzeltme: yapılandırma yoksa `ClosedFortunePackEntryBinding`. Mağaza açılmaz, hak yazılmaz. Odaklı tekrar: palm akışı, ana sayfa kaydırma ve karo hedefi, 23 geçti. Tam ağaçta başarısız sayı 140’tan 88’e indi.

### Backend — PASS, emülatör NOT VERIFIED

Vitest: dosya 216 geçti, 1 atlandı (`e1-live-eval-plan`). Test 4041 geçti, 2 atlandı. Çıkış 0. Süre 224.19 s. Dart düzeltmesi backend’e değmedi. Ardından `tsc --noEmit` ve `npm run build` geçti. Firebase CLI yok. Firestore emülatörü NOT VERIFIED. Ücretli dış çağrı yok.

### Analyzer — PASS (uygulama)

`flutter analyze lib test`: 0 error, 3 FROZEN warning (`tarot_interpretation_service.dart` 124 ve 195, `tarot_narrative_quality_budget.dart` 55), 1999 info, toplam 2002. FROZEN dosyalar değişmedi. `material.dart` taşınmadı. `in_app_purchase_android` pigeon/example hataları P4’teki gibi duruyor; paket ve exclude değişmedi.

### HOME MASTER V4 — teknik yapı PASS, görsel onay NOT VERIFIED

`artifacts/home-master-v4-actual-device.png` güncellendi. TECNO KN8, süreç `26020`, saat 15:52. Ekranda marka, Premium, Luna kartı, niyet, altı keşif, Rüya Analizi, Bugünün İzi, Keşif Günlüğü ve alt gezinme var. İkinci Luna kartı yok.

Onaylı referans `artifacts/home-master-v4-approved-reference.png.png` ile aynı iskelet. Farklar duruyor: Luna kırpımı ay portresi değil, yan profil; başlık tek satır; hero üzerinde Konuş yok; Premium ikonu taç değil; niyet düğmesi dolu altın değil. Product Owner onayı yok. FINAL ilan edilmedi.

### Performans ve bellek — NOT VERIFIED (release)

Debug süreç açıktı. `dumpsys gfxinfo` 10 kare verdi; 50. yüzdelik 2800 ms. Bu bir etkileşim örneği değil, release FPS değil. Profil ölçümü yok. Bellek anı, aynı debug süreç: TOTAL PSS 376875 KB, RSS 310676 KB, swap PSS 189412 KB, Graphics 91732 KB, 2 aktivite, 12 view. Sızıntı kanıtı değil. 30 dakikalık tekrarlı kullanım yapılmadı. Gerçek cihaz süresi: tek görüntü alma. Crash veya ANR bu oturumun son logcat örneğinde yok. Bu, bütün cihazlarda sıfır crash değildir.

### Kahve V3 — bayrak kapalı

`ORACLY_COFFEE_V3_ENABLED` release define dosyasında yok. `CoffeeV3CreationGate.buildRolloutEnabled` varsayılan false. Bayrak açılmadı. Canlı model çağrısı yok.

### FROZEN — içerik PASS, canlı çıktı NOT VERIFIED

`5c1090a01393c9861df8ac152cf76467cad5f6e9` ile satır sonu yok sayılarak `backend/src/ai` altındaki tarot, kahve, rüya, el, yıldızname, astroloji ve ruh eşi prompt dosyalarında fark yok. Aynı aralıkta değişenler taşıma ve harcama koruması: `openai-speech.ts`, `openai-transport.ts`, `provider-usage.ts`, `spend-context.ts`, `spend-guard.ts`. Yıldızname tam portre yönergesi testte `320–440` bekliyor; bu testler backend koşusunun içinde geçti. Canlı model kalitesi bu turda yeniden ölçülmedi.

### Kabul matrisi

| Alan | Sonuç |
|---|---|
| HOME teknik görüntü | PASS |
| HOME Product Owner onayı | NOT VERIFIED |
| Responsive | FAIL (golden ve eski kart testleri; cihaz kaydırması ölçülmedi) |
| Erişilebilirlik | NOT VERIFIED (azaltılmış hareket testi başlık bulamadı; cihaz okuyucusu yok) |
| Kahve, El, Astroloji, Yıldızname, Ruh Eşi, Tarot, Rüya | NOT VERIFIED (uçtan uca cihaz yolculuğu yok; birim ağacının çoğu geçti) |
| Luna sohbet ve ses | NOT VERIFIED (ücretli çağrı yok; fiziksel ses yok) |
| Niyet, Bugünün İzi, Keşif Günlüğü | NOT VERIFIED (önceki birim testleri duruyor; bu turda yeni cihaz yolculuğu yok) |
| Alt gezinme, profil, ayarlar | NOT VERIFIED |
| Hesap silme ve izolasyon | NOT VERIFIED (canlı hesap yok) |
| Review Access | NOT VERIFIED (canlı kod yazılmadı) |
| Altı reklam, fal paketleri, Premium, acknowledge | PASS (backend ağacı); mağaza NOT VERIFIED |
| Mücevher geçişi ve eski haklar | PASS (kod ve test); migrasyon BLOCKED, çalıştırılmadı |
| Ağ, yaşam döngüsü, crash | NOT VERIFIED |
| Performans ve bellek | NOT VERIFIED |
| AI maliyet | PASS (ana ekran ve niyet model çağırmaz; ücretli çağrı yapılmadı) |
| Yerelleştirme | NOT VERIFIED (üç dil cihaz turu yok) |
| Android debug süreç | PASS (mevcut paket açık, yeni APK yok) |
| Android release imza | PASS (P4 AAB duruyor; bu turda yeniden üretilmedi) |
| iOS | kaynak önceki turda PASS; Xcode NOT VERIFIED |
| Flutter testleri | FAIL |
| Backend testleri | PASS |
| Firestore emülatörü | NOT VERIFIED |
| FROZEN bütünlük | PASS (prompt içeriği); canlı kalite NOT VERIFIED |

### Değişen dosya (bu tur)

`lib/features/fortune_pack/entry/fortune_pack_entry_provider.dart`. Araç gürültüsü `analysis_options.yaml`, `pubspec.lock` ve üretilen macOS/Windows kayıtçıları geri alındı. Önceki turların kayıtsız ürün dosyaları duruyor.

### Açık kalanlar

88 Flutter başarısızlığı. Firestore emülatörü. 30 dk cihaz. Release performans. Canlı satın alma, reklam, Review Access, hesap silme. iOS derlemesi. Product Owner görsel onayı. Uygulama yayına hazır değil.

Sıradaki kuyruk maddesi mesajda yok.

## FINAL DEVELOPMENT QUEUE 09/11 — P6

HEAD `a091749e`. Ürün kaynağı bu turda değişmedi. Yeni iOS uygulaması, workflow, sertifika ve Privacy Manifest uydurulmadı. Apple’a mesaj gitmedi. Codemagic çalışmadı. Kabul garantisi yok. HOME MASTER V4 FINAL değil.

### Apple yazışması — NOT VERIFIED

Depo ve gece raporunda Apple’ın ORACLY’ye gönderdiği 4.3(b) mektubu, build 10 itirazı veya kabul kaydı yok. Önceki gece notları ürün riskini anlatır; Apple’ın yazdığı gerekçe değildir. Önceki itirazın kabul edildiği varsayılmadı. App Store Connect açılmadı.

### Güncel resmi kurallar

Kaynak: [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), son güncelleme 16 Ekim 2026. 8 Haziran 2026 duyurusu 4.3(b) metnini netleştirdi: [developer.apple.com/news/?id=a233fmpw](https://developer.apple.com/news/?id=a233fmpw).

- 4.3(b): Fal kategorisi doygun. Yeni gönderim, anlamlı biçimde farklı veya iyileştirilmiş bir deneyim sunmadıkça kabul edilmez. Yedi fal ekranı tek başına bu eşiği karşılamaz.
- 4.2: Kalıcı kullanım değeri olmayan uygulama kabul edilmeyebilir.
- 2.1: İnceleme için çalışan sürüm, metadata ve giriş bilgisi gerekir.
- 2.3: Ekran görüntüsü uygulamanın kendisi olmalı. Olmayan özellik vaat edilemez.
- 3.1: Ödeme App Store üzerinden. Restore görünür olmalı.
- 5.1.1(v): Hesap oluşturuluyorsa silme uygulama içinde olmalı.
- 5.1.2(i): Kişisel veri, üçüncü taraf yapay zekâ dahil, açık izin olmadan paylaşılmaz.
- Xcode 26 ve iOS 26 SDK, 28 Nisan 2026’dan beri App Store Connect yüklemesi için zorunlu: [upcoming requirements](https://developer.apple.com/news/upcoming-requirements/).
- Required Reason API beyanı, 1 Mayıs 2024’ten beri kullanan uygulama için zorunlu. Rastgele reason code eklenmedi.
- Ekran görüntüsü: en az bir iPhone Dynamic Island ölçüsü; 10’a kadar kare. Android karesi iPhone karesi değildir. Kaynak: App Store Connect screenshot specifications, 9 Eylül 2026 notu.

### Gerçek ürün farkı

ORACLY bugün niyet seçilebilen, yedi keşfi ayrı açılabilen, Luna kısayolu olan ve günlük tutulan bir keşif uygulamasıdır. Fal özelliklerini gizlemez. Sağlık, psikoloji veya bilimsel ölçüm değildir. Kesin gelecek iddiası yoktur. Kaderin Yolu bu uygulamada yoktur ve mağaza metnine yazılmamalıdır.

Niyet motoru `IntentEngine.pairs`: sekiz niyet, birincil ve alternatif, ağ ve model yok. Seçmeden yedi keşif açık kalır. Aynı gün yarım kalan keşif, başlangıçtaki günlük kimlikleriyle kapanmış sayılmaz. Bu bir tahmin motoru değildir.

Luna kısayolları tarot, kahve, rüya, astroloji, ruh eşi, el falı ve yıldızname. El ve yıldızname P2’de eklendi. Bu turda `or_v1` ve `or_v2` parity testleri geçti. Sohbet, kullanıcı mesajı olmadan açılmaz. Sistem promptu değişmedi.

Bugünün İzi ve Keşif Günlüğü ayrı sistemler. Günlük notu kullanıcıya ait; düzenleme ve silme kopyası duruyor. İkisi de yalnızca fal sonucunun kopyası olarak yazılmadı. Bu turda cihaz turu yok.

### 4.3(b) riski — garanti yok

Önceki reddedilen sürümün Apple metni elde değil. Kodda doğrulanan fark: yerel niyet, iki kapı, serbest yedi keşif, Luna kısayolları, günlük, V4 ana ekran. Deneyim hâlâ fal kategorisinin içinde. Apple’ın “anlamlı fark” eşiğini geçtiği söylenemez. Kalan risk: kategori adı kılavuzda açık; iPhone kaydı yok; metadata ve gizlilik etiketi gönderilmedi; üçüncü taraf yapay zekâ için açık izin kapısı yok. Yeni büyük özellik bu turda başlamadı.

### iOS kaynak

Bundle `app.oracly`. Deployment target 13.0. iPhone 11 hedefi kaldırılmadı. `Podfile` bu ağaçta yok. Entitlement: push `development`, App Attest `production`. URL şeması `oracly`. Kamera, fotoğraf, mikrofon ve konuşma cümleleri duruyor. `NSUserTrackingUsageDescription` yok. `PrivacyInfo.xcprivacy` yok. Runner Swift required-reason API çağırmıyor. Eklenti manifestleri pod kurulmadan doğrulanamadı. Sahte manifest yazılmadı.

`codemagic.yaml` `ios-release`: `mac_mini_m2`, `flutter: stable`, `xcode: latest`, `cocoapods: default`, bundle `app.oracly`, build-name 1.0, build-number 10, TestFlight ve App Store gönderimi kapalı. `latest` imajının Xcode 26 olduğu NOT VERIFIED. İmza ve profil NOT VERIFIED. Build 10 yeniden kullanılabilir sayılmadı. Android `26112501` iOS build numarası değildir.

Aynı workflow’un ürettiği dart-define `ORACLY_COFFEE_V3_ENABLED` değerini `true` yazar. Android release define dosyasında bu anahtar yok. Bayrak bu turda çevrilmedi. Product Owner kararı.

### Gizlilik ve veri

Uygulama içi hesap silme karosu var. Canlı silme NOT VERIFIED. Gizlilik ve koşullar adresleri bu turda HTTP 200 döndü. Metin hâlâ mücevher kaydından söz ediyor ve reklam verisini kesinleştirmiyor. Üçüncü taraf model adı bu taramada görünmedi. Metin ürünle birebir değil. Site değiştirilmedi. Hukuki taahhüt yazılmadı.

Yapay zekâ aktarımı, kullanıcı işlemiyle: kahve ve el fotoğrafı, rüya metni, doğum bilgisi, yıldızname, ruh eşi, tarot ve Luna mesajı mevcut proxy üzerinden gider. Niyet seçimi model çağırmaz. Ekrandaki cümle “sembolik yorum” der; üçüncü taraf yapay zekâ için ayrı açık izin kapısı yoktur. Kılavuz 5.1.2(i) bunu ister. Kapı, Product Owner metni olmadan eklenmedi. Bu bir BLOCKED uyum boşluğudur.

ATT: uygulama kodu IDFA istemiyor. UMP reklam rızası var. Reklam SDK’sının kimlik okuyup okumadığı cihazsız NOT VERIFIED. İzin, keşif veya satın alma koşulu yapılmadı. Yeni reklam birimi yok.

Privacy Labels taslağı, Connect’e girilmedi:

| Veri | Toplanıyor | Sunucu | Hesapla | Reklam takibi | Üçüncü taraf | Silme |
|---|---|---|---|---|---|---|
| E-posta | oturum varsa | Firebase | evet | hayır | Firebase | hesap silme, canlı NOT VERIFIED |
| Satın alma jetonu | evet | doğrulama | evet | hayır | Apple / sunucu | NOT VERIFIED |
| Kahve ve el fotoğrafı | kullanıcı gönderirse | evet | işlemle | hayır | model proxy | NOT VERIFIED |
| Rüya, Luna, doğum, niyet, günlük | kullanıcı girerse | bir kısmı | hesapla | hayır | model, niyet yerel | günlük silme var; sunucu süresi NOT VERIFIED |
| Ses | mikrofon izni varsa | TTS/konuşma yolu | NOT VERIFIED | hayır | NOT VERIFIED | Info.plist saklanmaz der |
| Crash / analitik | bayraklara bağlı | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | Firebase olabilir | NOT VERIFIED |
| Reklam kimliği | uygulama kodu istemiyor | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | AdMob olabilir | ATT metni yok |

### StoreKit

iOS’ta ömür boyu plan gösterilmez ve sorgulanmaz. Aylık ve yıllık, mağaza fiyatı dönmeden yer tutucu fiyatla sunulmaz. Restore kopyası duruyor. Play acknowledge iOS’a uygulanmıyor. Bu turda ilgili testler geçti. Canlı satın alma NOT VERIFIED.

### Review Notes (English, draft, not sent)

ORACLY is a personal discovery app. The person can name an intention, open any of seven discoveries without that intention, keep a private journal, and talk with Luna only after they send a message. Readings are symbolic. They are not medical, psychological, or scientific measurements, and they do not claim a certain future.

Sign in with the account method already on the sign-in screen. Review access, if still issued for this app, is entered in the existing review field. The code is not in this note. Use the placeholder kept with the account owner.

On Home, choose an intention or skip it. The suggestion names one discovery and one alternative. Both can be ignored. Open coffee, palm, astrology, star map, soul mate, tarot, or dream from the grid or from Luna’s shortcuts. Saved results reopen from the journal. Today’s trace is separate from the journal. Premium shows the monthly and yearly plans returned by the store, with Restore Purchases. Lifetime is not an iOS product.

Do not treat ads, gems, or an unfinished runner prototype as part of this review. This note does not claim that a previous rejection is resolved.

### 4.3(b) açıklama taslağı — gönderilmedi

English: ORACLY is in a crowded category. What is implemented, and can be tried, is a local intention map with eight intentions, a primary and an alternative discovery, and a path that leaves all seven discoveries open. Luna links those discoveries, including palm and star map, and does not send a reading until the person asks. A journal and a daily trace keep the person’s own notes and the day’s card. This is not a claim that the app is unique among all apps, and it is not a claim that Guideline 4.3(b) is satisfied.

Türkçe: ORACLY doygun bir kategoridedir. Denenebilir fark, sekiz niyetlik yerel bir harita, birincil ve alternatif keşif, niyet seçilmeden açık kalan yedi keşif, Luna kısayolları, günlük ve Bugünün İzi’dir. Bu metin uygulamanın benzersiz olduğunu veya 4.3(b) retinin kalktığını söylemez.

### Görüntü ve video

Mağaza karesi iPhone çözünürlüğünde, uygulamanın kendisi olmalıdır. Onaylı referans PNG ve TECNO ana ekran karesi iPhone görüntüsü değildir. Önerilen sıra, gerçek iPhone kaydı varsa: ana ekran, niyet, öneri, Luna, keşif ızgarası, kahve, tarot, yıldızname, Bugünün İzi, günlük. Video akışı aynı sırayı izler. iOS videosu yok. Android videosu iOS videosu sayılmadı.

### Bu turdaki test

Ürün kodu değişmediği için tam Flutter ağacı yeniden koşulmadı. 08/11 sayıları aynı ağaca aittir: 7235 geçti, 88 kaldı, 31 atlandı. Bu turda iOS StoreKit, App Attest, Firebase iOS sözleşmesi, bildirim, niyet yolculuğu ve Luna parity: 97 geçti, 0 kaldı. Analyzer ve backend bu turda yeniden koşulmadı; kaynak aynı. Xcode, IPA, iPhone ve emülatör NOT VERIFIED.

### Kabul matrisi

| Alan | Sonuç |
|---|---|
| Bundle ID ve iOS kaynak | PASS |
| Xcode, SDK, imza, profil, IPA, iPhone | NOT VERIFIED |
| Codemagic workflow | PASS (gönderim kapalı); Xcode 26 NOT VERIFIED |
| Privacy Manifest, Required Reason, SDK manifest | NOT VERIFIED; sahte dosya yok |
| Privacy Labels | taslak; Connect NOT VERIFIED |
| Üçüncü taraf yapay zekâ izni | BLOCKED (açık kapı yok; metin PO onayı ister) |
| İzin cümleleri | PASS (mevcut dört cümle); ATT cümlesi yok |
| ATT | NOT VERIFIED |
| StoreKit, Premium, Restore | PASS (yerel test); mağaza NOT VERIFIED |
| Hesap silme | kaynak PASS; canlı NOT VERIFIED |
| Gizlilik ve koşullar | bağlantı 200; metin uyumu FAIL (mücevher ve reklam) |
| Review Access | NOT VERIFIED |
| Review Notes ve 4.3(b) taslağı | PASS (raporda, gönderilmedi) |
| Niyet, Luna, yedi keşif, günlük | kaynak ve bu turdaki ilgili test PASS; cihaz NOT VERIFIED |
| HOME V4 | teknik PASS; PO onayı NOT VERIFIED |
| iPhone responsive | widget ölçüsü kısmen PASS; gerçek iPhone NOT VERIFIED |
| Mağaza görseli ve video | NOT VERIFIED |
| Metadata | NOT VERIFIED; Kaderin Yolu yazılmamalı |
| Kalan 4.3(b) riski | FAIL (kabul doğrulanmadı) |
| FROZEN | PASS (bu turda dokunulmadı) |

### Product Owner

Yapay zekâ paylaşım cümlesi. Gizlilik sayfasındaki mücevher ve reklam cümleleri. iOS Kahve V3 define farkı. Build numarasının 10’dan büyük olması. iPhone ekran görüntüsü ve video. Reviewer kodunun notta değil, hesap sahibinde durması. App Store Connect’te hiçbir alan bu turda değişmedi.

Sıradaki kuyruk maddesi mesajda yok.

## FINAL DEVELOPMENT QUEUE 10/11 — P7

Dal `integrate/single-source-20261125`. HEAD `a091749e`. Commit yok. Push yok. Production deploy yok. Mağaza yüklemesi yok. HOME MASTER V4 PRODUCT OWNER APPROVAL = PENDING. Mağaza gönderimi bu yüzden bekler.

### Kaynak

Güvenlik dalları duruyor: `safety/review-night-20261126`, `safety/workspace-coffee-20261126`. Reset veya clean yok. Ürün değişiklikleri kayıtsız. P7 ürün kodu yazmadı. Flutter’ın kirlettiği `analysis_options.yaml`, `pubspec.lock` ve üretilen kayıtçılar geri alındı.

P5’ten sonra ürün kaynağı değişmedi. P6 yalnızca rapora yazdı. Bu yüzden 08/11 test sayıları bu ağaca aittir ve yeniden koşulmadı: Flutter 7354 içinden 7235 geçti, 88 kaldı, 31 atlandı. Backend 4041 geçti, 2 atlandı. Analyzer 0 error, 3 FROZEN warning, 2002 bildirim. Firestore emülatörü NOT VERIFIED. 88 başarısızlık duruyor; silinmedi.

FROZEN prompt dosyaları `5c1090a0` ile satır sonu dışında aynı. Bu turda dokunulmadı. Canlı model kalitesi ölçülmedi.

### HOME

Onaylı referans ve `artifacts/home-master-v4-actual-device.png` P5’te açıldı. İskelet aynı. Luna kırpımı, hero üzerindeki Konuş, Premium ikonu ve niyet düğmesi dolgusu farklı. Product Owner onayı yok. PENDING. Bu, yerel AAB üretimini durdurmadı. Mağaza GO’sunu durdurur.

### Android AAB — yerel doğrulama, mağaza adayı değil

Önkoşul: upload anahtarı dosyası duruyor, release `app.oracly`, debug `com.example.oracly_new`. Bypass kullanılmadı. Play Console açılmadı. `26112501`’in konsolda kullanılıp kullanılmadığı NOT VERIFIED. Yeni versionCode uydurulmadı. Sürüm `1.0.1` / `26112501` pubspec’teki değerdir. Bu dosya mağaza gönderim adayı değildir.

Korunanlar:

- `app-release-0311-verification.aab`, SHA-256 `12BCBC5D5C452876AB0EFB24B8CF77134D4DEFB2117C96274F19BF0AB383ADCA`, 139400334 bayt.
- `app-release-p4-verification.aab`, SHA-256 `B16B1D75D1899C4368561ACF86ED70BF802D4D18AE1C2E6E4A03B230899B2B4D`, 139407334 bayt. P4 dosyası build üzerine yazılmasın diye bu ada alındı.
- Kasım arşivi `C:\ORACLY\RELEASE_26112501\ORACLY-1.0.1-26112501.aab` duruyor.

Güncel kaynak: `C:\ORACLY\WORKSPACE\build\app\outputs\bundle\release\app-release.aab`. SHA-256 `C3D334E82CA7BE537B1771964DB51CCA3DC806669779A32130CD24933A204ED0`. 139434341 bayt. 26.11.2026 16:10. `jarsigner` jar verified. Sertifika SHA-256 `E7:89:56:1F:AC:94:0D:25:24:42:F9:8E:1D:6C:7D:BA:4E:EF:C0:BB:36:1F:17:CF:FF:F5:43:09:D6:00:7A:D5`. Manifestte `app.oracly`, `1.0.1`, `26112501` var; `com.example.oracly_new` yok. Flutter başarı satırı yanlışlıkla 03/11 dosya adını yazdı. Hash’ler 03/11 ve P4 dosyalarının değişmediğini gösteriyor.

64-bit `.so` LOAD hizası en az 16384. Flutter 3.50.0. Gradle 9.3.1. AGP 9.1.1. Araç uyarısı var; sürüm yükseltilmedi. Play’e yüklenmedi.

Release define `APP_ENV=production`, yerel adres yok. Kahve V3 anahtarı bu dosyada yok, yani kapalı. iOS workflow aynı anahtarı `true` yazar. Bayrak çevrilmedi. Yasal adresler Android define’da GitHub blob, iOS script’te `web.app`. İkisi bu turda eşitlenmedi.

### Backend ve yayın sırası — uygulanmadı

Canlı Cloud Run revision bu turda okunmadı. Önceki revision numarası güncel sayılmadı. Sweep zamanlayıcıya bağlı değil. Bu, production engelidir. Acknowledge kodu kaynakta server-first: önce entitlement, sonra Play acknowledge. Canlıda NOT VERIFIED.

Güvenli sıra, uygulanmadan: kaynak dondurma, canlı revision kaydı, geri dönüş revision’ı, QA’de aday, acknowledge ve outbox, P1B, P1C bayrağı değiştirmeden uyumluluk, Review Access, eski ve yeni istemci, ancak ondan sonra trafik. Trafik değişmedi.

Rollback: trafik önceki revision’a döner. Finansal defter, hak, outbox ve günlük geri silinmez. Trafik geri dönüşü ile veri geri dönüşü aynı işlem değildir. Gerçek rollback yok.

### iOS

Bundle `app.oracly`. Workflow `ios-release`, build 10, gönderim kapalı. IPA yok. Xcode derlemesi yok. Privacy Manifest yok. Build 10 yeniden kullanılabilir değil. App Store GO yok.

### Cihaz

TECNO süreç `26020` açıktı. Eski `flutter attach` oturumu duruyordu. Bu turda hot reload gönderilmedi; ikinci attach uygulamayı kapatabilir. Telefona AAB kurulmadı. Veri silinmedi. Ekrandaki debug paket, bu AAB’nin kaynağı olarak doğrulanmadı.

### Kararlar

| Karar | Sonuç | Engel |
|---|---|---|
| Yerel kaynak | NO-GO | 88 test, kayıtsız ağaç, üçüncü taraf yapay zekâ izni yok |
| Android debug güncel kaynak | NO-GO | Hot reload yapılmadı |
| İmzalı yerel AAB | GO (yalnızca artifact) | Mağaza adayı değil |
| Backend production | NO-GO | Canlı revision okunmadı, sweep bağlı değil, deploy yok |
| Google Play gönderimi | NO-GO | Görsel onay PENDING, versionCode NOT VERIFIED, 88 test |
| iOS kaynak | NO-GO | Manifest yok, V3 define farkı, yapay zekâ izni |
| iOS build | NO-GO | IPA yok |
| App Store gönderimi | NO-GO | iPhone yok, 4.3(b) kabulü yok |

Yerel AAB GO’su yükleme yetkisi değildir.

### Product Owner

Ana ekran görseli. Mücevher geçişi. Kahve V3 iOS define. Gizlilik metni. Yapay zekâ izin cümlesi. Production deploy. Play yüklemesi. Codemagic. TestFlight. App Store. Apple mesajı. Git push. Hiçbiri yapılmadı.

P8 belirtimi bu mesajda yok. Uydurulmadı.

## Referans ana ekran — 27 Kasım 2026, 10:01

Product Owner görsel onayı yok. TECNO kayıtları `artifacts/home-reference-20261127/home.png` ve `intent.png`. FINAL değildir.

Kahverengi zemin, sabah `HomeRitualWash` katmanındaki `#5C4034` gök ve tam ekran altın radyaldi. Yıkama artık `#10071E / #170B2C / #080610` ve iki yerel nebula. Altın zemin yayılımı kapatıldı.

Cormorant yalnız Luna, keşif başlığı, panel başlığı, bölüm ve günlük başlıklarında. Açıklama, niyet adı, Premium, Konuş ve gezinme sans-serif. Metal butondaki yatay çizgi ve kahverengi alt bant kaldırıldı.

Eksik sanat: envanterde gök dokusu yok. `luna_nebula_wash.webp` bulanık bir portre yıkaması; zemin veya günlük kartına konmadı. Niyet işaretleri hâlâ geometrik çizim. 10:01 kaydında Konuş bir konuşma balonu, uzun niyet adları kelime sınırında, günlük kartlar katmanlı.

10:31 sonuç kartı: seçilen niyetten sonra tek dinamik kart. Sekiz TECNO kaydı `artifacts/intent-result-20261127/`. Algoritma eşleşmeleri duruyor. FINAL değildir.

11:04 sonuç kartı madalyonları: seçim panelindeki çizgisel işaretler duruyor. Sonuç kartındaki sekiz sembol aynı aileden fotoğraf madalyon. Kayıtlar aynı dizinde yenilendi. Eşleşmeler aynı. Görsel onay yok. FINAL değildir.

11:22 madalyon kenarı: mevcut sekiz görselin düz siyah dış zemini saydamlaştırıldı. Yeni madalyon üretilmedi. Kayıtlar yenilendi. Seçili kartta sayfa sonuna kaydırılınca Rüya Analizi ve günlük kartları alt gezintinin üstünde kaldı.

11:49 işlev doğrulaması. Yeni başlangıç alternatifi ve açık niyetin ana önerisi cihazda Kahve odasını açtı. Satın alınmış hak, iade ve mükerrer tüketim mevcut fixture’da geçti; emülatörde bu senaryo yok. AI onay kapısı fixture’da model çağrısını durduruyor. Niyet seçme, değiştirme ve silme sırasında cihaz günlüğünde model, reklam veya satın alma izi yok.

## Görsel karar — 27 Kasım 2026, 12:02

Product Owner, 11:22–11:24 gerçek cihaz görüntülerini onayladı. Ana ekran, Niyet Seç paneli, sekiz niyet sonuç kartı ve Niyet Algoritması APPROVED / FINAL / FROZEN. Bu yüzeylere ve algoritmaya yeniden dokunulmaz.

## App Store aşama 01 — 27 Kasım 2026, 12:06

Trafik geçmedi. Deploy yok. IPA, AAB ve Codemagic build yok. Production hâlâ `https://oracly-api-uya7zqzwra-ew.a.run.app`.

`GET /health` 200. `GET /v1/review-access/status` 401. `POST /v1/account/deletion` 401. `POST /v1/privacy/ai-consent` gövdeli istekte 404. İzin ucu bugün de yok.

`ios/Flutter/Release.xcconfig` içindeki `disabled` değer, mevcut iOS AdMob uygulama kimliğiyle değiştirildi. `ORACLY_ADS_RELEASE_APPROVED` workflow’da yok; reklamlar açılmadı. Yeni reklam birimi yok.

Build 10’un Connect’te boş olduğu doğrulanmadı. Kullanılmadı. Workflow hâlâ `1.0` / `10` yazar. `pubspec` `1.0.1+26112501`. Gönderim bayrakları kapalı.

Push kaynağı `development`. Arşivde `production` olup olmadığı bu makinede görülemez. App Attest kaynağı `production`. Bundle `app.oracly`. Uygulama `PrivacyInfo.xcprivacy` içermiyor. ATT metni yok. Kamera, fotoğraf, mikrofon ve konuşma metinleri duruyor.

İnceleme kredisi aynı anda bir hak. Günlük tavan 20. Kahve bitmeden El aynı haktan tamamlanmaz. İlki tüketilince veya iade edilince sonraki hak açılır. Takılı `held` ikinci deneyimi bekletir.

iOS build: NO-GO.

## App Store aşama 02 — 27 Kasım 2026, 12:30

Deploy yok. Trafik `00153-now` üzerinde. Canlı gizlilik sayfası yayınlanmadı. Ücretli Codemagic build yok. Mağaza gönderimi yok. İnceleme kodu, özeti ve güvenlik sözleşmesi duruyor.

Kararlı adreste eski Android’i kesmeden ve yeni iOS’a sunucu iznini zorunlu kılarak geçiş yok. Kayıt bağlıyken eksik kayıt model çağrısını reddeder; başlık, sürüm veya yerel tercih istisnası yazılmadı. Otomatik izin yazılmadı. Kesintisiz seçenek, mevcut serviste yüzde 0 etiketli bir revision’dır: Play `00153-now` kalır, yalnız yeni iOS o etikete gider ve o revision kendi worker’ında izin kapısını çalıştırır. Mevcut dart-define doğrulayıcısı `---` etiket adresini reddeder. Bu seçenek uygulanmadı. Product Owner kararı olmadan kesinti uygulanmaz.

Ücretsiz ve ücretli Kahve V3 ile El, worker’da `blockedByConsent` sonrası modele gider. Ücretli oluşturma, hak ayırmadan önce aynı sunucu kaydını sorar. Review Access bu kapıyı atlamaz.

`ios/Runner/PrivacyInfo.xcprivacy` Runner kaynaklarına eklendi. Takip yok. ATT ekranı yok. SDK manifesti uydurulmadı. Gizlilik taslağı `artifacts/legal-drafts-20261111/en/privacy-policy.md` içinde yayın metnine çekildi. `reading-staging/` kova süresi repoda sabit değil; canlı sayfa bu doğrulama olmadan açılmaz.

`pubspec` `1.0.1+26112501`. Workflow önceden `1.0` / `10` yazıyordu. Build 10 artık varsayılan değil: `ORACLY_IOS_BUILD_NAME` ve `ORACLY_IOS_BUILD_NUMBER` boşsa veya numara `10` ise IPA adımı durur. App Store Connect son build bu makinede okunamadı. IPA sonrası `tool/ios/signed_entitlements.py` push ve App Attest değerinin `production`, bundle sonunun `app.oracly` olmasını ister. Kaynak entitlement dosyası `development` push olarak duruyor.

İnceleme hakki sırayla Kahve sonra El’i mevcut mekanizmayla tamamlar: aynı anda bir hak, tüketim veya iade sonrası sonraki hak, günlük tavan 20. `held_unknown` ikinci hakkı tutar. Zaman aşımı kendiliğinden iade etmez; kanıt `consume` veya `refund` olursa çözülür.

Flutter iki tam koşu, çıkış 0. İkinci kayıt: `+7328 ~31: All tests passed!` Başarısız test yok. Golden değişmedi. 31 atlama canlı el sıkışması içindir: `ORACLY_E2E` yok, `ORACLY_COFFEE_V3_E2E_HANDSHAKE` yok, `ORACLY_COFFEE_V3_LIVE_HANDSHAKE` yok, bir tarot döküm testi yerel. Backend vitest: 220 dosya geçti, 1 dosya atlandı; 4057 test geçti, 2 atlandı, 0 başarısız. Atlananlar `coffee-v3d-direct` gerçek örnek dosyası ve `e1-live-eval-plan` canlı sağlayıcı yetkisi.

App Store gönderimi: NO-GO.

## App Store aşama 03 — 27 Kasım 2026, 12:43

Deploy yok. `oracly-api-00153-now` yüzde 100. Yeni servis, kuyruk ve veritabanı yok.

Kalıcı etiket `ios`. Adres `https://ios---oracly-api-uya7zqzwra-ew.a.run.app`. Görev hedefi bu köke `/internal/reading-tasks/process` ekler. OIDC audience yalnız köktür, yolda değildir. İkisi aynı dize olamaz. Kuyruk mevcut `reading-operations`.

`00153-now` bugün ücretsiz Kahve V3’ü `rc5c1090a0` etiketine, ücretli ve diğer görevleri kararlı köke gönderiyor. iOS revision’ında `ORACLY_IOS_RELEASE_WORKER` açıkken ücretsiz Kahve V3, ücretli Kahve V3 ve diğer dayanıklı görevler `ios` etiketine gider. Eski pin veya kararlı kök bu modda kabul edilmez. Revision bu sözleşmeyle açılmazsa süreç kalkmaz.

Ortak üretim kayıtları aynı Firestore’da kalır. `aiConsentRecords` yalnız izin ucundan yazılır. `00153-now` bu ucu sunmuyor (404) ve bu koleksiyonu yazmıyor. Eski revision yeni kaydı ancak görev kendisine adreslenirse işler; iOS revision’ı görevi ona adreslemez.

Etiket sonra şöyle taşınır, istemci adresi ve Play trafiği değişmez: `gcloud run services update-traffic oracly-api --project oracly-7f613 --region europe-west1 --update-tags ios=NEW_REVISION`. Geri dönüş aynı komutta önceki iOS revision adıdır. `--to-revisions` kullanılmaz.

Hazırlık betiği `backend/scripts/prepare-ios-release-revision.sh` kuru çalışır. Aktivasyon yalnız `ORACLY_IOS_RELEASE_ACTIVATE=1` ile `deploy-cloud-run.sh` çağırır. Bu turda çalıştırılmadı.

Mağaza dart-define’ları bu kalıcı etiketi kullanır. QA, staging ve diğer `---` adresleri kilitli sürümde reddedilir. `APP_ENV=internal` kararlı kökte kalır.

Kova `oracly-7f613-reading-staging-ew1` salt okundu. `reading-staging/` 1 gün, `soulmate-portraits/` 30 gün, `speech-clips/` 2 gün. Soft-delete 0. Gizlilik taslağı buna göre düzeltildi. Canlı siteye konmadı.

İlişkili testler: backend iOS worker 4, scheduler 4, paid-fortune 21, deploy sözleşmesi 31 geçti. Flutter endpoint sözleşmesi 6 geçti. Başarısız yok.

App Store gönderimi: NO-GO. Etiketli revision henüz yok.

## App Store aşama 04 — 27 Kasım 2026, 12:50

Özel audience yok. Görev hedefi `https://ios---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process`. OIDC audience `https://oracly-api-uya7zqzwra-ew.a.run.app`. Kilitli istemci kararlı kökü reddeder; adres yoksa kararlı köke düşmez. Apple doğrulama ve geri yükleme etiket adresini kullanır. Sunucu bildirimlerinin adresi değişmez. Aktivasyon `--no-traffic --tag ios` kullanır, Review Access kodunu yazmaz, mevcut etiketleri silmez. Codemagic sürümü `1.0.0`, build `12`. Build başlatılmadı.

Aktivasyon öncesi: GO. Komut çalıştırılmadı.

## App Store aşama 05 — 27 Kasım 2026, 13:00

Yerel commit: `64cec44c8e51ca1f6ee1ec1fe2311224c0ff8027`. Yalnızca backend yayın kaynağı. Luna promptu ve yedi yorumlama motorunda diff yok. Palm’daki tek satır izin hatası eşlemesi bu imaja girmedi. Gizli anahtar, Review Access kodu, dart-define, ekran görüntüsü, golden gürültüsü ve derleme çıktısı commit dışında.

Aktivasyon scripti `SOURCE_COMMIT` eşleşmesini geçti, sonra `docker missing` ile durdu. Cloud Run çağrısı yok. Geri dönüş gerekmedi. `ios` etiketi yok. Trafik `oracly-api-00153-now` yüzde 100.

Gerçek fonksiyonel kabul bu turda başlatılmadı. Mevcut kapılar ücretli çağrı yapmadan atlanıyor: `tool/e2e/run_coffee_v3_live_acceptance.sh`, `ORACLY_E2E`, `ORACLY_COFFEE_V3_LIVE_HANDSHAKE`. Ekran erişimi ve mock gerçek sonuç sayılmaz.

Codemagic derleme hazırlığı: NO-GO. Revision yok ve gerçek kabul tamamlanmadı.

## App Store aşama 05 — aktivasyon, 27 Kasım 2026, 13:38

Cloud Build `0cc9aa7d-baed-4ec4-88ef-4fc185aa40eb` imajı `ios-72be6d0ff748` üretti. Revision `oracly-api-00156-sep`, etiket `ios`, trafik 0. `oracly-api-00153-now` yüzde 100. Etiket `/health` 200, `/ready` 200, faturalama Google ve Apple yapılandırılmış. İzinsiz AI consent etikette 401, kararlı adreste 404. Altı adım denemesi etikette 401, kararlı adreste 404. SSV etikette 400. OIDC audience kararlı servis adresi. Review Access kapısı geçti. Android trafiği ve Play yayını değişmedi.

Kaynak commit: `72be6d0ff74815f1e327f93a720181b312b35be1`.

## iOS SSV ve katalog — 27 Kasım 2026, 14:55

Product Owner, `6f52b7864af8816709ebe2fad6c13389c51f77af` kaynaklı iOS revision güncellemesini onayladı. Önceki NO-GO yalnız onayın beklenmesindendi.

Cloud Build `a9025a63-22a8-422a-a0c3-657292cf25eb`. İmaj `ios-6f52b7864af8`, özet `sha256:b148898f6607c84145ccbb8f1c9481b6ad0c363f989211a979d770009c7d3645`. Revision `oracly-api-00157-yex`. Etiket `ios`. Trafik 0. `oracly-api-00153-now` yüzde 100.

Etiket `/health` 200, `/ready` 200. Apple ve Google faturalama hazır. `ORACLY_PAID_READING_CREDITS=true`. `ORACLY_FORTUNE_PACKS_LISTED=true`. iOS fal kimlikleri `app.oracly.fortune.single`, `app.oracly.fortune.three`, `app.oracly.fortune.ten`. İzinsiz katalog 401. İmzası bozuk SSV 400. İzinsiz AI izin etikette 401, kararlı adreste 404. `AI_APP_CHECK_BYPASS=false`. Review Access kapısı PASS. `ORACLY_FREE_READING_REWARD_ADS` bu revision’da yok, kota 0. Altı reklam açılmadı. AdMob konsol düğmesine bu turda basılmadı.

Geri dönüş, trafiği oynatmadan: `gcloud run services update-traffic oracly-api --project oracly-7f613 --region europe-west1 --update-tags ios=oracly-api-00156-sep`. `--to-revisions` kullanılmaz.

## iOS son monetizasyon — 27 Kasım 2026, 15:10

Product Owner konsol kayıtları:

- Apple Paid Apps Agreement: Active.
- Abonelikler: `app.oracly.premium.monthly`, `app.oracly.premium.yearly`. Lifetime Android’de kalır. iOS sorgusu yalnız aylık ve yıllıktır.
- Tüketilebilirler: `app.oracly.fortune.single` 29,99 TL, `app.oracly.fortune.three` 79,99 TL, `app.oracly.fortune.ten` 199,99 TL. İnceleme görselleri IPA sonrasına bırakıldı.
- AdMob iOS uygulama `ca-app-pub-8094570449180229~5809813493`.
- iOS ödüllü birim `ca-app-pub-8094570449180229/5085964155`. Ödül 1, öğe Fal Adımı.
- SSV `https://ios---oracly-api-uya7zqzwra-ew.a.run.app/v1/ritual-quota/rewarded/ssv`. AdMob URL doğrulaması başarılı.

Yerel entegrasyon, deploy yok:

- Birim mevcut `RitualRewardedUnit` içine girdi. Release yalnız onaylı iOS derlemesinde bu birimi ister. Android release birim istemez. Android QA birimi `1348268811` ve mücevher birimi `7167622036` durur. Mücevher birimi fal adımı yazamaz.
- Altı adım sunucuda duruyor. Geçerli imza ve claim olmadan sayaç artmaz. Aynı `transaction_id` ikinci kez yazmaz. Beş reklam hak açmaz. İstemci `grantsCredit` false kalır. Reklam bulunamazsa not döner, düğme kapanmaz, sayaç düşmez.
- iOS Codemagic adayı `ORACLY_FORTUNE_PACK_CHECKOUT_READY`, `ORACLY_ADS_RELEASE_APPROVED` ve `ORACLY_ADS_V1_ENABLED` değerlerini `true` yazar. Satın alma yine mağaza ürünü ve sunucu `listed` olmadan açılmaz. Reklam UMP izni ve Premium olmama koşulunu geçer.
- iOS revision betiği üç fal kimliğini ve `ORACLY_FORTUNE_PACKS_LISTED=true` yazar. `a8e5bf34` altı reklam kotasını `0` tutar. Kota ancak sonraki sunucu ayarı tam `6` olursa açılır. Android üretim dalı listeyi kapalı, kotayı `0` tutar.
- Premium, Luna (`new_or_voice` açık) ve yedi keşif aynı adayda kapalı değil. Kahve V3 oluşturma `ORACLY_COFFEE_V3_ENABLED=true`. Üç görünüş bayrağı bilinçli false kalır.
- Ana ekran, niyet paneli, sekiz kart ve yorumlama motorları bu turda değişmedi.

Canlı kalan işler: Git push yok. Codemagic yok. App Store gönderimi yok. Yeni revision deploy yok. `00153-now` yüzde 100. Altı reklam kotası `00157-yex` üzerinde henüz yok; bir sonraki onaylı iOS revision’ı taşır. Gerçek reklam ve satın alma TestFlight veya sandbox hesabında yapılacak. Üretim kartı ve üretim reklamı bu planda yok. UMP formunun cihazda göründüğü bu turda doğrulanmadı. Gizlilik sayfası hâlâ yayınlanmadı. Review Access kodu değişmedi.

## Final iOS release — 27 Kasım 2026, 15:35

Product Owner push, iOS revision, gizlilik yayını ve ücretli Codemagic IPA için onay verdi. Kritik kaynak engeli yok. Sandbox işlemi Apple imzasıyla sandbox ortamında doğrulanır ve production fişiyle aynı kayıt değildir. Hak yalnız işlemi sunan hesabın defterine yazılır. Başka hesap aynı işlemi `purchase_bound_to_other_account` ile reddeder. FROZEN yüzeyler değişmedi.

Commit `a538f01836fc416a236894d3a6c247777a8d1e0e` fal ve reklam adayını taşır. Commit `a8e5bf346c328edf84243335b512b17cd76c522a` kotayı `0` bırakır.

GitHub push: FAIL. `origin` üzerinde `integrate/single-source-20261125` yoktu. İlk gönderim kullanıcı adı isteminde durdu. Etkileşimsiz tekrar: `could not read Username for 'https://github.com'`. Force push yok. Dal oluşturulmadı.

iOS backend: PASS. Cloud Build `57ba8e67-9bd5-40c7-b63c-19ad553ab901`. İmaj `ios-a8e5bf346c32`. Revision `oracly-api-00158-nos`. Etiket `ios`. Trafik 0. `oracly-api-00153-now` yüzde 100. `/health` 200, `/ready` 200. Üç Apple fal kimliği ve `ORACLY_FORTUNE_PACKS_LISTED=true` duruyor. `ORACLY_FREE_READING_REWARD_ADS=0`. `AI_APP_CHECK_BYPASS=false`. İzinsiz AI izin etikette 401, kararlı adreste 404. İmzasız SSV 400. İzinsiz katalog 401. Review Access kapısı PASS. Geri dönüş gerekmedi. Geri dönüş komutu: `gcloud run services update-traffic oracly-api --project oracly-7f613 --region europe-west1 --update-tags ios=oracly-api-00157-yex`.

Gizlilik yayını: FAIL. Hazır metin mevcut hosting dosyasına işlendi. Canlı `https://oracly-7f613.web.app/privacy-policy/` hâlâ 20 Kasım 2026 sayfası. `firebase` oturumu yok. Hosting API bu Cloud Run hesabıyla 403 döndü. Canlı sayfada yeni tarih ve AdMob cümlesi yok.

Codemagic: NOT STARTED. CLI ve API belirteci yok. Build 12 App Store Connect’te doğrulanmadı; bu makinede AuthKey yok. IPA üretilmedi. İmza, App Attest, bundle ve Privacy Manifest arşiv kontrolü yapılmadı. TestFlight ve App Store gönderimi kapalı kaldı.

Kalan: GitHub kimliğiyle push. Firebase Hosting oturumuyla gizlilik sayfası. Build 12’nin boş olduğu doğrulandıktan sonra `ios-release`. Sonra TestFlight’ta sandbox satın alma, bir ödüllü reklam ve UMP formu. Altı reklam kotası bu doğrulamadan sonra yalnız sunucu ayarıyla açılır.

## Erişim kurtarma — 27 Kasım 2026, 15:58

Backend yeniden deploy edilmedi. `oracly-api-00158-nos` etiketi `ios` olarak duruyor. `oracly-api-00153-now` yüzde 100.

Gizlilik yayını: PASS. Önceki 403, yetki eksikliği değildi. `ftylmz32@gmail.com` projede owner. Hosting API açıktı. Kota projesi `oracly-7f613` verilince canlı kanal okundu. Kaynak sürüm `e77b92e091b30b85` klonlandı. Yeni sürüm `97c401d1ea47af3a` finalize edildi. Canlı release `1795784286264000`. URL aynı: `https://oracly-7f613.web.app/privacy-policy/`. Doğrulama: HTTP 200, ETag yüklenen dosyayla aynı, Last-Modified 27 Kasım 2026 12:58 UTC, sayfada yürürlük tarihi, OpenAI, AdMob ve `destek@oracly.app` var. Firebase CLI oturumu hâlâ yok. Yeni anahtar oluşturulmadı.

GitHub push: BEKLİYOR. Git Credential Manager’da GitHub hesabı yok. Windows kimlik deposunda GitHub kaydı yok. `~/.git-credentials` yok. GitHub CLI kurulu değil. Etkileşimli giriş açılmadı. Gereken tek giriş: `https://github.com/ftylmz32/oracly` deposuna yazabilen mevcut GitHub hesabının Git Credential Manager oturumu. Dal adı `integrate/single-source-20261125`. Uzakta olmaması beklenen durum. Force push yok.

Codemagic: NOT STARTED. Bu makinede CLI, hesap klasörü ve ortam belirteci yok. Yeni belirteç oluşturulmadı. Push tamamlanmadığı ve Build 12 App Store Connect’te doğrulanmadığı için derleme başlatılmadı. IPA yok. İmza arşivi kontrol edilmedi. TestFlight ve App Store gönderimi kapalı.

Yerel uç: `e223d76862f0fb77b089b38360454fd85b652a91`. Bu rapor satırı o commit’ten sonra yazıldı.

## Build 12 fal adresi — 28 Kasım 2026, 01:40

Kesin neden değişmedi. Üç fal doğrulaması `oracly-api-00158-nos` yerine `oracly-api-00153-now` adresine gitti ve `unknown_product` döndü. Hak yazılmadı. StoreKit, reddedilen doğrulamadan önce kapatılmadı.

Yerel düzeltme, deploy yok, IPA yok. iOS yayın tanımına `API_BASE_URL` eklendi: `https://ios---oracly-api-uya7zqzwra-ew.a.run.app`. Bu, faturalama ve yapay zeka ile aynı kalıcı etiket. `resolveOraclyApiBase` iOS production’da faturalama adresi bu etiketse fal, ritüel kotası, okuma geçmişi ve eşitlemeyi o kökene alır. Kararlı production adresi Android’de durur. `tool/dart_defines.release_26112501.json` değişmedi. Android trafiği değişmedi.

Aynı kararlı adrese düşen diğer canlı istemciler: `fortune-packs/verify`, `access`, `account-tag`, `recover`, `ritual-quota`, `ritual-quota/rewarded/attempt`, `ritual-quota/rewarded/complete`, `readings`, `sync/push`. Premium doğrulama, Premium hesap etiketi, Review Access, Deep Tarot, AI izin ve okuma işlemi zaten etiketli adresteydi. Onlara ikinci bir adres verilmedi.

Doğrulayıcı derlemeden önce şunları reddeder: `API_BASE_URL` eksik veya yol taşıyor, üç adres farklı host, kararlı production hostu, QA, staging, başka bir etiket. Android tanımları bu doğrulayıcıdan geçmez.

Bekleyen Sandbox işlemi: reddedilen yanıtta `finishTransaction` çağrılmaz. Doğru adreste ilk doğrulama üç hakkı bir kez yazar ve `storeFinish` pending kalır. Ancak ondan sonra StoreKit kapanır. İkinci sunum `replayed` olur, ikinci üç hak yazılmaz. Test: 11 geçti. `flutter analyze` bu dosyalarda temiz. Sunucu defteri ve satın alma kaydı değiştirilmedi. Bu TestFlight kurulumunun kendisi hâlâ eski adrese gider. Yeni IPA, kalan cihaz testleri bitene kadar üretilmedi.

## Build 13 rüya — 28 Kasım 2026, 10:20

Build 12 iPhone oturumu, 27 Kasım 2026 22:34:49 ve 22:35:05 UTC. İki `dream_analysis` çağrısı `oracly-api-00158-nos` üzerinde. Süre 10110 ms ve 12252 ms. İkisi de `invalid_response`, `parsedOk` false, tanı alanı yok. Güvenlik kapısı `dream_output_safety` yazmadığı için bu değil. Kota, izin ve adres değil: aynı revizyonda aynı oturumda sohbet, Luna, astroloji, tarot ve yıldızname `ai_complete` 200. Yazar ayarı `gpt-6-astra`, gerekçe `medium`, zaman aşımı 45 sn. Çağrı süresinde bitti. Fal adresi düzeltmesi bu yolu kullanmıyor; rüya yapay zeka vekilinde kalıyor.

Kaynak, kabul veya şema reddini `invalid_response` olarak yutuyor ve kapı adını loglamıyordu. Canlı kayıt bu yüzden hangi kapının düştüğünü taşımıyor. Prompt, kalite eşiği ve tasarım değiştirilmedi. Red artık mevcut `diagnosticStage` alanına kapı adını yazar: `dream_schema`, kabul kapısının kendi kodu, `empty_provider_content` veya `provider_truncated`. Metin loglanmaz.

Yerel aday numarası 13. Codemagic başlatılmadı. App Store Connect’te 13’ün boş olduğu bakılmadı. Deploy ve push yok.

Build 13 GO / NO-GO: NO-GO. Endpoint düzeltmesi adayda duruyor. Rüya okuması bu kayıtla düzelmiş sayılmaz; aynı kapı bir sonraki gerçek rüyada yine reddedebilir. Kapı adı ancak yeni bir çağrıda görünür. IPA üretilmedi.

## Rüya sözleşme karşılaştırması — 28 Kasım 2026, 10:45

4C.2a dondurulmuş 27 canlı çıktı, bugünkü ayrıştırıcı ve kabul kapılarından yeniden geçti. 17 test geçti. Astra’nın o korpusta PASS olan yanıtları hâlâ PASS. Kaybolmuş bir kapı kalibrasyonu yok. Güvenlik reddi canlı kayıtta `dream_output_safety` yazmadığı için elendi. Fal adresi bu yolu kullanmıyor.

Kalan belirsizlik tek: o iki iPhone gövdesi boş muydu, şema mı kırıldı, yoksa bir kabul kapısı mı düştü. Kayıt bunu ayırmıyor. Prompt, kalite eşiği ve tasarım değiştirilmedi. Tanı alanı hata çözümü değildir.

Tek sentetik çağrı çalıştı: `tr-domain-work`, production yazarı. `finishReason=stop`, `contentChars=1009`, `promptTokens=1894`, `completionTokens=298`, `reasoningTokens=0`. Sonuç `invalid_response`, `diagnosticStage=emotion_contradiction`. Kesik gövde, boş gövde ve şema değil. İki gerçek iPhone hatasının kapı adı hâlâ bilinmiyor.

Sentetik gövdenin cümleleri saklanmadı; yalnızca kapı adı duruyor. Kapı, anlatının tek yönde söylediği bir duyguyu yanıt ters çevirirse düşer. Bu anlatı gerginliği olumlar, olumsuzlamaz. Bilinen yanlış pozitif, olumsuzlamayı olumlama sanmaktı. Bu kayıt o kalıba uymuyor. Eşik gevşetilmedi.

Kalite reddinde aynı yazar gövdesiyle en fazla bir ek tamamlama var. Güvenlik ve şema ikinci çağrı açmaz. Geçmeyen metin dönmez. Hak, zaman aşımı ve idempotency aynı istekte kalır. Sahte sağlayıcı: ilk red ikinci geçer, ikisi de red, güvenlik tek çağrı. 7 test geçti. Canlı kabul için yeni çağrı yok. Sonraki gerçek kabul, tek kullanıcı isteği ve en fazla iki model çağrısıdır.

## Build 13 canlı kabul — 28 Kasım 2026, 11:10

Onaylanan tek `tr-domain-work` isteği düzeltilmiş yeniden deneme yoluyla gitti. `outcome=pass`, `stage=none`, `finishReason=stop`. Süre 9101 ms. Model çağrısı 1. İkinci tamamlama gerekmedi; ilk gövde bütün kabul kapılarından geçti. Kota, fal defteri ve hak yolu bu çağrıda yok: servis doğrudan yazarı çağırdı, harcama koruması bağlı değildi. İkinci hak tahakkuku oluşmadı. Prompt ve eşikler duruyor. İki iPhone hatasının kapı adı hâlâ bilinmiyor.

Build 13 GO / NO-GO: GO. Fal adresi ve rüya yeniden denemesi yerel adayda. Deploy, push ve Codemagic yok. IPA üretilmedi.

## Build 13 yayın — 28 Kasım 2026, 11:20

iOS backend: PASS. Cloud Build `4b41e127-2784-4ca0-beda-9902ac3629e7`. İmaj `ios-a0f6991dd404`. Revision `oracly-api-00159-giq`. Etiket `ios`. Trafik 0. `oracly-api-00153-now` yüzde 100. `/health` 200, `/ready` 200. Üç Apple fal kimliği ve `ORACLY_FORTUNE_PACKS_LISTED=true` duruyor. `ORACLY_FREE_READING_REWARD_ADS=0`. `AI_APP_CHECK_BYPASS=false`. `OPENAI_DREAM_MODEL=gpt-6-astra`. İzinsiz AI izin etikette 401, kararlı adreste 404. İmzasız SSV 400. İzinsiz katalog 401. Review Access kapısı PASS. Geri dönüş gerekmedi. Geri dönüş komutu: `gcloud run services update-traffic oracly-api --project oracly-7f613 --region europe-west1 --update-tags ios=oracly-api-00158-nos`.

GitHub: PASS. `integrate/single-source-20261125` uzak ucu `a0f6991dd4048084f6f1f7bf7225bddb9e63f061`. Force push yok.

iOS ağ istemcileri kaynakta doğrulandı. Fal, ritüel kotası, okuma ve eşitleme `resolveOraclyApiBase` üzerinden gider. Yayın tanımları `API_BASE_URL`, yapay zeka vekili ve fatura adresini `ios` etiketine kilitler. Doğrulayıcı kararlı kökü reddeder. Cihazda bu derleme henüz yok.

Codemagic: başlatılmadı. Yerelde CLI ve API anahtarı yok. Workflow `ios-release`, sürüm `1.0.0`, build `13`, bundle `app.oracly`. `submit_to_testflight` ve `submit_to_app_store` kapalı. App Store Connect’te 13’ün boş olduğu bakılmadı. IPA yok. TestFlight’a ulaşmadı. Gizlilik sayfası yeniden yayınlanmadı. Android derlenmedi.

## Rüya prompt sözleşmesi — 29 Kasım 2026, 01:25

29 Kasım 01:17 Türkiye saati, `oracly-api-00159-giq`. Tek istek, `invalid_response`, `diagnosticStage=weak_conclusion`, süre 25253 ms. İkinci model çağrısı çalıştı; log yalnızca son kapıyı tutuyor. İstemci zaman aşımı yok. Soru işaretsiz, anlatılan imgeyi taşıyan düz kapanış mevcut kapıdan geçiyor. `mı/mi` sorusu hâlâ `weak_conclusion`.

Türkçe, İngilizce ve Rusça sonuç cümlesi imgeyi ve tek açık soruyu söylüyor. Düz kapanış duruyor. Duygu cümlesi olumlanan duyguyu ters çevirmeyi yasaklıyor. Sonuç, nesne tekrarı yasağının dışında. Eşik, güvenlik, şema ve yeniden deneme değişmedi. 27 canlı çıktının yeniden sınıflaması 17 testle aynı kaldı. Korpus ve sözleşme testleri dahil 202 test geçti. Ücretli çağrı yok. Bu kaynak henüz revision’da değil. Canlı backend güncellemesi ayrıca onay ister.

