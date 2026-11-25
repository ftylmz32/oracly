# Review Access P0 — Google Play App access (2026-11-25)

No code, hash, token or secret value appears in this document.

## Root cause (production, read-only evidence)

- Android release 1.0.0+26111103 calls the stable `oracly-api` URL (codemagic.yaml).
- 100 % of traffic: revision `oracly-api-00149-nam` (tag `prod-v13`, image `prod-v13-20261112`).
- That revision has `REVIEW_ACCESS_ENABLED=false` and no `REVIEW_ACCESS_CODE_HASH(ES)`.
  The route answers `not_configured` for every code; the app shows "Bu kod şu anda geçerli değil".
- Logs 2026-11-23 06:02–06:05 UTC: 6 activations, all `review_not_configured` on 00149-nam.
- The hash was removed and the flag set to false during the prod-v11 rollout (2026-11-11) and never restored.
- Even when enabled, the v13 design broke Google's rules: single-account codes (anonymous auth ⇒ every
  reviewer device is a new account ⇒ `code_already_used`), 14-day non-renewable grants, and locks that
  could refuse the valid code. Fortune packs and Deep Tarot (production runs `legacy_gems`) were not opened.

## v13 source recovery (verified)

- v13 TypeScript was not in git or on disk. It was recovered from the Cloud Build source archive
  uploaded 2026-11-12T09:49:49Z (`gs://oracly-7f613_cloudbuild/source/1794476987.767584-…tgz`),
  one minute before the prod-v13 image was created.
- Verification: `npm ci` + `tsc -p tsconfig.prod.json` reproduces the production `dist` layer
  byte-for-byte (276 / 276 files); package.json, package-lock.json and Apple root certificates are
  identical to the image; the dist layer digest matches the production manifest.
- Branch `fix/review-access-play-p0-20261125` (worktree `C:\ORACLY\ORACLY_REVIEW_ACCESS_P0`) is based on
  the 26111103 client commit `72802929`, with `backend/` replaced by the recovered v13 tree
  (line endings normalised to LF; deploy scripts the archive excluded kept from git).

## Changes (backend only — the current Play build needs no new AAB)

| File | Change |
|---|---|
| `review/review-access-repository.ts` | Reusable code (per-account claim, never `code_already_used`); same code renews expired grants; sliding 30-day window; grants of a removed code end (`code_retired`); review fortune slot with daily cost guard; canonical code hash (case/space/hyphen-insensitive). |
| `routes/review-access.ts` | Configured code never refused by per-identity or global locks (wrong codes still throttled, recorded, audited); `/status` slides an active grant. |
| `review/review-aware-premium-guard.ts`, `reading/soulmate-entitlement-guard.ts` | `isReviewAccessActive` (optional interface member; purchase-only guards never implement it). |
| `reading/tarot-premium-gate.ts` | In `legacy_gems` mode an active reviewer reads Deep Tarot like Premium (no Gem debit). Everyone else unchanged. |
| `review/review-fortune-credits.ts` (new), `routes/fortune-pack-access.ts`, `routes/paid-reading-operations.ts`, `server.ts` | A reviewer with no credit gets ONE credit through the existing ledger `grant` (source `review_access`, key `review-access:<day>:<slot>`), ≤ 20 per account per Turkey day; the unchanged paid pipeline reserves / consumes / refunds it. |
| `reading/reading-credit-ledger.ts` | `grant` accepts an audit `source` label (default unchanged). |
| `config.ts` | `REVIEW_ACCESS_TTL_DAYS` default 30; `REVIEW_ACCESS_FORTUNE_DAILY_MAX` (default 20). |
| `scripts/review-access-code.mjs` | Operator tool: writes a 125-bit code only to a protected file, prints only its hash. |
| `tests/review-access.test.ts`, `tests/review-access-code-tool.test.ts` | Permanent regression suite (22 tests). |

Compiled delta versus production: 9 changed JS files + 1 new file; nothing else.

Client gates (26111103) checked: Premium `isPremium` includes the review grant; the review code link is
always visible on the Premium screen; Deep Tarot is Premium-gated client-side (no Gem cost); fortune
entry opens from the server access snapshot (`available > 0`); acceleration is retired; ads are off
for Premium. No client change is required.

## Paid fortunes (fixed 2026-11-25, product-owner approved — commit f2296761)

- Root cause: Coffee V3 tasks are pinned to revision `oracly-api-00071-bb2` (tag rc5c1090a0, Oct 20),
  whose worker predates the fortune-credit ledger; v13 therefore refused every paid V3 (Turkish UI) with 503.
  Fix: a V3 operation with a bound credit is scheduled to the release worker (stable target), which settles
  credits; free V3 stays pinned. Ledger unreadable → no task. The V3 interpretation code is byte-identical
  between 00071 and v13 (118/121 `ai/` modules; the 3 that differ are spend accounting only) and the model
  env is identical, so output is unchanged.
