# Android release preparation — 1.0.1+26112501 (2026-11-25)

> **SUPERSEDED 2026-11-25.** The live Play build is 26111102 (1.0.0) = `ba07f793`, proven against the
> Play Console AAB/APK. The Android release is prepared on branch `release/android-26112501`
> (worktree `C:/ORACLY/ORACLY_RELEASE_26112501`, docs/release/ANDROID_1.0.1_26112501.md). The client in
> THIS branch (72802929 base) must not be used for the AAB.

No code, hash, key or secret value appears in this document.

## Version

- Repository maximum before this release: `1.0.0+26111103` (commit `72802929`; also on
  `recovery/oracly-mobile-20261117`). No branch carries a higher versionCode.
- Play Console could not be read from this machine (Play Developer API: HTTP 403 for the local
  credentials), and no AAB or upload record exists on disk. **The product owner must confirm in
  Play Console → App bundle explorer that no uploaded versionCode is ≥ 26112501** (all tracks,
  including internal / closed testing).
- Prepared: `version: 1.0.1+26112501` (versionName 1.0.1 is a product choice; Play only requires
  the higher versionCode).

## Open decision before building the AAB — which client code ships

**Update 2026-11-25: a client change IS required.** Commit 779c57f7: reviewer-access calls sent
no Firebase ID token, and Google review on 2026-11-18 got 401. The release must contain it.
Apart from that commit and the version bump, the client in this branch is exactly `72802929`
(RC 26111103). The production dart-defines file was edited on 2026-11-20 14:34 in the recovery
worktree, so the 2026-11-20 Play build may have been made from the recovery branch, which by
that date had three more client commits:

| Commit | Date | Change |
|---|---|---|
| `e56345c9` | 11-17 | privacy: safely disable unfinished web deletion code UI |
| `cf4d32d5` | 11-18 | fortune: share the approved free-reading lobby with palm |
| `8f148743` | 11-18 | qa: keep Play QA off production data and hosts |

Shipping `72802929` would bring back the web-deletion UI that `e56345c9` disabled. Do not build
from the recovery HEAD: its later client commits (2026-11-21..23, e.g. six verified ads for a free
reading) need backend routes that production v13 does not have.

Recommended base: the commit that produced the current Play build (confirm in Play Console by
upload date), plus this version bump only.

## Build (after the decision; not executed)

1. `android/key.properties` → the upload keystore (kept outside git; `android/.gitignore`).
2. `flutter build appbundle --release --dart-define-from-file=tool/dart_defines.production.json`
   (the 2026-11-20 production defines: stable `oracly-api` host, live Hosting legal URLs,
   `ORACLY_COFFEE_V3_ENABLED=true`).
3. Verify the bundle: versionCode 26112501, package `app.oracly`, upload-key certificate.
4. Smoke on the TECNO KN8 (user 0 only) before upload.

## Play Console — App access (paste; replace the placeholder with the code from the protected file)

> All functionality is available without a login. To unlock every paid feature for review, open
> **Premium → "Review access code"** (Turkish UI: **"İnceleme erişim kodu"**) and enter:
> `<CODE FROM C:\ORACLY\GIZLI_REVIEW_ACCESS>`
> The code works on any device and any number of accounts, also after reinstalling, and does not
> expire. After entering it, Premium, Soulmate, Luna (text and voice), Deep Tarot and personal
> fortunes (single / 3 / 10 packs, coffee and palm) open without payment or ads.

## Release order

1. Backend first (approval): deploy, gate PASS, no-traffic test, traffic move.
2. Play Console App access text + code.
3. AAB 26112501 to Play (approval), then reply to the policy notice.

## Build toolchain (verified 2026-11-25)

Flutter 3.44.8 (`C:\src\flutter_3.44.8`). Flutter 3.50 refuses the project's Gradle 9.1.0. Copy
`android/app/google-services.json` from the recovery worktree (gitignored; same Firebase app).

## Identifying the Play 26111103 source (no guessing)

Local evidence cannot settle it: no release artifact, no Gradle bundleRelease log, and Play API is
403 here. Since 2026-11-12 production received no call to a recovery-only endpoint and no 404.
Method: Play Console → App bundle explorer → 26111103 → download the signed universal APK, then
compare its `libapp.so` strings with markers from 72802929 (web deletion code UI) and
e56345c9 / cf4d32d5 (UI disabled; shared free-reading lobby, `ritual-quota/rewarded`).
