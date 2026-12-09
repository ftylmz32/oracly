# PRODUCT FIX 24/25 — QA cloud prep (PO approval required)

Local code is ready. Do **not** create these in cloud without Product Owner approval.
Do **not** run against production `(default)` database or `oracly-api`.

Constants:

- Project: `oracly-7f613`
- Region: `europe-west1`
- QA service: `oracly-api-play-qa`
- QA Firestore DB: `oracly-play-qa`

---

## 1. Firestore composite indexes (QA database only)

Repo source: `firestore.indexes.json` (spendDecisions + energyPackDeliveries).

### Exact commands (create)

```bash
gcloud firestore indexes composite create \
  --project=oracly-7f613 \
  --database=oracly-play-qa \
  --collection-group=spendDecisions \
  --query-scope=COLLECTION \
  --field-config=field-path=state,order=ascending \
  --field-config=field-path=decisionId,order=ascending

gcloud firestore indexes composite create \
  --project=oracly-7f613 \
  --database=oracly-play-qa \
  --collection-group=energyPackDeliveries \
  --query-scope=COLLECTION \
  --field-config=field-path=storeFinish,order=ascending \
  --field-config=field-path=deliveryId,order=ascending
```

### Verify (read-only)

```bash
gcloud firestore indexes composite list \
  --project=oracly-7f613 \
  --database=oracly-play-qa \
  --filter='collectionGroup:spendDecisions OR collectionGroup:energyPackDeliveries'
```

Refuse if `--database` is missing or `(default)`.

---

## 2. Scheduler → QA service (FIX 26 routes ready; jobs still need PO create)

OIDC routes exist on Play QA only (`verifyCloudTask`, same as premium-ack):

| Job | Entry | HTTP route |
|-----|-------|------------|
| energy-pending-consume | `runEnergyPendingConsumeBatch` | `POST /v1/internal/energy/pending-consume` |
| held-reconcile | `createQaHeldReconcileWorker` → `runBatch` | `POST /v1/internal/spend/held-reconcile` |

Premium pattern (already live): `POST /v1/billing/premium-ack/sweep` (OIDC via `verifyCloudTask`).

### Resolve QA URL (read-only; do not print secrets)

```bash
gcloud run services describe oracly-api-play-qa \
  --project=oracly-7f613 \
  --region=europe-west1 \
  --format='value(status.url)'
```

### Commands to run ONLY after PO-approved scheduler create

Routes are in code (FIX 26). Do **not** create jobs until PO approves cloud create:

```bash
# Replace QA_URL and QA_RUNTIME_SA after describe. Do not create without PO approval.

gcloud scheduler jobs create http oracly-qa-energy-pending-consume \
  --project=oracly-7f613 \
  --location=europe-west1 \
  --schedule='*/5 * * * *' \
  --time-zone='Etc/UTC' \
  --uri="$QA_URL/v1/internal/energy/pending-consume" \
  --http-method=POST \
  --oidc-service-account-email="$QA_RUNTIME_SA" \
  --oidc-token-audience="$QA_URL" \
  --attempt-deadline=120s

gcloud scheduler jobs create http oracly-qa-held-reconcile \
  --project=oracly-7f613 \
  --location=europe-west1 \
  --schedule='*/5 * * * *' \
  --time-zone='Etc/UTC' \
  --uri="$QA_URL/v1/internal/spend/held-reconcile" \
  --http-method=POST \
  --oidc-service-account-email="$QA_RUNTIME_SA" \
  --oidc-token-audience="$QA_URL" \
  --attempt-deadline=120s
```

Until PO approves creating the jobs against `oracly-api-play-qa`, **do not create them**. RTDN `observe` consume retry still works without scheduler.

---

## 3. Energy AdMob SSV callback (real path)

Path (code): `GET /v1/energy/ad-ssv`

Full URL for AdMob console (QA only):

```text
https://<oracly-api-play-qa status.url>/v1/energy/ad-ssv
```

Resolve `<status.url>` with the describe command in §2. Do not point production AdMob units at this path.

