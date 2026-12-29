# MYMAILMARKET

A self-hosted email marketing workspace built with Next.js, Supabase, Amazon SES, React Email, and Tailwind CSS. Supabase is the source of truth for workspace data and consent; a queue in the same database sends campaigns through Amazon SES, on time and at the allowed rate.

## Requirements

- Node.js 20+
- A Supabase project
- An AWS account with Amazon SES and a verified sending domain
- A public URL for production webhooks (Vercel works)

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env.local` and fill in the values below. Keep server secrets out of source control and never use a `NEXT_PUBLIC_` prefix for secret keys.

3. In Supabase, open **SQL Editor**, run every migration in `supabase/migrations` in date order, and enable email/password sign-in under **Authentication → Providers**. Configure the confirmation redirect URL as `http://localhost:3000/auth/callback`.

4. In Amazon SES, verify the domain you plan to send from. Locally, the AWS SDK uses your own AWS profile; on the server it uses the server's role. Campaigns are sent only while something calls the worker endpoint (see **Sending email**).

5. Start the development server:

   ```bash
   npm run dev
   ```

6. Configure the PayPal, Paystack, and Truehost credentials below, then visit `https://mymailmarket.com` for the public product homepage. Domain availability and pricing are searched live with Truehost; domain checkout and registration are not enabled. Hosting purchases are handled at `https://my.mymailmarket.com/client/store`. The authenticated workspace is at `/dashboard`; sign in at `/login`, configure the company mailing address and sender defaults in **Settings**, create an audience, add contacts who have explicitly opted in, then create a campaign.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | Supabase browser/auth key; database access is restricted by RLS |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes for webhooks and admin tools | Server-only key used by verified payment/email webhooks and role-checked admin routes |
| `UNSUBSCRIBE_SECRET` | Yes for sending | Signs unsubscribe links (32+ characters). Never change it: links in emails already sent would stop working |
| `WORKER_SECRET` | Yes for campaigns | Lets the worker service run the campaign queue (32+ characters) |
| `SES_CONFIGURATION_SET`, `SES_EVENTS_QUEUE_URL` | Yes for tracking | Printed by `deploy/ec2/setup-ses.mjs` |
| `AWS_REGION` | Optional | SES region (default `eu-west-1`) |
| `PLATFORM_SENDER_EMAIL` | Optional | Shared sender every workspace uses by default (default `mail@mymailmarket.com`; must be on a domain verified in SES). Customers can change it only after an administrator grants them a verified domain in **Administration** |
| `ORDER_FROM_EMAIL` | Optional | Sender for lead data order confirmations (on a domain verified in SES) |
| `ORDER_NOTIFICATION_EMAIL` | Optional | Receives an alert for every paid lead data order |
| `NEXT_PUBLIC_PAYPAL_CLIENT_ID` | Yes for PayPal | Public PayPal app client ID |
| `PAYPAL_CLIENT_SECRET` | Yes for PayPal checkout | Server-only PayPal app secret |
| `PAYPAL_ENVIRONMENT` | Yes for PayPal | `sandbox` for testing or `live` for production |
| `PAYPAL_WEBHOOK_ID` | Yes for PayPal activation | Webhook ID from the selected PayPal app |
| `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY` | Optional | Public Paystack key; server-side redirect checkout does not expose or require it |
| `PAYSTACK_SECRET_KEY` | Yes for Paystack checkout and verification | Server-only Paystack secret key |
| `TRUEHOST_API_URL` | Yes for domain search | Truehost DomainsReseller API endpoint |
| `TRUEHOST_API_USERNAME` | Yes for domain search | Server-only Truehost reseller API username |
| `TRUEHOST_API_KEY` | Yes for domain search | Server-only Truehost reseller API key |
| `STRIPE_SECRET_KEY` | Legacy mailbox only | Server-only Stripe key for the separate recurring mailbox offer |
| `STRIPE_WEBHOOK_SECRET` | Legacy Stripe events only | Existing Stripe webhook signing secret |
| `NEXT_PUBLIC_APP_URL` | Production | Set to `https://mymailmarket.com` for checkout returns and preference links; use localhost for local development |
| `NEXT_PUBLIC_ALLOW_SIGNUP` | Optional | Set to `false` to hide registration; also disable sign-ups in Supabase Auth |

