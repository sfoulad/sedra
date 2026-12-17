# Owner checklist: Google, Apple and email sign-in (one sitting)

Status: 2026-11-30, for PR #78. Every step was checked against the official page linked next to it (read
2026-11-30). Nothing here turns a method on: shoppers see a method only after its validation passed and Sedra sets its
production switch (section 5). Values in angle brackets come from the consoles while you work.

**Rules for this sitting**

- Enter secrets only in Railway yourself. Never paste them into chat, email, a ticket or GitHub.
- Do the steps in order. Cloudflare step 3.1 (DMARC) must come **before** 3.2 (onboarding): onboarding adds a strict
  `p=reject` DMARC record when none exists.
- Approved cost: none beyond what you already pay. Cloudflare Email Sending is used within the 3,000 emails a month
  included in Workers Paid. Sedra caps it at 2,500 a month (section 5).

Time needed: about 45 minutes. Roles needed: Google Cloud project Owner or Editor; Apple Developer Account Holder or
Admin; Cloudflare Super Administrator; Railway project member.

---

## 1. Google Cloud (Google sign-in for shoppers)

Use the existing **web** OAuth client that the MCP page already uses:
`159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com`. Do not create a new client.

1.1 Add the redirect URI ([Manage OAuth clients](https://support.google.com/cloud/answer/15549257)):

1. Open https://console.developers.google.com/auth/clients and select the project that holds that client.
2. Click the client whose Client ID is the one above.
3. Under **Authorized redirect URIs**, click **Add URI** and enter exactly:
   `https://api.sedra.one/sedra/customer/auth/google/callback`
   Keep `https://mcp.sedra.one/authorize/google` and every other existing entry.
4. Under **Authorized JavaScript origins**, add `https://api.sedra.one` if it is not listed (optional; harmless).
5. Click **Save**. Google says a change can take from 5 minutes to a few hours to apply.

1.2 Confirm the app is published ([Manage app audience](https://support.google.com/cloud/answer/15549945)):

1. Open https://console.developers.google.com/auth/audience.
2. User type must be **External** and Publishing status **In production**. If it says **Testing**, click
   **Publish app** and confirm (only listed test users can sign in while it is in Testing).
3. Open **Data access**: the scopes must be only `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`.
   Do not add others.
4. Open **Branding**: app name `Sedra`; home page `https://sedra.one`; privacy policy `https://sedra.one/privacy`;
   terms `https://sedra.one/terms`; authorized domain `sedra.one`.

1.3 Client secret ([Manage OAuth clients](https://support.google.com/cloud/answer/15549257)): Google shows a full
secret **only once, when it is created**; afterwards only the last four characters are visible.

1. Back on the client page (1.1 step 2), look at **Client secrets**.
2. If you do not have the full value of an enabled secret stored safely, click **Add secret** (a client can hold two)
   and copy the new value immediately. Keep the other secret enabled: the MCP page does not use it, but do not
   disable anything you have not checked.
3. Put the value straight into Railway (section 4) as `CUSTOMER_GOOGLE_CLIENT_SECRET`.

Write down for Sedra (not secret): the project id where the client lives, and whether the status was already
"In production".

---

## 2. Apple Developer (Sign in with Apple for shoppers)

All in https://developer.apple.com/account/resources (Certificates, Identifiers & Profiles).

2.1 Return URL on the Services ID `com.sedra.web`
([Configure Sign in with Apple for the web](https://developer.apple.com/help/account/capabilities/configure-sign-in-with-apple-for-the-web)):

1. Click **Identifiers**. In the pop-up menu at the top right, choose **Services IDs**.
2. Click `com.sedra.web`.
3. Next to **Sign in with Apple**, click **Configure**.
4. Primary App ID: `com.sedra.app` (keep as is).
5. Under **Website URLs**:
   - Domains and Subdomains: keep `mcp.sedra.one`, add `api.sedra.one`.
   - Return URLs: keep `https://mcp.sedra.one/authorize/apple`, add
     `https://api.sedra.one/sedra/customer/auth/apple/callback`.
6. Click **Done**, then **Continue**, then **Save**. No file needs to be uploaded to any domain.

2.2 Sign in with Apple key
([Create a private key](https://developer.apple.com/help/account/keys/create-a-private-key)):

1. Click **Keys**, then the add button (+).
2. Key Name: `Sedra web sign-in`.
3. Tick **Sign in with Apple**, click **Configure**, choose primary App ID `com.sedra.app`, click **Save**.
4. Click **Continue**, then **Register** (or **Confirm**).
5. Click **Download**. The `.p8` file can be downloaded **only once**; Apple does not keep it.
6. Note the **Key ID** (10 characters, shown on the key page) and your **Team ID** (top right of the account page,
   or Membership details). Both are not secret.
7. Put the whole content of the `.p8` file straight into Railway (section 4) as `CUSTOMER_APPLE_PRIVATE_KEY`, then
   keep the file offline (password manager or encrypted storage) and delete other copies.

2.3 Email to private relay addresses
([Configure the private email relay service](https://developer.apple.com/help/account/capabilities/configure-private-email-relay-service)).
Without this, codes and notices to `@privaterelay.appleid.com` addresses bounce. Do it **after** Cloudflare step
3.2, because Apple checks SPF when you register.

1. Click **Services** in the sidebar, then **Configure** under **Sign in with Apple for Email Communication**.
2. In **Email Sources**, click (+), enter the domains `sedra.one, cf-bounce.sedra.one`, click **Next**, then
   **Register**. (Apple matches the envelope-sender domain exactly; Cloudflare sends bounces through
   `cf-bounce.sedra.one`.)
3. Click (+) again, enter the address `no-reply@sedra.one`, click **Next**, then **Register**.
4. The table must show an SPF pass for each source. If one fails, wait for DNS (step 3.2) and press refresh.

---

## 3. Cloudflare (email sending from `no-reply@sedra.one`)

Today (public DNS, 2026-11-30): SPF `v=spf1 include:_spf.mx.cloudflare.net ~all` on `sedra.one` (Email Routing), no
DMARC record, no sending DKIM.

3.1 DMARC monitor only, first
([Email authentication](https://developers.cloudflare.com/email-service/concepts/email-authentication/)):

1. Decide where reports go. Either:
   - (a) an address on sedra.one that reaches you: Email > Email Routing > Routing rules > Create address
     `dmarc-reports@sedra.one` > forward to your inbox; or
   - (b) Cloudflare's DMARC Management (Email > DMARC Management > Enable DMARC Management), which adds its own
     Cloudflare report address to the record
     ([enable DMARC Management](https://developers.cloudflare.com/dmarc-management/enable/)).
2. DNS > Records > Add record: Type `TXT`, Name `_dmarc`, Content
   `v=DMARC1; p=none; rua=mailto:dmarc-reports@sedra.one; fo=1`, TTL Auto. With (b), keep the `rua` entry Cloudflare
   adds next to yours.
3. Do not set `p=quarantine` or `p=reject` yet. Sedra will report delivery and authentication results after two
   weeks, then propose the next step (CORE-042 A2).

3.2 Onboard the domain for Email Sending
([Send emails, get started](https://developers.cloudflare.com/email-service/get-started/send-emails/)):

1. Dashboard: **Compute** > **Email Service** > **Email Sending** > **Onboard Domain**.
2. Choose `sedra.one`. Review the proposed DNS records, then **Done**. Cloudflare adds, on the `cf-bounce`
   subdomain: MX records for bounces, an SPF TXT record (`cf-bounce.sedra.one` `v=spf1 include:_spf.mx.cloudflare.net ~all`)
   and a DKIM TXT record (`cf-bounce._domainkey.sedra.one`). Because `_dmarc` now exists (3.1), it does not replace it.
3. Check that `_dmarc.sedra.one` still says `p=none`. If onboarding changed it, edit it back to the 3.1 value.
4. Leave the existing `sedra.one` SPF and MX records (Email Routing) unchanged.
5. Wait until the domain shows as verified (usually 5-15 minutes).

3.3 API token with only Email Sending:

1. My Profile > **API Tokens** > **Create Token** > **Create Custom Token**.
2. Name `sedra-core-email`. Permissions: **Account** > **Email Sending** > **Edit**. Nothing else (no zone
   permissions). Account resources: Include > the Sedra account only. No IP filtering. TTL: none, or a date you
   will remember to rotate.
3. **Continue to summary** > **Create Token**. Copy it once, straight into Railway (section 4) as
   `CLOUDFLARE_EMAIL_API_TOKEN`.
4. Note the **Account ID** (dashboard URL or account overview, not secret).

---

## 4. Secrets into Railway (you enter them; never send them to us)

Railway > project **Sedra** > environment **production** > service **sedra-backend** > **Variables** > **New Variable**.
Adding variables starts a redeploy; that is safe because every switch stays off.

| Variable | Value | From step |
| --- | --- | --- |
| `CUSTOMER_GOOGLE_CLIENT_SECRET` | Google client secret | 1.3 |
| `CUSTOMER_APPLE_PRIVATE_KEY` | full content of the `.p8` file, including the BEGIN and END lines | 2.2 |
| `CLOUDFLARE_EMAIL_API_TOKEN` | Cloudflare API token | 3.3 |

4.1 **Storefront IP secret (prerequisite before email codes go to production).** The storefront Workers sign each
shopper's IP for Core, so abuse limits count per shopper instead of per Cloudflare address. Without it the per-IP limits
would treat every storefront shopper as one. Name: `SEDRA_STOREFRONT_IP_SECRET`; the same value goes in Railway and in
every storefront Worker; Sedra never sees it. It must be different from the MCP gateway's secret.

**Order matters: all four storefront Workers first, Railway last.** As soon as Core has the secret it enforces per-IP
limits (for example 60 a minute on `GET /store/sedra/tenant`, counted only for requests carrying a valid signature, so a
Worker that is not yet signing is not limited there); other limits (email codes, sign-in) would count such a Worker as
one shopper by its Cloudflare address, so its real shoppers would share one limit and be refused.

1. Generate a random value of at least 32 characters on your own computer, for example `openssl rand -base64 48` in a
   terminal, or a 48-character random password from your password manager. Store it in your password manager.
2. Cloudflare first ([Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)): Workers & Pages >
   select the Worker > **Settings** > **Variables and Secrets** > **Add** > Type **Secret**, name
   `SEDRA_STOREFRONT_IP_SECRET`, the same value > **Deploy**. Do this for **all four** storefront Workers:
   `sedra-sites`, `foulad-os-store-foulad`, `foulad-os-store-market`, `foulad-os-store-midad`, and make sure each one
   shows the new deployment as active. (Until Core has the secret it ignores the signatures, so nothing changes yet.)
3. Only then Railway: `sedra-backend` > Variables > New Variable: `SEDRA_STOREFRONT_IP_SECRET` = that value. Adding it
   redeploys Core; from then on Core verifies the signatures and its per-IP limits count each shopper.
4. Tell Sedra-Core "storefront IP secret set". Sedra checks it end to end (a shopper's IP reaches Core as
   `storefront_signed`) before email codes are relied on in production.

Then tell Sedra-Core, in chat, only: "secrets entered", the Google project id, the Apple Key ID and Team ID, and the
Cloudflare Account ID (none of these four are secret).

---

## 5. What Sedra-Core sets afterwards (with your go-ahead), and what stays off

Non-secret configuration that Sedra-Core will set on `sedra-backend` after you confirm section 4:

| Variable | Value |
| --- | --- |
| `GOOGLE_AUDIENCES` | existing value plus `159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com` (if missing) |
| `CUSTOMER_GOOGLE_CLIENT_ID` | the same client id |
| `APPLE_AUDIENCES` | existing value plus `com.sedra.web` (if missing) |
| `CUSTOMER_APPLE_SERVICES_ID` | `com.sedra.web` |
| `APPLE_TEAM_ID`, `CUSTOMER_APPLE_KEY_ID` | from 2.2 |
| `SEDRA_EMAIL_PROVIDER` | `cloudflare` |
| `CLOUDFLARE_EMAIL_ACCOUNT_ID` | from 3.3 |
| `SEDRA_EMAIL_FROM` | `Sedra <no-reply@sedra.one>` |
| `SEDRA_EMAIL_MONTHLY_BUDGET` | `2500` (default; under the 3,000 included) |
| `SEDRA_EMAIL_BILLING_DAY` | the day of the month your Cloudflare billing cycle starts (Billing page), so the cap follows the cycle in which the 3,000 are counted |
| `SEDRA_EMAIL_DAILY_BUDGET`, `SEDRA_EMAIL_APP_DAILY_BUDGET`, `SEDRA_EMAIL_IP_DAILY_LIMIT` | defaults 120, 30, 20 unless you choose otherwise |

**Enable by default (owner directive 2026-12-05).** Email codes, Google and Apple are on as soon as they are configured
(email needs the storefront IP secret (4.1) in place; Google and Apple need the client id listed in the audience).
`SEDRA_EMAIL_PRODUCTION`, `SEDRA_GOOGLE_PRODUCTION` and `SEDRA_APPLE_PRODUCTION` are ignored. Only phone keeps its
approval switch, `SEDRA_PHONE_PRODUCTION`, and the SMS safeguards (`shopper-auth-readiness.md`, section 5). A method that is
not configured is reported `false` by `GET https://api.sedra.one/sedra/customer/auth/providers` with
`methods.<m>.reason = "not_configured"` (email: `development_log_only`), and no storefront, app or checkout offers it.

Check after Sedra-Core sets them (anyone can run this; it reveals nothing secret):

```
curl -s https://api.sedra.one/sedra/customer/auth/providers
```

Expected before validation: `"email":false,"apple":false,"google":false,"phone":false` and, under `methods`,
`awaiting_validation` for email, apple and google.

---

## Firebase (phone OTP)

Phone sign-in has its own checklist (Blaze plan, SMS region allowlist, App Check, test numbers, spending limits):
[owner-auth-setup-checklist-firebase.md](owner-auth-setup-checklist-firebase.md). Production SMS stays disabled until
billing setup and end-to-end validation are complete.
