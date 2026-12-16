# api.sedra.one behind Cloudflare: exact steps and risks

> **Historical, dated 2026-11-30.** Part of the 2026-11-30 decision set. Later owner decisions and merged work supersede
> parts of this document (guest checkout and customer email codes: ADR 0019; email provider and PR #40: merged adapter,
> Cloudflare direction; billing: Tap primary; multi-domain: custom domains on Cloudflare for SaaS). See the
> superseded-by list in [OWNER-DECISIONS-2026-11-30.md](OWNER-DECISIONS-2026-11-30.md). Where documents differ, the
> current documents win.

Status: plan for owner approval, 2026-11-30. **Nothing in this document has been done.** No DNS record, zone setting,
WAF rule, Railway setting or code was changed. The owner asked for these steps and risks **before** any DNS change.

Inputs:

- `foulad/docs/cloudflare-capability-audit.md` §1 and §5 (branch `docs/cloudflare-capability-audit`, `9b96cb0998`);
- the Sedra Core handoff (key risks);
- `foulad/apps/backend/src/lib/foulad/client-ip.ts` on `foulad/main` (`be2a2f132e`);
- the inbound routes on `foulad/main`.

Owner rules: **zero additional spending** (Free zone plan features only), live payments stay off, no paid
Cloudflare add-ons. Claims about Cloudflare or Railway features that this session could not confirm from code or
the audit are marked **verify in dashboard**. Plan limits change; check each count in the dashboard before relying
on it.

## 1. Where we are today

| Item | Today |
| --- | --- |
| DNS | `api.sedra.one` is a CNAME to Railway, **DNS-only** (grey cloud). Zone `sedra.one` is on the **Free** plan. |
| TLS | Railway terminates TLS with its own certificate for the custom domain. |
| Protection | No Cloudflare WAF, rate limiting rule, DDoS layer or bot feature applies to the API. Core's own per-actor and per-IP limits, and the MCP gateway's Worker rate limits, are the only controls. |
| Client IP | `clientIp()` order: (1) the MCP gateway's HMAC-signed `x-sedra-client-ip`; (2) the header named in `SEDRA_TRUSTED_IP_HEADER` (production: `x-real-ip`, proven to be overwritten by Railway's edge); (3) the right-most `x-forwarded-for` entry; (4) the socket. The code **refuses** `cf-connecting-ip` and `x-forwarded-for` as `SEDRA_TRUSTED_IP_HEADER` values. |
| Callers | The Sedra iOS app (native, URLSession), the MCP gateway Worker (`mcp.sedra.one`, a Cloudflare Worker in the same account and zone), the storefront Workers (`sedra-site`, `sedra-sites`, per-brand Workers), payment providers (server webhooks and browser returns), Apple and Google (browser form posts and redirects), browsers on `sedra.one/account`. |

## 2. Risks, and how the plan handles each

### R1. Client IP collapses onto Cloudflare's addresses (highest impact)

When the record is proxied, Railway's edge sees **Cloudflare** connecting. Railway then sets `X-Real-IP` and the
right-most `X-Forwarded-For` entry to a Cloudflare edge address. With today's code, every user who reaches the same
Cloudflare data centre shares one rate-limit bucket. Sign-in code limits, connect-code redemption limits, checkout
address limits and booking limits would then lock out real users together, or let one attacker exhaust a shared
bucket.

**Handling:** deploy the backend change in §4 **before** the DNS switch, verify it in production while still
DNS-only (it must not change behaviour there), and only then proxy. Never set `SEDRA_TRUSTED_IP_HEADER` to
`cf-connecting-ip`: the code refuses it on purpose, because without Cloudflare in front anyone can send that header.

### R2. Railway custom-domain certificate validation and renewal

Railway issued a certificate for `api.sedra.one` while the record was DNS-only. Behind the proxy:

- Railway's domain status check may see Cloudflare addresses instead of its own target and show the domain as
  misconfigured (**verify in the Railway dashboard and Railway docs** for proxied custom domains).
- Renewal depends on the ACME challenge Railway uses. HTTP-01 normally passes through Cloudflare. TLS-ALPN-01 does
  **not**, because Cloudflare terminates TLS. Which one Railway uses is **not confirmed here**; verify with Railway
  docs or support.
- If the origin certificate expires, SSL mode **Full (strict)** fails with Cloudflare error 526 and the API goes
  down for everyone.

**Handling:**

