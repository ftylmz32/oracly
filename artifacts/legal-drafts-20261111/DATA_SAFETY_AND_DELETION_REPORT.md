# ORACLY yayın öncesi veri güvenliği düzeltmesi: rapor (2026-11-11)

**Durum:** Hesap silme açığı yerelde **FIXED**.
- Production'a dağıtılmadı. Gerçek kullanıcı verisi silinmedi.
- Yasal metinler yalnız **taslak**; herkese açık sayfalar değişmedi.
- Yorumlama motoru, promptlar ve modeller değişmedi.

## 1. Hesap silme açığı: FIXED (yerel, v12 adayı)

### Bulunan açık
v11'deki silme akışı aşağıdaki koleksiyonlara hiç ulaşmıyordu. `purgeOwnerFortuneRecords` ise tanımlıydı ama hiçbir yerden çağrılmıyordu.

| Grup | Koleksiyonlar | Hesaba bağ |
|---|---|---|
| Fal paketi hakları | `readingCredits`, `…Pools`, `…OwnerIndexes`, `…AccountTags`, `…Binds`, `…ByOperation`, `…Events`, `…Grants`, `…Recoveries` | `ownerUserId` alanı |
| Fal paketi satın alımı | `readingCreditPurchases` | `ownerUserId` alanı |
| Eski okuma hakkı defteri | `readingEntitlementBalances` / `Trials` / `Open` / `Lots` | Belge kimliği = sha256(kimlik) |
| | `readingEntitlementHolds`, `readingEntitlementByOperation` | `ownerUserId` alanı |
| | `readingEntitlementPurchases` | `ownerUserId` alanı |
| Tarot mücevher ayırması | `tarotHolds` (teslim edilen yorum metnini tutuyor), `tarotHoldIndex` | Alan / türetilmiş kimlik |
| Derin Tarot | `deepTarotPasses`, `deepTarotPassEvents` | Türetilmiş kimlik / `ledgerDocId` |
| İnceleme erişimi | `reviewEntitlements`, `reviewAccessAttempts`, `reviewAccessAudit`, `reviewAccessCodeClaims` | Alan / türetilmiş kimlik |
| Sayaçlar | `readingAdmission`, `lunaFreeText` | Türetilmiş kimlik / `identity` |

### Düzeltme (`src/account/owner-commerce-sweep.ts`, `account-deletion.ts` içinden çağrılıyor)
- **Fal paketi:** Önce defterin kendi dizinli temizliği (`purgeOwnerFortuneRecords`) çalışıyor. Ardından sahip alanı sorgularıyla, dizinde olmayan kalıntılar da siliniyor.
- **Türetilmiş kimlikli belgeler:** Sahip alanı olmayanlar, kimlikten hesaplanan belge kimliğiyle siliniyor.
- **Sahiplik güvenliği:** Her yazma kendi transaction'ında kaydı yeniden okuyor ve sahibi tekrar kontrol ediyor. Başka hesabın kaydına dokunulmuyor; zehirli dizin testiyle doğrulandı.
- **Gereksiz yazma yok:** Fal geçmişi olmayan bir hesapta hiçbir transaction açılmıyor.
- **Hata durumu:** Herhangi bir hata makbuzu `deleting` durumunda bırakıyor. Yeniden deneme temizliği baştan, idempotent olarak tamamlıyor.
- **Makbuz:** Yeni `anonymizedCommerceRecords` sayacı eklendi. İstemci makbuz alanlarını okumuyor, yani istemci tarafında etkisi yok.
- **Uzlaştırma aracı:** Daha önce silinmiş hesaplardaki kalıntıları bulmak için yeni koleksiyonları da tarıyor.

