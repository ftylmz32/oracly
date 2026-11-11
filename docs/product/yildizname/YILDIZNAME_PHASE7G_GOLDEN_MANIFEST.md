# Yıldızname Phase 7G — Final Production Golden Manifest

**Phase status:** PASS / FROZEN (remediated by Phase 7G.1)  
**Start HEAD (7G capture):** `1ecc3445c0a2e7a47ae0936dd8c9d8a66c1b74f1`  
**7G.1 remediation HEAD base:** `82b4ce43da49711fa10a2fb8180a2547ffb8e982`  
**Canonical viewport:** 390 × 844  
**DPR:** 1.0  
**Pixel locale:** TR  
**Text scale (canonical):** 1.0  
**Comparator:** Flutter `matchesGoldenFile` (exact)  
**Auto-update in normal runs:** NEVER  
**Master directory:** `test/goldens/yildizname/phase7g/`  
**Font strategy:** `test/fonts/Roboto-*.ttf` → `YildiznameGoldenRoboto`  
**Atmosphere:** `AppAssets.yildiznameArchiveBg` + `yildiznameHero` precached before capture  
**Historical inventories:** Phase 7A root + phase7b–phase7f untouched  

## Historical artifact UI (7G.1)

Artifact reopen masters intentionally differ from live:

- Source rule: `legacyArtifact` / `narrativeArtifact` only
- Live with durable artifact id/time does **not** show historical chrome
- Display: `Kayıtlı yorum · <dateCompact(createdAtUtc)>` (TR/EN/RU)

## Update procedure (intentional only)

```bash
flutter test --update-goldens test/visual/yildizname/yildizname_phase7g_golden_master_test.dart
flutter test --update-goldens test/visual/yildizname/yildizname_phase7g_golden_master_b_test.dart
flutter test --update-goldens test/visual/yildizname/yildizname_phase7g_golden_master_c_test.dart
flutter test test/visual/yildizname/yildizname_phase7g_golden_master_test.dart test/visual/yildizname/yildizname_phase7g_golden_master_b_test.dart test/visual/yildizname/yildizname_phase7g_golden_master_c_test.dart
flutter test test/visual/yildizname/yildizname_phase7g_golden_master_test.dart test/visual/yildizname/yildizname_phase7g_golden_master_b_test.dart test/visual/yildizname/yildizname_phase7g_golden_master_c_test.dart
```

Never use `--update-goldens` to silence a regression. Normal CI never passes `--update-goldens`.

## Masters

