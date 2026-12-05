# Firebase phone verification: steps that need the owner

Project: `sedra-d53d4` (Firebase console). Sedra Core verifies Firebase ID tokens on the server, and Firebase only
proves control of the phone number. Today: merchant phone verification via Firebase is **off** in production
(`SEDRA_PHONE_VERIFICATION` unset). Shopper phone sign-in is advertised (`CUSTOMER_PHONE_SIGNIN=1`). No SMS is
confirmed (`SEDRA_PHONE_PRODUCTION` unset).

## A. TestFlight testing on the free Spark plan (no SMS, no cost)

1. **Confirm the plan.** Firebase console > ⚙ Project settings > Usage and billing: the plan must read **Spark**. If it
   reads Blaze, tell Sedra Core before anything else: SMS could then be sent and billed.
2. **Phone provider.** Authentication > Sign-in method > Phone: **Enabled**.
3. **Test phone numbers.** Same page > "Phone numbers for testing": add numbers in the fictional range
   **+1 NXX 555-01XX**, which is the only fictional range Sedra Core accepts, for example `+1 650 555 0101`,
   `+1 650 555 0102` and `+1 650 555 0103`. Give each a 6-digit code. Send the numbers and codes to Sedra Apple
   privately, never in chat or a repository. Firebase never sends SMS for these numbers.
4. **Authorized domains.** Authentication > Settings > Authorized domains: keep `sedra.one`, and add `mcp.sedra.one` if
   the MCP sign-in page should offer phone sign-in. Leave `localhost` only while testing on the web.
5. **iOS app.** Project settings > Your apps > Add app > iOS, using the Sedra app's bundle ID (Sedra Apple provides it).
   Download `GoogleService-Info.plist` and give it to Sedra Apple privately.
6. **APNs key for silent verification** (avoids the reCAPTCHA fallback on iOS). Project settings > Cloud Messaging >
   Apple app configuration > upload the APNs Authentication Key (.p8) with its Key ID and Team ID. The key Sedra
   already uses for push notifications can be reused.
7. **Enable merchant phone verification in Sedra for testing.** Authorize Sedra Core to set the Railway variable
   `SEDRA_PHONE_VERIFICATION=1`. With Spark, only the test numbers work: real numbers get a Firebase billing error and
   **no SMS is sent**. Do **not** set `SEDRA_PHONE_PRODUCTION`.

After step 7, Sedra Apple can test the real Firebase flow end to end on TestFlight with the test numbers
(`POST /sedra/app/me/phone { provider: "firebase", id_token }` and `POST /sedra/app/auth/phone`).

## B. Production SMS (only after explicit owner approval; paid)

1. Upgrade `sedra-d53d4` to **Blaze** and set a **budget alert** (Google Cloud Billing > Budgets and alerts).
2. Authentication > Settings > **SMS region policy**: allow the six GCC countries (BH, SA, AE, KW, QA, OM; owner correction 2026-12-04), plus any non-GCC country the owner approves.
3. Optional: enable App Check for the iOS app (App Attest) to reduce SMS abuse.
4. Verify with a real device and a real Bahraini number, then authorize Sedra Core to set `SEDRA_PHONE_PRODUCTION=1`
   and the policy `phone_production_ready=true`. Public registration can only be considered after this.

## C. Related, not Firebase

- Shopper sign-in in production has no working method on the live page: email sign-in needs `RESEND_API_KEY` and
  `SEDRA_EMAIL_FROM`; Apple and Google web sign-in need their `CUSTOMER_*` settings. This is an owner decision.
- The local `gcloud` login has expired. Re-login (`gcloud auth login`) only if you want Sedra Core to read the
  project's billing state from the command line.
