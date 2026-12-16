# Cloudflare capability audit

Status: audit only. Written 2026-11-30 from read-only checks of the Cloudflare account (wrangler 4.169.0 OAuth
session, GET requests and the analytics GraphQL API) and the official docs at developers.cloudflare.com. Nothing was
activated, purchased, enabled or changed. No DNS records, Workers, routes, secrets or zone settings were touched, and
no email was sent.

> Updated 2026-11-30 (publication): account-specific identifiers (zone id, account creation date) and the resources
> of other projects that share the Cloudflare account were removed before this audit was added to the repository.
> Findings are as of the audit date; statements that changed since are marked "updated 2026-11-30" or "updated 2026-12-16".
>
> Updated 2026-12-16: refreshed against `foulad/main` and the Guardian evidence recorded on PR #51 on 2026-12-05
> (names and statuses only). Changes since the audit: Cloudflare for SaaS is enabled and its fallback origin is active,
> the token and zone id are set on the backend, merchant subdomains and status polling are done, and the email provider
> adapter (PR #40) is merged and inert unless chosen. Nothing in this file authorises a purchase; any paid item
> (Workers Paid overage, Email Security, Access, Workers for Platforms, extra custom hostnames) needs the owner's approval.

Cost target: about $5-10 a month in total, using what is already included first. Anything that costs money is
marked **owner approval**.

Related documents: `cost-report.md` (Railway and Cloudflare costs), `deployment.md`, `storefront.md`,
`tenant-isolation.md`, `security.md`, and the identity notes in `auth-configuration.md` ("email sender
recommendation"; updated 2026-11-30: proposed for `foulad/main` in PR #49, originally branch
`docs/auth-configuration`). That document already compares Cloudflare Email Sending with Resend;
this audit confirms its findings and adds the integration design.

---

## 0. Summary

| # | Area | Verdict | Incremental cost |
| --- | --- | --- | --- |
| 1 | Email Service (Email Sending) | **Adopt** as Core's email provider through a small `sedra-email` Worker with a `send_email` binding. Pricing confirmed: 3,000 outbound emails a month included in Workers Paid, then $0.35 per 1,000. Product is **beta** (as of the audit date; re-check before go-live). Updated 2026-12-16: the adapter in PR #40 (merged) calls the REST API from Core (option A below, not the Worker); the provider is chosen only by `SEDRA_EMAIL_PROVIDER` and there is no automatic fallback to Resend. Sending domain not onboarded at the audit date. | $0 up to 3,000 per month |
| 2 | Cloudflare for SaaS | At the audit date the code (`lib/foulad/edge.ts`) was **switched off**: `CLOUDFLARE_SAAS_ZONE_ID` and `CLOUDFLARE_SAAS_API_TOKEN` were not set in Railway. Updated 2026-12-16: Cloudflare for SaaS is enabled on `sedra.one` (Free zone, 0 custom hostnames on 2026-12-05), the fallback origin `sites.sedra.one` is Active, and both variables are set on `sedra-backend`; see section 2.4 for the status of each gap. | $0 up to 100 hostnames, then $0.10 each |
| 3 | R2 | 3.7 GB of 10 GB free storage used account-wide (Sedra: about 275 MB). Add one **private** bucket for receipts, verification evidence and support attachments. Medusa's file module is not configured in production. | $0 at PoC volume |
| 4 | Queues and Workflows | Use only at the edge (outbound App Store webhooks, email retries, long AI reviews). Keep Medusa's Redis event bus and workflow engine for everything inside Core. | $0 within included amounts |
| 5 | Security and performance | `api.sedra.one` is **DNS-only**, so no Cloudflare WAF, rate limiting rule or DDoS layer protects the API today. Turnstile, free WAF managed rules, 1 free rate limiting rule and Zero Trust (50 free seats) are available. Do not add Web Analytics to sedra.one (the site promises no scripts). Do not use Image Transformations (Core already makes WebP sizes). | $0 |
| 6 | Workers for Platforms | Right model for third-party App Store code later. **Not purchased** ($25/month). Design the extension contract now so apps can move into a dispatch namespace without changes. | $25/month when bought (**owner approval**) |
| 7 | Cost | Current Sedra usage is a small fraction of the Workers Paid allowances. All recommendations in this document fit in the existing $5/month plan. | $0 |

---

## 1. Inventory (read 2026-11-29/30)

### 1.1 Account and plan

| Item | Finding | How it was checked |
| --- | --- | --- |
| Account type | `standard` account | `GET /accounts/{id}` |
| Workers plan | **Workers Paid (very likely at the audit date; updated 2026-12-16: confirmed, recorded as an existing plan in `cost-report.md`, and verified through the account subscriptions API on 2026-11-30 per item E3 of the owner decision record on PR #35)**. The billing and subscription endpoints refuse the wrangler OAuth token (no billing scope), so the plan could not be read directly by this audit. Strong indirect evidence: several Workers have CPU time p99 between 22 ms and 158 ms in November, which the Workers Free limit of 10 ms CPU per invocation would not allow; `cost-report.md` also records "existing Workers Paid plan". No purchase was needed or made. | GraphQL `workersInvocationsAdaptive` |
| Default usage model | `standard` | `GET /workers/account-settings` |
| workers.dev subdomain | `sameh-0d2` | `GET /workers/subdomain` |
| Workers for Platforms | Not purchased (the API answers "You do not have access to dispatch namespaces") | `GET /workers/dispatch/namespaces` |
| Zero Trust Access apps | None | `GET /access/apps` |
| Turnstile widgets | None | `GET /challenges/widgets` |
| Containers | None | `GET /containers/applications` |

The plan is account-wide: Sedra shares it (and its included allowances) with other projects in the same account,
which belong to other workstreams and are not described here.

### 1.2 Zones

All zones in the account are on the **Free** website plan. Sedra uses `sedra.one`. The other zones belong to other
projects and are not listed here.

`sedra.one` facts (public DNS lookups and GETs):

| Item | Value |
| --- | --- |
| Email Routing | Enabled, status `ready`. Rule: `privacy@sedra.one` forwards to a Sedra-controlled mailbox; catch-all drops. |
| Apex MX | `route1/2/3.mx.cloudflare.net` (Email Routing) |
| Apex SPF | `v=spf1 include:_spf.mx.cloudflare.net ~all` |
| DMARC (`_dmarc.sedra.one`) | **None** |
| Email Sending | **Not onboarded** (`GET /zones/{zone}/email/sending/subdomains` is empty; no `cf-bounce` records) |
| `api.sedra.one` | CNAME to Railway, **DNS-only (not proxied)** |
| Worker routes | One route, `media.sedra.one` to `foulad-os-media` (in addition to its custom domain) |
| Custom hostnames, fallback origin, WAF rulesets, zone SSL settings | Not readable with the OAuth scopes (needs SSL and Certificates read or zone settings read). Owner to check in the dashboard. |

### 1.3 Sedra Workers and custom domains

| Worker | Hostname(s) | Bindings | Requests 1-29 Nov | CPU p50 / p99 |
| --- | --- | --- | --- | --- |
| `sedra-site` | sedra.one, www.sedra.one | service `STORES` (sedra-sites) | 4,870 | 0.3 / 1.9 ms |
| `sedra-sites` | sites.sedra.one | vars `HOST_ROUTING=1`, `ROOT_HOST=sedra.one` | 1,100 | 0.7 / 7.2 ms |
| `foulad-os-mcp` | mcp.sedra.one | DO `FouladMCP`, `AuthzClaim` (SQLite), KV `OAUTH_KV`, ratelimit `RATE_LIMITER` (120/60 s), `AUTH_RATE_LIMITER` (10/60 s) | 2,560 | 0.7 / 5.5 ms |
| `foulad-os-media` | media.sedra.one | R2 `foulad-os-media` | 2,420 | 0.4 / 2.0 ms |
| `foulad-os-store-foulad` | foulad.sedra.one | - | 1,710 | 0.9 / 22 ms |
| `foulad-os-store-midad` | midad.sedra.one | - | 1,950 | 0.9 / 26 ms |
| `foulad-os-store-market` | market.sedra.one | - | 1,560 | 1.5 / 24 ms |
| `foulad-os-backup-ingest` | workers.dev only | R2 `foulad-os-backups` | (cron-driven, low) | - |
| `sedra-developers` | developers.sedra.one | - | (not in top list) | - |

Sedra total: about 16,000 Worker requests in November. Account total (all projects): about 118,000.
Workers Paid includes 10 million requests and 30 million CPU ms a month.

Most production Workers keep `workers_dev: true`, so each one is also reachable at `*.sameh-0d2.workers.dev`
(see 5.6).

### 1.4 Storage and state

| Resource | Sedra? | Size / usage | Notes |
| --- | --- | --- | --- |
| R2 `foulad-os-media` | Yes | 271 MB, 77 objects | Public reads only through the media Worker. r2.dev access **disabled**, no bucket custom domain, no CORS. Lifecycle: default multipart abort (7 days). |
| R2 `foulad-os-backups` | Yes | 3.7 MB, 3 objects | Lifecycle `expire-14d` on `db/` plus multipart abort. |
| Other projects' R2 buckets | No | about 3.4 GB | Not Sedra's; do not touch. |
| KV `foulad-os-mcp-oauth` | Yes | - | Account KV in November: 254,110 reads, 5,210 writes (all namespaces). |
| D1 | No Sedra databases | - | Other projects' databases only. |
| Durable Objects | Yes (MCP) | 1,607 requests in November | SQLite-backed classes. |
| Queues | No Sedra queues | - | Other projects only. |
| Workflows | No Sedra workflows | - | Other projects only. |

Account R2 operations in November: about 26,400 GetObject, 1,200 PutObject, 1,000 HeadObject (Class B under 30,000
of 10 million; Class A under 1,300 of 1 million).

### 1.5 Core (Railway) variables relevant to Cloudflare

Read as variable **names only** (values were not printed): `MEDIA_INGEST_URL`, `MEDIA_INGEST_TOKEN`,
`FOULAD_MEDIA_BASE_URL`, `SEDRA_TRUSTED_IP_HEADER` are set. **Not set:** `CLOUDFLARE_SAAS_ZONE_ID`,
`CLOUDFLARE_SAAS_API_TOKEN`, `RESEND_API_KEY`, `SEDRA_EMAIL_FROM`, any `S3_*` variable, any Turnstile secret.
Updated 2026-12-16: `CLOUDFLARE_SAAS_ZONE_ID` and `CLOUDFLARE_SAAS_API_TOKEN` are now set on `sedra-backend` (token limited to zone `sedra.one` with SSL and Certificates Write and Workers Routes Write, no DNS Edit; Guardian, 2026-12-05). The email variables are named `CLOUDFLARE_EMAIL_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` and `SEDRA_EMAIL_FROM` and were not reported as set.

---

## 2. Cloudflare for SaaS: merchant custom domains

### 2.1 Facts from the docs

From "Cloudflare for SaaS plans" (dateModified 2026-08-14):

- Free, Pro and Business zones: **100 custom hostnames included**, maximum 50,000; additional hostnames
  **$0.10 each** per month.
- Not available below Enterprise: wildcard custom hostnames, custom metadata, apex proxying / BYOIP.
- WAF for SaaS follows the zone plan's WAF rules (sedra.one is Free).

From "Workers as your fallback origin" (dateModified 2026-11-08):

- The fallback origin should be an **originless** record, for example `service.example.com AAAA 100::`
  ("Ensure the fallback origin only has an originless DNS record").
- Routing: either one `*/*` route to the SaaS Worker (with `Worker: None` routes to exclude your own hostnames), or a
  route per vanity hostname. `custom_origin_server` on hostnames is ignored when a Worker is the origin.
- Do not create a custom hostname equal to the zone name.

### 2.2 What the code does today

`lib/foulad/edge.ts` and `lib/foulad/website.ts`:

1. The merchant adds a hostname. Sedra gives two records: `_sedra-verify.<host>` TXT (ownership proof, checked with
   DNS-over-HTTPS) and a CNAME to `sites.sedra.one` (`SEDRA_SITES_TARGET`).
2. After ownership is proven, `connectEdge` (only if `edgeConfigured()`) creates the custom hostname
   (`ssl.method=http`, DV, TLS 1.2 minimum) and a Worker route `<host>/*` to `sedra-sites`, counting usage against
   `SEDRA_CUSTOM_HOSTNAME_LIMIT` (default 100).
3. `sedra-sites` (`HOST_ROUTING=1`) resolves the business from the `Host` header.
4. Removal deletes the route and the custom hostname.

The per-hostname route approach is correct and safer than `*/*` on a zone that also hosts sedra.one, mcp, media and
the storefronts: Workers Custom Domains win over routes, but per-hostname routes cannot capture anything by accident.

### 2.3 Platform root domains with path storefronts

Owner rule: subdomains are for Sedra services; merchants get paths (`https://sedra.one/<address>`), plus optional
custom domains. For more than one platform root domain (for example a regional or brand root later):

- Add each root as its **own Free zone** in the account and attach it as a **Workers Custom Domain** of `sedra-site`
  (apex and `www`). Do **not** register platform roots as SaaS custom hostnames: that spends the 100-hostname
  allowance and apex proxying is not available on Free.
- `sedra-site` forwards non-Sedra paths to `sedra-sites` by service binding, as today. `sedra-sites` needs
  `ROOT_HOSTS` (a list) instead of the single `ROOT_HOST`, and Core needs the same allowlist for canonical URLs and
  for the central account PKCE handoff (`host` values such as `sedra.one/<address>`), so a handoff can never be
  pointed at an arbitrary host.
- Each root is a separate cookie origin: sign-in on one root does not carry to another unless the PKCE handoff is
  used. The rule "no merchant scripts or raw HTML on a shared root origin" applies to every root.
- This was designed on `feat/multi-domain-storefronts` (no commits yet at the time of this audit; updated
  2026-11-30: one commit, no PR yet; updated 2026-12-16: that branch is not on `foulad/main`, which instead has hostname
  routing and merchant custom domains, see `cloudflare-custom-domains.md`). This audit adds no code; the
  points above are inputs to that branch.

### 2.4 Gaps before custom domains work

| # | Gap | Who | Cost |
| --- | --- | --- | --- |
| G1 | **API token** `CLOUDFLARE_SAAS_API_TOKEN`: custom token restricted to zone `sedra.one` only, permissions **SSL and Certificates: Edit** (custom hostnames) and **Workers Routes: Edit**. `edge.ts` also documents **DNS: Edit**, which is needed only for `provisionSubdomain` (merchant subdomains). Because the owner decided against merchant subdomains, DNS Edit can be left out once that path is removed (G5). Set it in Railway with `CLOUDFLARE_SAAS_ZONE_ID=<sedra.one zone id>`. | Owner creates the token; we set the variable | $0 |
| G2 | **Confirm Cloudflare for SaaS is enabled** on `sedra.one` and read the **fallback origin** status (SSL/TLS, Custom Hostnames). The OAuth session cannot read it. | Owner (dashboard) | $0 |
| G3 | **Fallback origin record type.** `sites.sedra.one` is currently a Workers Custom Domain, not an originless DNS record. The docs ask for an originless record (`AAAA 100::`, proxied). If the fallback origin is not `active`, create e.g. `saas-origin.sedra.one AAAA 100::` (proxied), make it the fallback origin, and keep `sites.sedra.one` as the CNAME target merchants use (a CNAME target only has to resolve into the zone). DNS change: **owner approval**. | Owner | $0 |
| G4 | **Status polling.** A hostname moves from `provisioning` to `active` only when someone calls the check endpoint. Add a scheduled job (every 10-15 minutes, only for `provisioning` rows) that reads the custom hostname and updates `ssl_status`/`status`, and surfaces Cloudflare's validation errors to the merchant. | Engineering | $0 |
| G5 | **Merchant subdomains** (`provisionSubdomain`, `kind: sedra_subdomain`) contradict the owner's path-only decision. Disable new `name.sedra.one` hostnames (keep reads for existing rows), then drop DNS Edit from the token. | Engineering, after owner confirms | $0 |
| G6 | **Capacity source of truth.** `inUse` is counted from Sedra's database. Also read `result_info.total_count` from `GET /custom_hostnames` before creating, so hostnames created by hand or by another tool count too. Warn at 80 hostnames; at 100 the next one costs $0.10/month and needs **owner approval** (raise `SEDRA_CUSTOM_HOSTNAME_LIMIT`). | Engineering | $0 |
| G7 | **Apex domains.** Free SaaS has no apex proxying. Instructions already say "use CNAME flattening/ALIAS, or use www". Add the clear default: connect `www.<domain>` and ask the merchant to redirect the apex at their DNS provider. Merchants whose own domain is on Cloudflare get the orange-to-orange behaviour; test one such domain before launch. | Engineering + docs | $0 |

Updated 2026-12-16, status of the gaps:

| # | Status |
| --- | --- |
| G1 | Done 2026-12-05 (Guardian evidence on PR #51): token restricted to zone `sedra.one`, SSL and Certificates Write plus Workers Routes Write, no DNS Edit; token and `CLOUDFLARE_SAAS_ZONE_ID` set on `sedra-backend`. Without DNS Edit, `provisionSubdomain` is refused by design. |
| G2 | Done: Cloudflare for SaaS is enabled on `sedra.one` (Free zone, 0 custom hostnames on 2026-12-05). |
| G3 | Done: the fallback origin is `sites.sedra.one`, status Active. No `saas-origin` record was created and no DNS was changed. The audit's concern that `sites.sedra.one` is a Workers Custom Domain rather than an originless record did not block activation. |
| G4 | Done: the job `sedra-custom-domain-sync` (every 10 minutes) and `domains.check` (`cloudflare-custom-domains.md`). |
| G5 | Done: merchants no longer get `name.sedra.one` subdomains; existing rows are still served (`cloudflare-custom-domains.md`). |
| G6 | Done: both Cloudflare's `result_info.total_count` and Sedra's count are read; the larger decides (`cloudflare-custom-domains.md`). |
| G7 | Done in the merchant instructions (`www.<domain>` by default). The end-to-end test hostname named by the owner is `shop-test.foulad.com` (Cloudflare-to-Cloudflare case); only its `_sedra-verify` TXT and the CNAME to `sites.sedra.one` may be added, by whoever runs the acceptance test with the owner's approval. |
| Routes | The zone has exactly one Workers route, `media.sedra.one` to `foulad-os-media`. Nothing routes custom-hostname traffic to the storefront Worker except the per-hostname routes Core creates (no `*/*` route). |

Hostname budget (100 included): plan rule `features.custom_domains` already limits who can add one. Suggested
policy: one custom hostname per business by default (www only), extra hostnames only on paid plans.

---

## 3. Cloudflare Email Service

### 3.1 Verified facts

Official pages, read 2026-11-29/30:

- **Pricing** (`email-service/platform/pricing`, dateModified **2026-11-24**): "Email Sending and Email Routing are
  available on both the Workers Free and Workers Paid plans." On Workers Free, sending works only to verified
  destination addresses: "Sending to any other recipient requires the Workers Paid plan." On **Workers Paid: 3,000
  emails included per month per account, then $0.35 per 1,000 emails.** The quota follows the subscription billing
  cycle. Hard bounces and accepted emails count. Emails rejected at the API boundary, including suppressed recipients,
  do not count. Sends to verified destination addresses are free. Inbound (Email Routing) is unlimited.
  **The owner's statement is confirmed.**
- **Status:** Email Sending is labelled **Beta**. Email Routing is not.
- **Ways to send:** Workers `send_email` binding, REST API
  `POST /client/v4/accounts/{account_id}/email/sending/send` (Bearer API token), and authenticated SMTP.
- **Binding** (`email-service/api/send-emails/workers-api`): `"send_email": [{ "name": "EMAIL" }]`;
  `send({ from, to, cc, bcc, subject, html, text, replyTo, attachments, headers })` returns `{ messageId }`. Errors
  carry a `code`, for example `E_SENDER_NOT_VERIFIED`, `E_RECIPIENT_SUPPRESSED`, `E_RECIPIENT_PLAN_RESTRICTED`,
  `E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_DELIVERY_FAILED`. Bindings can be restricted with
  `allowed_sender_addresses` and `allowed_destination_addresses` (named in the binding error descriptions and on the
  send-bindings page).
- **REST response:** `result.{ message_id, delivered[], permanent_bounces[], queued[], suppressed_recipients[] }`;
  throttling is HTTP 429 (`email.sending.error.throttled`).
- **Limits** (`email-service/platform/limits`, dateModified 2026-11-24): 25 MiB per message including attachments,
  50 recipients per message, subject up to 998 characters, 16 KB of custom headers, 30 sender/routing domains per
  zone. New accounts start with a **"conservative daily quota"** that grows with reputation (no number published).
  Over-limit: `E_DAILY_LIMIT_EXCEEDED` (binding), HTTP 429 (REST), `451 4.7.1` (SMTP).
- **Domain:** "You must be using Cloudflare DNS to use Email Service" (sedra.one is). Onboarding (dashboard:
  Compute, Email Service, Email Sending, Onboard Domain) adds records on a `cf-bounce` subdomain (MX for bounces, SPF
  TXT, DKIM TXT) and a DMARC TXT on `_dmarc`. The `docs/auth-configuration` branch notes that **if no DMARC record
  exists, Cloudflare adds one with `p=reject`**.
- **Bounces and suppression** (`concepts/deliverability`): soft bounces are retried with exponential backoff; hard
  bounces are never retried. Recipient-side hard bounces go on the suppression list (no expiry when the mailbox or
  domain does not exist, 7 days otherwise); soft-bounce failures create a 24-hour suppression. Cloudflare handles ISP
  complaint feedback; keep complaints under 0.1%.

### 3.2 Account check

- Workers Paid: confirmed (updated 2026-12-16, see 1.1). Without Paid, email to customers would fail with
  `E_RECIPIENT_PLAN_RESTRICTED`.
- `sedra.one` has Email Routing but **no Email Sending onboarding**, **no DMARC** and no `cf-bounce` records.
- The OAuth session has the `email_sending (write)` scope, but nothing was sent.

### 3.3 DNS records that onboarding WOULD create (not created)

| Name | Type | Value | Note |
| --- | --- | --- | --- |
| `cf-bounce.sedra.one` | MX | Cloudflare bounce MX hosts (`route1/2/3.mx.cloudflare.net` per docs; priority set by Cloudflare) | Return path for bounces |
| `cf-bounce.sedra.one` | TXT | `v=spf1 include:_spf.mx.cloudflare.net ~all` | SPF for the envelope sender; aligns with DMARC (relaxed) |
| `cf-bounce._domainkey.sedra.one` (selector as shown in the dashboard) | TXT | DKIM public key generated by Cloudflare | Separate from the Email Routing DKIM selector |
| `_dmarc.sedra.one` | TXT | Cloudflare default `p=reject` if nothing exists | See recommendation below |

Unchanged: the apex MX and SPF used by Email Routing.

DMARC recommendation (**owner approval**, DNS change): before onboarding, create
`v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc@sedra.one` (and an Email Routing rule for
`dmarc@sedra.one`), then move to `p=reject` after two clean weeks of reports. If nothing but Cloudflare will ever send
as `@sedra.one`, accepting the automatic `p=reject` is also fine.

### 3.4 Suitability

| Use | Fit | Notes |
| --- | --- | --- |
| Sign-in codes: merchant, customer, MCP login | Good | Low volume, time-critical. The beta "conservative daily quota" is the main risk: during a launch spike, codes could hit `E_DAILY_LIMIT_EXCEEDED`. Mitigations: the connect code from the app stays as an MCP fallback; Apple and Google sign-in do not need email; Core already rate-limits code requests. |
| Order and booking notifications | Good | Send from `orders@sedra.one` with display name "<Store> via Sedra" and `replyTo` = merchant support address. |
| Invitations (team, platform admin) | Good | Same template system. |
| Support replies | Acceptable | Use a separate sender (`support@sedra.one`) so support complaints do not hurt sign-in deliverability (the deliverability page recommends separating streams). Inbound support already works through Email Routing. |
| Marketing / bulk | **Not allowed** | Out of scope by policy (`email.ts`: "Marketing email is never sent from here"). |
| Sending from merchant custom domains | Not now | The sending domain must be on Cloudflare DNS in this account and the zone limit is 30 domains. Keep all mail on sedra.one. |

**Verdict:** adopt Cloudflare Email Sending as the primary provider for Core, behind a provider switch, with
Resend kept as an unconfigured alternative (no account needed unless Cloudflare fails us). This agrees with
`docs/auth-configuration`. Updated 2026-12-16: the merged adapter has no automatic fallback; switching providers is a
configuration change (`SEDRA_EMAIL_PROVIDER`). The owner approved Cloudflare as the operational email architecture
(see PR #46); any paid item still needs the owner's approval.

### 3.5 Integration design: `sedra-email` Worker

Two options were considered:

- **A. REST API from Core.** Simplest (about 20 lines in `email.ts`). But it puts an account-level Cloudflare token
  (Email Sending: Edit) in Railway; anyone with Railway variables could send any content from any onboarded domain.
- **B. A small Worker with a `send_email` binding (recommended).** No Cloudflare token outside Cloudflare. The binding
  is restricted to Sedra sender addresses. The Worker accepts only **template ids plus parameters**, never raw HTML,
  so a leaked Core secret can only send Sedra's own templates. It is the same pattern as the media ingest Worker.

Design B:

```
Core (Railway) --HTTPS, HMAC-signed JSON--> email.sedra.one (Worker sedra-email)
                                              |-- ratelimit binding (per recipient hash, per template)
                                              |-- KV or DO: idempotency keys (24 h)
                                              |-- send_email binding EMAIL (allowed_sender_addresses)
                                              `-- optional Queue for retries of transient errors
```

Request from Core:

```
POST https://email.sedra.one/v1/send
X-Sedra-Timestamp: <unix seconds>
X-Sedra-Signature: v1=<hex HMAC-SHA256(EMAIL_HMAC_SECRET, timestamp + "." + raw body)>
Idempotency-Key: <uuid from Core>
{ "template": "auth.code", "locale": "ar", "to": "user@example.com",
  "params": { "code": "123456", "minutes": 10 }, "tenant": "foulad-store", "stream": "auth" }
```

Worker rules:

1. Reject if the timestamp is more than 300 s off, the signature does not match (constant-time compare), or the
   body exceeds 32 KB. Workers secret `EMAIL_HMAC_SECRET` (32+ random bytes) equals Railway
   `SEDRA_EMAIL_HMAC_SECRET`; rotate both together; support two secrets during rotation.
2. `template` must be in a fixed allowlist; `params` are validated per template (types, lengths) and HTML-escaped.
   `locale` is `ar` or `en`.
3. Sender is chosen by `stream`: `auth` to `Sedra <no-reply@sedra.one>`, `orders` to `"<Store> via Sedra"
   <orders@sedra.one>` with `replyTo` from params (validated email), `support` to `support@sedra.one`. The binding's
   `allowed_sender_addresses` lists exactly these three.
4. Rate limits (Workers rate limiting binding, already used by the MCP gateway): per SHA-256 of the recipient,
   for example 5 `auth.*` emails per 10 minutes; a global per-minute ceiling as a circuit breaker. Core keeps its own
   per-account limits; the Worker is a second line.
5. Idempotency: store `Idempotency-Key` with the result for 24 h (KV is enough at this volume), so Core retries never
   send twice.
6. Response to Core: `{ id, status: "sent" | "suppressed" | "rate_limited" | "failed", code }`. Mapping:
   `E_RECIPIENT_SUPPRESSED` to `suppressed` (no retry; Core marks the address undeliverable and shows "we could not
   deliver email to this address"); `E_RATE_LIMIT_EXCEEDED`/`E_DAILY_LIMIT_EXCEEDED` to `rate_limited` (Core shows
   "try again shortly"; for notifications, push to a retry queue); `E_DELIVERY_FAILED`/`E_INTERNAL_SERVER_ERROR` to
   `failed` (one retry with backoff for non-auth streams); sender and validation errors to `failed` plus an alert.
7. Logging: message id, template, stream, tenant, masked recipient (`u***@example.com`), result code. Never the code
   or the full address. Workers Logs is already enabled on Sedra Workers.

Templates (AR/EN), first set: `auth.code` (sign-in code: merchant, customer, MCP), `auth.new_device`,
`invite.team`, `invite.platform_admin`, `order.confirmation`, `order.status`, `booking.confirmation`,
`booking.reminder`, `support.reply`. Each template has a subject, a plain-text body (always sent) and a simple HTML
body: single column, `dir="rtl" lang="ar"` for Arabic, system fonts (Tajawal/Figtree as preferred names with system
fallbacks, since many mail clients block web fonts), black and white in the Sedra style, logo from
`media.sedra.one`, no tracking pixels and no link tracking. Templates live in the Worker repo folder
(`foulad/apps/email`) with snapshot tests for both locales.

> Updated 2026-11-30: not built. Updated 2026-12-16: the `sedra-email` Worker is still not built. An email provider
> adapter with optional Cloudflare Email Service, inert unless chosen, is merged (PR #40) and calls the REST API from
> Core (option A, as `auth-configuration.md` recommends; this audit recommended option B). The sender recommendation
> is PR #49 (merged) and the operational email proposal is PR #46 (open, owner approved the Cloudflare direction).

Core changes (`lib/foulad/email.ts`, about 40 lines): `SEDRA_EMAIL_PROVIDER=cloudflare|resend`; `cloudflare` when
`SEDRA_EMAIL_URL` and `SEDRA_EMAIL_HMAC_SECRET` are set. `sendEmail` gains `template`, `locale`, `params` and
`stream` (the existing `subject/text` callers map to templates). Development keeps the current log-only behaviour.
`email.sedra.one` is a Workers Custom Domain (DNS created by Cloudflare: **owner approval**). Production refuses to
send when nothing is configured, as today.

Owner steps (in order; none done):

1. Workers Paid: confirmed, nothing to buy. 2. Decide the DMARC policy (3.3) and create the DMARC record if not accepting the
automatic one. 3. Onboard `sedra.one` in Email Sending and wait until all records show healthy. 4. Approve the
`sedra-email` Worker and its `email.sedra.one` custom domain. 5. We set the HMAC secret in Workers and Railway,
deploy, and send one test code to the owner's own address; check `spf=pass`, `dkim=pass`, `dmarc=pass` in the
headers. 6. Optional: request a higher daily quota once there is sending history.

### 3.6 Cost at PoC volumes

| Volume per month | Example | Cost |
| --- | --- | --- |
| 300 | 3 real businesses, owner testing | $0 |
| 3,000 | about 100 active stores | $0 (included) |
| 10,000 | about 300 active stores | (10,000 - 3,000) x $0.35 / 1,000 = **$2.45** |
| 50,000 | growth | **$16.45** (**owner approval** before this level) |

The Worker itself adds only a few thousand requests to the 10 million included. Note: the 3,000 included emails are
per account, shared with the other projects in the account if they also start sending.

---

## 4. R2: central storage

### 4.1 Current state

- Public media: `foulad-os-media` through `media.sedra.one` (read allowlist; writes only through `/_ingest` with the
  `UPLOAD_TOKEN`; magic-byte checks; 2 MB avatars, 5 MB merchant images). Key layout:
  `media/<business-handle>/uploads/<sha>[-o|-w480|-w960|-w1600].<ext>` and `media/avatars/<user>/<sha>.<ext>`.
- Backups: `foulad-os-backups`, `db/` expires after 14 days.
- **Medusa's file module is not configured in production** (no `S3_*` variables), so anything that goes through
  Medusa's file service would land on Railway's non-persistent disk. Sedra's own uploads use the media Worker, so this
  is only a risk for stock Medusa admin uploads; configure it before anything relies on it.
- **Offline-payment receipts** are stored as base64 in Postgres (`foulad_payment_attachment`, up to 2 MB each).
  Fine for now; it grows the database and backups.
- Verification evidence is stored as JSON in verification events (no files yet). Support attachments do not exist
  yet.

Free allowance (R2 pricing, dateModified 2026-10-30): 10 GB-month storage, 1 million Class A and 10 million Class B
operations a month, free egress. Standard storage $0.015 per GB-month beyond that. Account-wide use is 3.7 GB, most
of it other projects'.

### 4.2 Design

| Bucket | Access | Contents | Key layout |
| --- | --- | --- | --- |
| `foulad-os-media` (exists) | Public through the media Worker only | Product images, logos, avatars, brand assets | unchanged |
| `sedra-private` (new, **owner approval** to create; free) | **No public access**: no r2.dev, no custom domain, no CORS | Receipts, verification evidence, support attachments, data exports | `t/<tenant_id>/receipts/<yyyy>/<record_id>/<uuid>.<ext>`, `t/<tenant_id>/verification/<verification_id>/<uuid>.<ext>`, `t/<tenant_id>/support/<ticket_id>/<uuid>.<ext>`, `t/<tenant_id>/exports/<uuid>.zip`, `u/<user_id>/exports/<uuid>.zip`, `platform/...` |
| `foulad-os-backups` (exists) | Private | Database dumps | unchanged |

- **Tenant isolation:** keys are built by Core from the authenticated tenant and generated ids, never from user
  input; use the internal tenant id (stable), not the handle (renamable). The Worker or Core rejects any key that
  does not match the caller's prefix. Postgres stays the index (one row per object: tenant, kind, size, sha256,
  content type, uploaded_by, retention class).
- **Access:** Core writes and reads through an R2 API token limited to **Object Read and Write on `sedra-private`
  only**, or through a small private Worker with an R2 binding (the same HMAC pattern as 3.5, so no S3 key lives in
  Railway). Downloads use short-lived links: presigned S3 GET URLs (5 minutes, `response-content-disposition:
  attachment`) or Worker URLs signed with HMAC and an expiry. Never public URLs.
- **Quotas:** R2 has no per-prefix quota, so enforce in Core from the index: per tenant total (the media library
  already uses 500 MB by default), per file (receipts 5 MB, evidence 10 MB, support 10 MB), and per day upload
  counts.
- **Sensitive files:** R2 encrypts at rest. For verification evidence (ID documents), also encrypt in Core with
  envelope encryption under the existing `SEDRA_SECRETS_KEY`, so a leaked bucket token alone reveals nothing.
- **Lifecycle rules** (free): abort multipart after 7 days (default, keep); `t/*/exports/` delete after 7 days;
  `t/*/support/` delete after 2 years; receipts and verification evidence: retention set by the owner and accountant
  (legal record keeping), enforced by Core's retention job rather than a blanket rule. Infrequent Access is not worth
  it at this size (30-day minimum and retrieval fees).
- **Migration:** move new receipts to R2 first; keep reading old base64 rows; backfill later.

Cost: $0 until total account R2 passes 10 GB; then about $0.015 per GB-month.

---

## 5. Security and performance

### 5.1 API exposure (main finding)

`api.sedra.one` is a **DNS-only** CNAME to Railway. Cloudflare's WAF, rate limiting rules, DDoS protection and bot
features therefore do **not** apply to the API; only the Workers in front of the storefronts and MCP are behind
Cloudflare.

Recommendation (**owner approval**, DNS change, $0): proxy `api.sedra.one` (orange cloud) with SSL mode Full
(strict), then:

- Cache: add a Cache Rule "bypass cache" for `api.sedra.one` (API responses vary by tenant and auth; Cloudflare does
  not cache JSON by default, but make it explicit).
- Client IP: Core must then read `CF-Connecting-IP`; set `SEDRA_TRUSTED_IP_HEADER` accordingly. This must stay
  consistent with the owner condition "no default trust in X-Real-IP": trust the header only when the request came
  through Cloudflare (Railway sees Cloudflare's IP ranges).
  Updated 2026-11-30: on `foulad/main`, `clientIp()` refuses `cf-connecting-ip` (and `x-forwarded-for`) as a value
  of `SEDRA_TRUSTED_IP_HEADER` (see `mcp-authorization.md`, "Client IP for rate limits"). Proxying the API therefore
  needs a reviewed code change that trusts `CF-Connecting-IP` only from Cloudflare's published IP ranges; setting
  the variable alone will not work.
- Check that Railway's custom-domain certificate renewal still works behind the proxy before switching (test on a
  staging hostname first).

### 5.2 WAF and rate limiting (zone plan Free)

- WAF managed rules (dateModified 2026-09-08): only the **Cloudflare Free Managed Ruleset** is available on Free;
  the full Cloudflare Managed Ruleset and OWASP need Pro. Make sure the free ruleset is on for sedra.one.
- Custom WAF rules on Free (a small number; the dashboard shows the count): block non-GET methods on `media.sedra.one`
  except `/_ingest/*`; block `/admin` paths on public hosts; challenge obvious scanners on the storefront hosts.
- Rate limiting rules (dateModified 2026-08-25): Free has **1 rule**, counted by IP over 10 s with a 10 s block. Use
  it on the API sign-in endpoints once the API is proxied (for example code-request and code-verify paths, 5 requests
  per 10 s per IP). App-level limits in Core and the Workers rate limiting bindings remain the main control.

### 5.3 Turnstile

Free plan (dateModified 2026-08-14): up to 20 widgets, 10 hostnames per widget, free. Recommended (account change,
**owner approval**, $0): one managed widget for sedra.one (account page and storefront sign-in) and mcp.sedra.one
(the authorization page email-code form). Core or the gateway verifies the token server-side before sending an email
code. This directly protects the email quota from abuse. Not for the iOS app (use App Attest there).

### 5.4 CDN and caching

- Storefront Workers already use the Cache API for catalog fragments (`storefront.md`). Keep tenant- and
  session-dependent responses uncached.
- `media.sedra.one`: content-addressed keys (sha in the name) allow `Cache-Control: public, max-age=31536000,
  immutable`; check the media Worker sets it.

### 5.5 Images, Web Analytics

- Image Transformations (dateModified 2026-10-19): 5,000 unique transformations free per month, then $0.50 per 1,000;
  hosted Images storage $5 per 100,000 images. **Not needed**: Core already generates WebP 480/960/1600 with sharp
  and stores them in R2.
- Web Analytics is free, but the sedra.one site states "no cookies, no scripts, no tracking". Do not add the beacon
  without changing the privacy policy. Use Workers analytics (server-side, already available) instead.

### 5.6 Zero Trust for admin surfaces

Zero Trust is free for up to 50 users (Cloudflare plan page; standard log retention 24 hours on Free). Sedra has no
web admin UI (merchant work is in the app and MCP). Useful targets now ($0, **owner approval** to set up):

- The `*.sameh-0d2.workers.dev` aliases of production Workers (`workers_dev: true`). Either turn workers.dev off for
  production Workers once custom domains are stable, or put them behind Access. Today they bypass any zone-level WAF
  rule added later.
- Preview and staging deployments of the developer portal and any internal documentation site.
- Later, an internal operations console if one is built.

---

## 6. Queues and Workflows

### 6.1 Prices and limits

Workers pricing (dateModified 2026-11-18), Workers Paid: Queues **1 million operations a month included**, then
$0.40 per million (a message is usually 3 operations: write, read, delete). Workflows: requests and CPU shared with
Workers; **500,000 steps a month included**, then $0.80 per 100,000; storage 1 GB-month included. Queues are also on
Workers Free now (10,000 operations a day). Workflows limits (dateModified 2026-11-10), Paid: up to 10,000 steps per
workflow by default (25,000 configurable), `step.sleep` up to 365 days, 50,000 concurrent instances, completed state
kept 7 days by default (up to 30).

### 6.2 Division of work with Medusa

Core already runs `event-bus-redis`, `workflow-engine-redis` and Medusa scheduled jobs (`src/jobs/*`). Rules:

- **Inside Core stays in Medusa.** Domain events (order placed, payment captured), business workflows with
  compensation, retention and expiry jobs: Medusa event bus and workflows. Do not mirror them in Cloudflare.
- **Cloudflare Queues only at the edge boundary**, where work leaves Sedra or must survive Railway restarts:
  1. **Outbound webhooks to App Store apps.** A Core subscriber posts one signed event to a `sedra-hooks` Worker
     (producer), which enqueues it; the consumer delivers to the app's URL with an HMAC signature, retries with
     backoff, and sends exhausted messages to a dead-letter queue that Core can read back for the developer
     dashboard. Core does not hold open connections to slow third-party endpoints.
  2. **Email retries** for non-auth streams (3.5, rule 6).
  3. **Integration retries** with external APIs that rate-limit (registry lookups, shipping partners), when the call
     can be done from a Worker.
- **Not through Queues:** payment gateway callbacks and other inbound webhooks that change money or order state go
  straight to Core, which verifies and records them in one transaction.
- **Cloudflare Workflows** only for long, step-wise jobs outside Core's request budget, for example the AI Business
  Partner's scheduled review (gather metrics from the Core API, call the model, write the report back through the
  API, `step.sleep` until the next period). The schedule and the decision to run stay in Core (a Medusa scheduled
  job enqueues the run), so there is one source of truth. Coordinate with branch
  `feat/ai-business-partner-architecture`.

Estimated volume at PoC: under 50,000 queue operations and under 20,000 workflow steps a month: **$0**.

---

## 7. Workers for Platforms (evaluation only; not purchased)

Pricing (dateModified 2026-04-21): **$25 per month**, includes 20 million requests, 60 million CPU ms and 1,000
scripts; then $0.30 per million requests, $0.02 per million CPU ms, $0.02 per extra script. CPU up to 30 s per
invocation. Product docs (dateModified 2026-10-15): dispatch namespaces hold customer ("user") Workers; a dynamic
dispatch Worker routes requests to them; **outbound Workers** intercept their `fetch()` calls; **custom limits** cap
CPU and subrequests per user Worker; **tags** group scripts (customer id, plan, environment).

Fit for Sedra's App Store: third-party extension code would run isolated, with no Sedra secrets, egress forced
through an outbound Worker that only allows `api.sedra.one` and injects a per-installation scoped token, and per-app
CPU limits. That is the right long-term runtime.

Do now (no purchase), so apps can move later without rewrites:

1. Define extensions as **HTTP endpoints first**: Sedra calls the app with signed events (section 6.2) and the app
   calls the public Sedra API with an installation token (`sdr_int_` credentials). Hosted by the developer today.
2. Write the contract so the same code can run as a module Worker: `fetch(request, env)` with `env.SEDRA_TOKEN` and
   no other bindings. Then hosting it in a dispatch namespace is a deployment change, not an API change.
3. Keep every App Store permission check in Core (scopes on the installation token), never in the runtime.

Buy only when the first third-party app needs Sedra-hosted code. **Owner approval** ($25/month).

---

## 8. Cost table

Current Cloudflare spend for everything in the account: Workers Paid $5/month (to be confirmed in Billing), all zones
Free, R2/KV/DO/Queues within free or included amounts.

| Item | Current Sedra use | Included | Incremental cost of the recommendation |
| --- | --- | --- | --- |
| Workers requests | ~16,000/month (account ~118,000) | 10 million | $0 |
| Workers CPU | low (p50 under 2 ms) | 30 million ms | $0 |
| KV | account 254,000 reads, 5,200 writes | 10 M reads, 1 M writes | $0 |
| Durable Objects | 1,600 requests | 1 million | $0 |
| R2 storage | 275 MB (account 3.7 GB) | 10 GB | $0 (new private bucket included) |
| R2 operations | account ~1,300 Class A, ~27,500 Class B | 1 M / 10 M | $0 |
| Email Sending | 0 | 3,000 emails | $0 up to 3,000; $2.45 at 10,000 |
| Email Routing | 1 rule | unlimited | $0 |
| Cloudflare for SaaS | 0 hostnames | 100 | $0 up to 100; $0.10 per extra hostname |
| Queues | 0 | 1 M operations | $0 |
| Workflows | 0 | 500,000 steps | $0 |
| Turnstile | 0 | free (20 widgets) | $0 |
| WAF Free managed + 1 rate limiting rule | not on API | Free plan | $0 |
| Zero Trust Access | 0 | 50 users | $0 |
| Image Transformations | 0 | 5,000/month | not recommended |
| Web Analytics | 0 | free | not recommended (privacy promise) |
| Workers for Platforms | none | - | $25/month, not now |
| Zone Pro (full WAF managed rules, 2 rate limiting rules) | Free | - | per-zone subscription, not recommended now |

Total incremental cost of everything recommended for now: **$0/month**, staying inside the existing $5 plan, as
long as Sedra stays under 3,000 emails and 100 custom hostnames a month.

---

## 9. Prioritised recommendations

Included (no cost):

1. **Workers Paid:** confirmed (updated 2026-12-16); nothing to buy.
2. **Email:** DMARC decision, onboard `sedra.one` in Email Sending, approve the `sedra-email` Worker and
   `email.sedra.one`; then we build 3.5 (about one day including AR/EN templates and tests).
3. **Custom domains:** done (updated 2026-12-16): token and zone id set, SaaS enabled, fallback origin active, G4-G7
   implemented. Remaining: the end-to-end acceptance test on `shop-test.foulad.com` with the owner's approval.
4. **Proxy `api.sedra.one`** through Cloudflare, add the cache bypass rule, the free managed ruleset and the one rate
   limiting rule on sign-in paths (5.1, 5.2).
5. **Turnstile** widget for sign-in forms (5.3).
6. **R2 `sedra-private`** bucket, scoped token or private Worker, lifecycle rules; move new receipts there (4.2).
   Configure or explicitly disable Medusa's file module in production.
7. **workers.dev aliases:** disable on production Workers or protect with Access (5.6).
8. **Queues** for outbound App Store webhooks when the App Store ships (6.2).

Paid, **owner approval** required before any of these:

- Email beyond 3,000 a month ($0.35 per 1,000).
- Custom hostnames beyond 100 ($0.10 each per month).
- Workers for Platforms ($25/month) when third-party hosted code is needed.
- Any zone plan upgrade (Pro) for the full managed WAF.
- Image Transformations beyond 5,000 a month, Cloudflare Images storage.

---

## 10. Method and limits of this audit

- Read with `wrangler whoami`, `r2 bucket list`, `kv namespace list`, `d1 list`, `queues list`, and GET requests to
  the Cloudflare API (accounts, zones, Workers scripts and settings, Workers custom domains, routes, R2 usage,
  lifecycle and domains, email routing, email sending subdomains, workflows, Turnstile widgets, Access apps,
  dispatch namespaces) plus the GraphQL analytics API for 1-29 November 2026. Public DNS was read over
  DNS-over-HTTPS. Railway variables were read as names only.
- Not readable with the OAuth scopes: billing/subscriptions, DNS record list, custom hostnames and fallback origin,
  WAF rulesets, zone SSL settings, Web Analytics, Images. Those items are marked for the owner to check.
- GraphQL "adaptive" datasets can be sampled; counts are approximate but far below every limit.
- Prices and limits are quoted from developers.cloudflare.com pages with their `dateModified` dates as given above.
  Cloudflare changes beta products often; re-check the Email Service pages before go-live.