Claim secret must **differ** from `ORACLY_REWARDED_AD_CLAIM_SECRET` (shared secret disables energy ads).

---

## 4. QA env names to verify (values never printed)

Energy ads enable only when **all** of these resolve on Play QA (`K_SERVICE=oracly-api-play-qa` + `FIRESTORE_DATABASE_ID=oracly-play-qa`):

| Name | Role |
|------|------|
| `ORACLY_ENERGY_AD_CLAIM_SECRET` | HMAC claim (≠ ritual/gem secret) |
| `ORACLY_ENERGY_AD_UNIT_IDS` | Dedicated rewarded unit id(s) |
| `ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP` | Global day cap |
| `ORACLY_ENERGY_AD_START_WINDOW_MS` | Start window |
| `ORACLY_ENERGY_AD_CALLBACK_WINDOW_MS` | Accept window (≥ start) |
| `ORACLY_ENERGY_AD_RATE_MAX` | Per-account rate |
| `ORACLY_ENERGY_AD_RATE_WINDOW_MS` | Rate window |

Also required for energy **packs** on QA (FIX 22): Play package + credentials/ADC, Apple bundle/roots when iOS packs tested, `ORACLY_READING_BILLING_QA` as coded for QA store catalog.

### Presence check (names only; strips values)

```bash
gcloud run services describe oracly-api-play-qa \
  --project=oracly-7f613 \
  --region=europe-west1 \
  --format='yaml(spec.template.spec.containers[0].env)' \
| Select-String -Pattern 'name: (ORACLY_ENERGY_AD_|FIRESTORE_DATABASE_ID|K_SERVICE|GOOGLE_PLAY_|APPLE_BUNDLE|ORACLY_READING_BILLING_QA|ORACLY_REWARDED_AD_CLAIM_SECRET)'
```

Live presence on the current revision is **UNVERIFIED** until PO runs the check.

---

## 5. C-004 QA yayın adayı — PRODUCT FIX 01–24 (+ FIX 26 route wiring)

### Dahil (FIX 01–24 ürün değişiklikleri + FIX 26 OIDC bağları)

- `backend/src/ads/admob-ssv.ts`, `routes/ritual-reward-ssv.ts`, `routes/rewarded-ads.ts`
- `backend/src/energy/**` (ledger, pack, SSV, pending-consume worker, orchestrator adapters used by coffee)
- `backend/src/routes/energy-wallet*.ts`, `routes/qa-scheduler-workers.ts`, fortune-pack notification energy hook wiring
- `backend/src/reading/reading-processor.ts` (paid_held reconcile required), `coffee-spend-port-resolver.ts` (`createQaHeldReconcileWorker`)
- `lib/features/fortune_pack/energy/**`, related purchase flow / recovery / store port
- FIX 01–23 ürün yüzeyleri (yalnız gerekli ürün dosyaları; yedek/secret değil)
- `firestore.indexes.json` (QA index defs)
- `artifacts/test-runs/d219-allowlist.*` + `backend/vitest.config.ts` anchors only as needed for allowlisted FIX tests

### Hariç (yayın kapsamına alma)

- `backend_candidate_20261106/**` (CANDIDATE-TREE-UNIGNORED)
- `*.jks`, `key.properties`, `.env*`, `tool/dart_defines*.json` içerikleri, review access materyali, `GIZLI_REVIEW_ACCESS`
- Eski yedek / scratch / legal-drafts / unrelated dream-phase churn
- Production `(default)` index veya `oracly-api` scheduler hedefleri
- Production bayrakları (`COFFEE_SPEND_PRODUCTION_ENABLED` vb. açma)
- Cloud Scheduler job create / deploy (ayrı PO onayı)

### Commit uyarısı

Ağaç şu an FIX dışı yüzlerce dosya içeriyor (`integrate/single-source-20261125`, HEAD `60d54e05`). Toplu `git add -A` **yasak**. Aday commit yalnız yukarıdaki dahil listeden seçilir; ayrı PO commit onayı gerekir.

---

Production flags stay off. No deploy in this prep file alone.
