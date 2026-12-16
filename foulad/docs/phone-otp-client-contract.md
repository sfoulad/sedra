# Phone OTP: client contract (web, iOS, MCP gateway)

Status: lane PH1, 2026-11-30. Design and evidence: [ADR 0018](adr/0018-shopper-phone-otp.md). Owner steps:
[owner-auth-setup-checklist-firebase.md](owner-auth-setup-checklist-firebase.md).

Every SMS is sent by Sedra Core. No client calls Firebase Authentication: no FirebaseAuth SDK, no
`signInWithPhoneNumber`, no Identity Toolkit call. A client only obtains:
- two reCAPTCHA Enterprise tokens;
- one Firebase App Check token.

Real SMS stays off in production until the owner activates it. Until then the endpoints answer `phone_test_only`
for real numbers.

## 1. Endpoints

| Who | Send the code | Check the code |
| --- | --- | --- |
| Shopper (web) | `POST /sedra/customer/auth/phone/start` | `POST /sedra/customer/auth/phone/verify` `{ verification_id, code }` returns a customer token |
| Merchant sign-in (app, MCP) | `POST /sedra/app/auth/phone/start` | `POST /sedra/app/auth/phone/verify` `{ verification_id, code, device_name? }` returns an app session |
| Merchant number (signed in) | `POST /sedra/app/auth/phone/start` | `POST /sedra/app/me/phone` `{ provider: "sedra", verification_id, code }` |

Start body (both start routes):

```json
{
  "phone": "36001234",
  "country": "BH",
  "locale": "ar",
  "recaptcha": {
    "token": "<reCAPTCHA Enterprise token, action sendVerificationCode>",
    "assessment_token": "<second token, same key, action sedra_phone_start>",
    "version": "enterprise",
    "client": "ios"
  }
}
```

- `phone`: E.164, or a local number with `country`. Countries: BH, SA, AE, KW, QA, OM.
- `country`: optional preselection. `GET /sedra/customer/auth/phone/config?locale=` returns the countries, en/ar
  names, the default country and the web site key.
- `locale`: `ar` or `en`. It sets the SMS language.
- `client`: `web`, `ios` or `android`.

Start response: `{ verification_id, phone_masked, country, expires_in: 600, resend_after_s, code_length: 6 }`.

**Headers on start AND check:** `X-Firebase-AppCheck: <App Check token>`. It is required in production. Core verifies
it and accepts only the web and iOS app IDs of project `sedra-d53d4`.

Merchant `GET /sedra/app/auth/providers` returns `phone { available, production, config, start, verify }` and no
Firebase web configuration. `GET /sedra/app/auth/phone/config` gives the merchant phone `status`, the reCAPTCHA
Enterprise site key and, for web pages, `app_check.web { api_key, app_id, project_id, site_key }` (public values, App
Check only). `POST /sedra/app/auth/phone` with `provider: "sedra"` still works and behaves like `/verify`.

Additive (2026-12-03, Build 18): `recaptcha.ios_site_key` in both `config` endpoints is the iOS key
(`SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`), null when not configured; the app treats null as "phone not available".

**Client capability (Build 18 and later).** The app sends `X-Sedra-Client: ios` and `X-Sedra-App-Build: <integer>` on
every request. `GET /sedra/app/me/phone` returns `providers: []` to a request without `X-Sedra-Client`, or from iOS before
Build 18, because Builds 15 to 17 enable a Send Code button that cannot work whenever `providers` is non-empty. The
headers only hide options; they never grant access. What requires a phone (`required`, and `verify_phone` routing) is the
onboarding policy's and does not depend on the client. Offer phone sign-in on the app's sign-in screen only when
`/sedra/app/auth/providers` `phone.available` is true.

## 2. iOS (Sedra-Apple)

Build 14 ships FirebaseCore and FirebaseAppCheck (App Attest, DeviceCheck fallback), without FirebaseAuth.

1. **App Check token:** `AppCheck.appCheck().token(forcingRefresh: false)`. Send it as `X-Firebase-AppCheck`, only to
   Core.
2. **reCAPTCHA Enterprise:** use Google's reCAPTCHA Enterprise iOS SDK (iOS 15 or later; Swift Package Manager or
   CocoaPods): `Recaptcha.fetchClient(withSiteKey: <iOS key>)`, then `execute(withAction:)` twice, with the custom
   actions `sendVerificationCode` and `sedra_phone_start`.
   - Send `client: "ios"`. Core assesses `assessment_token` with the iOS key (`SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`).
   - The iOS key is the one Identity Platform provisions for `CLIENT_TYPE_IOS` (Identity Toolkit
     `getRecaptchaConfig`, `clientType=CLIENT_TYPE_IOS`, `version=RECAPTCHA_ENTERPRISE`).
   - Source: https://cloud.google.com/recaptcha/docs/instrument-ios-apps.
   - To verify in Xcode: the custom action API (`RecaptchaAction(customAction:)`). Google's example uses
     `RecaptchaAction.login`.
3. **Why not the alternatives.** `sendVerificationCode` also accepts an `iosReceipt` and `iosSecret`, but those come
   from `accounts:verifyIosClient` with an APNs silent push. That is the FirebaseAuth path, which Sedra does not use.
   It also accepts a `recaptchaToken` from the v2 challenge, a web widget. Neither fits.
   Source: https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/sendVerificationCode. With
   reCAPTCHA Enterprise enabled, `captchaResponse`, `clientType` and `recaptchaVersion` are the documented fields.
4. **QA:** use the App Check debug provider on simulators. The debug token is registered by the owner and kept in the
   Mac Keychain. Use fictional numbers `+1 NXX 555-01XX` only.

## 3. Web

- `sedra.one/account/signin/phone` (storefront hub) is the only storefront page with scripts.
- `mcp.sedra.one/authorize/phone` is the merchant equivalent.
- Both load the Firebase app and App Check compat builds and the reCAPTCHA Enterprise loader, then post the tokens
  in hidden fields to their own server. That server calls Core with the shopper's signed IP.

## 4. Error reasons

Every error carries an en/ar `user_message`.

| HTTP | `details.reason` | Client action |
| --- | --- | --- |
| 400 | `invalid_phone`, `not_a_mobile_number`, `phone_country_not_supported`, `invalid_code_format`, `test_number_not_configured` (a fictional number not set up as a Firebase test number) | Fix the input |
| 401 | `invalid_code` (`attempts_left`), `code_expired`, `too_many_attempts`, `captcha_failed`, `app_check_required`, `app_check_invalid`, `phone_mismatch` | Retry or start again |
| 403 | `step_up_required` (`methods`), `recent_auth_required` | Shopper: sign in again with email, Google or Apple (one of `methods`) within 10 minutes, then retry |
| 409 | `phone_in_use`, `phone_reassignment_check` / `phone_step_up_required` (`choices: ["new_account"]`), `phone_flow_required`, `identity_in_use`, `email_in_use` | Show the choice, or update the app |
| 429 | `resend_cooldown`, `phone_rate_limited`, `ip_rate_limited`, `provider_rate_limited` (`retry_after_ms`) | Wait |
| 503 | `phone_unavailable`, `phone_test_only`, `phone_sms_paused`, `sms_daily_limit_reached`, `sms_monthly_limit_reached`, `provider_error` | Offer another sign-in method |