- Rehearse on a separate test hostname first (step 2).
- Record the certificate expiry date before the switch.
- Do not block `/.well-known/acme-challenge/*` with any rule.
- Check renewal at least once, 30 days before expiry.
- Fallback that keeps TLS end to end: a Configuration Rule for `api.sedra.one` setting SSL to **Full** (not
  strict), which accepts an expired origin certificate. Use it as a stopgap only. Never use **Flexible**: it sends
  plain HTTP to Railway and causes redirect loops.

### R3. Webhooks and native clients must never see a challenge

A JavaScript challenge or "I'm Under Attack" page is fatal for non-browser callers:

- the iOS app;
- payment provider server webhooks (`/hooks/payment/*`, for example `.../tap-sandbox_sedra`);
- the MCP gateway's server-to-server calls;
- the storefront Workers.

It also breaks the browser form posts from payment pages and from Apple (`/sedra/payments/return/*`,
`/sedra/customer/auth/{apple,google}/callback`, and their `/foulad/...` aliases) if a challenge interrupts them.

**Handling:**

- **Bot Fight Mode stays OFF** on the zone. On the Free plan it is zone-wide and cannot be skipped by a WAF rule
  (**verify in dashboard**: Security, Bots).
- Never use "I'm Under Attack" on this zone while the API is proxied.
- A Configuration Rule for `api.sedra.one`: Browser Integrity Check **off** and Security Level **Essentially
  off** (or the lowest offered). Configuration Rules are on the Free plan (**verify in dashboard**: Rules,
  Configuration Rules).
- WAF custom rules on the API use **Block** only, never Managed Challenge or JS Challenge.
- The Free Managed Ruleset is reviewed in **log mode first** for the API hostname. Any rule that would block
  webhook or JSON bodies is skipped for `/hooks/payment/*` (step 7).

### R4. Server-Sent Events and streaming must not be buffered

- Cloudflare does not cache `text/event-stream` and streams responses to the client. Still, nothing on the API
  hostname may enable a feature that rewrites bodies (Rocket Loader, Email Obfuscation, automatic HTML
  minification; these affect HTML only, but turn them off for the hostname anyway).
- A Cache Rule bypasses the cache for every API path.
- The Free plan's proxy read timeout is **100 seconds**: a response that sends no byte for 100 s ends with error 524.
  Long requests (large reports, slow provider calls) and any SSE endpoint must send a heartbeat comment at least
  every 30 s. Code check on `foulad/main` today: the backend has no `text/event-stream` endpoint; the MCP gateway's
  streaming runs on `mcp.sedra.one` (a Worker), not through `api.sedra.one`.
- The Free plan limits request bodies to **100 MB** (**verify in dashboard**). Media uploads larger than that would
  fail; check the media upload limit in Core.

### R5. The MCP gateway and storefront Workers call the API from inside Cloudflare

`mcp.sedra.one` and the storefront Workers are on the same account and zone. Their subrequests to a proxied
`api.sedra.one` may pass through the zone's rules. The rate limiting rule could then throttle **all** MCP traffic,
because it arrives from a few Cloudflare addresses.

**Handling:**

- Rate limiting and WAF custom rules exclude Worker subrequests. The rule field `cf.worker.upstream_zone` (zone of
  the Worker making the subrequest) is the documented way; **verify it is offered on Free in the rule builder**.
  Otherwise scope the single rate limiting rule to paths the gateway does not call.
- Core keeps using the gateway's signed client IP first, so per-user limits stay correct whatever
  `CF-Connecting-IP` says for subrequests.

### R6. Sedra-Apple: certificate pinning and error shapes

- If the iOS app pins Railway's certificate or public key, the switch breaks the app at once. Cloudflare serves its
  own edge certificate (Universal SSL covers `api.sedra.one`). **Ask Sedra-Apple to confirm there is no pinning
  before step 8.**
- Cloudflare error pages (520 to 526, 1xxx) are HTML, not Sedra's JSON error shape. The app must treat any non-JSON
  5xx as "service unavailable, retry".
- A 429 from the Cloudflare rate limiting rule is not Sedra's JSON error either (step 7 sets a JSON body if the Free
  plan allows a custom response; **verify in dashboard**).

### R7. Bypass of Cloudflare through Railway's own hostname

The service stays reachable on its `*.up.railway.app` domain, which bypasses Cloudflare. That does not break the IP
logic, because the proposal in §4 trusts `CF-Connecting-IP` only with the edge secret. But WAF protection can be
bypassed there. Check in Railway whether the service's public `railway.app` domain is needed and remove it if not
(**owner, Railway settings**; not changed here).

### R8. Zone-wide settings

SSL mode, minimum TLS version, Bot Fight Mode and Security Level are zone-wide for `sedra.one` unless a
Configuration Rule overrides them per hostname. The other `sedra.one` hostnames are Workers custom domains and do not
use an origin, so a per-hostname Configuration Rule is the safe way to set the API's behaviour. Read the current zone
settings first (step 1); the audit could not read them with its token.

