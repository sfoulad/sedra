# Owner checklist: Firebase for shopper phone sign-in (OTP)

Lane PH1, 2026-11-30. Part of the consolidated [owner-auth-setup-checklist.md](owner-auth-setup-checklist.md). Design
and evidence: [ADR 0018](adr/0018-shopper-phone-otp.md).

**Every step here is owner-only.** Agents have no Firebase, Google Cloud or Railway access and change nothing there.
**Production SMS stays disabled** until the security delta review of PR #80, the spending controls and the
end-to-end validation (step 12) have all passed (owner decision 2026-11-30). Real SMS
needs `SEDRA_PHONE_PRODUCTION=1` AND the platform-admin activation (step 13) AND limits above zero. Nothing below
turns it on by itself.

Facts used here were read from Google's documentation on 2026-11-30 (links in ADR 0018). Recheck prices before
raising any limit.

| # | Step | Where | Why |
| --- | --- | --- | --- |
| 1 | Confirm the project | Firebase console | One project for Sedra |
| 2 | Upgrade to Blaze, then set a budget with alerts | Firebase / Cloud Billing | SMS needs billing; alerts only |
| 3 | SMS region policy: allow only BH, SA, AE, KW, QA, OM | Firebase Auth settings | Blocks toll fraud elsewhere |
| 4 | Test phone numbers: fictional range only | Firebase Auth sign-in method | A test number signs in with a fixed code |
| 5 | Server API key for Core | Google Cloud credentials | Core sends every SMS |
| 6 | reCAPTCHA (Identity Platform) and authorized domains | Firebase / Cloud console | `sendVerificationCode` needs a reCAPTCHA token |
| 7 | App Check: register the web app (reCAPTCHA Enterprise) and the iOS app (App Attest) | Firebase App Check | Core verifies the token (web and iOS app ids) |
| 8 | Identity Platform upgrade and App Check enforcement on Authentication (approved in principle; **owner activates after pricing confirmed**) | Firebase | Required for enforcement |
| 9 | Optional: reCAPTCHA SMS defense | Google Cloud | Toll-fraud scoring (Preview) |
| 10 | Restrict client API keys (hard stop), **only after the merchant phone flows use Core** | Google Cloud credentials | Clients can no longer send SMS around Core |
| 11 | Railway variables (names below) | Railway `sedra-backend`, storefront Worker | Core configuration |
| 12 | End-to-end validation on a real device and number | - | Before any activation |
| 13 | Activate: `SEDRA_PHONE_PRODUCTION=1`, then the admin switch | Railway, admin API | Last step |

## 1. Confirm the project (owner)

Firebase console > Project settings > General. Confirm:
- the **Project ID**: Sedra docs record `sedra-d53d4`. Tell Core if it differs;
- the **Project number** (digits). Core needs it for App Check (`FIREBASE_PROJECT_NUMBER`).

Do not create a second project.

## 2. Blaze plan and budget (owner)

1. Firebase console > Usage and billing > Modify plan > **Blaze**. Since September 2024, phone authentication only
   sends SMS with a Cloud Billing account.
2. When prompted, create a budget. Suggested: USD 10 a month with alerts at 50, 90 and 100%, sent to you.
   - **Budgets only alert.** They do not stop Authentication: spend caps exist only for AI Logic, App Hosting, Cloud
     Functions and Extensions. Sedra's enforced limits are Core's (step 13).
   - Optional last resort: Google documents using budget notifications to disable billing programmatically. That
     stops every paid service of the project, so only consider it with Core.
3. Cost reference: the per-SMS prices in USD are BH 0.04, AE 0.09, OM 0.11, SA 0.18, QA 0.19, KW 0.22. Google's
   price list states: "The first ten SMS that you send per day are not billed." It does not say whether that is per
   project or per billing account. Core's default limit is 10 SMS a day (300 a month), so the daily ceiling is
   10 x USD 0.22 = USD 2.20 if the allowance did not apply.

## 3. SMS region policy (owner)