- Pre-existing defect found while testing: a settled paid reading never released its active-reading slot
  (ledger `settleOperation` bypassed `repository.mutate`), so after six paid readings an account hit the
  6-active cap permanently — a 10-pack buyer could not spend the last four credits. Fixed in the same
  transaction as the credit write.
- Review credits carry `origin: review_access`; when review access ends (revoked / expired / code retired /
  kill switch) unused review credits are revoked before any reservation (fail closed).

## Test status (backend, 2026-11-25)

- 4007 passed, 0 failed, 2 skipped (skips pre-existing). Earlier 16 failures were stale pre-v13 tests
  (fake bucket without `getFiles`, V3 file allowlists without the v13 paid route); proof and alignment in
  commit 0a630124. Client (26111103 base): 67 review-access / fortune-pack tests pass.

## No-traffic testing without weakening production

- App Check is verified against Firebase JWKS (bypass off). Seven App Check debug tokens are already
  registered for app.oracly (incl. `TECNO-KN8-debug-20261121`); a debug build with the debug provider and
  the tag URL as backend reaches the new revision with real tokens. Paid V3 tasks from the tag revision run
  on the stable worker (also v13 with settlement), so the test is valid before traffic moves.
- Existing isolated QA: service `oracly-api-play-qa` with database `oracly-play-qa`
  (`scripts/deploy-play-qa.sh` on the recovery branch refuses production data and hosts).

## Deploy runbook (NOT executed — requires product-owner approval)

`docker` is not installed here; build the image with Cloud Build from `backend/` at commit 893ee5d1+.

1. `REVIEW_ACCESS_CODE_HASHES=<hash from the protected file> NO_TRAFFIC=true REVISION_TAG=review-p0
   scripts/deploy-cloud-run.sh` (or the equivalent `gcloud run deploy --no-traffic --tag review-p0
   --update-env-vars …`). The release gate runs before deploy and on the new revision.
2. `gcloud run revisions describe <new> --format=json | node scripts/check-review-access-release.mjs
   --stdin --expect-code-file=<protected file>` → PASS.
3. Tag URL smoke + debug-build device test (above).
4. `gcloud run services update-traffic oracly-api --to-tags review-p0=100`.
5. Rollback: `gcloud run services update-traffic oracly-api --to-revisions oracly-api-00149-nam=100`.
6. Play Console App access text: see ANDROID_RELEASE_PREP_26112501.md.

Emergency stop without deploy: `scripts/review-access-admin.ts disable … --apply` (control document).
One account: `revoke --uid=<firebase uid> --apply`. Compromised code: remove its hash and redeploy
(gate override `REVIEW_ACCESS_RELEASE_OVERRIDE=security-incident`).

## 2026-11-25 — 0%-traffic production revision (approved) — evidence

No code, hash or token appears here.

- Image: Cloud Build `bdf62940`, `oracly-api@sha256:3d173d8c…` from commit 12a95900. Its dist is
  byte-identical (277/277) to a local `tsc` build of that commit.
- Revision `oracly-api-00151-qun`, tag `review-p0`, **0 % traffic**. `oracly-api-00149-nam` keeps
  100 %. Only REVIEW_ACCESS_ENABLED / _CODE_HASHES / _TTL_DAYS differ; SA, resources and timeout
  are identical.
- Release gate: PASS before deploy (inherited env) and on 00151 (`--expect-code-file`). Today's
  00149 config FAILS the gate.
- E2E on the tag URL: real anonymous Firebase accounts; App Check from the registered device
  debug token via `exchangeDebugToken`. 31/32 pass: normal paywalls, reusable code on 3 accounts,
  wrong code, isolation, Luna text, Deep Tarot, review credit in Firestore, real three-photo paid
  V3 (task → stable worker 00149, not pinned 00071; result ready, credit consumed), revocation.
  The 1 failure: Luna voice 503 spend_guard — a production defect since 2026-10-20, fixed locally
  in 4bc682c0, **not deployed**.
- Google review 2026-11-18 11:19–11:28 UTC: 10 activations answered 401 while the same device's
  auth + App Check wallet calls answered 200. Client token defect, fixed in 779c57f7.
  **A new AAB is required.**
- Rollback: `gcloud run services update-traffic oracly-api --to-revisions oracly-api-00149-nam=100`
  (00149 Ready; immutable image and env; also reachable at tag prod-v13).
