# Remaining authentication configuration (owner checklist)

> **Historical, dated 2026-11-30.** Part of the 2026-11-30 decision set. Later owner decisions and merged work supersede
> parts of this document (guest checkout and customer email codes: ADR 0019; email provider and PR #40: merged adapter,
> Cloudflare direction; billing: Tap primary; multi-domain: custom domains on Cloudflare for SaaS). See the
> superseded-by list in [OWNER-DECISIONS-2026-11-30.md](OWNER-DECISIONS-2026-11-30.md). Where documents differ, the
> current documents win.

Status: 2026-11-30. Documentation only. No variable, console or DNS setting was changed. This document names
variables but contains **no values**.

Builds on the detailed owner checklist `foulad/docs/auth-configuration.md` on branch `docs/auth-configuration`
(`198231aca6`, not yet on main; the WIP recovery note says to cherry-pick only that commit). This document lists
what is **still open** and checks it against `foulad/main` (`be2a2f132e`).

Owner rules: zero additional spending; live payments off; no development mechanism reachable in production.

**Developer portal:** the docs branch `feat/mcp-oauth-login-docs` in `sfoulad/sedra-developers-by-foulad`
(`bc1c16cf91`) **stays unpublished until MCP direct sign-in (Google and Apple, sections 1 and 2) is verified in
production.** The portal only describes what exists.

## Overview

| # | Item | State on production | Owner action | Spending |
| --- | --- | --- | --- | --- |
| 1 | MCP direct sign-in: Google | Button hidden (no web client) | Create the web OAuth client | $0 |
| 2 | MCP direct sign-in: Apple | Button hidden (no Services ID) | Create the Services ID | $0 (existing Apple Developer membership) |
| 3 | Email codes (Cloudflare Email Service) | Not configured; code still calls Resend only | Confirm Workers Paid, DMARC, onboard sedra.one, approve the `sedra-email` Worker | $0 up to 3,000 emails a month; **approval needed before any spend** |
| 4 | Shopper web sign-in (sedra.one/account) | Off | Reuse 1 and 2, plus an Apple key and a Google client secret | $0 |
| 5 | Phone verification | Off by policy | Firebase authorized domain now; real SMS only with approval | $0 now; SMS is paid (Blaze) |

Rule for every identity provider: **add the new id to Core first, then to the gateway.** The gateway shows a button
only when its own variable is set **and** Core reports the provider. If the gateway goes first, sign-in fails with
an audience error.

Until each item is done, the one-time connect code from the Sedra app keeps working for MCP.

---

## 1. MCP direct sign-in: Google

**Code today (main).** `foulad/apps/mcp-gateway/src/authorize.ts` shows "Continue with Google" only when
`GOOGLE_WEB_CLIENT_ID` is set and Core lists `google`. Google Identity Services uses redirect mode and posts to one
fixed `login_uri` (`https://mcp.sedra.one/authorize/google`, no query string). The `login_uri` exact-match issue
noted on `docs/auth-configuration` §2.0 is **already fixed on main**: state travels in a login-state cookie and
the ID token's nonce. Core (`lib/foulad/app-auth.ts`) verifies Google ID tokens against `GOOGLE_AUDIENCES`.

**Owner-only steps.**

1. Google Cloud console: open the project that holds the Sedra **iOS** OAuth client (project number `159424665790`).
2. Google Auth Platform, Branding and Audience: app name "Sedra"; home page `https://sedra.one`; privacy and terms
   pages; authorized domain `sedra.one`; user type External; publishing status **In production**. Scopes `openid`,
   email and profile only (non-sensitive, no review).
3. Clients, Create client, type **Web application**, name "Sedra web sign-in":
   - Authorized JavaScript origin: `https://mcp.sedra.one`. Add `https://api.sedra.one` only if item 4 is wanted.
   - Authorized redirect URI: `https://mcp.sedra.one/authorize/google`. Add
     `https://api.sedra.one/sedra/customer/auth/google/callback` only for item 4.
   - No `localhost` entries on this production client.