## 3. Free plan only: what is and is not available

| Feature | Free plan | Use for the API |
| --- | --- | --- |
| Proxy, DDoS protection (unmetered L3/4/7) | Yes | Yes |
| Universal SSL edge certificate for `api.sedra.one` | Yes | Yes |
| WAF: Cloudflare **Free** Managed Ruleset | Yes | Yes, log first, then on (with a skip for webhooks) |
| WAF: full Cloudflare Managed Ruleset, OWASP Core Ruleset | **No** (Pro and above) | Not used |
| WAF custom rules | Yes, a small number (5 per the docs at audit time; **verify in dashboard**) | 2 to 3 rules (step 7) |
| Rate limiting rules | Yes, **1 rule**. Counting by IP only, 10 s period, 10 s block (audit §5.2). Matching fields are limited on Free (**verify in dashboard**) | One rule on the sign-in code paths |
| Rate limiting by headers, JA3/JA4, longer periods, several rules | **No** (paid plans or Advanced Rate Limiting) | Not used |
| Bot Fight Mode | Yes, but zone-wide and not skippable | **Keep OFF** (R3) |
| Super Bot Fight Mode, Bot Management | **No** (Pro or Enterprise) | Not used |
| Configuration Rules (SSL mode, BIC, Security Level per hostname) | Yes (**verify count in dashboard**) | Yes |
| Cache Rules | Yes | Bypass for the API |
| Transform Rules: set a request header with a static value | Yes (**verify in dashboard**) | Edge secret header (§4) |
| Custom error/response bodies for rate limiting | **Uncertain on Free; verify in dashboard** | JSON 429 if allowed |
| Turnstile | Yes (free) | Later, sign-in forms (audit §5.3), not the API |
| Authenticated Origin Pulls (mTLS to origin) | Yes, but Railway terminates TLS and cannot check the client certificate | Not usable |
| Logpush, Security Analytics full | **No** on Free; Security Events (short window) yes | Security Events for verification |

Everything in the plan below is $0.

## 4. Backend change needed for CF-Connecting-IP (proposal; not implemented)

Goal: trust `CF-Connecting-IP` **only** when the request provably came through Sedra's own Cloudflare zone, and
behave exactly as today otherwise. That way the change can ship before the DNS switch and survive a rollback.

### 4.1 Rule

In `clientIpDetails()` (`lib/foulad/client-ip.ts`), after the gateway-signed IP and before the configured trusted
header:

1. Only when `SEDRA_CLOUDFLARE_EDGE=1`.
2. Let `peer` be the address that connected to Railway. That is the value of the proven platform header
   (`SEDRA_TRUSTED_IP_HEADER`, today `x-real-ip`), or else the right-most `x-forwarded-for` entry.
3. Accept `cf-connecting-ip` only if **all** of these hold:
   - `peer` is inside Cloudflare's published IP ranges (IPv4 and IPv6, held as a constant list in the code, with a
     unit test and a documented refresh from `https://www.cloudflare.com/ips-v4` and `/ips-v6`);
   - the request carries `x-sedra-edge-auth` equal (constant-time compare) to `SEDRA_EDGE_AUTH_SECRET` (32 or more
     random bytes). A Cloudflare Transform Rule on the `sedra.one` zone adds this header **only** for
     `api.sedra.one`, so traffic through another Cloudflare customer's zone or Worker cannot carry it;
   - `cf-connecting-ip` is a plausible IP (the same check as today).
4. Then return `{ ip: cf-connecting-ip, source: "cloudflare" }`.
5. If `peer` is a Cloudflare address but the secret is missing or wrong, do **not** use `cf-connecting-ip`. Return
   `peer` with source `trusted_header` (as today) and count it in the diagnostics. This case means traffic through a
   foreign Cloudflare zone.
6. Otherwise fall through to today's order unchanged.

Supporting changes:

- Add `"cloudflare"` to `ClientIpSource`.
- `GET /sedra/app/diagnostics/client-ip` (dev-secret guarded, as today) shows the source and whether the edge
  secret matched, never its value.
- Support two secrets during rotation (`SEDRA_EDGE_AUTH_SECRET` and `SEDRA_EDGE_AUTH_SECRET_PREVIOUS`).

### 4.2 Why not simpler options

- **`SEDRA_TRUSTED_IP_HEADER=cf-connecting-ip`.** Refused by the code. Anyone reaching Railway directly (R7) could
  pick their own bucket.