The Supabase service-role key, worker and unsubscribe secrets, PayPal secret, Paystack secret, Truehost API key, and webhook secrets are only read in server modules. Do not paste credentials into source files or commit `.env.local`.

## Combined subscriptions and credits

The public **Pricing** page (`/pricing`) displays the database-backed combined packages and offers PayPal and Paystack checkout before account creation. The payment email is used to link the verified purchase to the account. After provider-side payment verification, the customer creates an account and confirms that email; package activation and credit allocation happen once the authenticated email matches the purchase. Existing customers can sign in to claim a verified purchase. The authenticated **Subscription** page also offers package checkout for existing accounts.

Guest checkout requires all Supabase migrations in `supabase/migrations` applied in date order, including `202611120004_guest_subscription_checkout.sql`.

The four combined packages are:

| Package | Email sending | Verified email discovery | PayPal | Paystack |
| --- | ---: | ---: | ---: | ---: |
| BASIC | 5,000 credits | 50 credits | $5 | ₦6,000 |
| BRONZE | 10,000 credits | 100 credits | $15 | ₦18,000 |
| SILVER | 30,000 credits | 200 credits | $30 | ₦45,000 |
| PREMIUM | 50,000 credits | 1,000 credits | $50 | ₦65,000 |

Every package includes both services. Clients can pay with PayPal in USD or Paystack in NGN. The seeded Paystack prices are BASIC ₦6,000, BRONZE ₦18,000, SILVER ₦45,000, and PREMIUM ₦65,000; PayPal continues to use the configured USD prices. Package purchases activate only after provider verification/webhook processing. Package terms default to 30 days, are manually renewed, and can be changed by an administrator. The administrator can configure package prices for both providers, allowances, duration, enabled state, and whether unused credits expire or roll over. These fixed-term purchases do not create automatically recurring subscriptions. The separate monthly mailbox offer remains on legacy Stripe checkout and does not grant package credits.

Set the PayPal app environment and webhook ID, and configure its webhook URL as `https://mymailmarket.com/api/webhooks/paypal` for `PAYMENT.CAPTURE.COMPLETED`. Configure `https://mymailmarket.com/api/webhooks/paystack` for Paystack's `charge.success` event. Paystack webhook signatures are verified using `PAYSTACK_SECRET_KEY`; no separate webhook secret is required. The server verifies each payment's status, reference, amount, and currency before activation; browser return URLs alone never grant credits. Use the provider's sandbox/test keys and a public tunnel for local webhook testing.

Email campaigns reserve one sending credit per eligible recipient; each test send costs one. Company discovery, domain email search, and individual email verification reserve discovery credits based on the number of requested/returned results. Unused reservation amounts are released after a successful operation, and failed provider/database operations release the reservation. Credit changes are atomic, ledgered, and cannot make a balance negative.

Provider transaction references and payment events are handled idempotently. Review refunds in the relevant provider dashboard and reconcile credits or subscription status in **Administration**; refunds do not automatically revoke shared balances.

To grant platform administration, set the authenticated user's **app_metadata** in Supabase Auth to include `{"role":"admin"}`. Do not put this claim in user-editable metadata. The `/admin/subscriptions` UI and its API require this server-verified claim; credit changes use database functions that independently verify it. Admin account suspension/deactivation also bans the Supabase Auth account; activation removes that ban.

## Lead data (closed)

The store that sold email lead files is closed: the sending rules do not allow purchased lists. Earlier orders stay visible under **Administration → Lead data orders**, and the payment webhooks still recognise them.

## Legacy mailbox subscription

The public homepage at `/` presents MYMAILMARKET's lead discovery, email marketing, hosting, and domain services. The separate `/domains/buy` page checks availability and provider quotes through Truehost and applies a 30% service markup. USD/NGN conversions use indicative ExchangeRate-API rates, cached for one hour. Domain checkout and registration are not enabled. Hosting purchases are available at `https://my.mymailmarket.com/client/store`. The homepage also offers a separate recurring mailbox subscription for **$5 USD per month**. This standalone legacy offer still uses Stripe Checkout and does not affect the combined package subscriptions.