4. Copy the client id (public). The MCP page does not use the client secret.

**Variables (names only).**

| Variable | Where it is stored | Notes |
| --- | --- | --- |
| `GOOGLE_AUDIENCES` | Railway, service `sedra-backend` | Append the web client id to the existing iOS id (comma-separated). **First.** |
| `GOOGLE_WEB_CLIENT_ID` | MCP gateway Worker `foulad-os-mcp` | Public id. `wrangler.jsonc` lists it under secrets (`wrangler secret put`); a plain `vars` entry also works. Do not set it as a dashboard plain-text variable: `wrangler deploy` overwrites dashboard vars that are not in the file. **Second.** |

**Verification.**

1. `GET https://api.sedra.one/sedra/app/auth/providers` lists `google`. A read-only public endpoint, checked by the
   owner or the QA workflow, not by a development session.
2. In Claude, add the custom connector `https://mcp.sedra.one/mcp` and start the connection. "Continue with Google"
   appears.
3. Sign in with a Google account that already uses the Sedra app. You must reach consent as the **same** Sedra user
   (same businesses listed).

## 2. MCP direct sign-in: Apple (Services ID)

**Code today (main).** The page shows "Continue with Apple" only when `APPLE_SERVICES_ID` is set and Core lists
`apple`. It uses Sign in with Apple JS with `form_post` to `https://mcp.sedra.one/authorize/apple`. Core verifies
the ID token and nonce against `APPLE_AUDIENCES`. No Apple key is needed for MCP, because the code is never
redeemed.

**Owner-only steps** (Apple Developer, Certificates, Identifiers and Profiles):

1. Open App ID `com.sedra.app` and confirm Sign in with Apple is enabled as a **primary App ID**.
2. Identifiers, +, Services IDs. Description "Sedra web sign-in", identifier e.g. `com.sedra.web` (must differ
   from the App ID).
3. Configure Sign in with Apple on it:
   - primary App ID `com.sedra.app`;
   - domain `mcp.sedra.one` (add `api.sedra.one` only for item 4);
   - return URL `https://mcp.sedra.one/authorize/apple` (add
     `https://api.sedra.one/sedra/customer/auth/apple/callback` only for item 4).
   No domain verification file is needed.

**Variables.**

| Variable | Where it is stored | Notes |
| --- | --- | --- |
| `APPLE_AUDIENCES` | Railway `sedra-backend` | Append the Services ID to the existing `com.sedra.app`. **First.** |
| `APPLE_SERVICES_ID` | MCP gateway Worker `foulad-os-mcp` (same storage note as `GOOGLE_WEB_CLIENT_ID`) | **Second.** |

**Verification.**

1. `GET /sedra/app/auth/providers` lists `apple` (already true because of the iOS audience).
2. The authorization page shows "Continue with Apple". Apple's sheet names Sedra and returns to `mcp.sedra.one`.
3. Sign in with the Apple ID used in the Sedra app. You must reach consent as the **same** Sedra user. If a new,
   empty account appears, stop and report it: it would mean the `sub` differs between app and web.
4. Once with "Hide My Email" on an Apple ID that never used Sedra: a new account with a relay address is expected.

**After 1 and 2 are verified in production:** publish `feat/mcp-oauth-login-docs` on the developer portal, through
its normal review and CI.

## 3. Email codes: Cloudflare Email Service

The owner chose Cloudflare Email Service (Email Sending). Design: Cloudflare capability audit §3.5, a small
`sedra-email` Worker with a `send_email` binding, called by Core with an HMAC-signed, template-only request. No
Cloudflare API token in Railway.

**Code today (main).** `lib/foulad/email.ts` supports **Resend only**: it is configured when `RESEND_API_KEY` and
`SEDRA_EMAIL_FROM` are set, and neither is set. The `sedra-email` Worker and the Core provider switch are **not
built**. Without a provider, production refuses to send and the page hides email sign-in.

