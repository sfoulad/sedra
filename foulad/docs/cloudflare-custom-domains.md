# Merchant custom domains (Cloudflare for SaaS)

The free address `sedra.one/<address>` is always the default store address. A custom domain is added on top (plan feature
`features.custom_domains`). Merchants no longer get `name.sedra.one` subdomains (existing rows are still served).

## Merchant flow (all automatic from Core)

1. Add domain (`POST /sedra/app/businesses/:tenant/domains`, capability `domains.add`). Default is `www.<domain>`; a root domain is
   connected as www unless `connect_apex: true`. A subdomain (`shop.example.com`) is connected as entered.
2. DNS instructions (EN and AR, provider detected from public NS records): a CNAME for the hostname to `sites.sedra.one` and the
   ownership TXT `_sedra-verify.<hostname>`. Only adds records; the text warns not to touch MX, SPF, DKIM, DMARC or other records.
3. Verification: Core finds the TXT, creates the Cloudflare custom hostname and its Workers route, and Cloudflare verifies ownership.
4. SSL: Cloudflare issues the certificate (HTTP validation, completes once the CNAME is in place).
5. Active: only when Cloudflare reports hostname AND certificate active. The first active domain becomes primary (canonical).

Step state in every response: `dns_required`, `verifying`, `ssl_pending`, `active`, `error`, with `step_message` and `errors` (en, ar).
The job `sedra-custom-domain-sync` (every 10 minutes) and "check now" (`domains.check`, `POST .../domains/:id/check`) run the same code.

## Serving, replacement and removal

- `serving` (true/false) and `serving_blockers` (en, ar) on every domain view: a domain is serving only when it is `active` AND the website
  is published and online (not taken offline), the business is active and not a test business. `website.status.custom_domains.state` rolls
  this up for Website Studio: `none`, `setting_up`, `needs_attention`, `ready_not_serving` (domain live, website not served), `serving`.
- Replacement: `domains.add` / `POST .../domains` accept `replaces_domain_id` (a custom domain of the same business). When the new domain
  becomes active it becomes primary and the old one is released (Cloudflare hostname and route deleted). Until then the old one keeps serving.
  If the release fails (for example Cloudflare unavailable) the old domain stays and the replacement keeps `dns_status.replaces`; the sync job retries until it succeeds.
- Orphan cleanup: a hostname created while its row was removed is released again only when the row is removed or gone, never when the claim was taken over by another business (the Cloudflare hostname is reused by name).
- Removal: only the owner. The Cloudflare hostname and the route created by Core are deleted first; if the edge token is missing the domain
  is left as it is (`edge_not_configured`) so nothing is orphaned. Removing the primary promotes another live custom domain.

## Platform settings (one time; nothing per domain)

Railway: `CLOUDFLARE_SAAS_API_TOKEN` (zone `sedra.one` only: SSL and Certificates Edit, Workers Routes Edit; no DNS Edit),
`CLOUDFLARE_SAAS_ZONE_ID`. Cloudflare: SaaS enabled, fallback origin active (originless proxied record). Optional:
`SEDRA_SITES_TARGET` (default `sites.sedra.one`), `SEDRA_SITES_WORKER` (default `sedra-sites`), `SEDRA_PLATFORM_ROOTS`.

Capacity: 100 custom hostnames are included. Cloudflare's `result_info.total_count` and Sedra's count are both read; the larger decides.
Warning at 80 (log and `custom_hostname_capacity` on `GET /sedra/app/admin/domains`); refusal at 100. `SEDRA_CUSTOM_HOSTNAME_LIMIT` can only
lower the limit. More than 100 costs $0.10 per hostname per month and needs owner approval (a code change).

Workers routes: per-hostname routes `<hostname>/*` to `sedra-sites` are created and deleted by Core. They are not in wrangler.jsonc on purpose.

## Single acceptance test (spare subdomain of an owned domain, for example `shop-test.<owner domain>`)

1. In a test business with `custom_domains` on, add `shop-test.<owner domain>` (app or `domains.add`). Expect step `dns_required`, the CNAME and TXT records.
2. At the DNS provider ADD only: `CNAME shop-test -> sites.sedra.one` and `TXT _sedra-verify.shop-test -> <value shown>`. Change nothing else.
3. Wait up to 10 to 15 minutes (or press check). Expect `verifying`, then `ssl_pending`, then `active`, without any manual step.
4. Open `https://shop-test.<owner domain>`: the test business website, valid certificate; product, cart, sign in (central account handoff) and checkout reach their pages; canonical URL uses the domain.
5. Release the domain in the app: the DNS records can then be deleted; confirm the Cloudflare custom hostname and route are gone and the host returns "not connected".
