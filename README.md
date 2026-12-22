# Carry Together (beta)

A phone web app for sharing the care of a relative, friend or pet: a shared week of who's doing what, asks for help, shared costs with a pay-back hand-off, one update for everyone, and a record of who did what.

By FieldVector LLC. Beta: free, invite-only.

## How it's built

- `docs/` is the whole app: plain HTML, CSS and JavaScript, no build step. GitHub Pages serves it.
- Data lives in Supabase (project `carry-together`). Row-level security means each circle sees only its own circle.
- `docs/config.js` holds the Supabase URL and the publishable key. Both are meant to be public; the database rules protect the data.
- `supabase/migrations/` holds the database schema.
- No money moves through the app. "Pay" opens Venmo, PayPal or Cash App; only the person paid can mark a payment received.
- Costs and time entries can't be edited or deleted, so the record holds up for Medicaid or a personal care agreement.

## Tests

```
node tests/ledger.test.mjs
node tests/week.test.mjs
```

## Not in the beta yet

Receipt photos, PDF report, iPhone push notifications. End-to-end encryption is not planned for launch (decided Dec 21, 2026): data is encrypted in transit and at rest, and access is limited by tested database rules.

## Android app (Google Play testing)

The Play build wraps `docs/` in a Capacitor shell (`capacitor.config.json`, package `com.fieldvectorhq.carrytogether`). Nothing Android-specific is committed: `.github/workflows/android.yml` generates the `android/` project, icons and splash (from `assets/`) on every push to `main`, then builds.

- With the repo secrets `CT_UPLOAD_KEYSTORE_B64` and `CT_UPLOAD_KEYSTORE_PASSWORD` set, it builds a signed `.aab` for Play. Without them, a debug `.apk` you can sideload.
- Download it from the run's Artifacts on the Actions tab. Version code = workflow run number, so every upload is higher than the last.
- In the app, sign-in uses the 6-digit code from the email (the Supabase email templates must include `{{ .Token }}`), invite links can be pasted, and Venmo/PayPal/Cash App links open in their own apps.
- Invite and reminder links always point at the public web app, so people without the Android app can still join.

## App tests

`python3 tests/e2e/test_app.py` runs the real app from `docs/` in headless Chrome against an in-memory fake of Supabase (`tests/e2e/fake-supabase.js`, sample family in `fixtures.py`). It covers sign-in by code, creating a circle, invites (link and paste), approval, asks, costs, time, updates, paying back and confirming, CSV export, the Android-only paths (share sheet, app links, back button, file export) and a 360px layout check. The Android build workflow runs these first and stops if any fail. Needs `pip install playwright` and Google Chrome.