| Filename | Surface | State | Viewport | Purpose | SHA-256 |
|---|---|---|---|---|---|
| `final_hub_empty_390.png` | hub | empty | 390×844 | A1 entry without birth | `c23b3d15e17a9948419363a390b6551aacda122297b30e17adcc8fc5753d3a6b` |
| `final_hub_with_birth_390.png` | hub | birth ready | 390×844 | A2 entry with birth | `054055d69e0df64bd8abc06adb14e2a989cb378de6606be5ec500fce2d1a4b59` |
| `final_legacy_live_all_actions_390.png` | legacy live | durable + OR | 390×844 | B1 production actions | `45bc9b2a681eea84a57a02a38965162d37805f0af746bc6ac34fb56935c8c78f` |
| `final_legacy_live_capture_failure_390.png` | legacy live | soft fail | 390×844 | B2 no Favorite | `543bd36ac87c862c6fbe21922e7705eb9536723359cf1bcc2fe4297696553431` |
| `final_legacy_artifact_reopen_390.png` | legacy artifact | reopen | 390×844 | B3 historical + reopen | `2bec07878c7a9af27f8bee2dd6cb5b2a21e73cf2f1c23359999cbc5b6ac49143` |
| `final_narrative_reduced_artifact_390.png` | narrative | REDUCED | 390×844 | C1 reduced artifact | `c7ccfa1036228a353d07ed836eee95b46c8f519a733a5ac03bdbf4143c6e174b` |
| `final_narrative_reduced_continuity_390.png` | narrative | REDUCED + echo | 390×844 | C2 continuity | `4329f7b9f1f7b746052e1120b2b7374fe7aec6b52abed09ac7d54e244c7a5d4c` |
| `final_narrative_full_rich_390.png` | narrative | FULL rich | 390×844 | D1 primary master | `1018590f3830641fc5aca607d67d2bc76e331a46d53245f1ac2353ba752e0329` |
| `final_narrative_full_rich_deeper_open_390.png` | narrative | FULL deeper open | 390×844 | D2 fact toggle | `7572fa387fcf59fa6a397ec697e8c17bfca8dbffa02d66894f88a5516f02ec61` |
| `final_narrative_full_continuity_390.png` | narrative | FULL + echo | 390×844 | D3 continuity + historical | `61dee0d7497d3d6de5ce0af3e4fe4e0fdd1e9ac78d1c8368c6b1c9a3b94a2f37` |
| `final_narrative_live_ready_390.png` | narrativeLive | live-ready | 390×844 | E1 live presentation | `37ee37239d27bf6d4f7861a583147bfbdcfc155012af48d424ede948f091171d` |
| `final_narrative_artifact_same_evidence_390.png` | narrativeArtifact | same evidence | 390×844 | E2 artifact + history | `3123c227a31d85dc5bb0854821cba415f455ddab35262fd053fd12f849cdea6b` |
| `final_narrative_full_en_chrome_390.png` | narrative | TR prose / EN chrome | 390×844 | F1 locale control | `cc9236672dc4c298cdce0f0cedeef393c6268a5356207a76f1eaa7b831f060c9` |
| `final_narrative_full_ru_chrome_390.png` | narrative | TR prose / RU chrome | 390×844 | F2 locale control | `8ed157fd30ce232318fdb609416d31cfc8cbcba13a297057b2cb30301ecb33d2` |
| `final_full_compact_320x568.png` | narrative | FULL | 320×568 | G1 compact | `18d75e9dd058049d7667f1c29453bf96646617a4222b64ed772076fc8504094c` |
| `final_full_textscale20_360x800.png` | narrative | FULL ts2.0 | 360×800 | G2 textScale | `9730685d7354a47f605a0329c91280bc6ff4203e6b7df482681edba9b309689b` |
| `final_full_tablet_768x1024.png` | narrative | FULL | 768×1024 | G3 tablet | `3c27393eb550032bc2e4b1605a41afad8952945dcdef636718bc953ef7fde273` |

**PNG count:** 17  
**Hash count:** 17  

## Intentionally identical-hash pairs

None after Phase 7G.1. Live and artifact reopen hashes intentionally differ.

## Distinctness checks

- FULL rich ≠ REDUCED artifact  
- REDUCED ≠ LEGACY  
- B1 legacy live ≠ B3 legacy artifact  
- E1 narrative live ≠ E2 narrative artifact  
- TR / EN / RU chrome masters differ  
- Stored TR prose remains unchanged across F1/F2  

## Test inventory

- `yildizname_phase7g_golden_master_test.dart` — A/B/C  
- `yildizname_phase7g_golden_master_b_test.dart` — D/E  
- `yildizname_phase7g_golden_master_c_test.dart` — F/G  
- `yildizname_phase7g_golden_hash_test.dart` — exact filename→SHA-256 + negative controls  
- `yildizname_phase7g_firewall_test.dart` — no forensic bypass APIs

## P4E.4 shared-component delta

P4E.4 intentional post-freeze shared-component visual delta: SaveFavoriteMomentLink production layout changed Row → Wrap during P4C for responsive/large-text behavior.

Historical 7A–7F forensic masters remain unchanged.

Only these two final-production masters were refreshed:

- `final_legacy_live_all_actions_390.png` `c0b609ea9df081e71d94328c105266ca663eb0543fa6f6615d48588e5b5bc5e6` → `3094e678edcc230ae92a408479b4a2a708891d2c5f72015b65b2874ff64fae7f`
- `final_legacy_artifact_reopen_390.png` `1c7a8303b692ac1bceb1d046e35ffd0c7e87be4638e7ae0954027d3b3f472714` → `00515a7479423275e295b40bfcc4822ffd62c34b24106b211e1e504679624ebb`

## Re-baseline 2026-11-11 — gem capsule removed from headers

All changed masters differ from the previous approved bytes only inside the top-right header capsule slot (exact pixel diff, see artifacts/mobile-stage1-20261111/golden-exact-verification.json). Previous PNGs and this file are backed up in artifacts/mobile-stage1-20261111/golden-backup-approved-20261111/.