**Spending.**

- Email Sending is beta.
- Arbitrary recipients need **Workers Paid**. On Workers Free it sends only to verified addresses.
- Workers Paid includes 3,000 emails a month per account (shared with Midad, Dudo and Foulad web), then $0.35 per
  1,000.
- $0 incremental only if Workers Paid is already active (very likely, not confirmed) and volume stays under 3,000 a
  month.
- **Nothing that adds spending is done without owner approval:** not a plan change, not a quota increase, not volume
  above the included amount. Add a usage alert before launch.

**Owner-only steps.**

1. **Confirm Workers Paid** in the Cloudflare dashboard, Billing, Subscriptions (read-only). If it is not active,
   stop: activating it is spending and needs a separate decision.
2. **DMARC decision.** `sedra.one` has no DMARC record. If nothing exists, onboarding adds `p=reject`.
   - Recommended: create `_dmarc.sedra.one` TXT
     `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc@sedra.one` and an Email Routing rule for
     `dmarc@sedra.one`.
   - Move to `p=reject` after two clean weeks.
   - Accept `p=reject` directly only if nothing else sends as `@sedra.one`.
3. **Onboard `sedra.one`:** Email Service, Email Sending, Onboard Domain. Accept the `cf-bounce` MX, SPF, DKIM (and
   DMARC if step 2 did not create one). The apex MX and SPF used by Email Routing stay unchanged. Wait until all
   records show healthy.
4. **Approve the `sedra-email` Worker** and its custom domain `email.sedra.one`. Cloudflare creates the DNS record;
   this is an owner approval.
5. After the code is built, reviewed and deployed: set the HMAC secret in both places, then the provider variables.
6. Optional, later: request a higher daily quota once there is sending history.

**Variables (names only; from the audit design, to be confirmed when built).**

| Variable | Where it is stored | Secret |
| --- | --- | --- |
| `EMAIL_HMAC_SECRET` | `sedra-email` Worker secret | Yes |
| `SEDRA_EMAIL_HMAC_SECRET` | Railway `sedra-backend` (same value as above) | Yes |
| `SEDRA_EMAIL_URL` | Railway `sedra-backend` (`https://email.sedra.one/v1/send`) | No |
| `SEDRA_EMAIL_PROVIDER` | Railway `sedra-backend` (`cloudflare`; `resend` as fallback) | No |
| `SEDRA_EMAIL_FROM` | Railway `sedra-backend` (used by the Resend fallback) | No |
| `RESEND_API_KEY` | Railway, only if the Resend fallback is ever used | Yes |
| Binding `EMAIL` (`send_email`, `allowed_sender_addresses`) | `sedra-email` Worker config | n/a |

**Verification.**

1. `GET /sedra/app/auth/providers` reports email available.
2. Request a sign-in code on the MCP authorization page for the owner's own address. It arrives, not in spam.
3. The headers show `spf=pass`, `dkim=pass`, `dmarc=pass`.
4. Worker logs show a masked recipient and no code value.
5. A second request within the limit window is rate-limited.

## 4. Shopper web sign-in (sedra.one/account)

**Code today (main).** `lib/foulad/customer-oauth.ts` implements redirect sign-in through
`https://api.sedra.one/sedra/customer/auth/{google,apple}/{start,callback}`. It redeems the code server-side.
`customer-auth.ts` enables each provider only when its variables are set **and** its id is in the shared audience
list. Today both are off.

**Recommendation.** Reuse the Google web client from item 1 and the Services ID from item 2 (one Sedra consent
screen; merchant and shopper accounts stay separate records). Turn it on only after 1 and 2 work, and only when
customer accounts are meant to be live (this also relates to the checkout sign-in policy decision B1).

**Owner-only steps.**

1. Add the `api.sedra.one` origin, domain and callback URLs to the Google client and the Services ID (listed in
   items 1 and 2).
