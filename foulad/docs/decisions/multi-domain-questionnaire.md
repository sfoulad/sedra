# Multi-domain storefronts: owner questionnaire (7 decisions)

> **Historical, dated 2026-11-30.** Part of the 2026-11-30 decision set. Later owner decisions and merged work supersede
> parts of this document (guest checkout and customer email codes: ADR 0019; email provider and PR #40: merged adapter,
> Cloudflare direction; billing: Tap primary; multi-domain: custom domains on Cloudflare for SaaS). See the
> superseded-by list in [OWNER-DECISIONS-2026-11-30.md](OWNER-DECISIONS-2026-11-30.md). Where documents differ, the
> current documents win.

Status: decision record, 2026-11-30. Documentation only.

Source: `foulad/docs/multi-domain-storefronts.md` §17 on branch `feat/multi-domain-storefronts` (`c736547b25`,
slice 1, ready for QA, not deployed). "Code today" means that branch (`lib/foulad/storefront-routing.ts`,
`lib/foulad/platform-domains.ts`, `addDomain` in `lib/foulad/website.ts`, model `foulad_platform_domain`) and,
where stated, production `foulad/main` (`be2a2f132e`).

Owner rules applied: zero additional spending, live payments off, Claude credits reserved for product
intelligence (nothing here uses a model).

## Summary

| # | Decision | Recommendation | Code today | Sedra-Apple impact |
| --- | --- | --- | --- | --- |
| 1 | Announce the 409 and deploy slice 1 | Yes: notice first, then deploy after QA and the reserved-word check | Slice 1 refuses platform subdomains (409) | **Breaking for the "free subdomain" option** |
| 2 | Sales channel policy | Shared channel plus order metadata; a dedicated channel only for a subset assortment | Not built (slice 2) | Small (order source label) |
| 3 | Default content mode | `mirror` with canonical to the primary | Not built (slice 2) | None now |
| 4 | made.bh | Keep `planned` until you confirm the zone; then `application`, BH, ar+en, no fees | No row seeded | Admin screen only |
| 5 | Retire foulad.sedra.one and midad.sedra.one | Yes: 301 redirects, retire after 30 quiet days | Workers still serve them | Check links in the app |
| 6 | Slug per network | Different slugs allowed, default the same | Not built (slice 2) | Small |
| 7 | Analytics | Orders-only now; free server-side counter later | Orders only | None |

---

## 1. Announce the 409 for platform subdomains, then deploy slice 1

**Question.** Approve telling Sedra-Apple that `POST /sedra/app/businesses/{t}/domains` now refuses any hostname
under a platform domain, and deploying slice 1 after that notice.

**Options.** A. Yes, in this order: Sedra-Apple notice, QA, a read-only production check that no current address uses
a newly reserved word, then deploy. B. Hold slice 1.

**Recommendation: A.**

- Security: closes a real gap. Today on production, `addDomain` accepts `<label>.sedra.one` as `sedra_subdomain`
  with no ownership proof, against the owner rule "no merchant subdomains on platform domains". It also prevents
  subdomain takeover of platform service names.
- Spending: none.
- Sedra-Apple: **behaviour change.** A platform subdomain gets **409** with
  `error.details.reason = "platform_subdomain_reserved"`; the apex gets **400** `platform_domain`. The app must
  hide any "free sedra.one subdomain" option and say: "Your free address is sedra.one/<address>; add a domain you
  own for a custom hostname." Existing `sedra_subdomain` rows still list and work.
- Reversible: yes (redeploy the previous commit). No data is changed by slice 1; its migration only adds a table.

**Code today.** On the branch: `addDomain` creates only custom domains (plan feature `custom_domains`) and refuses
platform domains and their subdomains. New global reserved words were checked against a local database copy only.
The production check is still to do.

## 2. Default sales channel policy

**Options.** A. One shared storefront channel per business; each order records its storefront in
`order.metadata.sedra_storefront`; a dedicated channel only when a membership sells a subset of products. B. One
channel per membership, always.

**Recommendation: A.**

- Security: equal. Tenant isolation comes from the publishable key either way.
- Spending: none.
- Sedra-Apple: order detail can show `metadata.sedra_storefront.platform_domain` as the sales source (optional field).
- Reversible: a subset membership can move to its own channel at any time. B creates N channels and product links
  that are hard to undo, and drift when a product is added to the business but not to every channel.