- **Cloudflare ranges only, without the secret.** Any Cloudflare customer can send requests from Cloudflare
  addresses through their own zone or Worker. Whether Cloudflare always overwrites `CF-Connecting-IP` on those paths
  is not proven here, so the secret is required.
- **Secret only, without the ranges.** Defence in depth: a leaked secret alone is not enough.

### 4.3 Tests (unit, fakes only)

- No `SEDRA_CLOUDFLARE_EDGE`: identical results to today for every existing vector.
- CF peer plus correct secret: uses `cf-connecting-ip`.
- CF peer plus wrong or missing secret: uses `peer`.
- Non-CF peer plus correct secret: uses the existing path (secret alone is not enough).
- IPv6 CF peer.
- Gateway-signed IP still wins.
- Rotation secret accepted.
- Implausible `cf-connecting-ip` rejected.

### 4.4 Variables

| Name | Where | Secret |
| --- | --- | --- |
| `SEDRA_CLOUDFLARE_EDGE` | Railway `sedra-backend` | No |
| `SEDRA_EDGE_AUTH_SECRET` (and `_PREVIOUS` during rotation) | Railway `sedra-backend`, and the same value as a static header value in the Cloudflare Transform Rule | Yes |
| `SEDRA_TRUSTED_IP_HEADER` | Railway (unchanged: `x-real-ip`) | No |

## 5. Ordered plan with verification and rollback

Each step lists who does it, how it is verified, and how it is undone. Steps 1 to 6 change nothing for live traffic.

