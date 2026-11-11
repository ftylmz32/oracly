# ORACLY Privacy Policy

**Effective date: [TO BE SET ON PUBLICATION]**

> DRAFT for review — not published. Changes from the September 18, 2026 version are marked "(new)" or "(changed)".

## What ORACLY is

ORACLY is a personal-reflection and entertainment application. It may include tarot, coffee-cup readings, palm readings, astrology, dream interpretation, SoulMate experiences, daily ritual features, journal/history, and the OR/Luna assistant.

ORACLY is not a medical, legal, financial, psychological, emergency, or other professional advice service. AI-generated readings are for reflection and entertainment.

## Information processed

Depending on the features you use, ORACLY may process:

| Category | Examples | Where it may be processed |
|---|---|---|
| Content you provide | Questions, chat messages, dream descriptions, intentions, profile/preferences, astrology details you enter, and text you dictate by voice | Device; ORACLY backend; AI providers when a feature requires it |
| Images you submit | Coffee-cup and palm photos; SoulMate-related portrait generation inputs/outputs | Device staging; ORACLY backend / Google Cloud Storage; AI providers for the requested feature |
| Account identifiers | Anonymous Firebase Authentication user ID; App Check / request authentication material | Device; Firebase / Google Cloud |
| Reading and operation processing data | Feature usage needed to run a reading; operation status and in-progress/recently delivered results; daily free-reading counters | Device and ORACLY backend (Firestore, bounded short-term retention) |
| Local history and personalization | Saved-reading history/journal, favorites, profile/personalization, and OR/Luna memory summaries | Device only |
| Notification data | Device push-notification tokens when notifications are enabled | Device; ORACLY backend |
| Purchase / entitlement data (changed) | Product IDs, store transaction / purchase tokens, Premium entitlement status, fortune-pack purchases and reading-credit records, Gem wallet state | Device; ORACLY backend; Google Play Billing / Apple App Store |
| Luna voice replies (new) | The text of a Luna reply you chose to hear and the audio generated for it | ORACLY backend (Firestore, Google Cloud Storage); speech-synthesis provider |
| Technical / operational metadata | Request and operation identifiers used for reliability, abuse prevention, and debugging | ORACLY backend / infrastructure logs |

ORACLY does **not** collect payment-card numbers in the app. Payments are handled by Google Play or the Apple App Store.

ORACLY does **not** sell personal information.

## Images and content submitted for readings

When you request a coffee, palm, SoulMate, or similar reading:

- images and text you submit are transmitted to ORACLY's backend so the requested feature can run;
- staged coffee/palm input images are treated as temporary provider inputs (application cleanup targets removal within about **24 hours**; a Google Cloud Storage lifecycle rule deletes objects under `reading-staging/` after **1 day** as a safety net);
- SoulMate portrait objects are retained for a bounded window (about **30 days**; storage lifecycle deletes `soulmate-portraits/` objects after **30 days**) and are removed sooner when account deletion succeeds;
- delivered reading payloads and related operation records are retained for a bounded operational window (typically up to about **30 days** for successful deliveries; shorter windows apply to some failure/transient records).

Physical removal of Firestore documents with TTL fields happens after the configured expiry; it is not always instantaneous.

## Microphone and voice input (new)

Some screens (Luna chat, dream entry) let you dictate text instead of typing. The app asks for microphone permission only for this.

- Speech is converted to text by your **device's speech-recognition service** (on Android usually provided by Google). That service may process the audio on the device or on its provider's servers under the provider's own terms.
- **ORACLY does not receive or store your voice recording.** Only the resulting text is used, exactly like typed text, and only when you send it.
- You can always type instead; the microphone permission is optional.

## Luna voice replies (new)

If you choose to hear a Luna reply:

- the reply text is sent to a speech-synthesis provider acting for ORACLY (currently OpenAI) to generate audio;
- ORACLY's backend keeps a record of that reply (including its text) and the generated audio file so it can be played back;
- the playback window is **6 hours**; the record carries an expiry at the end of that window and is removed by Firestore TTL after it expires (TTL deletion is typically completed within about a day after expiry);
- generated audio files are deleted by a storage lifecycle rule **2 days** after creation;
- a small per-day counter of voice previews is kept and expires after about **2 days**;
- these records and audio files are deleted when your account deletion succeeds.

## Fortune packs and reading credits (new)

Fortune packs are one-time in-app purchases (1, 3 or 10 readings) used for coffee or palm readings.

- After the store confirms a purchase, ORACLY's server verifies it and records **reading credits** for your account. Each credit record holds its state (available, reserved, used, on hold, revoked), the pack size and, once used, the reading it was used for.
- The purchase record holds the platform, the product, a reference to the store transaction and the credits it created. It is used to prevent the same purchase from being credited twice and to apply store refunds.
- If the store reports a refund or revocation, unused credits from that purchase are revoked.
- Reading credits do not expire and are not transferable to another account.

