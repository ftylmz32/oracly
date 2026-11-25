# Production traffic switch — review access (2026-11-25)

No code, hash or token appears here. The reviewer code lives only in
`C:\ORACLY\GIZLI_REVIEW_ACCESS\oracly_review_access_code_20261125b.txt` (user-only ACL).
The previous code was exposed in a session transcript and is revoked:
- its hash is in no serving or tagged revision (tags review-p0 and review-p1 were removed);
- its grants answer `code_retired` on 00153.

## Target

`oracly-api-00153-now` (tag `review-p2`), image `oracly-api@sha256:09b05f4d…` (commit b54f73dd).

## Preflight (2026-11-25, all PASS)

- 00153 is Ready. Versus 00149 only REVIEW_ACCESS_CODE_HASHES / _ENABLED / _TTL_DAYS differ;
  service account, resources, timeout and concurrency are identical.
- Release gate: PASS with `--expect-code-file` on the new code. The revoked code is NOT
  configured (the gate fails as expected).
- Storage kill switch `reviewAccessControl/global` is not set. AI spend today: 0.13 of 5.00 USD.
- E2E on the review-p2 tag: 36/36.
  - Revoked code refused; old-code grant is `code_retired`.
  - New code works on 3 independent accounts.
  - Normal paywalls intact.
  - Luna voice returns real MP3.
  - Paid V3 settles its credit.
  - Revocation works.

## Switch

    gcloud run services update-traffic oracly-api --project=oracly-7f613 --region=europe-west1 --to-revisions=oracly-api-00153-now=100

## Post-switch checks (within 10 minutes)

1. `curl https://oracly-api-uya7zqzwra-ew.a.run.app/health` → 200.
   Unauthenticated `/v1/review-access/status` → 401.
2. `gcloud run services describe oracly-api --format=json | node backend/scripts/check-review-access-release.mjs --stdin --expect-code-file=<protected file>` → PASS.
3. Smoke on the stable URL: the new code works, the revoked code is refused, and a normal
   account's paywalls hold. No paid V3 run.
4. Logs: no new 5xx; `review_access_off_in_release` absent; the worker task path answers 200.

## Rollback (one command, no rebuild)

    gcloud run services update-traffic oracly-api --project=oracly-7f613 --region=europe-west1 --to-revisions=oracly-api-00149-nam=100

00149 is Ready, and its image and env are immutable (tag prod-v13).

Emergency stop without changing traffic: `scripts/review-access-admin.ts disable … --apply`.

## Play Console — App access (449 characters with the code; limit 500)

```
No login needed; the app signs in anonymously.
To unlock all paid features:
1. Tap Premium (top right).
2. Scroll down, tap "Review access" (TR: "İnceleme erişimi").
3. Enter the code and tap "Activate" (TR: "Etkinleştir").
Code: <CODE>
Reusable on any device and account, also after reinstall; never expires. Unlocks Premium, Soulmate, Luna chat, Deep Tarot and coffee/palm fortune packs (single/3/10) with no payment or ads.
```

Replace `<CODE>` with line 1 of the protected file.

## Notes

- The test phone's account was activated with the revoked code, so after the switch it shows
  no review access until the new code is entered.
- The signed AAB is unchanged. `C:\ORACLY\RELEASE_26112501\ORACLY-1.0.1-26112501.aab`
  (SHA-256 `8437c57c18ffe33f7b5490bb02e8fb19e915ae067dc5ac89969c7d7fcdc284c5`) was re-verified:
  - upload key `E7:89:56:1F…`;
  - none of the new code, the revoked code or their hashes, no tag or QA host, no debug provider;
  - not debuggable; same defines as live.