The standalone mailbox checkout still requires `STRIPE_SECRET_KEY`; package checkouts use PayPal or Paystack. Set `NEXT_PUBLIC_APP_URL=http://localhost:3000` locally and `https://mymailmarket.com` in production.

## Business prospecting

The authenticated workspace includes **Prospecting** at `/leads` and uses Hunter for discovery:

- **Hunter Discover:** natural-language company search using Hunter's documented `POST /v2/discover` API. It returns matching companies and domains (up to five per request in this app); it does not return their contact emails.
- **Hunter Domain Search:** look up business email addresses for a discovered or manually entered company domain using Hunter's documented `GET /v2/domain-search` API. Newly found leads are deduplicated and stored per user.
- **Hunter Email Verifier:** verify saved addresses individually using Hunter's documented Email Verifier API.

Hunter API requests run server-side with the `X-API-KEY` header; the key is never exposed to the browser. Hunter may apply plan, credit, or rate limits. Fit scores are heuristics, not AI predictions. This app no longer uses its in-house website crawler.

Before using prospecting, apply `supabase/migrations/202611090001_lead_prospecting.sql` in the same Supabase project as the initial migration and set `HUNTER_API_KEY` in `.env.local` or the server environment. The table has per-user Row Level Security. Prospect records are not consented subscribers and are never automatically added to a campaign audience; obtain and record an appropriate legal basis/consent before campaign use.

## Sending email

Everything is sent with Amazon SES (`src/lib/email.ts`). The server has an AWS role, so no AWS key is stored.

1. **Queue.** Sending or scheduling a campaign freezes its content and recipients in `campaign_sends` and `email_queue` in one transaction, reserves credits, then activates it.
2. **Worker.** `mymailmarket-worker.service` calls `POST /api/internal/worker` in a loop. Each run sends due campaigns in turns, stays under the SES per-second and daily limits, and continues the next day when the daily limit is reached. Consent, the block list and the account's standing are checked again right before sending, so a campaign stops partway when its account is paused or suspended.
3. **Credits.** Only emails SES accepted are charged; the rest are returned when the campaign ends or is canceled.
4. **Never twice.** If the server stops in the middle of a batch, those few emails are marked failed and not repeated.
5. **Events.** SES reports deliveries, bounces, complaints, opens and clicks to an SQS queue, which the worker reads. No public webhook is needed. Open tracking is approximate because of mail privacy features.
6. **Unsubscribe.** Every campaign email has a signed personal link and the one-click headers mail apps use. Opening the link only shows a button, because mail scanners open every link.
7. **Block list.** `email_suppressions` holds every address that unsubscribed, complained or permanently bounced. It covers all workspaces and survives deleting and re-importing contacts.

First-time setup: attach a role with `deploy/ec2/aws-policy.json` to the server, run `deploy/ec2/setup-ses.mjs` there, and put the two lines it prints in the environment file. A new SES account is in a sandbox and can only email verified addresses until AWS grants production access.

## Data, consent, and security

- Supabase is the canonical store for profiles, contacts, audiences, campaigns, templates, recipient snapshots, analytics events, and activity logs.
- Row Level Security policies restrict application records to their owner. Webhook processing uses the service-role key only after signature verification.
- CSV imports are added to the contact list as `pending_consent`, with no consent timestamp,. They are excluded from campaign sends; record valid consent before adding anyone as subscribed. Imports accept up to 500 records per request and process larger files in batches. Apply `supabase/migrations/202611100001_pending_consent_contacts.sql` to add the pending-consent status.
- A contact can have multiple email addresses. Apply `supabase/migrations/202611110001_contact_email_addresses.sql`; subscription, consent, and status are tracked per email address. Campaigns and audience counts include only subscribed addresses with recorded consent.
- Unsubscribed, bounced, and complained contacts are excluded from local recipient counts. SES also applies its own suppression list.
- A company mailing address in **Settings** is required before marketing sends. The sender domain must be verified in SES.
- Senders are restricted: a campaign or test email can only use the shared `PLATFORM_SENDER_EMAIL` address or an address on a domain an administrator granted that user (confirming a new domain registers it in SES and shows the DNS records its owner must add) (**Administration → Approved sender domains**, stored in `sender_domain_grants`). Test emails can only go to the account's own email or an address on an approved domain.
- All workspaces share one SES account, so an unsubscribe, bounce, or complaint for an address applies to every workspace that holds it.

