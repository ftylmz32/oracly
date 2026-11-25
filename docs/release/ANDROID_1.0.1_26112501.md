# Android 1.0.1 (26112501) — Google Play policy fix release

No code, hash, key or secret value appears in this document.

## Source (proven, not assumed)

Live Play build 1.0.0 (26111102) = commit `ba07f793`, built from a clean tree. Evidence uses the
AAB and universal APK downloaded from Play Console (2026-11-25):

- The AAB upload certificate matches the local upload keystore (`E7:89:56:1F…`).
- `ba07f793` rebuilt (Flutter 3.44.8, `tool/dart_defines.release_26112501.json`) gives a libapp.so
  of the same size, 17 892 240 bytes. The normalized string sets differ only in the build directory
  (live: `D:/oracly_integrate_20261109`).
- `classes2.dex` is identical. `classes.dex` differs only in the R8 map id and one lambda index.
  The flutter assets differ only in line endings.
- Markers of 72802929 (0/27) and cf4d32d5 (0/34) are absent from the live binary.

Live defines: the 2026-10-14 production file (stable `oracly-api` host, GitHub legal URLs), plus
`ORACLY_FORTUNE_PACK_CHECKOUT_READY=true`, without `ORACLY_COFFEE_V3_ENABLED`. The live client
creates Coffee V2 unless the runtime V3 flag is on.

## Change vs. live

Only `2f5f5725`: reviewer-access calls send the live Firebase ID token. Google review
(2026-11-18) got 401 because no token was sent. Plus the version bump.

## Build (needs approval; not executed)

1. Flutter `C:\src\flutter_3.44.8`. Copy `android/app/google-services.json` (gitignored; the values
   were verified equal to the live AAB) and `android/key.properties` → upload keystore.
2. `flutter build appbundle --release --dart-define-from-file=tool/dart_defines.release_26112501.json`
3. Verify versionCode 26112501, package app.oracly, upload-key certificate `E7:89:56:1F…`.

## Order

Backend revision with review access ON receives traffic first (gate PASS). Then upload the AAB,
add the Play Console "App access" text + code, and reply to the policy notice.

## Built 2026-11-25 (approved) — not uploaded

- `C:\ORACLY\RELEASE_26112501\ORACLY-1.0.1-26112501.aab`, SHA-256 `8437c57c18ffe33f7b5490bb02e8fb19e915ae067dc5ac89969c7d7fcdc284c5`; built from commit e5599e54.
- Flutter 3.44.8, `tool/dart_defines.release_26112501.json` (same as the live build;
  ORACLY_COFFEE_V3_ENABLED not set, as live). Signed with the upload key `E7:89:56:1F…`;
  android/key.properties was removed after the build.
- Versus live 26111102:
  - libapp.so: the only new code is ReviewAccessAuthToken (2f5f5725).
  - dex: only the R8 map id and one lambda index differ.
  - Assets: identical apart from line endings.
- Not in the bundle: the reviewer code or its hash, revision-tag or Play-QA hosts, the App Check
  debug provider (Play Integrity, as live), and the QA buttons. The manifest is not debuggable.