### Saklanan kayıtlar ve gerekçeleri
| Kayıt | Ne kalıyor | Gerekçe |
|---|---|---|
| `readingCreditPurchases` | Sahipsiz tombstone: platform, ürün, `revokedBeforeGrant` | Aynı mağaza işleminin yeniden hak yazmasını engellemek. Testte başka hesap aynı işlemi deneyince reddedildi. |
| `readingEntitlementPurchases` | `ownerUserId=null`, mağaza `transactionId`, ürün, eski sahibin hash'i | İade ve dolandırıcılık işlemleri; tekrar kullanım engeli |
| `purchaseBindings` (değişmedi) | Anonim, hash'lenmiş sahip geçmişi | Premium bütünlüğü |
| `reviewAccessCodeClaims` | `identityKey = deleted:<hash>` | İnceleme kodu harcanmış kalmalı; başkası kullanamamalı |
| `readingCreditNotices`, `readingCommerceEvents`, `readingEntitlementTrialDays`, `deepTarotPassControl` | Değişmiyor | Hesap kimliği içermiyor |
| `responseReplay`, `securityRateWindows` | TTL ile kendiliğinden siliniyor (TTL production'da etkin, doğrulandı) | Hesaba göre aranamıyor; en fazla dakikalar/saatler süren kayıtlar |
| `aiSpend*`, `readingAiSpendReservations` | Değişmiyor | Bütçe muhasebesi; kimlik değil işlem/kapsam hash'i tutuyor |
| `accountDeletionReceipts` | 30 gün | Silmenin kabul edildiğinin kanıtı |

**Cloud Storage:** Silme `reading-staging/`, `soulmate-portraits/` ve `speech-clips/<hesap>/` nesnelerini zaten kapsıyordu. Production bucket yaşam döngüsü kuralları salt okunur olarak doğrulandı: 1 / 30 / 2 gün.

**Bilinen sınır:** Uzlaştırma aracı, yalnız türetilmiş kimlikle tutulan kalıntıları (örneğin eski okuma hakkı bakiyesi) tek başına bulamaz. Bunlar, aynı hesap başka bir kayıtla bulunduğunda temizlenir.

## 2. Testler
| Test | Sonuç |
|---|---|
| `tests/account-deletion-commerce-v12.test.ts` (yeni, 5 test): A tamamen silinir ve B birebir aynı kalır; tombstone tekrar kullanımı engeller; ikinci silme hiçbir şeyi değiştirmez; 5 farklı noktada kesilen silme kabul edilmez ve yeniden deneme tamamlar; zehirli dizin başka hesaba ulaşamaz; geçmişi olmayan hesapta silme etkisizdir | 5/5 PASS |
| Firestore emülatörü `tests/emulator/account-deletion-commerce.emulator.test.ts` (yeni, 2 test): gerçek Firestore istemcisiyle B ve sahipsiz kayıtların içeriği ve güncellenme zamanı aynı kalıyor; tekrar kullanım engelleniyor; idempotent; silmeden sonra B satın alıp hak ayırıp kullanabiliyor | 2/2 PASS (emülatör toplam 17/17) |
| Mevcut silme testleri (4K, 4L, R4, bildirim, kota, hedef bağlama…) | 67/67 PASS |
| Backend tam paket | 4139 PASS, 5 FAIL. Hepsi taban çizgisindeki eski hatalar: Coffee V3 sınırı ×2, Dream dondurulmuş kanıt ×2, Tarot 6E.5. Yeni gerileme yok. |

**Paket:** `artifacts/critical-fix-20261110/candidate-src-v12.zip`, SHA-256 `c04e3dedc12a8f0d8365c2d8858991ccf8ac46af2d7613dba932f2a41c4ec96f`. Yama: `candidate-v11-to-v12.src.patch`.

## 3. Yasal metin taslakları (yayınlanmadı)
`artifacts/legal-drafts-20261111/`:
- `en/privacy-policy.md`, `en/terms-of-use.md`, `en/data-deletion.md`
- `tr/gizlilik-politikasi.md`, `tr/kullanim-sartlari.md`, `tr/veri-silme.md`

**Kaynaktan doğrulanan iddialar:**

| Konu | Taslaktaki ifade | Kaynak |
|---|---|---|
| Fal hakkı durumları | ayrılır → kullanılır; başarısızlıkta geri döner; belirsizse beklemede, kanıtla çözülür; süresiz | `reading-credit-ledger.ts` (durum makinesi, `settleHeldFromEvidence`) |
| Mağaza iadesi | Kullanılmamış haklar iptal edilir | `revokeUnusedFromPurchase`, `applyStoreRevocation` |
| Paket ürünleri | `app.oracly.fortune.single/three/ten` (Android) | 00143 env `ORACLY_FORTUNE_PACK_*_ANDROID` |
| Günlük ücretsiz fal | 00:00 UTC yenilenir; başarısız fal hakkı harcamaz | `ritual-quota.ts` (`renews: 'UTC'`), 4C canlı QA |
| Luna sesi | OpenAI TTS; dinleme 6 saat; kayıt TTL ile silinir; mp3 2 gün | `openai-speech.ts`, `speech-retention.ts`, `luna-speech-gate.ts`; Firestore TTL listesi; bucket yaşam döngüsü |
| Mikrofon | Cihazın konuşma tanıma hizmeti; ses ORACLY'ye gitmiyor, yalnız metin | `speech_to_text` kullanımı (`onDevice` zorlanmıyor) |
| Yanıt tekrarı | Hesaba göre aranamıyor; ~10 dakika TTL | `response-replay-repository.ts`, TTL etkin |
| Silme kapsamı ve istisnalar | Yukarıdaki tablo | v12 silme kodu ve testleri |

**Düzeltilen yanlış ifade:** Eski veri silme sayfası, yanıt tekrarı kayıtlarının hesap silmeyle temizlendiğini söylüyordu. Gerçekte TTL ile siliniyorlar.

**Açık bırakılanlar:**
- `[HUKUKİ İNCELEME]`: dijital içerikte cayma hakkı ifadesi.
- Yürürlük tarihi.
- iOS için fal paketi ürün kimliği production'da tanımlı değil; bu yüzden metinde paketler yalnız Android için yazıldı.

## 4. Google Play Veri Güvenliği formunda gerekenler
Mevcut form içeriğini göremiyorum. Aşağıdakiler kontrol edilmeli veya eklenmeli:

| Veri türü (Play) | Beyan | Not |
|---|---|---|
| Finansal bilgi → **Satın alma geçmişi** | Toplanır; uygulama işlevi için; hesapla ilişkili; paylaşılmaz | Fal paketleri ve Premium. Silmede sahip bağı kaldırılarak saklandığı belirtilmeli. |
| Uygulama etkinliği → **Kullanıcının oluşturduğu diğer içerik** | Toplanır | Fal soruları, sohbet ve rüya metinleri, sesle yazdırılan metin |
| Mesajlar / içerik → Luna yanıtlarının sunucuda geçici saklanması | Toplanır (geçici değil: 6 saat + TTL) | "Ephemeral" işaretlenmemeli |
| Fotoğraflar | Toplanır | Kahve, el ve Soulmate görselleri; süreli silme |
| **Ses kayıtları** | ORACLY toplamaz | Ses cihazın tanıma hizmetinde kalıyor. İnceleme kararı: platform hizmetinin işlemesi ORACLY'nin toplaması sayılmıyor. Formda "Ses: toplanmaz" yazmalı. |
| Cihaz veya diğer kimlikler | Toplanır | Anonim Firebase UID, bildirim token'ı |
| **Reklam kimliği / reklam** | Toplanmaz; uygulamada reklam yok (bu sürüm) | Release manifest'te AD_ID ve AdMob kaldırılmış. Formda "Reklam içerir: Hayır" olmalı. |
| Aktarımda şifreleme | Evet | HTTPS/TLS |
| Silme talebi | Evet: uygulama içi ve web bağlantısı | Bazı verilerin yasal/meşru nedenle saklandığı belirtilmeli |

## 5. Production'a güvenli dağıtım için adımlar (ayrı onay gerekir)
1. v12 paketinin onayı: zip SHA-256 `c04e3ded…ec96f`.
2. Build ve %0 test revision:
   - env, 00143'ün tam env'i olmalı;
   - `--update-env-vars` ve `--to-latest` kullanılmamalı;
   - QA test revision'ında kill switch açık olmalı.
3. Canlı QA, yalnız QA hesaplarıyla:
   - anonim QA hesabında fal paketi kaydı test yolu ile oluşturulur (gerçek satın alma yok, sunucu tarafı tohum);
   - `/v1/account/deletion` çağrılır;
   - QA hesabının kayıtlarının gittiği ve başka hiçbir kaydın değişmediği salt okunur karşılaştırmayla doğrulanır.
4. Daha önce silinmiş hesaplar: uzlaştırma aracı **dry-run** ile çalıştırılır (salt okunur). `--apply` için `ORACLY_DELETION_RECONCILE_APPROVED=yes` ve ayrı onay gerekir.
5. Trafik geçişi:
   - tek adımda `--to-revisions=<v12>=100`;
   - v12 yalnız silme yolunu değiştiriyor, worker ve ödeme yolu aynı;
   - 00143'e geri dönüş güvenli (şema değişikliği yok).
6. Yasal metinler: hukuki inceleme ve yürürlük tarihinden sonra GitHub `docs/` altında yayımlanır. Play Veri Güvenliği formu aynı gün güncellenir.

## 6. Android RC'nin yeniden derlenmesi gerekiyor mu?
**Hayır.**
- Düzeltme yalnız backend'de.
- Yasal bağlantıların adresleri aynı kalıyor; RC 26111101 bu adreslere bağlanıyor.
- İstemcide değişiklik yok.

Yasal metinlerin yayımlanması ve backend v12'nin production'a alınması, Play yayınından önce tamamlanmalı.