Firebase console > Security > Authentication > Settings > **SMS region policy** > **Allow** > Select regions:
**Bahrain, Saudi Arabia, United Arab Emirates, Kuwait, Qatar, Oman** > Save.
- Allowlist and denylist are exclusive: saving one replaces the other.
- The policy applies immediately, by the region code of the number.
- Google states that new projects allow no regions by default. Check the current setting of this project either way.
- With multi-tenancy, set it per tenant (Sedra does not use tenants).

Core applies the same six-country allowlist before sending (`phone_country_not_supported`).

## 4. Test phone numbers (owner)

Firebase console > Authentication > Sign-in method > Phone > **Phone numbers for testing**:
- keep **only** fictional numbers in `+1 NXX 555-01XX` (for example `+1 650 555 0123`) with hard-to-guess codes;
- **remove every other test number**. A test number signs in with its fixed code and its Firebase token looks like
  a real verification. Core never counts fictional or listed test numbers as verified (`FIREBASE_TEST_PHONE_NUMBERS`,
  #78), but the console must not hold real-looking ones.

Not verified: whether the region policy (step 3, no US) also blocks fictional `+1` test numbers. Check it in step 12.
If it does, QA uses Core's `test_only` mode only before the region policy is set, or Core needs a decision.

## 5. Server API key for Core (owner)

Google Cloud console (same project) > APIs and services > Credentials > **Create credentials > API key**.
- Name: "Sedra Core server, Identity Toolkit and reCAPTCHA".
- **API restrictions: Restrict key > Identity Toolkit API and reCAPTCHA Enterprise API only.** Core calls
  `accounts:sendVerificationCode` and `accounts:signInWithPhoneNumber`, and creates reCAPTCHA assessments.
- Application restrictions: none. Railway has no fixed egress address. The key is a **secret**: it goes only into
  Railway (step 11), never into an app, page or repository.
- Core sends it in the `X-Goog-Api-Key` header, never in a URL.

Core uses this one key for every SMS in the project and reserves every SMS from one global budget. That covers
shoppers now, and merchant `/me/phone`, the MCP phone page and iOS in the follow-up PR.

## 6. reCAPTCHA for phone sign-in and authorized domains (owner)

`sendVerificationCode` needs a reCAPTCHA token. Sedra uses reCAPTCHA Enterprise, which Identity Platform provisions.
1. Google Cloud console > Security > reCAPTCHA: enable the reCAPTCHA Enterprise API for the project.
2. Firebase console > Authentication > Settings > **Authorized domains**:
   - keep `sedra.one` and `api.sedra.one`;
   - add only the Sedra-hosted pages that show the phone field (proposed: `sedra.one`, the central account page);
   - remove `localhost` (Google recommends this for production projects);
   - do **not** add merchants' custom domains. Custom-domain stores sign shoppers in through `sedra.one/account` and
     the existing store handoff (`shopper-auth-readiness.md` 3.4). Domains cannot be added for every merchant.
3. Read the web site key Identity Platform uses for phone (Core needs it as `SEDRA_PHONE_RECAPTCHA_SITE_KEY`):
   Identity Toolkit `GET https://identitytoolkit.googleapis.com/v2/recaptchaConfig?clientType=CLIENT_TYPE_WEB&version=RECAPTCHA_ENTERPRISE&key=<web key>`
   returns `recaptchaKey` (`projects/<project>/keys/<site key>`) once reCAPTCHA is in AUDIT or ENFORCE for phone
   (step 9 sets that). Give Core only the site key part. It is public.

To validate in step 12 (not documented): Firebase accepts a reCAPTCHA Enterprise token made in the shopper's browser
and submitted by Core server-side.

## 7. App Check registration (owner)

Firebase console (project `sedra-d53d4`) > Security > **App Check** > Apps.

Web (primary path):
1. In Google Cloud > Security > reCAPTCHA, create a reCAPTCHA Enterprise **website** key for `sedra.one`.
2. In App Check, register the Sedra web app with the **reCAPTCHA Enterprise** provider and that key.
3. The storefront Worker gets the key as `FIREBASE_APP_CHECK_SITE_KEY`, plus `FIREBASE_WEB_API_KEY`,
   `FIREBASE_WEB_APP_ID` and `FIREBASE_PROJECT_ID` (step 11). All of these are public.

iOS (owner approved the Firebase iOS SDK; Sedra-Apple ships FirebaseCore and FirebaseAppCheck in Build 14, without
FirebaseAuth, and sends `X-Firebase-AppCheck` only to Core):
- **(a)** Register the iOS app `com.sedra.app` (Team ID `DA7932KCNX`) in project `sedra-d53d4`. Enable App Check
  with the **App Attest** provider, with **DeviceCheck** as the fallback.
- **(b)** Download `GoogleService-Info.plist`. The owner places it locally for archive builds; it is never
  committed. Cloud injection only if a cloud archive workflow is approved later (Xcode Cloud workflows hold no
  secrets).
- **(c)** Register the App Check **debug token** for the QA simulators in the console. It is kept only in the Mac
  Keychain.

Android: not applicable (no Sedra Android app).

Then give Core:
- the project number (`FIREBASE_PROJECT_NUMBER`);
- **both** app IDs as `FIREBASE_APP_CHECK_APP_IDS` (`1:<number>:web:<id>,1:<number>:ios:<id>`). Core accepts App
  Check tokens only for apps on this list; without it no token is accepted.

Core verifies the token on every send and verify, and requires it in production. You do not need Firebase's own
enforcement for Core's check to work.

## 8. Identity Platform upgrade and App Check enforcement on Authentication (owner; approved in principle, **owner activates after pricing confirmed**)

Enforcing App Check for **Authentication** requires "Firebase Authentication with Identity Platform" (Firebase Auth
FAQ). The enforcement itself is Preview. Prepared configuration:
1. Firebase console > Authentication > Settings > **Upgrade to Identity Platform**. No data migration.
2. SMS region policy: unchanged, allowlist BH, SA, AE, KW, QA, OM (step 3). Recheck it after the upgrade.
3. App Check > APIs > **Authentication**: watch "Verified" vs "Unverified" for at least a week, then **Enforce**
   (takes up to 15 minutes). Core forwards the client's token on start and verify, so Core's own calls pass.
4. Optional: reCAPTCHA SMS defense (step 9).

Pricing to confirm before activating (read 2026-11-30):

| Item | Price (USD) | Source |
| --- | --- | --- |
| Monthly active users, tier 1 (email, phone, anonymous, social) | 0 to 50,000 free; 50,000 to 100,000 0.0055 each; 100,000 to 1,000,000 0.0046; 1,000,000 to 10,000,000 0.0032; above 0.0025 | https://cloud.google.com/identity-platform/pricing |
| Tier 2 (OIDC, SAML; Sedra uses none) | 50 free, then 0.015 per MAU | same |
| SMS per message | BH 0.04, AE 0.09, OM 0.11, SA 0.18, QA 0.19, KW 0.22. "The first ten SMS that you send per day are not billed" (scope not stated) | same |
| reCAPTCHA assessments (Core's own check; SMS defense) | Essentials: free up to 10,000 a calendar month per organization. Premium: 10,001 to 100,000 for a USD 8 flat fee, then USD 1 per 1,000. Core caps its own assessments at 300 a day (about 9,000 a month) | https://cloud.google.com/recaptcha/docs/compare-tiers |

Effect: the 3,000 SMS a day project ceiling of plain Firebase Auth goes away ("Billing instrument: No SMS/day
limit"), so Core's limits are the only daily ceiling.

Unconfirmed, check in the console: whether reCAPTCHA SMS defense needs an "extra assessment" per SMS (the tier table
marks some features "** Requires an extra assessment").

## 9. Optional: reCAPTCHA SMS defense (owner, Preview)

Follow https://cloud.google.com/identity-platform/docs/recaptcha-tfp:
1. Create the Identity Toolkit service identity and grant it `roles/identitytoolkit.serviceAgent`.
2. Enable SMS defense under reCAPTCHA > Settings.
3. Set `recaptchaConfig.phoneEnforcementState = ENFORCE`, `useSmsTollFraudProtection = true` and
   `tollFraudManagedRules = [{action: BLOCK, startScore: 0.5}]` (Google recommends starting at 0.5 or lower).

Pre-GA terms apply.

## 10. Hard stop: restrict the client API keys (owner)

This is the only step that stops anyone from making Firebase send SMS around Core. Firebase console > Project
settings shows each app's API key; Google Cloud > Credentials lists them.
- **Browser key** (`FIREBASE_WEB_API_KEY`): under API restrictions, **remove the Identity Toolkit API**. Keep the
  Firebase App Check API (the web App Check token exchange) and anything else in use.
- **iOS key** (if one exists): remove the Identity Toolkit API as well while no app uses Firebase phone auth.

**Only after** PR `feat/merchant-phone-core-sms` is deployed: merchant `/me/phone`, merchant phone sign-in and the MCP
phone page then use Core-sent SMS, and no Sedra client calls Identity Toolkit. Before doing this, confirm with Core:
- the deployed Core has `POST /sedra/app/auth/phone/start` and `/verify`, and `GET /sedra/app/auth/providers` returns
  `phone.start` and no `phone.web` (no Firebase web configuration at all);
- `GET https://mcp.sedra.one/authorize/phone?...` loads no `firebase-auth` script and its CSP names no
  `identitytoolkit.googleapis.com` or `securetoken.googleapis.com`;
- the Sedra iOS app build in use sends no Identity Toolkit requests (it ships FirebaseAppCheck only, no FirebaseAuth).

Core checks this step itself: phone stays `test_only` until every public key Core knows (`FIREBASE_WEB_API_KEY`,
`FIREBASE_IOS_API_KEY`, `FIREBASE_PUBLIC_API_KEYS` on Railway) answers a probe with `API_KEY_SERVICE_BLOCKED` or `ACCESS_DENIED` for identitytoolkit (403, ErrorInfo domain `googleapis.com`,
`metadata.service` `identitytoolkit.googleapis.com`, "Permission denied on the service."; Google answers this once Identity
Toolkit is removed from the key's API restrictions, Guardian F10, 2026-12-04). The
probe sends an empty request (no number, never an SMS). A key restricted only by HTTP referrer or iOS bundle id does
NOT pass: those are headers anyone can forge. Neither does `API_KEY_INVALID`: a mistyped or stale copy of a key on
Railway would otherwise "prove" a lockdown while the real key is open. When you **delete** a client key, remove it
from `FIREBASE_WEB_API_KEY` / `FIREBASE_IOS_API_KEY` / `FIREBASE_PUBLIC_API_KEYS` too. See `public_key_lockdown` in
`GET /admin/sedra/shopper-phone` (`?recheck=1` to probe now). List every client key of the project, or Core cannot
check it.

Optional, not a spending control: Google Cloud > APIs and services > Identity Toolkit API > **Quotas**. Lowering
"Queries per minute" caps all Identity Toolkit traffic, sign-ins included, with enforcement latency. Use it only as an
extra brake.

## 11. Railway and Worker variables (names only; owner sets values)

Service `sedra-backend` unless noted. Secrets are marked; never paste values into chat, issues or repositories.

| Variable | Where | Value | Secret |
| --- | --- | --- | --- |
| `FIREBASE_PROJECT_ID` | Railway | already set (step 1) | no |
| `FIREBASE_PROJECT_NUMBER` | Railway | project number (step 1) | no |
| `FIREBASE_AUTH_SERVER_API_KEY` | Railway | server key (step 5) | **yes** |
| `SEDRA_PHONE_RECAPTCHA_SITE_KEY` | Railway | reCAPTCHA Enterprise site key for phone (step 6) | no |
| `SEDRA_PHONE_RECAPTCHA_HOSTNAMES` | Railway | `sedra.one,www.sedra.one,mcp.sedra.one` once the MCP phone page is used (default `sedra.one,www.sedra.one`) | no |
| `SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY` | Railway | reCAPTCHA Enterprise iOS key that Identity Platform provisions for phone (`getRecaptchaConfig` with `clientType=CLIENT_TYPE_IOS`) | no |
| `FIREBASE_WEB_APP_ID`, `FIREBASE_APP_CHECK_SITE_KEY` | Railway | web App ID and App Check site key, for the MCP phone page (`/sedra/app/auth/phone/config` `app_check.web`) | no |
| `SEDRA_PHONE_VERIFICATION` | Railway | `1` turns on merchant phone verification (Core-sent SMS, same budget). Leave unset until validated | no |
| `FIREBASE_APP_CHECK_APP_IDS` | Railway | web and iOS App IDs, comma-separated (step 7). **Required** | no |
| `SEDRA_PHONE_APP_CHECK` | Railway | leave unset (required in production). `optional` only for a short diagnosis | no |
| `SEDRA_STOREFRONT_IP_SECRET` | Railway AND storefront Worker | already part of #78: signs the shopper's IP (32+ characters). **Required for production phone sign-in**: without it phone stays `test_only` | **yes** |
| `FIREBASE_WEB_API_KEY`, `FIREBASE_WEB_APP_ID`, `FIREBASE_PROJECT_ID`, `FIREBASE_APP_CHECK_SITE_KEY` | storefront Worker (`sedra.one`) | public web configuration for the phone page (step 7) | no |
| `CUSTOMER_PHONE_SIGNIN` | Railway | already `1` | no |
| `FIREBASE_TEST_PHONE_NUMBERS` | Railway | the fictional test numbers configured in step 4, exactly (Core sends only to listed fictional numbers; an unlisted one would be a real SMS) | no |
| `FIREBASE_WEB_API_KEY`, `FIREBASE_IOS_API_KEY`, `FIREBASE_PUBLIC_API_KEYS` | Railway | every public client key of the project, so Core can prove step 10 (public values) | no |
| `SEDRA_PHONE_PRODUCTION` | Railway | **leave unset** until step 13 | no |

## 12. End-to-end validation (owner with Core, before activation)

With `SEDRA_PHONE_PRODUCTION` still unset:
1. `curl -s https://api.sedra.one/sedra/customer/auth/phone/config` shows `"status":"test_only"`.
2. Sign in with a fictional test number end to end on the web page. Then for a short window, Core sets
   `SEDRA_PHONE_PRODUCTION=1` and you set `sms_enabled: true` with `daily_limit: 3`. Then:
   - a real **Bahrain** number receives the SMS in Arabic, and in English with the English locale;
   - a number from a non-allowed country is refused by Core;
   - the 4th SMS of the day is refused;
   - the admin view shows 3 SMS and an estimated cost;
   - Cloud Billing shows the SMS within a day;
   - a request with a junk reCAPTCHA token sends nothing and leaves the circuit breaker closed;
   - signing in again by phone to that account shows no earlier orders or addresses until the shopper signs in with
     an email code, Google or Apple.
3. Turn `sms_enabled` off again and confirm `phone/config` shows `test_only` and the providers endpoint
   `"phone":false`.

## 13. Activation (owner go-ahead)

1. Railway: `SEDRA_PHONE_PRODUCTION=1` (Core sets it on your instruction).
2. Platform admin (you), on api.sedra.one, with a platform-admin session:
   `POST /admin/sedra/shopper-phone/settings` with
   `{"settings":{"sms_enabled":true,"daily_limit":10,"monthly_limit":300},"reason":"owner approval <date>"}`.
3. Check `GET /admin/sedra/shopper-phone` (availability `production`, limits, usage) and
   `GET /sedra/customer/auth/providers` (`"phone":true`).

A platform administrator signed in to the Sedra app with any method (for example Google), without a Medusa admin
password, uses the same two routes on the app API with the app session's bearer token:
`GET https://api.sedra.one/sedra/app/admin/shopper-phone` and `POST https://api.sedra.one/sedra/app/admin/shopper-phone/settings`
(same body, same checks, revision and audit). A change needs a recent sign-in: a session started in the last
10 minutes, or `"reauth"` with a fresh token from one of the account's own sign-in methods; otherwise 403
`recent_auth_required`.

To stop at any time, `POST /admin/sedra/shopper-phone/settings` with `{"settings":{"sms_enabled":false},"reason":"..."}`.
It applies to the next send on every instance, and the providers endpoint reports phone off within 30 seconds.