How credits are spent is described in the Terms of Use.

## AI processing / service providers

Some features use artificial-intelligence services to analyze text or images and generate responses or audio. Data needed for a requested feature may be sent securely (HTTPS/TLS) to ORACLY's backend and to AI service providers acting for ORACLY. Current production AI completion and speech synthesis use OpenAI services via ORACLY's API.

ORACLY may also use:

- **Google Firebase / Google Cloud** — authentication, App Check, Firestore, Cloud Storage, Cloud Run / Tasks, and related infrastructure;
- **Google Play Billing / Apple App Store** — purchase processing and verification.

These providers process information under their own terms, only as needed for the relevant service. Processing may occur outside your country.

## Account / anonymous identifiers

ORACLY typically uses **anonymous Firebase Authentication**. The Firebase user identifier binds Premium entitlements, reading credits, server readings, Gems, notification tokens, and deletion.

## Purchase verification

Premium and fortune-pack purchases are verified **server-side** against Google Play or Apple before anything is granted. ORACLY stores the purchase-binding and purchase records needed to prevent duplicate grants, support restore flows, and handle refunds and fraud/dispute integrity. Card data is not collected by ORACLY.

## Notifications

If you enable notifications, ORACLY may register a device push token with its backend to deliver reminders you opted into. Tokens are removed on account deletion and on supported logout/switch/cleanup paths.

## Local storage

On your device, ORACLY may store discovery/reading history and favorites; profile and personalization / memory summaries; settings, onboarding, daily-ritual state and similar preferences; cached Premium / entitlement state; and secure storage entries used for sensitive local values. Local data remains on the device until you clear it with in-app controls, use account deletion, or uninstall the app.

## Server storage (changed)

Server-side storage may include:

- reading operations, results, inputs, staged-image metadata, provider checkpoints, SoulMate portrait metadata;
- daily free-reading counters;
- reading credits, fortune-pack purchase records, and older reading-entitlement records;
- Gem balances and related ledger/idempotency records;
- Luna voice-reply records and generated audio (short-lived, see above);
- notification token registrations;
- purchase bindings (and anonymized ownership history after deletion);
- short-lived AI response-replay bodies (about **10 minutes**, removed by TTL);
- account-deletion receipts (about **30 days**).

## Retention (changed)

- staged reading images: up to about **24 hours** (storage safety net: 1 day);
- SoulMate portraits: up to about **30 days** (unless deleted earlier);
- delivered reading results / many operation records: up to about **30 days**;
- some failed/transient records: shorter windows;
- AI response replay: about **10 minutes**;
- Luna voice replies: playback **6 hours**, record removed by TTL after expiry; audio files **2 days**;
- reading credits, Gem wallet / ledger: for the life of the account, deleted on successful account deletion;
- purchase records and purchase bindings: kept after account deletion **without the link to your account** (see Account deletion);
- deletion receipts: about **30 days**.

## Account deletion (changed)

In the app: **Settings → Privacy (My Data) → Permanently delete account → Delete account**.

When the flow succeeds, ORACLY requests authenticated server-side deletion, deletes the Firebase identity, clears user-bound local data on the device and starts a fresh anonymous session.

Server deletion removes the user-owned records ORACLY can attribute to your account: readings/operations and their inputs and results, staged images and SoulMate portraits, daily free-reading counters, reading credits and their history, older reading-entitlement balances and holds, Tarot holds, Deep Tarot passes, Gems, Luna voice-reply records and audio files, notification tokens, and related records.

**Kept without the link to your account (required exceptions):**

- **purchase records** (fortune packs and older reading purchases) and **purchase bindings** keep the store transaction reference, product and platform but lose the account link. This prevents the same store purchase from being credited again and lets refunds and fraud disputes be handled. Store payment records held by Google or Apple remain under their rules;
- store notifications about refunds/revocations (they contain no account identifier);
- a hashed deletion receipt for about **30 days**.

Unused reading credits and Gems are lost when the account is deleted; they have no cash value. Refunds for purchases are handled by the store (see Terms of Use).

Short-lived AI response-replay entries cannot be looked up by account; they expire by themselves within about **10 minutes**.

If you cannot use the app, see the [Data Deletion](https://github.com/ftylmz32/oracly/blob/main/docs/data-deletion.md) page.

## Security

ORACLY uses HTTPS/TLS for communication with its backend. Authentication and App Check protect sensitive routes. No method is perfectly secure. ORACLY does **not** claim end-to-end encryption of readings or chat content.

## Children

ORACLY is intended for users aged **18 and over** and is not directed to children.

## International processing

Backend infrastructure for ORACLY is operated on Google Cloud. AI and store providers may process data in other regions.

## Changes to this policy

We may update this Privacy Policy as ORACLY or legal/platform requirements change. The current version remains at this public URL with its effective date.

## Contact

**Email:** destek@oracly.app — do not send passwords, payment-card details, purchase tokens, API keys, or authentication tokens.