| # | Step | Who | Verify | Rollback |
| --- | --- | --- | --- | --- |
| 1 | **Read-only inventory.** Zone SSL mode, minimum TLS, Bot Fight Mode, Security Level, existing WAF and rate limiting rules, Configuration and Transform rule counts. Railway: custom domain status, certificate issuer and expiry, whether a `railway.app` domain is public. | Owner (dashboards) | Values written into this doc's checklist (§7) | n/a |
| 2 | **Rehearsal hostname.** Add `api-cf-test.sedra.one` as a second Railway custom domain (DNS-only CNAME first, wait for Railway's certificate), then turn the proxy on for it only. | Owner (Railway and DNS) | `curl -sI https://api-cf-test.sedra.one/health` returns 200 through Cloudflare (`server: cloudflare`, `cf-ray`). Railway still shows the domain as active. Note which ACME method Railway uses (R2). | Delete the test record and the Railway domain |
| 3 | **Backend change (§4) built, QA-reviewed, deployed** with `SEDRA_CLOUDFLARE_EDGE` **unset**. | Sedra-Core, QA, normal release | Unit tests. The production regression suites (compat, app, core, payments) stay green. Diagnostics show source `trusted_header` as before. | Railway rollback to the previous deployment |
| 4 | **Transform Rule** on the zone: for hostname `api.sedra.one` or `api-cf-test.sedra.one`, set request header `x-sedra-edge-auth` to the secret. Set `SEDRA_EDGE_AUTH_SECRET`, then `SEDRA_CLOUDFLARE_EDGE=1`, in Railway. | Owner | On the **test hostname**: diagnostics show source `cloudflare` and your real IP. On `api.sedra.one` (still DNS-only): unchanged (`trusted_header`). A request sent directly with a forged `cf-connecting-ip` is ignored. | Unset `SEDRA_CLOUDFLARE_EDGE` (immediate on the next deploy or restart) |
| 5 | **Configuration Rule** for `api.sedra.one` and the test host: SSL Full (strict), Browser Integrity Check off, Security Level lowest, Rocket Loader and Email Obfuscation off. **Cache Rule**: bypass cache for both hosts. | Owner | Rules show as active. The test host still answers 200. | Disable the rules |
| 6 | **Rehearse on the test host:** the iOS app pointed at the test host (a Sedra-Apple debug build, if available), one sandbox payment return and webhook (sandbox only; live payments stay off), a Claude MCP connection whose gateway temporarily targets the test host (only if this can be done without a production deploy; otherwise skip and rely on step 9), and a long request of more than 100 s if any exists. | Sedra-Core plus QA (no production calls from development sessions) | No challenges and no 52x errors. Client IPs are correct in the audit log. | n/a |
| 7 | **WAF and rate limiting, prepared in log mode:** Free Managed Ruleset on, with a skip for `/hooks/payment/*`. Custom rule: Block `api.sedra.one` paths `/admin*` and `/app*` (Medusa admin UI) if the owner confirms they are unused publicly. The one rate limiting rule: path starts with `/sedra/app/auth/email/` or `/sedra/customer/auth/email/` (and the `/foulad/` aliases if the expression allows), 5 requests per 10 s per IP, action Block, excluding Worker subrequests (R5). | Owner | Security Events show the rules matching only intended traffic for 24 to 48 hours on the test host | Disable each rule |
| 8 | **Notify Sedra-Apple** (§6) and wait for the "no pinning" confirmation. | Sedra-Core | Written confirmation | n/a |
| 9 | **Switch:** in DNS, set `api.sedra.one` to **Proxied** (orange cloud), in a low-traffic window, with someone watching. | Owner | Within 5 minutes: `curl -sI https://api.sedra.one/health` shows `cf-ray`. Then: diagnostics source `cloudflare` with your real IP; the iOS app signs in and loads a business; an MCP tool call through Claude works; a storefront page renders; a sandbox payment return works; Railway logs show no rise in 4xx or 5xx; rate limit buckets are per user. Then run the production regression suites through the agreed QA workflow, not from a development session. | **Instant rollback:** set the record back to **DNS-only**. Traffic returns to Railway directly within the record TTL (about 5 minutes; Cloudflare-proxied records use a short automatic TTL). The backend keeps working in both states, because without the edge header it uses today's logic. |
| 10 | **Enforce:** switch the managed ruleset and custom rules from log to block on `api.sedra.one` after 48 clean hours. | Owner | No false positives in Security Events | Back to log or disable |
| 11 | **Aftercare:** certificate renewal check 30 days before expiry (R2); remove the test hostname; decide on the `railway.app` domain (R7); add a monthly reminder to refresh Cloudflare IP ranges in code. | Owner, Sedra-Core | Certificate renewed; ranges current | n/a |

Rollback triggers during step 9 (any one means roll back at once):

- 52x errors;
- challenges seen by the app or by webhooks;
- all users sharing one rate-limit bucket (diagnostics source not `cloudflare`);
- MCP calls failing;
- a payment sandbox return failing.

## 6. Sedra-Apple notice (send before step 9)

> Subject: api.sedra.one will move behind Cloudflare (no API change)
>
> On a date we will confirm, `api.sedra.one` moves behind Cloudflare's proxy. Paths, request and response formats,
> and authentication do not change.
>
> 1. **Certificates:** the server certificate will be Cloudflare's edge certificate, not Railway's. Please confirm
>    the app does not pin a certificate or public key for `api.sedra.one`. If it does, we must not switch until a
>    build without pinning, or with Cloudflare's chain, is live.
> 2. **Errors:** in rare cases the app may receive a Cloudflare error page (HTTP 520 to 526, or 429 from the edge
>    rate limit on sign-in code requests) with an HTML or non-Sedra body. Treat any 5xx or 429 that does not decode
>    as Sedra's JSON error as "temporarily unavailable, try again", and do not show the body.
> 3. **No challenges:** we configure the API hostname so that native requests are never challenged. If the app ever
>    receives an HTML challenge page, please report it at once with the time and the `cf-ray` response header.
> 4. **Rollback:** we can return to the current setup within minutes; the app needs no change for either state.

## 7. Go/no-go checklist (all must be "yes" before step 9)

- [ ] Workers Paid confirmed and the zone plan confirmed as Free (no surprise charges); no paid add-on enabled.
- [ ] Step 1 inventory recorded: zone SSL mode, minimum TLS (1.2 recommended), Bot Fight Mode **off**, no "I'm Under
      Attack".
- [ ] Railway certificate for `api.sedra.one`: issuer, expiry and renewal method known (R2). The rehearsal host kept
      a valid certificate while proxied.
- [ ] Backend §4 change deployed, QA-reviewed, production regression green, `SEDRA_CLOUDFLARE_EDGE=1` and
      `SEDRA_EDGE_AUTH_SECRET` set, and the test host shows source `cloudflare`.
- [ ] A forged `cf-connecting-ip` sent directly to Railway is ignored.
- [ ] Configuration Rule (Full strict, BIC off, Security Level lowest) and the Cache bypass rule are active for
      `api.sedra.one`.
- [ ] WAF rules in log mode with no false positives on webhooks, the iOS app or MCP; the rate limiting rule excludes
      Worker subrequests.
- [ ] Sedra-Apple confirmed no certificate pinning and acknowledged the notice.
- [ ] No long request exceeds 100 s without sending bytes; no upload exceeds the Free body limit.
- [ ] Rollback owner present, with the DNS record page open, during a low-traffic window.
- [ ] Live payments are still off (`SEDRA_LIVE_PAYMENTS_ENABLED` unset), so a webhook problem cannot affect real
      money.

If any item is "no", the answer is **no-go**: stay DNS-only.