## Production safeguards

- **Server-only credit settlement.** Clients can reserve (spend) their own credits, but settling and refunding reservations runs only with the service role (`server_settle_service_credit_reservation`, `server_refund_service_credit_reservation`). The original client-callable functions are revoked.
- **Server-managed campaign state.** Clients may edit campaign content while it is a draft or scheduled, but `status`, `scheduled_at`, `sent_at`, and `credit_reservation_key` can only be written by the server. Campaign analytics (`campaign_events`) are read-only for clients.
- **Rate limiting.** A Postgres-backed limiter (`consume_rate_limit`) protects public checkout, payment verification, domain search, campaign sends, and test sends. If the limiter is unavailable it fails open and logs an error.
- **Security headers.** HSTS, `X-Frame-Options: DENY`, `nosniff`, a referrer policy, a permissions policy, and a conservative CSP (`frame-ancestors`, `base-uri`, `object-src`) are set in `next.config.ts`.
- **Health check.** `GET /api/health` returns `200` when the database is reachable and `503` otherwise. Point an uptime monitor at it.

All of the above require `supabase/migrations/202611140001_production_hardening.sql`.

## Deployment to Vercel

Campaigns need the worker loop described under **Sending email**, so on Vercel you must call the worker endpoint from another machine. The production site runs on EC2 (`deploy/ec2`). Use Supabase Pro (daily backups and point-in-time recovery).

1. **Repository.** Commit, push to a private GitHub repository, and protect `main`. The included GitHub Actions workflow (`.github/workflows/ci.yml`) runs type checking, lint, tests, a production dependency audit, and a build on every pull request.
2. **Environments.** Use separate Supabase projects (and PayPal sandbox / Paystack test keys) for Preview/staging, and live keys only for Production.
3. **Database.** Apply every file in `supabase/migrations` in order, preferably with the Supabase CLI so applied migrations are tracked:

   ```bash
   npx supabase link --project-ref <project-ref>
   npx supabase db push
   ```

4. **Vercel project.** Import the repository, select Node.js 20+, and add all variables from `.env.example` for each environment. Set `NEXT_PUBLIC_APP_URL=https://mymailmarket.com`, `PAYPAL_ENVIRONMENT=live`. Keep service-role, provider, webhook, Hunter, and Truehost secrets server-only (never `NEXT_PUBLIC_`).
5. **Domain and email authentication.** Attach `mymailmarket.com` in Vercel. In SES, verify a dedicated sending subdomain (for example `mail.mymailmarket.com`) with SPF, DKIM, and a DMARC record, so campaign reputation does not affect your primary domain.
6. **Auth.** Add `https://mymailmarket.com/auth/callback` to Supabase Auth's redirect URLs, configure a custom SMTP provider for Supabase Auth emails (the built-in sender is heavily rate-limited), and decide whether public sign-up stays enabled (`NEXT_PUBLIC_ALLOW_SIGNUP` plus the Supabase setting).
7. **Webhooks.** Configure PayPal at `https://mymailmarket.com/api/webhooks/paypal` (`PAYMENT.CAPTURE.COMPLETED`), and Paystack at `https://mymailmarket.com/api/webhooks/paystack` (`charge.success`). Send a test event from each dashboard.
8. **Administration.** Grant yourself `{"role":"admin"}` in Supabase Auth `app_metadata`, then grant each customer's verified sender domain under **Administration**.
9. **Launch checks** (see the checklist below), then add monitoring.

### Launch checklist

