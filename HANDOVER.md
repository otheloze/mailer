# Handover notes

Last updated: 2027-01-02. Work is on branch `ses-ec2-migration` (not yet merged to `main`).

## Where things stand

- The site runs on AWS EC2 and sends through Amazon SES. Latest release: `ses-8` (commit `3cdf76b`).
- Bounced emails card on Contacts: view, remove one, remove all.
- Verify emails offers a free check and an optional paid mailbox check (Bouncer).
- 50 free mailbox checks per eligible customer, then paid packs through Paystack (NGN) or PayPal (USD),
  priced 50% above Bouncer. Prices are in `src/lib/check-packs.ts`.
- The mailbox check database migrations are applied to the live database.

## Next steps

1. Buy Bouncer credits. A pack cannot be sold if it is bigger than the Bouncer balance.
2. Get Bouncer's written permission to resell checks.
3. Make one real test purchase of the 500 pack and confirm the checks are added.
4. Run a campaign test to a real inbox.

## Known issues

- Domain search through Truehost fails (Truehost refuses the request).
- Signing up with an already registered email still says "Account created".
- No real pack payment has been made yet. Checkout and order recording were tested.

## Working on it

- Release script: `deploy/ec2/release.sh`. Live smoke test: `deploy/ec2/smoke-test.mjs`.
- Secrets live only in the server's environment file, never in this repository.
