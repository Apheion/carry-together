# Carry Together (beta)

A phone web app for siblings who share the care of a parent: asks for help, shared costs with a pay-back hand-off, one update for everyone, and a record of who did what.

By FieldVector LLC. Beta: free, invite-only.

## How it's built

- `docs/` is the whole app: plain HTML, CSS and JavaScript, no build step. GitHub Pages serves it.
- Data lives in Supabase (project `carry-together`). Row-level security means each family sees only its own circle.
- `docs/config.js` holds the Supabase URL and the publishable key. Both are meant to be public; the database rules protect the data.
- `supabase/migrations/` holds the database schema.
- No money moves through the app. "Pay" opens Venmo, PayPal or Cash App; only the person paid can mark a payment received.
- Costs and time entries can't be edited or deleted, so the record holds up for Medicaid or a personal care agreement.

## Tests

```
node tests/ledger.test.mjs
```

## Not in the beta yet

Text and push notifications (the app opens the phone's share sheet instead), receipt photos, PDF report, end-to-end encryption.