2. Google: keep the web client's secret (shown once in the console).
3. Apple: Keys, +, name "Sedra web sign-in", enable Sign in with Apple with primary App ID `com.sedra.app`,
   register, and download the `.p8` once. Note the Key ID and your Team ID.

**Variables (Railway `sedra-backend`).**

| Variable | Secret | Note |
| --- | --- | --- |
| `CUSTOMER_GOOGLE_CLIENT_ID` | No | Must also be in `GOOGLE_AUDIENCES` |
| `CUSTOMER_GOOGLE_CLIENT_SECRET` | Yes | |
| `CUSTOMER_APPLE_SERVICES_ID` | No | Must also be in `APPLE_AUDIENCES` |
| `APPLE_TEAM_ID` | No | |
| `CUSTOMER_APPLE_KEY_ID` | No | |
| `CUSTOMER_APPLE_PRIVATE_KEY` | Yes | Contents of the `.p8`; Railway only, never in git or chat |

**Verification.**

1. `GET /sedra/customer/auth/providers` lists the provider.
2. On `https://sedra.one/account`, "Continue with Google" and "Continue with Apple" complete. You return to
   `/account/signin/complete`, then to a signed-in account.
3. A second sign-in finds the same shopper account.
4. Return URLs outside `*.sedra.one` are refused.

## 5. Phone verification

**Code today (main).** `lib/foulad/onboarding/phone.ts` uses a Firebase phone ID token. It is enabled only when
`FIREBASE_PROJECT_ID` is set **and** `SEDRA_PHONE_VERIFICATION=1`. Production numbers count only with
`SEDRA_PHONE_PRODUCTION=1`. The `dev` verifier accepts only fictional test numbers with the developer secret, and
dev sessions are restricted in production. The MCP page shows the phone link only when Core reports phone
available for the web.

**Spending.** Real SMS needs the Firebase **Blaze** plan, which is paid per message. Per policy, production SMS
stays **off** until the owner approves.

**Owner-only steps.**

- Now, at no cost:
  1. Firebase console, project `sedra-d53d4`, Authentication, Settings, Authorized domains: add `mcp.sedra.one`.
  2. Restrict the browser API key (the one in `FIREBASE_WEB_API_KEY`) to the websites `https://mcp.sedra.one/*`
     and `https://sedra-d53d4.firebaseapp.com/*`.
- Only with approval:
  1. Move the project to Blaze with a **budget alert**.
  2. Set `SEDRA_PHONE_VERIFICATION=1`.
  3. After a real-device test, set `SEDRA_PHONE_PRODUCTION=1`.

**Variables (Railway `sedra-backend`).**

| Variable | Secret |
| --- | --- |
| `FIREBASE_PROJECT_ID` | No (already set) |
| `FIREBASE_WEB_API_KEY` | Public by design; restrict it (already set) |
| `FIREBASE_AUTH_DOMAIN` | No (already set) |
| `SEDRA_PHONE_VERIFICATION` | No (unset) |
| `SEDRA_PHONE_PRODUCTION` | No (unset) |

The gateway needs no variable; it reads the public Firebase config from `GET /sedra/app/auth/providers`.

**Verification (after approval).**

1. The providers endpoint reports phone available.
2. A real number receives a code and links to the signed-in account.
3. The same number cannot be claimed by a second owner.
4. The Firebase usage page shows the SMS count, within the budget alert.

## Summary of owner actions, in order

1. Google web client (item 1), then `GOOGLE_AUDIENCES`, then `GOOGLE_WEB_CLIENT_ID`. Verify.
2. Apple Services ID (item 2), then `APPLE_AUDIENCES`, then `APPLE_SERVICES_ID`. Verify.
3. Then publish the portal branch `feat/mcp-oauth-login-docs`.
4. Confirm Workers Paid (read-only) and decide DMARC. Onboarding and the Worker follow the code change, with no
   spend beyond the included amount without approval.
5. Firebase authorized domain and key restriction ($0).
6. Shopper web sign-in and real SMS: separate decisions, later.
