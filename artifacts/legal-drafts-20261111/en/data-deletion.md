# ORACLY Data Deletion

**Effective date: [TO BE SET ON PUBLICATION]**

> DRAFT for review — not published. Changes from the September 18, 2026 version are marked "(new)" or "(changed)".

ORACLY provides ways to delete account-related and personal data.

## In-app deletion path

1. Open **ORACLY**
2. Open **Settings**
3. Under the **PRIVACY** section, open **Privacy**
4. On the **My Data** screen, choose **Permanently delete account**
5. Confirm with **Delete account**

Turkish labels: **Ayarlar** → **Gizlilik** → **Verilerim** → **Hesabı kalıcı olarak sil** → **Hesabı sil**.

## What deletion does

### 1. Server deletion (accepted first)

ORACLY sends an authenticated deletion request to its backend. The server first writes a deletion barrier, then cleans up, and only then **accepts** the deletion. If any step fails, the deletion is not accepted and the next attempt resumes the cleanup.

Server cleanup **deletes** the records associated with the current account (changed):

- reading operations, results, inputs, staged-image metadata and staged images, provider stages;
- SoulMate portrait metadata and portrait images;
- daily free-reading counters and the Luna free-message counter;
- **reading credits** from fortune packs and their history, and older reading-entitlement balances, trials and holds (new);
- Tarot reading holds and **Deep Tarot passes** (new);
- Gem balances and Gem ledger / idempotency records;
- **Luna voice-reply records and their audio files** (new);
- notification token registrations;
- reviewer-access records, where present (new).

OR/Luna conversation history, memory/personalization summaries, reading-history/journal, and favorites are stored only on your device; they are cleared by the local-wipe step below.

### 2. Records kept without your account link (changed)

These are not deleted, but the link to your account is removed:

- **Purchase records** for fortune packs and older reading purchases keep the store transaction reference, product and platform. They prevent the same store purchase from being credited again and allow refunds and fraud disputes to be handled.
- **Purchase bindings** used for Premium integrity keep a hashed prior-owner history.
- **Store notifications** about refunds or revocations contain no account identifier and are kept.

Payment records held by **Google Play and the Apple App Store** remain under those stores' control and are separate from ORACLY account deletion.

Unused reading credits and Gems are lost when the account is deleted.

### 3. Firebase identity and local wipe

After server acceptance the Firebase identity is deleted, user-bound local data on the device is cleared, local push-token cleanup is attempted, and a fresh anonymous session is started.

### 4. Deletion receipts

A hashed account-deletion receipt may remain for about **30 days** as retry-safe proof that deletion was accepted.

### 5. Short-lived records and safety nets (changed)

- AI response-replay entries cannot be looked up by account; they expire by themselves within about **10 minutes** (Firestore TTL).
- Firestore TTL removes expired records after their expiry time; physical removal is not always immediate.
- Cloud Storage lifecycle rules delete staged reading images after **1 day**, Luna voice files after **2 days**, and SoulMate portraits after **30 days**.

ORACLY does **not** promise immediate physical erasure of every byte at the instant you confirm deletion.

## Local-only clears (without deleting the account)

On **My Data** you can also **Clear my discovery history**, **Clear my favorites** and **Reset memory summary**. These remove data from this device only.

## If you cannot access the app

Email **destek@oracly.app** with the subject **ORACLY Data Deletion Request**. Do **not** send passwords, payment-card details, purchase tokens, API keys, authentication tokens, or other secrets.

Privacy Policy: https://github.com/ftylmz32/oracly/blob/main/docs/privacy-policy.md