**Code today.** Not built (slice 2). The marketplace already uses the dedicated-channel pattern
(`participation.ts`) with shared stock locations.

## 3. Default content mode for a second network

**Options.** A. `mirror`: the same storefront, canonical URL points to the primary, left out of that network's
sitemap. B. `independent`: self-canonical, in the sitemap.

**Recommendation: A** as the default. A merchant picks `independent` when the network has a different language,
country or assortment.

- Security: none.
- Spending: none.
- SEO: A avoids duplicate-content penalties.
- Sedra-Apple: none until the slice 2 storefronts screen.
- Reversible: yes, per membership.

**Code today.** `canonicalPlan`, `canonicalUrl` and `hreflangAlternates` exist as pure helpers on the branch.
Memberships are slice 2.

## 4. made.bh

**Question.** Confirm ownership and that its zone stays on the Sedra Cloudflare account (Free plan). Choose membership
mode, countries, languages and commercial terms.

**Recommendation.**

- Status: `planned` until you confirm. The Cloudflare audit lists `made.bh` among the account's zones; please
  confirm it is the Sedra-owned domain and its registration is current.
- Membership mode: `application` (Platform Admin reviews each merchant).
- Countries: `BH`. Languages: `ar`, `en` (default `ar`).
- Commercial terms: none (no fees) while live payments are off.

Rationale:

- Security: `application` keeps a new network curated. Test businesses are never served publicly.
- Spending: $0. The zone is on the Free plan and the existing Workers plan covers the routes. No domain purchase.
- Sedra-Apple: only the Platform Admin "Storefront networks" list (read-only in slice 1).
- Reversible: yes. A `planned` network serves nothing.

**Code today.** The registry has a built-in default for sedra.one and no seeded made.bh row. A smoke test on a
cloned database added made.bh and confirmed `*.made.bh` is refused.

## 5. Retire foulad.sedra.one and midad.sedra.one

**Options.** A. 301 redirects to `sedra.one/fouladstore` and `sedra.one/midadstore`; retire the per-brand Workers
after 30 days without traffic. B. Keep them.

**Recommendation: A.**

- Security: removes the last merchant subdomains and their separate Workers (smaller attack surface). The legacy
  `<handle>.sedra.one` branch in `tenantOfHost` can then be removed.
- Spending: none (a Worker change; no DNS change needed). Fewer Workers to run.
- Sedra-Apple: check that the app does not link to the old hosts.
- Reversible: yes during the 30 days (restore the Worker).

**Code today.** Production still serves both Workers (about 1,700 and 1,950 requests in November per the
Cloudflare audit).

## 6. Slug per network

**Options.** A. A merchant may choose a different slug per network; the default is the same slug. B. One slug
everywhere.

**Recommendation: A.**

- Security: none. Slugs are unique per `(network, slug)` and follow the same shape and reserved-word rules.
- Spending: none.
- Sedra-Apple: a slug field per network card in slice 2.
- Reversible: yes. Slug changes keep up to 5 aliases with 301 redirects.

**Code today.** Slug rules are shared in `storefront-routing.ts`. Memberships are slice 2.

## 7. Analytics

**Options.** A. Orders-only analytics now (orders carry the storefront dimension). Add a free, privacy-preserving
server-side page-view counter later. B. Add the counter now.

**Recommendation: A**, then B as a separate small change when wanted, with aggregate counters only and no personal
data.

- Security and privacy: sedra.one promises "no cookies, no scripts, no tracking". A server-side counter keeps that,
  but should be listed in the privacy text first.
- Spending: $0 either way (Workers Analytics Engine or counters inside the included Workers plan; confirm Workers
  Paid in Billing). Cloudflare Web Analytics is not recommended because it adds a script.
- Sedra-Apple: none.
- Reversible: yes.

**Code today.** No page-view counting. Test businesses are excluded from reports (`testBusinessSql`).

## Follow-ups (not done here)

- The read-only production query for newly reserved words (decision 1), run by the QA reviewer, not against
  production from a development session.
- QA review of slice 1.
- Sedra-Apple notice text (decision 1) through the usual channel.
