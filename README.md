# GrowthOps

GrowthOps is a multi-tenant platform for hotels to handle guest communication and automation. It mirrors reservations from online travel agencies (OTAs) and puts guest messages in one shared inbox. The first OTA provider is the **Booking.com Connectivity API**, in its **TEST** environment.

GrowthOps does **not** manage OTA inventory, availability, rates or pricing.

## Quick start (no Booking.com account needed)

Requires Node.js 20 or newer. There are no npm dependencies.

```bash
cd growthops
copy .env.example .env        # macOS/Linux: cp .env.example .env
# Edit .env: set SESSION_SECRET to 32+ random characters (OTA_ENABLE_MOCK=true is already on)
npm run seed:demo             # creates 2 demo orgs and prints their login (shown once)
npm start                     # http://127.0.0.1:3000
```

To try the app without a Booking.com account:

1. Sign in as `owner-a@demo.growthops.local`.
2. Go to **Integrations**, choose **MOCK (simulated)**, enter any numeric property ID and click **Connect**.
3. Use the simulator buttons to create a reservation, modify it, cancel it, or make the next sync fail. Then click **Sync now**.
4. Open **Inbox** to reply to the guest, or **Reservations** to see the mirrored bookings.

Sign in as `owner-b@…` in another browser to see that the second organization has no access to the first one's data.

To create real users:

```bash
npm run user:create -- --email you@hotel.com --password "a-long-password" --org "My Hotels" --property "Hotel One"
node scripts/cli.js add-property --org-id <uuid> --name "Hotel Two"
```

## Connecting the Booking.com TEST property

1. In `.env`, set `BOOKINGCOM_CLIENT_ID`, `BOOKINGCOM_CLIENT_SECRET` and `BOOKINGCOM_TEST_PROPERTY_ID`. `BOOKINGCOM_ENV` must stay `test`.
2. Restart the server. **TEST** now appears as a choice on the Integrations page.
3. Enter the test property ID and click **Connect**. GrowthOps then:
   * gets a machine-account token;
   * checks that the property is actively connected (Connections API);
   * records the connection types that are enabled.
4. Click **Test connection** to run the diagnostics. It shows environment, status, authentication result, property and capabilities. It never shows a secret or token.
5. Run the real API test suite with `npm run test:bookingcom:real`.

Until these steps are done, the dashboard and server log show **MANUAL ACTION REQUIRED**.

### Manual actions required on Booking.com

1. In the Connectivity Portal (connect.booking.com → Administration → Machine account), create a **test** machine account with token-based authentication. Booking.com shows its credentials only once.
2. Ask your Booking.com Connectivity account manager or support to grant the required permissions.
3. Obtain a legal entity ID and set `BOOKINGCOM_LEGAL_ENTITY_ID`.
4. Create the test property (Booking.com tutorial: *Create a test property / Ready to Check*).
5. Enable the **Reservations** and **Messaging** connection types. Rates & Availability is also needed, but only to create test bookings.
6. Turn on access to the `/messages/latest` endpoint under Machine account → Endpoint access.
7. Create a test reservation, then modify it and cancel it (Booking.com tutorial: *Create a test reservation*).

## Project layout

```
server/            HTTP app (node:http), sessions, file-backed store, background scheduler
  app.js           routes, security headers, CSRF protection, static files
  auth/session.js  scrypt passwords, HMAC-signed HttpOnly session cookie, login rate limit
  store/FileStore.js  tenant-scoped store persisted to data/growthops.json
  jobs/scheduler.js   periodic fullSync + optional message-queue drain
src/ota/           provider-agnostic OTA layer
  OTAManager.js, OTAAdapter.js, domain.js, errors.js, logger.js
  providers/bookingcom/  auth service, HTTP client, XXE-safe XML parser, normalizers, adapter
  providers/mock/        MockBookingComAdapter (environment MOCK, clearly labelled)
src/http/integrationHandlers.js   /api/integrations/* incl. POST /api/integrations/test-connection
web/               dashboard (vanilla JS, no build step): Integrations, Inbox, Reservations
db/migrations/     Postgres/Supabase schema + RLS for a future multi-instance deployment
scripts/           cli.js (users, properties, demo), run-real-tests.js
tests/             deterministic tests + gated real Booking.com tests
```

