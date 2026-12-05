# ADR 0018: Shopper phone OTP through Core, with enforced SMS spending limits

Status: proposed (lane PH1, owner decision 2026-11-30). Production SMS stays **disabled**: nothing in this change
turns it on.

**Context.** The owner made phone OTP a fully supported shopper sign-in method, next to email codes, Google and Apple,
for numbers in Bahrain, Saudi Arabia, the UAE, Kuwait, Qatar and Oman. Real SMS costs money per message
(Firebase Authentication bills per SMS on Blaze). The owner wants spending controls that stop sending, not billing
alerts. Before this change, a client could get a Firebase phone token by calling Firebase directly (the Firebase web
API key is public) and Core accepted it (`POST /sedra/customer/auth/id-token {provider: "phone"}`). Any limit Core
kept could therefore be bypassed, and Core never saw the SMS.

Facts checked on 2026-11-30 against official documentation:

| Fact | Source |
| --- | --- |
| Price per SMS sent, USD: BH 0.04, AE 0.09, OM 0.11, SA 0.18, QA 0.19, KW 0.22 (others up to 0.46) | [Identity Platform pricing](https://cloud.google.com/identity-platform/pricing), section "For phone authentication and multi-factor authentication" |
| "The first ten SMS that you send per day are not billed." The page does not say whether this is per project or per billing account | same page |
| SMS needs a Cloud Billing account (Blaze). Since September 2024 Spark sends no SMS | [Firebase pricing](https://firebase.google.com/pricing) ("Phone Auth: Blaze, billed per SMS sent"), [Auth FAQ](https://firebase.google.com/docs/auth/faq-and-troubleshooting) |
| Firebase Authentication (not upgraded): 3,000 SMS a day per project. Identity Platform with billing: no SMS/day limit. Per IP: 150 verification requests an hour, 50 SMS a minute, 500 SMS an hour. Plus an unpublished per-number limit | [Auth limits](https://firebase.google.com/docs/auth/limits), [Identity Platform quotas](https://cloud.google.com/identity-platform/quotas) |
| Budgets are alerts only and do not pause services. Spend-cap budgets exist only for AI Logic, App Hosting, Cloud Functions and Extensions, not Authentication | [Avoid surprise bills](https://firebase.google.com/docs/projects/billing/avoid-surprise-bills) |
| SMS region policy: allowlist-only or denylist-only. Enforcement is immediate, based on the number's region code. New projects allow no regions | [SMS regions](https://docs.cloud.google.com/identity-platform/docs/admin/sms-regions), [Web phone auth](https://firebase.google.com/docs/auth/web/phone-auth) |
| App Check can be enforced for Authentication (Preview). It requires the upgrade to Firebase Authentication with Identity Platform. It covers SendVerificationCode and SignInWithPhoneNumber, and takes up to 15 minutes to apply. It does not stop abuse through the real app | [App Check](https://firebase.google.com/docs/app-check), [Enable enforcement](https://firebase.google.com/docs/app-check/enable-enforcement), [Identity Platform App Check](https://docs.cloud.google.com/identity-platform/docs/admin/app-check-integration), [Auth FAQ](https://firebase.google.com/docs/auth/faq-and-troubleshooting) |
| `accounts:sendVerificationCode` takes `phoneNumber` plus one of: `recaptchaToken`; a reCAPTCHA Enterprise `captchaResponse` with `clientType` and `recaptchaVersion`; an iOS receipt; or a Play Integrity token. The SMS language comes from the `X-Firebase-Locale` header | [sendVerificationCode](https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/sendVerificationCode), [signInWithPhoneNumber](https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/signInWithPhoneNumber) |
| reCAPTCHA SMS defense (Preview) scores toll-fraud risk and blocks above a threshold. The recommended starting threshold is 0.5. The Firebase web SDK uses the action name `sendVerificationCode` | [reCAPTCHA SMS defense](https://cloud.google.com/identity-platform/docs/recaptcha-tfp), Firebase JS SDK `packages/auth/src/api/index.ts` |
| reCAPTCHA pricing: the Essentials tier is free up to 10,000 assessments per calendar month, counted per organization across all sites. Premium is free to 10,000, then a USD 8 flat fee up to 100,000, then USD 1 per 1,000. A token can be assessed only once and expires after two minutes | [Compare tiers](https://cloud.google.com/recaptcha/docs/compare-tiers), [Create assessment](https://cloud.google.com/recaptcha/docs/create-assessment-website) |
| Identity Platform MAU pricing (tier 1: email, phone, anonymous, social), USD: 0 to 50,000 free; 50,000 to 100,000 0.0055; 100,000 to 1,000,000 0.0046; 1,000,000 to 10,000,000 0.0032; above 0.0025. Tier 2 (OIDC, SAML): 50 free, then 0.015 | [Identity Platform pricing](https://cloud.google.com/identity-platform/pricing) |
| An API key may be sent in the `X-Goog-Api-Key` header instead of `?key=` | [System parameters](https://cloud.google.com/apis/docs/system-parameters) |
| GCC number recycling: no regulator publishes a reuse (quarantine) period that we could verify. In 2017 Bahrain's three operators capped prepaid validity at 100 days per top-up; the TRA denied ordering it | [Daily Tribune, 12 July 2017](https://www.newsofbahrain.com/bahrain/35353.html). TRA and CST numbering documents were searched without result |
| An App Check token is verified with the JWKS `https://firebaseappcheck.googleapis.com/v1/jwks`: RS256, typ JWT, issuer `https://firebaseappcheck.googleapis.com/<project number>`, audience including `projects/<project number>` | [Custom backend](https://firebase.google.com/docs/app-check/custom-resource-backend) |
| API quotas cap requests per API, per minute or per day, not money. Enforcement has latency | [Capping API usage](https://cloud.google.com/apis/docs/capping-api-usage) |

**Decision.**

1. **Core is the only sender of real SMS** for every application on the Firebase project (owner decision
   2026-11-30): shopper phone sign-in now, and merchant `/me/phone`, the MCP phone page and iOS in the follow-up PR.
   All of them reserve from the **one global budget** (`g:d` / `g:m`, default 10 a day and 300 a month,
   configurable by platform admins).
   - `POST /sedra/customer/auth/phone/start` runs every check, then calls Identity Toolkit
     `accounts:sendVerificationCode` server-side. It uses a key only Core holds (`FIREBASE_AUTH_SERVER_API_KEY`) and
     forwards the client's reCAPTCHA Enterprise token and App Check token.
   - The Firebase `sessionInfo` stays in Core. The client gets an opaque `verification_id`.
   - `POST /sedra/customer/auth/phone/verify` calls `accounts:signInWithPhoneNumber`. It then verifies the returned
     Firebase ID token the same way as before (signature, project, `auth_time` within 10 minutes, one atomic use) and
     checks that the token's number matches the number the code was sent to.
   - A Firebase token for a **real** number presented to `id-token` is refused (`phone_flow_required`). Fictional
     test numbers stay accepted there for QA; Firebase sends them no SMS.
2. **Enforced limits.** Counters are conditional upserts on `foulad_sms_counter` in one Postgres transaction per
   reservation, in key order. Of two concurrent sends at a limit, exactly one passes (proven on Postgres). A send:
   1. Per-source reservation: per **verified** client IP 5 an hour and 10 a day (verified means signed by the
      storefront Worker or the MCP gateway, #78's `clientIpDetails`, or a configured trusted header), or an App
      Attest iOS app's own bucket, or **one shared "unattributed" bucket** (3 an hour) for every other request. A bare
      `cf-worker` header is never trusted. Given back when the request goes no further.

      There is no per-device limit: an App Check token identifies the app, not the device. A client-chosen device id
      proves nothing.
   2. Core's own **reCAPTCHA Enterprise assessment** of a second token (action `sedra_phone_start`): valid, right
      action, score of at least 0.5, and for web a hostname on the allowlist. Every assessment Core requests is
      billed, so each one is counted before it is made and **never given back**, whatever the verdict: 300 a UTC day
      and 9,000 a month for the platform (the Essentials tier is free to 10,000 a month; the setting cannot exceed
      that), 10 an hour and 30 a day per verified IP, and for the unattributed bucket 20 an hour and 60 a day: its own share of
      the platform's 300, at most half of it, so junk requests without a verified IP cannot use up the day and switch
      phone sign-in off for verified shoppers (the rest stays reserved for verified-IP and App Attest traffic). All in Postgres, so they
      hold across instances (the in-memory route limiter is only a first filter).
   3. Only after the assessment passed, **per destination number**: resend cooldown of 60 s, 3 an hour, 5 a day.
      Junk requests therefore cannot lock a victim's number out (security review finding 2).
   4. Budget reservation: only `g:d` and `g:m`, so the budget's atomicity does not lean on any other key.
   5. Firebase sends. Only a **confirmed** send counts toward per-country usage and the **sliding** 10-minute burst
      window (two buckets, the previous one weighted). That window opens the circuit breaker: more than 5 in 10
      minutes pauses all sending for 60 minutes. Junk requests never trip it.

   A request Firebase definitely refused gives the budget back. Settings are read fresh before every send.

   Test numbers must be fictional (`+1 NXX 555-01XX`) **and** listed in `FIREBASE_TEST_PHONE_NUMBERS`, which mirrors
   the Firebase console's test numbers (a real number in that list stays real). An unlisted fictional number is
   refused before anything is sent (`test_number_not_configured`): Firebase would treat it as a real US number and
   send outside the budget. Test numbers use their own counters (50 a day) and never spend the real budget. On verify, the per-code attempts (5) and the per-number daily
   wrong-code cap (10) are reserved atomically before Firebase checks the code.
3. **Production needs all of these:**
   - `SEDRA_PHONE_PRODUCTION=1` (owner: Blaze and a real-device test done);
   - the server key, sent in `X-Goog-Api-Key`;
   - the reCAPTCHA site key;
   - the platform admin's activation (`sms_enabled`, default **false**);
   - daily and monthly limits above zero, with the breaker closed;
   - **a recent proof that no public client key can send SMS around Core** (`shopper-phone/key-probe.ts`, security
     review finding 1). Core's limits only cover the SMS Core sends; a public key (in every web page and app) that
     may call Identity Toolkit lets anyone send SMS outside them. Core probes each key it is told about
     (`FIREBASE_WEB_API_KEY`, `FIREBASE_IOS_API_KEY`, `FIREBASE_PUBLIC_API_KEYS`) at most hourly per process with
     `accounts:sendVerificationCode` and an **empty body** (no number, so nothing can be sent). Only
     `API_KEY_SERVICE_BLOCKED`, or a 403 `ACCESS_DENIED` whose ErrorInfo has domain `googleapis.com` and `metadata.service`
     `identitytoolkit.googleapis.com` (all four must hold; Guardian F10, 2026-12-04), i.e. API restrictions without Identity
     Toolkit (owner checklist step 10), counts as proof.
     An answer from Identity Toolkit (`public_key_open`), a refusal by a referrer or app restriction, which are
     forgeable headers, or `API_KEY_INVALID` (Core's copy of the key may be mistyped or stale while the real key is
     open; a deleted key is removed from the probe list instead) (`public_key_not_proven`), a network error or a
     result older than two hours (`public_key_unknown`), and no key configured (`public_key_not_configured`) all keep
     phone `test_only`. The admin view shows the result per masked key (`public_key_lockdown`, `?recheck=1` probes
     now) and activation warns. Core cannot discover keys it is not told about: list every client key;
   - merchant phone verification (sign-in, `/me/phone`, the MCP gateway page) sends through Core since #81, so no
     Sedra client needs the public key for SMS; production then waits only for the owner's key restriction (checklist
     step 10), which Core proves with the probe above. Merchant production readiness (`phoneProviderStatus`) needs
     the same proof.

   Otherwise phone is `test_only` (fictional numbers only, never a real SMS) or `off`. Core reports exactly this:
   - `GET /sedra/customer/auth/providers`: the `phone` boolean and `methods.phone`, with reason `sms_not_activated`.
     #73's checkout rule reads it through `productionSignInMethods()` / `offeredSignInMethods()`;
   - `GET /sedra/customer/auth/phone/config`;
   - the admin view.
4. **Countries.** The six countries only, checked by Core before anything is sent: `phone_country_not_supported`
   (400) for any other country. Only mobile numbers are accepted. The Firebase SMS region policy should hold the same
   allowlist (owner step).
5. **Country and language.** The preselected country is the first supported value of: the explicit choice, the
   storefront region, the device or browser locale, Accept-Language, else BH. The shopper can always change it. The
   SMS language (`ar` or `en`) follows the shopper's locale, sent to Firebase as `X-Firebase-Locale`. Error messages
   carry en/ar `user_message`.
6. **App Check.** Core verifies the `X-Firebase-AppCheck` token itself, on start AND verify (forwarded to Firebase on
   both). It is required by default in production (`SEDRA_PHONE_APP_CHECK=optional` relaxes it); an invalid token is
   always refused. The subject must be in `FIREBASE_APP_CHECK_APP_IDS`: the web app and the iOS app `com.sedra.app`
   of the same project. Without the allowlist no token is accepted.

   The web page that obtains the tokens is `sedra.one/account/signin/phone`: the only storefront page with scripts.
   Its CSP has a per-response nonce and exact hosts; every other page keeps `script-src 'none'` (tested).
7. **Identity and linking** (principles of ADR 0017):
   - The verified number in E.164 is the identity: a `sedra_phone` method with `entity_id` = the number. Older
     methods keyed by the Firebase uid are still found and never re-keyed.
   - Each sign-in records `phone_e164`, `phone_verified_at`, `phone_production` and `phone_test_number`. #78's
     `customerHasVerifiedPhone` counts only production verifications of real numbers, which satisfies mandatory
     sign-in (#73).
   - A phone sign-in never joins an account by anything else.
   - Linking is only from a signed-in session with a sign-in in the last 10 minutes (`auth_time`), plus the fresh SMS
     proof: the person proves both.
   - A number held by another account is refused (`phone_in_use`), so nothing is merged and no order moves.
   - One number per account: a new verified number replaces the old one.
   - The `(provider, entity_id)` unique index prevents duplicates.
   - Every creation, link, refusal, replacement and move is audited with a masked number.
8. **Recycled numbers and step-up** (owner rules of 2026-11-30: no account transfers without proof of ownership;
   SMS ownership alone must never expose an earlier owner's data).
   - A number not verified for **90 days** (`recycle_after_days`) is dormant. No GCC regulator publishes a reuse
     period we could verify; Bahrain's prepaid validity of 100 days per top-up is the only published figure we found,
     so 90 days errs on the safe side.
   - **No account is entered with a dormant number.** Only `choice: "new_account"` is offered
     (`phone_reassignment_check` for a phone-only account, `phone_step_up_required` when the account has another
     method). It retires the number from the old account; that account and its orders stay untouched.
   - The real owner recovers with another proven method, or through support (runbook "Shopper phone-only account
     after a number takeover").
   - A dormant **phone-only** account is left without a sign-in method (orphaned) until support recovers it. Its data
     is kept. **Gap:** #76's support recovery moves a proven EMAIL only; there is no tool yet to give a phone-only
     account a new sign-in method. The runbook says what support does today and what needs an owner decision.
   - An orphaned phone method (no customer id, or its account deleted) holds no data: the next sign-in with the
     number removes it (audited `customer.phone.retired`, reason `orphaned_phone_method`) and creates a new account,
     instead of failing with `phone_race` forever (security review finding 4).
   - **Every phone session** (token `sedra_amr: "phone"`) is limited, dormant or not, by the shared gate of
     ADR 0017 (`lib/foulad/step-up.ts`, from #77; this ADR adds no second mechanism):
     - phone tokens carry `sf_since` = their own sign-in; refresh and the store handoff keep it;
     - on an account older than the session, history routes (orders, addresses, reservations, profile, preferences,
       the stock `/store` customer, order and account routes) answer 403 `step_up_required` with `methods`, and a
       single older item is refused;
     - account changes, deletion, export and every link (including `phone/verify` with `link: true`) need a sign-in
       within 10 minutes with a proven non-phone method (an email code, Google or Apple);
     - a phone session can never add a sign-in method, so SMS ownership never gains a path to older data;
     - cart responses and checkout email follow #77's redaction and `phone-checkout-email.ts`.
   - The sign-in answer carries `step_up_available` (the account has another proven method to sign in with).
   - Gap: a phone-only account cannot add an email, Google or Apple, because every link needs a strong session.
     Recovery and adding methods for such accounts is support-led (#76) until an owner decision.
9. **Platform admin.** `GET /admin/sedra/shopper-phone` returns:
   - true availability and its reasons;
   - activation and limits;
   - SMS sent today and this month, per country;
   - the **estimated** cost from the verified prices;
   - breaker state and settings history.

   `POST .../settings` and `POST .../breaker/reset` change them; both need a reason, record a revision and are
   audited. Access: `platformAdminGuard` (`/admin*`), RBAC `authorize({ resource: "sedra_shopper_phone" })` (a no-op
   until the RBAC module is installed) and a platform-admin check in each route.
10. **Client IP.** Per-IP limits use only an IP that #78's `clientIpDetails` verified: signed by the storefront Worker
    (`verifiedStorefrontIp`, `SEDRA_STOREFRONT_IP_SECRET`) or by the MCP gateway, or from a configured trusted header.
    Everything else shares the unattributed bucket (3 an hour), except a verified App Attest iOS app, which has its
    own bucket per App Check app id (30 an hour). Production phone mode requires `SEDRA_STOREFRONT_IP_SECRET`
    (32+ characters); without it every web request would share the unattributed bucket.

    **Residual denial-of-service risk.** A failed or invalid reCAPTCHA assessment gives back its unattributed and
    assessment slots, so junk tokens cannot drain them. Valid reCAPTCHA tokens with a passing score still consume them:
    a determined attacker who passes reCAPTCHA can use up the unattributed bucket (unsigned callers only) and the daily
    assessment cap, which pauses phone sign-in for everyone until the next window. Verified-IP shoppers and the iOS
    bucket are unaffected by the unattributed bucket, but share the daily budget and the assessment cap. Mitigations:
    reCAPTCHA SMS defense (checklist step 9), the admin limits, and other sign-in methods staying available.

11. **Every SMS path, one budget** (PR `feat/merchant-phone-core-sms`):
    - Merchant phone verification (`POST /sedra/app/me/phone`) and merchant phone sign-in (`POST /sedra/app/auth/phone/verify`,
      or `POST /sedra/app/auth/phone` with provider `sedra`) use Core-sent codes: `GET /sedra/app/auth/phone/config`
      and `POST /sedra/app/auth/phone/start` mirror the shopper routes, through the same flow (namespaced by purpose), limits and
      global budget. Shoppers need `CUSTOMER_PHONE_SIGNIN`; merchants need `SEDRA_PHONE_VERIFICATION`.
    - A verification started for one purpose is never accepted for the other.
    - Provider `firebase` (a client-obtained token) accepts fictional test numbers only; anything else gets 409
      `phone_flow_required`. Merchant production readiness follows the same SMS activation.
    - The MCP gateway page drops Firebase Auth: it collects the reCAPTCHA token pair and an App Check token, and calls
      Core. `GET /sedra/app/auth/providers` no longer returns `phone.web`; the page reads App Check values from the
      merchant phone config.
    - iOS clients send `client: "ios"`; Core assesses with the iOS site key (`SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`).
    - Client contract: `phone-otp-client-contract.md`.

**Which layer enforces what.**

| Control | Core (this change, in force once deployed) | Firebase / Google Cloud (owner console steps) |
| --- | --- | --- |
| Daily and monthly SMS budget | Yes, atomic, refuses before sending | No equivalent. Budgets are alerts only. The Firebase Auth 3,000/day ceiling is not a spending control |
| Six-country allowlist | Yes | SMS region policy, allowlist-only |
| Per number, per verified IP or one shared unattributed bucket, cooldown, attempts | Yes | Firebase's own per-IP and per-number limits (fixed) |
| Circuit breaker | Yes | - |
| App Check | Verified by Core | Enforcement on Authentication (Preview, needs the Identity Platform upgrade) |
| Bot and toll-fraud scoring | Core's own reCAPTCHA Enterprise assessment before any budget, plus the token for Firebase | reCAPTCHA Enterprise / SMS defense (Preview) |
| No direct client sending | Refuses real-number tokens not obtained through Core | **Hard stop:** remove the Identity Toolkit API from every client API key's API restrictions, so only Core's server key can call `sendVerificationCode` |

**Remaining bypass until the owner's steps are done.** Core's limits cover every SMS Core sends, and Core no longer
accepts a token for a real number that it did not issue. But while the public web key may call the Identity Toolkit
API, anyone can still make Firebase **send** SMS (cost) by calling `sendVerificationCode` directly, even though the
result is useless at Sedra. Only the API-key restriction closes that path. The region policy limits it to the six
countries, App Check enforcement and reCAPTCHA make it harder, and lowering the Identity Toolkit quota caps all
Identity Toolkit traffic, not SMS. Before the key restriction, check:
- the merchant phone flows. `/me/phone` and the MCP gateway's phone page use the Firebase JS SDK with the web key
  when `SEDRA_PHONE_VERIFICATION=1`. They move to the Core-sent path in the follow-up PR
  (`feat/merchant-phone-core-sms`), and the key restriction waits for that. Both are off in production today;
- that the web key keeps the Firebase App Check API for the App Check token exchange.

**Proposal (not built): a send ticket checked by a `beforeSmsSent` blocking function.** The key probe proves the
keys Core knows; it cannot see other keys or other apps on the project. Firebase Authentication with Identity
Platform has a Node.js blocking function that runs **before an SMS is sent**: `beforeSmsSent`
(`firebase-functions/v2/identity`; https://firebase.google.com/docs/auth/extend-with-blocking-functions, "Before
sending an SMS message (Node.js only)"). Its event carries `smsType` and `additionalUserInfo.phoneNumber` (the
documented example), and the general blocking-event fields (`ipAddress`, `userAgent`, `eventId`, `timestamp`).
Blocking functions must answer within 7 seconds ("After 7 seconds, Firebase Authentication returns an error, and the
client operation fails"), and the page documents that throwing an `HttpsError` blocks registration or sign-in. The
page does not say explicitly that throwing blocks an SMS send (its SMS example returns a reCAPTCHA override), so this
must be verified on a test project before relying on it. Proposal:
1. Before calling `sendVerificationCode`, Core (after all its limits) issues a one-time **send ticket**: an HMAC over
   (E.164 number, expiry 60 s, nonce), stored in Postgres or Redis.
2. A `beforeSmsSent` function calls a signed Core endpoint (`POST /sedra/internal/sms-ticket/consume`, HMAC secret
   shared only with the function) with the event's phone number and `eventId`, and throws an `HttpsError` unless Core
   consumes a matching unexpired ticket. Fail closed on a timeout (5 s budget inside the 7 s limit).
3. Every SMS on the project, from any app or key, then needs a Core ticket, so the 10/day and 300/month budget covers
   the whole project, whatever the keys.
Costs: a Cloud Functions deployment (Node.js) in the Firebase project, the Identity Platform upgrade (already needed
for App Check enforcement on Authentication), one Core round trip per SMS. Decision and a test-project proof needed.

**Consequences.**
- New table `foulad_sms_counter` (onboarding module, generated migration).
- Settings live in `foulad_onboarding_setting` (key `shopper_phone_sms`, with revisions).
- Firebase sees Core's egress IP for every proxied call, so its per-IP limits become a ceiling for Sedra as a whole:
  150 verification requests an hour, 50 SMS a minute and 500 an hour. That is far above the 10-a-day default.
- The web flow has a scoped script exception on `sedra.one/account/signin/phone` only (owner approval; ADR 0006 still
  holds everywhere else).
- The phone-session gate, step-up and redaction are #77's (`lib/foulad/step-up.ts`); this PR only registers its routes with it.
- Real numbers no longer sign in through `id-token`. No client uses that path today.

**Guarded by.**
- `src/lib/foulad/__tests__/shopper-phone.unit.spec.ts`, with Firebase and reCAPTCHA mocked:
  - allowlist, country and locale, production default off, availability;
  - every limit and the unattributed bucket;
  - junk reCAPTCHA (no breaker, no budget) and the sliding burst;
  - refunds;
  - App Check with the web and iOS allowlist, forwarded on verify;
  - the API key in a header;
  - the atomic wrong-code cap;
  - test numbers kept out of the real budget;
  - bypass refusal (fictional numbers only);
  - admin warnings.
- `phone-session-routes.unit.spec.ts` (#77): the phone routes are registered; `phone/verify` with `link: true` is gated.
- `integration-tests/http/shopper-phone.spec.ts` on Postgres:
  - the budget key alone is atomic, and 30 parallel sends;
  - no duplicates or orphans;
  - no silent merge, with orders kept;
  - recycled numbers and the 90-day threshold;
  - audit;
  - over HTTP: `link: true` with the real token mint, refresh, and the phone-session gate on Sedra and `/store`
    routes;
  - admin 401/403/200.
- Storefront `test/phone-signin.test.mjs`: the nonce CSP on the phone page only; `script-src 'none'` everywhere
  else.
- `shopper-auth-readiness.unit.spec.ts` (#78): availability rules.

## Exception 2026-12-04: App Check for fictional test numbers in a QA context (also under `SEDRA_CUSTOMER_AUTH_V2=1`)

Point 6 (App Check on start and verify) has one exception: a request WITHOUT a token is accepted when ALL hold: shopper purpose; the number
matches `FICTIONAL_TEST_NUMBER` exactly AND is listed in `FIREBASE_TEST_PHONE_NUMBERS` (no SMS is ever sent to it); mode `qa` or `1`
(production runs `1`); and a QA request context (the publishable key of a business flagged `settings.test_business`, or a valid, signed,
unexpired QA link, set only by the server). A real number is never exempt. A token that is sent is always verified and an invalid one fails.
Rate limits apply on the exempt path. The identity is confined to test businesses (ADR 0019 point 7). Visible as `qa_exemption` in the admin
phone status and one log line per use under `1`. **Removal condition:** when automated QA clients can obtain App Check tokens, or QA stops
using phone sign-in.
