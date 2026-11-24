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

## Known pre-existing issue (not changed here — product owner decision)

Turkish-UI Coffee uses the three-photo V3 flow (client flag on in release builds). The v13 paid route
refuses paid V3 for everyone (503, no credit reserved) because V3 runs on a pinned revision that does not
settle fortune credits. Paid Coffee from fortune packs therefore fails in Turkish UI for buyers and
reviewers alike; Palm, and Coffee V2 (non-Turkish UI), work. Fixing it changes the paid pipeline and
needs separate approval.

## Deploy runbook (NOT executed — requires product-owner approval)

1. Build the image from `backend/` (Cloud Build, region europe-west1) and tag it `review-p0-20261125`.
2. `gcloud run deploy oracly-api --image <digest> --region europe-west1 --no-traffic --tag review-p0
   --update-env-vars REVIEW_ACCESS_ENABLED=true,REVIEW_ACCESS_TTL_DAYS=30,REVIEW_ACCESS_CODE_HASHES=<hash from the protected file>`
   (`--update-env-vars` only; never `--set-env-vars`, which would wipe the other keys).
3. Smoke the tag URL (`/health`, unauthenticated review routes answer 401).
4. `gcloud run services update-traffic oracly-api --to-tags review-p0=100`.
5. Real device (Play build): two fresh installs / anonymous accounts activate the same code; Premium,
   Soulmate, Luna, Deep Tarot, a paid Palm reading; logs show `review_granted`.
6. Rollback (one command): `gcloud run services update-traffic oracly-api --to-revisions oracly-api-00149-nam=100`.
7. Play Console → App access: "No login required. Open Premium → 'Review access code' and enter the code
   below. The code is reusable on any device and account and does not expire." + the code.

Emergency stop without deploy: `scripts/review-access-admin.ts disable … --apply` (control document).
One account: `revoke --uid=<firebase uid> --apply`. Compromised code: remove its hash and redeploy.