## How it works

* **Tenant isolation.** The organization is taken only from the signed session cookie. The user's membership and role are checked again on every request.
  * Every store query is filtered by organization.
  * Any ID belonging to another organization returns 404.
  * An `organizationId` sent in a request body is ignored.
  * A Booking.com property can be linked to only one active organization at a time.
* **TEST vs PRODUCTION.**
  * Test and production credentials live in separately named variables.
  * A TEST connection only works with property IDs on the configured allowlist.
  * PRODUCTION is refused unless `BOOKINGCOM_ALLOW_PRODUCTION=true`.
  * Connections where the adapter's environment doesn't match the integration's environment are refused.
  * The MOCK provider is turned off when `NODE_ENV=production`.
* **Authentication with Booking.com.**
  * GrowthOps sends `POST https://connectivity-authentication.booking.com/token-based-authentication/exchange` and gets back a JWT that lasts 1 hour.
  * The token is cached and refreshed 5 minutes before it expires. Simultaneous requests share a single refresh, and a rejected token triggers exactly one retry.
  * GrowthOps caps itself at 25 token requests per hour. Booking.com allows 30.
  * Basic (username/password) authentication is not implemented, because Booking.com retired it on 31 Dec 2025.
* **Reservations.** New, modified and cancelled reservations are fetched from `OTA_HotelResNotif` and `OTA_HotelResModifyNotif`, with each request limited to the property's ID. GrowthOps acknowledges receipt only after a reservation is stored. If storing fails, it acknowledges with an error so Booking.com keeps the reservation queued.
* **Messaging.** GrowthOps reads conversations for each property, posts replies, and can optionally drain the account-wide message queue, routing each message to its organization.
* **Duplicates.** Each external ID can appear only once per integration, so repeated events don't create duplicate records.
  * Reservations also store a fingerprint, so an unchanged repeat is ignored.
  * Older updates arriving late are discarded.
  * A cancelled reservation stays cancelled.
  * Replies carry an idempotency key. A reply that times out is marked `UNKNOWN` and never resent automatically.
* **Security.**
  * Secrets are stored only on the server and are removed from logs.
  * Error responses never include internal details.
  * The content security policy allows only same-origin content, and pages cannot be framed.
  * The dashboard inserts data only as plain text, never as HTML.
  * The server serves a fixed list of static files, so path tricks can't reach other files.
  * The data file is written with mode 0600.

## Tests

```bash
npm test                      # = node --test  (offline, deterministic)
npm run test:bookingcom:real  # real Booking.com TEST API; needs .env credentials
```

`npm test` covers the 20 required OTA scenarios (tagged [01] to [20]) and the Booking.com auth and adapter code, using synthetic fixtures. It also covers security checks and HTTP end-to-end flows, with a real server running against the MOCK provider. The real Booking.com suite is skipped during `npm test`. If you run it without credentials, it reports **MANUAL ACTION REQUIRED** and never fakes a success.

## Limitations

* **No live verification yet.** No Booking.com credentials were available, so no authenticated request to Booking.com has been made. Booking.com behaviour is tested only against fixtures built from the documented formats.
* **Cancellation marker unconfirmed.** The public docs don't show how `OTA_HotelResModifyNotif` marks a cancellation. GrowthOps treats `ResStatus` = `Cancel`/`Cancelled` as a cancellation. Confirm this with a real cancelled test booking; if it's different, change only `isCancelledMarker()`.
* **Test bookings can't be created by API.** The Connectivity API has no endpoint for this, so test bookings are created through Booking.com's own test-reservation flow.
* **Message-queue endpoint is being retired.** Booking.com retires `GET /messages/latest` and `PUT /messages` on 31 March 2027. Syncing messages per property doesn't depend on them.
* **Single server instance only.** The file-backed store and in-process token cache only work with one server. To run several instances, apply `db/migrations/*.sql` to Postgres/Supabase and implement the same store methods there.
