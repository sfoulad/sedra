# Sign-in configuration for the web (owner checklist)

Status: research and instructions, 2026-11-29. Nothing in this document has been configured or deployed. It
contains no secrets.

> Updated 2026-11-30: still nothing configured in production (no Google web client, no Apple Services ID, no email
> sender). Since this was written, the gateway code issue in 2.0 has been fixed on `foulad/main`, and an email provider
> adapter with optional Cloudflare Email Sending is in review (PR #40, not merged). The developer sign-in mentioned
> below for local testing is accepted only in local development and tests; production no longer has the developer
> secret. Values in angle brackets (`<like this>`) come from the consoles while you do each step.

Goal: merchants connect Claude, ChatGPT or another MCP client to Sedra by signing in to Sedra directly on the
authorization page at `https://mcp.sedra.one` (Apple, Google, email code, and later a mobile number). The `/mcp`
path stays supported; the page and its callbacks live on the same origin, so every value below works for both
`https://mcp.sedra.one` and `https://mcp.sedra.one/mcp`.

What production has today:

| Method | State | Missing |
| --- | --- | --- |
| Apple (iOS app) | Works | - |
| Google (iOS app) | Works | - |
| Apple on the web | Not configured | A Services ID (section 3) |
| Google on the web | Not configured | A web OAuth client (section 2). The gateway change in 2.0 is done (updated 2026-11-30) |
| Email code | Not configured | An email sender (section 1) |
| Mobile number | Off by policy | Owner approval of real SMS (section 4) |

Until a method is configured, the page hides its button. The one-time connect code from the Sedra app always works.

Order of work (each step is independent; cheapest and most useful first):

1. Email sender (section 1): unblocks email codes for every merchant.
2. Google web client (section 2).
3. Apple Services ID (section 3).
4. Firebase authorized domain (section 4.1). Real SMS waits for your approval.

Rule for every provider: **add the new id to Core first, then to the gateway.** The gateway shows a button only
when its own variable is set and Core reports the provider; if the gateway goes first, sign-in fails with an
audience error until Core catches up.

---

## 1. Email sending: Cloudflare or Resend

### 1.1 Findings (official sources, read 2026-11-29)

**Cloudflare Email Service (Email Sending)** sends transactional email to any recipient. It is a new Cloudflare
product, separate from Email Routing.

| Question | Answer | Source |
| --- | --- | --- |
| Status | **Beta.** Public beta since 2026-04-16. The changelog has no general availability announcement; SMTP submission (2026-06-08) is also beta. The product overview still labels Email Sending "Beta". | [changelog](https://developers.cloudflare.com/changelog/product/email-service/), [public beta entry](https://developers.cloudflare.com/changelog/post/2026-04-16-email-sending-public-beta/), [overview](https://developers.cloudflare.com/email-service/), [blog](https://blog.cloudflare.com/email-for-agents) |
| Arbitrary recipients | Only on **Workers Paid**. On Workers Free (since 2026-11-24) it sends only to verified destination addresses in the account, which is the Email Routing limitation; other recipients fail with `recipient_plan_restricted`. | [pricing](https://developers.cloudflare.com/email-service/platform/pricing/), [limits](https://developers.cloudflare.com/email-service/platform/limits/), [2026-11-24 entry](https://developers.cloudflare.com/changelog/post/2026-11-24-email-sending-workers-free/) |
| Price | Workers Paid **includes 3,000 outbound emails per month** per account; then $0.35 per 1,000. Sends to verified destination addresses are free and do not count. Sedra's account is already on Workers Paid (`cost-report.md`), so this is **$0 incremental** at our volume. | [pricing](https://developers.cloudflare.com/email-service/platform/pricing/) |
| Limits | New accounts start with a "conservative daily quota" that grows with sending reputation (a form exists to request more). 50 recipients per message, 25 MiB per message. | [limits](https://developers.cloudflare.com/email-service/platform/limits/) |
| Domain | The domain must use Cloudflare DNS (sedra.one does). Onboarding (dashboard: Email Service, Email Sending, Onboard Domain) adds SPF and DKIM TXT records, MX records on a `cf-bounce` subdomain for bounces, and a DMARC record at `_dmarc`. **If no DMARC record exists, Cloudflare adds one with `p=reject`.** | [get started](https://developers.cloudflare.com/email-service/get-started/send-emails/), [authentication](https://developers.cloudflare.com/email-service/concepts/email-authentication/) |
| How to call it | (a) Workers `send_email` binding, restrictable per binding with `allowed_sender_addresses` / `allowed_destination_addresses`; (b) REST `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send` with `Authorization: Bearer <API token>` (permission "Email Sending: Edit"), JSON `{ to, from, subject, text, html }`; (c) SMTP `smtps://smtp.mx.cloudflare.net:465` (beta). | [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/), [REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) |

Current DNS of `sedra.one` (public lookup, 2026-11-29): MX points to Cloudflare Email Routing
(`route1/2/3.mx.cloudflare.net`), SPF is `v=spf1 include:_spf.mx.cloudflare.net ~all`, and there is **no DMARC
record**. Onboarding would therefore add `p=reject`. That is correct for a domain that sends only through
Cloudflare, but it rejects mail sent as `@sedra.one` from anywhere else (for example a personal mail client
configured to send as `@sedra.one`). Check that first.

**Resend** (what `email.ts` calls today): GA, free plan 3,000 emails per month **with a 100 per day cap**, 3 custom
domains, 30-day log retention ([pricing](https://resend.com/pricing)). It needs a new account with a third party, an
API key in Railway, and its own SPF/DKIM DNS records on `sedra.one`.

| | Cloudflare Email Sending | Resend free |
| --- | --- | --- |
| New account or vendor | No (existing Cloudflare account) | Yes |
| Recurring cost at our volume | $0 (inside Workers Paid) | $0 (until 100/day or 3,000/month) |
| Daily cap | Starts conservative, grows with reputation | 100 per day (hard) |
| Maturity | Beta | GA |
| Code today | Needs a small change in `email.ts` (1.3) | Works now |
| Secrets added | One Cloudflare API token limited to Email Sending | One Resend API key |

### 1.2 Recommendation

**Use Cloudflare Email Sending.** It adds no vendor, no account and no recurring cost (3,000 emails a month are
already included in the plan Sedra pays for), and DNS stays in one place. The beta label is the only real
downside. Sign-in codes are low volume, the 10-minute code flow tolerates a retry, and the connect code from the
Sedra app remains a fallback, so the beta risk is acceptable. Keep the existing Resend code path untouched as the
fallback: it costs nothing while `RESEND_API_KEY` is unset, and switching later is an environment change.

Per the instructions for this workstream, **nothing is implemented yet** because the product is not GA.
(Updated 2026-11-30: still not on `foulad/main`; an adapter following this design, inert unless chosen, is in review
as PR #40.) The design
is below, so it can be built in under an hour once you agree.

### 1.3 Design (not implemented)

Chosen path: **Core calls the REST API directly.** No new Worker, no new hop, no shared secret to rotate in two
places. The alternative (a small Worker with a `send_email` binding restricted to `allowed_sender_addresses:
["no-reply@sedra.one"]`, called by Core with a shared secret, like `MEDIA_INGEST_TOKEN`) limits a leaked secret to one
sender address, but adds a Worker to deploy and monitor. Choose it only if you prefer to keep Cloudflare tokens out
of Railway.

- `email.ts`: `emailConfigured()` becomes true when either provider is configured. Provider selection:
  `SEDRA_EMAIL_PROVIDER=cloudflare|resend` (default: `cloudflare` when `CLOUDFLARE_EMAIL_TOKEN` is set, else `resend`
  when `RESEND_API_KEY` is set). The Cloudflare branch posts `{ to, from: SEDRA_EMAIL_FROM, subject, text, html }`
  to `/accounts/${CLOUDFLARE_ACCOUNT_ID}/email/sending/send` with a 10 s timeout and maps errors: `429`
  (throttled or daily limit) to `rate_limited`, everything else to the existing `email_failed` error. The token is
  never logged; the message id is logged without the recipient's address in full (masked).
- Railway variables (backend): `CLOUDFLARE_ACCOUNT_ID` (not secret), `CLOUDFLARE_EMAIL_TOKEN` (secret),
  `SEDRA_EMAIL_FROM=Sedra <no-reply@sedra.one>`.
- Tests: unit test of the request shape with `fetch` mocked; acceptance run against a test address you verify in
  Email Routing.
- API contract: none changes. `GET /sedra/app/auth/providers` already reports `email.available` from
  `emailConfigured()`.

### 1.4 Owner steps (when you approve Cloudflare)

1. In Cloudflare, zone `sedra.one`, DNS: if anything other than Cloudflare sends mail as `@sedra.one`, tell us first
   (we will set DMARC to `p=none` or `p=quarantine` instead of the automatic `p=reject`). Otherwise do nothing.
2. Cloudflare dashboard: Email Service, Email Sending, **Onboard Domain**: `sedra.one`. Accept the DNS records it
   proposes (SPF include, DKIM, `cf-bounce` MX, DMARC). Wait until the domain shows as verified.
3. My Profile, API Tokens, Create Token, Custom token: name `sedra-core-email`, permission **Account, Email
   Sending, Edit**, account resources: the Sedra account only. No zone permissions. Copy the token once.
4. Railway, service `sedra-backend`, Variables: `CLOUDFLARE_EMAIL_TOKEN=<token>`,
   `CLOUDFLARE_ACCOUNT_ID=<account id from the dashboard URL>`, `SEDRA_EMAIL_FROM=Sedra <no-reply@sedra.one>`. Do
   this only after the code change in 1.3 is deployed.
5. Verify: `curl -s https://api.sedra.one/sedra/app/auth/providers` shows `"email":{"available":true}`. Then request
   a code for your own address on the authorization page and check that it arrives (and not in spam), and that
   the message headers show `dkim=pass`, `spf=pass` and `dmarc=pass`.

If you prefer Resend instead: create the account, add and verify `sedra.one` (its SPF and DKIM records), create a
sending-only API key, set `RESEND_API_KEY` and `SEDRA_EMAIL_FROM=Sedra <no-reply@sedra.one>` in Railway, then do
step 5. No code change is needed.

Note on Apple private relay addresses: email codes go to the address the person types, so they are not affected.
If Sedra later emails people whose account email is an Apple relay address (`@privaterelay.appleid.com`), register
`no-reply@sedra.one` under Sign in with Apple for Email Communication in the Apple Developer account, or Apple
drops those messages.

---

## 2. Google web client

### 2.0 Code issue to fix before this works (gateway)

> Updated 2026-11-30: **fixed on `foulad/main`.** The page now sends the fixed `login_uri`
> `https://mcp.sedra.one/authorize/google` with no query string; the authorization is found from the ID token's
> nonce and must be listed in the `__Host-sedra_login` cookie (see `mcp-authorization.md`). The text below is kept
> as the original finding.

The page uses Google Identity Services in redirect mode with
`data-login_uri="https://mcp.sedra.one/authorize/google?s=<per-request state>"`. Google's reference says the value
"must exactly match one of the authorized redirect URIs for the OAuth 2.0 client"
([HTML reference](https://developers.google.com/identity/gsi/web/reference/html-reference)), and redirect URIs
cannot contain wildcards ([validation rules](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation)).
A changing `?s=` therefore cannot be registered. The gateway should post to the fixed
`https://mcp.sedra.one/authorize/google` and carry the authorization state another way (for example a short-lived
`__Host-` cookie set when the sign-in page renders, `SameSite=None; Secure`, because Google's POST back is a
cross-site form post; or popup mode with a same-origin script). This is a gateway change,
not something to configure. The registration below stays the same either way.

### 2.1 Which Google Cloud project

**Reuse the project that already holds the Sedra iOS OAuth client** (the client id in the iOS app's
`SEDRA_GOOGLE_CLIENT_ID`). Most likely this is the Firebase project `sedra-d53d4`. To find it: Google Cloud console,
project picker, open each candidate, Google Auth Platform (or APIs and Services), Clients, and look for the iOS
client. Reuse keeps one consent screen and one brand ("Sedra") for app and web.

Identity does not depend on this choice: Google's `sub` is "unique among all Google accounts and never reused"
([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)), so the same Google user has
the same `sub` in the iOS app and on the web, whatever the project. Sedra links identities by `(provider, sub)`.

### 2.2 Consent screen (Branding and Audience)

Check the existing settings, or set them if this is the first web use:

1. App name: `Sedra`. User support email: a Sedra support address you own.
2. App logo: optional. Adding one starts Google's brand verification (some days); sign-in works meanwhile.
3. App home page `https://sedra.one`, privacy policy `https://sedra.one/privacy`, terms `https://sedra.one/terms`.
4. Authorized domains: `sedra.one` (covers `mcp.sedra.one` and `api.sedra.one`).
5. Audience: User type **External**, publishing status **In production**. In "Testing", only listed test users can
   sign in.
6. Data access (scopes): only `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`. These are
   non-sensitive, so no security review is needed.

### 2.3 Create the client

Clients, Create client:

1. Application type: **Web application**. Name: `Sedra web sign-in`.
2. Authorized JavaScript origins:
   - `https://mcp.sedra.one`
   - `https://api.sedra.one` (only needed if you also enable the shopper web sign-in, section 5; harmless otherwise)
3. Authorized redirect URIs:
   - `https://mcp.sedra.one/authorize/google`
   - `https://api.sedra.one/sedra/customer/auth/google/callback` (shopper web sign-in, section 5)
4. Create. Copy the **client id** (`<number>-<hash>.apps.googleusercontent.com`, public). Google also shows a
   client secret: the MCP page does not use it (it verifies the ID token only). Store it only if you enable shopper
   web sign-in (section 5), and then only in Railway.

Do not add `http://localhost` origins to this production client. Local testing uses the developer sign-in (local
development and tests only) or a separate test client.

### 2.4 Variables

1. **Core first.** Railway, `sedra-backend`, `GOOGLE_AUDIENCES`: append the web client id, comma-separated, keeping
   the iOS client id: `GOOGLE_AUDIENCES=<ios client id>,<web client id>`.
2. **Gateway.** In `foulad/apps/mcp-gateway/wrangler.jsonc`, `vars`: add
   `"GOOGLE_WEB_CLIENT_ID": "<web client id>"` (a public identifier, fine in git) and deploy the gateway. Prefer
   the file over the Cloudflare dashboard: `wrangler deploy` replaces dashboard-set variables with those in the file.

### 2.5 Verify

1. `curl -s https://api.sedra.one/sedra/app/auth/providers` lists `google`.
2. In Claude (Settings, Connectors, Add custom connector, `https://mcp.sedra.one/mcp`), start the connection. The
   page shows "Continue with Google". Sign in with an account that already uses Google in the Sedra app: you land
   on the consent page as the same Sedra user (same businesses listed).
3. If Google shows an error about `login_uri` or a redirect mismatch, check that the registered redirect URI is
   exactly `https://mcp.sedra.one/authorize/google` (the code issue in 2.0 is fixed; updated 2026-11-30).

---

## 3. Sign in with Apple on the web (Services ID)

### 3.1 Facts checked

- Naming: the iOS app's bundle id (App ID) is `com.sedra.app`. Following that convention, the Services ID is
  **`com.sedra.web`** (one web identifier for every Sedra web surface; it must differ from the App ID).
- A Services ID must be associated with a primary App ID that has Sign in with Apple enabled; domains and return
  URLs go in one comma-separated "Website URLs" list; **no domain verification file is needed**; up to 100 website
  URLs for an organization account
  ([Apple: configure Sign in with Apple for the web](https://developer.apple.com/help/account/capabilities/configure-sign-in-with-apple-for-the-web)).
- Same user across app and web: Apple provides "the same user ID and private email address" to apps and websites
  under the same developer team, and grouping under a primary App ID shares the sign-in session, so a person who
  used Apple in the app sees "Continue" rather than a new account flow on the web
  ([Apple DTS answer](https://developer.apple.com/forums/thread/834970),
  [grouping](https://developer.apple.com/help/account/capabilities/group-apps-for-sign-in-with-apple),
  [configuring your environment](https://developer.apple.com/documentation/signinwithapple/configuring-your-environment-for-sign-in-with-apple)).
  Apple's documentation does not state the `sub` guarantee for grouped Services IDs in one sentence, so verify it
  once (3.4 step 3). If it ever differed, Sedra still links the two by the verified email, except for accounts
  that hide their email behind different relay addresses.
- **No key or client secret is needed for the MCP page.** The page uses Sign in with Apple JS with `form_post`;
  Apple posts `id_token` (plus `code`, `state`, and `user` the first time) to the return URL. The gateway sends the
  `id_token` and the raw nonce to Core, which checks Apple's signature, issuer, audience and
  `nonce = SHA-256(raw nonce)`. The `code` is never redeemed, and only redeeming a code needs the client secret
  (a JWT signed with a Sign in with Apple key). The shopper web flow (section 5) does redeem codes and does need
  a key.

### 3.2 Create the Services ID

Apple Developer, Certificates, Identifiers and Profiles:

1. Identifiers: open App ID `com.sedra.app` and confirm **Sign in with Apple** is enabled and set to
   **Enable as a primary App ID** (it is the app's primary; do not change it if already set).
2. Identifiers, +, **Services IDs**, Continue. Description: `Sedra web sign-in`. Identifier: `com.sedra.web`.
   Register.
3. Open `com.sedra.web`, tick **Sign in with Apple**, Configure:
   - Primary App ID: `com.sedra.app`.
   - Domains and subdomains: `mcp.sedra.one`, `api.sedra.one` (the second only matters for section 5).
   - Return URLs: `https://mcp.sedra.one/authorize/apple`, `https://api.sedra.one/sedra/customer/auth/apple/callback`.
   - Done, Continue, Save.

Apple does not accept `localhost` return URLs; local testing uses the developer sign-in.

### 3.3 Variables

1. **Core first.** Railway, `sedra-backend`: `APPLE_AUDIENCES=com.sedra.app,com.sedra.web` (keep the existing
   value and append).
2. **Gateway.** `wrangler.jsonc` `vars`: `"APPLE_SERVICES_ID": "com.sedra.web"`, then deploy the gateway.

### 3.4 Verify

1. `curl -s https://api.sedra.one/sedra/app/auth/providers` lists `apple` (already true today because of the iOS
   audience).
2. Start a connection from Claude. The page shows "Continue with Apple". Apple's page shows "Sedra" and returns
   to `mcp.sedra.one`.
3. Sign in with the Apple ID you use in the Sedra app. You must land on consent as the **same** Sedra user (same
   businesses). If you get a new, empty account instead, stop and tell us: that would mean the `sub` differs.
4. Also test once with "Hide My Email" on an Apple ID that has never used Sedra: a new account is created with the
   relay address, which is expected.

---

## 4. Mobile number on the web (Firebase)

Firebase project `sedra-d53d4` (Spark plan). Railway already has `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY` and
`FIREBASE_AUTH_DOMAIN`.

### 4.1 Do now (free, no SMS)

1. Firebase console, `sedra-d53d4`, Authentication, Settings, **Authorized domains**, Add domain: `mcp.sedra.one`.
2. Google Cloud console, same project, APIs and Services, Credentials, the **Browser key** whose value is
   `FIREBASE_WEB_API_KEY`: Application restrictions, Websites: `https://mcp.sedra.one/*`,
   `https://sedra-d53d4.firebaseapp.com/*`. API restrictions: Identity Toolkit API, Token Service API (plus any API
   the iOS app uses with the same key; if unsure, leave API restrictions unchanged). The key is public by design;
   restrictions limit abuse.

### 4.2 Stays off until you approve real SMS

The phone button appears only when Core sets `SEDRA_PHONE_VERIFICATION=1`. That switch also turns on merchant phone
verification across Sedra, and real SMS needs the Blaze (pay-as-you-go) plan, which costs money per message. Per
policy, production SMS stays off until you authorize it (see `launch-readiness.md`). When you do: move the project
to Blaze with a budget alert, set `SEDRA_PHONE_VERIFICATION=1` (and `SEDRA_PHONE_PRODUCTION=1` after a real-device
test). No gateway variable is involved: the gateway reads the public Firebase config from
`GET /sedra/app/auth/providers`.

---

## 5. Shopper web sign-in (sedra.one/account): share the registrations

Recommendation: **one Google web client and one Services ID for all Sedra web sign-in**, with both return URLs,
as set up above. It is technically sound:

- Both surfaces are Sedra, so one consent screen ("Sedra") is correct, and one registration means one place to
  maintain.
- Core already verifies all Google and Apple tokens against the shared `GOOGLE_AUDIENCES` and `APPLE_AUDIENCES`
  lists, so sharing a client adds no new acceptance path.
- The flows do not conflict: the MCP page verifies an ID token on `mcp.sedra.one`; the shopper flow redirects
  through `api.sedra.one/sedra/customer/auth/{google,apple}/callback` and redeems the code server-side.
- Merchant and shopper accounts stay separate records in Sedra; sharing a client does not merge them.

To turn on shopper web sign-in later (not needed for MCP), set in Railway:

- Google: `CUSTOMER_GOOGLE_CLIENT_ID=<web client id>` (already in `GOOGLE_AUDIENCES` from 2.4) and
  `CUSTOMER_GOOGLE_CLIENT_SECRET=<client secret>`.
- Apple: `CUSTOMER_APPLE_SERVICES_ID=com.sedra.web` (already in `APPLE_AUDIENCES` from 3.3), `APPLE_TEAM_ID=<team id>`,
  and a Sign in with Apple key: Keys, +, name `Sedra web sign-in`, tick Sign in with Apple, Configure, primary App
  ID `com.sedra.app`, register, download the `.p8` once. Then `CUSTOMER_APPLE_KEY_ID=<key id>` and
  `CUSTOMER_APPLE_PRIVATE_KEY=<contents of the .p8>` (secret, Railway only).

---

## 6. Summary of variables

| Variable | Where | Value | Secret |
| --- | --- | --- | --- |
| `GOOGLE_AUDIENCES` | Railway `sedra-backend` | `<ios client id>,<web client id>` | No |
| `APPLE_AUDIENCES` | Railway `sedra-backend` | `com.sedra.app,com.sedra.web` | No |
| `GOOGLE_WEB_CLIENT_ID` | Gateway `wrangler.jsonc` vars | `<web client id>` | No |
| `APPLE_SERVICES_ID` | Gateway `wrangler.jsonc` vars | `com.sedra.web` | No |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_TOKEN` | Railway `sedra-backend` | After the 1.3 code change | Token: yes |
| `SEDRA_EMAIL_FROM` | Railway `sedra-backend` | `Sedra <no-reply@sedra.one>` | No |
| `RESEND_API_KEY` | Railway `sedra-backend` | Only if Resend is chosen instead | Yes |
| `SEDRA_PHONE_VERIFICATION` | Railway `sedra-backend` | Unset until real SMS is approved | No |
| `CUSTOMER_*` | Railway `sedra-backend` | Section 5, only for shopper web sign-in | Secret and key: yes |