- [ ] `GET https://mymailmarket.com/api/health` returns `{"ok":true}`.
- [ ] A real PayPal and a real Paystack purchase activate the package and credits (signed-in, and guest checkout followed by claim).
- [ ] A test email sends from an approved domain, and is rejected from an unapproved domain or to an outside recipient.
- [ ] A campaign to a small audience sends; delivered/opened events arrive.
- [ ] Unsubscribing from the email updates the contact to `unsubscribed`.
- [ ] Scheduling, rescheduling, and canceling a campaign refunds credits correctly.
- [ ] Calling `refund_service_credit_reservation` or updating `campaigns.status` directly with a user session (Supabase REST + anon key) is rejected.
- [ ] Uptime monitoring on `/api/health` and the webhook endpoints; error tracking (for example Sentry) and alerts for repeated webhook failures.
- [ ] Bounce and complaint rates are watched (keep complaints below 0.1%).

## Deployment to cPanel

This application requires a Node.js server; it cannot be deployed as a static site. cPanel must provide **Setup Node.js App** with Node.js 20 or later and permit a persistent Passenger application. A `server.js` entry point is included for cPanel.

1. Create a Node.js application in cPanel with Node.js 20+, production mode, and an application root outside `public_html` (for example `mymailmarket-app`). Set the startup file to `server.js`.
2. Put the source in the application root (`git clone` works; the repository is anonymously clonable). Do not upload `.env.local`, `.git`, or a `node_modules`/`.next` tree built on another operating system.
3. Install dependencies with `npm ci --include=dev`. cPanel's nodeenv npm omits dev dependencies by default, and `next.config.ts` needs `typescript` to load. The startup file uses cPanel's `PORT` environment variable.
4. Write the production values to `<app root>/.env.production` (mode 600) instead of the Setup Node.js App environment-variable UI: `NEXT_PUBLIC_*` values are inlined at build time and an SSH build cannot see UI values. Set `NEXT_PUBLIC_APP_URL=https://mymailmarket.com` and the public Supabase URL/key. Keep service-role, payment-provider, and Truehost credentials server-side. Do not put secrets in `public_html`.
5. Point `mymailmarket.com` to the cPanel application using the domain/application setup provided by your host, enable SSL, and restart the Node.js application.
6. In Supabase Auth, add `https://mymailmarket.com/auth/callback` to the allowed redirect URLs. Update provider webhook URLs to the production domain, run all required Supabase migrations, and verify sign-in, a test email, and payment callbacks.

Shared hosting may limit application memory, process lifetime, or outbound requests. Confirm those limits with the host. Domain search will continue to show an error until Truehost accepts the configured credentials; successful cPanel deployment does not fix a Truehost 401.

### Releasing to a memory-capped account

`next build` needs more than the ~1 GB LVE memory this plan allows and dies with `spawn ... EAGAIN`, so the build runs off-host in a Linux container and only `.next` is uploaded:

```powershell
# one-off pull of the production env; do not keep the copy around
scp -P 1624 -i .ssh\deploy_ed25519 hqsliljg@pld108.truehost.cloud:~/api/.env.production "$env:TEMP\mymailmarket.env"
# build in node:20, upload .next, park the old build, restart, poll /api/health
.\scripts\deploy-artifact.ps1 -EnvFile "$env:TEMP\mymailmarket.env"
```

`scripts/build-artifact.sh` runs inside the container and builds at the server's absolute path so no container path leaks into the output; `scripts/deploy-artifact.ps1` orchestrates the build, upload, and activation. If the health check fails, the deployer recycles the app instance once, then restores the parked build and exits non-zero, leaving the failed build as `.next.failed-*`. A restarted instance can keep answering `503` until it is recycled, so the deployer never trusts `touch tmp/restart.txt` on its own. `scripts/pin-app-pool.sh` keeps the app on a single warm instance so the memory cap cannot cause failed forks; re-run it after any change in **Setup Node.js App**, because cPanel rewrites `public_html/.htaccess`.

## Useful commands

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run check   # typecheck + lint + tests
npm run build
npm start
```

## Current scope

The editor includes draggable heading, text, image, button, divider, columns, social-link, and custom-HTML blocks, plus HTML editing, preview modes, and responsive email markup. Analytics are based on stored delivery events; no production statistics are fabricated. Mail configuration (verified domains and delivery tracking) is managed through environment settings and the AWS console.
