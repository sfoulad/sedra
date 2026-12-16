# Sedra App Store: owner questionnaire (14 decisions)

> **Historical, dated 2026-11-30.** Part of the 2026-11-30 decision set. Later owner decisions and merged work supersede
> parts of this document (guest checkout and customer email codes: ADR 0019; email provider and PR #40: merged adapter,
> Cloudflare direction; billing: Tap primary; multi-domain: custom domains on Cloudflare for SaaS). See the
> superseded-by list in [OWNER-DECISIONS-2026-11-30.md](OWNER-DECISIONS-2026-11-30.md). Where documents differ, the
> current documents win.

Status: decision record, 2026-11-30. Documentation only.

Source: `foulad/docs/app-store.md` §18 on branch `feat/app-store-architecture` (`24954ebcd5`, WIP, unreviewed, not
deployed). "Code today" means that branch: `lib/foulad/app-store/*`, `capabilities/apps.ts`, the `app-registry`
module and `jobs/app-webhook-deliveries.ts`. Production has none of it.

Owner rules applied: zero additional spending, live payments off, Claude credits reserved for Sedra product
intelligence. The App Store makes no model call (`apps_recommend` is a deterministic keyword ranking).

Decisions 1 to 9 are architectural; 10 to 14 are commercial. For the commercial ones, the recommendation is
deliberately "defer, no money flows", because live payments are off and no paid product is approved.

## Summary

| # | Decision | Recommendation | Code today |
| --- | --- | --- | --- |
| 1 | Third-party code policy | External-only. Workers for Platforms not now (paid) | External-only |
| 2 | Who may install | Owner only | Owner only |
| 3 | Public app credentials | OAuth 2.1 code exchange on the existing gateway (Phase 1b) | Not built; private apps get a key through an owner-only route |
| 4 | Default AI access | Presets for new connections; offer to existing ones | Matches |
| 5 | Categories | Keep the owner's list plus `operations` and `other` | 11 categories |
| 6 | Approval screen | Generic approvals now | Generic (`config_change`, `destructive`) |
| 7 | Entitlement gate | Gate third-party installs on `features.ai_integrations` now; a separate `features.app_store` only if plans need it | Recorded, not enforced |
| 8 | Business country | Add `country_code` at onboarding (default BH) | Assumes BH |
| 9 | Delivery at scale | In-process job now; Cloudflare Queues later within included amounts | In-process job |
| 10 | Does Sedra sell apps | Not now | Pricing metadata only |
| 11 | Revenue share and listing fees | Not now | None |
| 12 | First integrations for Bahrain | Google Merchant Center feed, then WhatsApp notifications via the merchant's own account, then a local courier, then Zoho Books | 3 "planned" entries |
| 13 | Developer programme terms | Private apps only; publish terms before public submissions | No submission API |
| 14 | Show "Coming soon" in TestFlight | No (hidden by default) | Hidden unless `include_planned` |

---

## 1. Third-party code policy

**Options.** A. External-only now (apps run on the developer's servers); Workers for Platforms considered later.
B. Buy Workers for Platforms now for `isolated` apps.

**Recommendation: A.** Revisit only when a real app needs Sedra-hosted code.

- Security: no third-party code ever runs in the shared backend or the storefront Worker. Sedra sends only signed
  HTTPS requests to manifest-declared URLs, with an SSRF guard.
- Spending: B costs USD 25 a month plus usage (Cloudflare audit §7). A costs nothing.
- Sedra-Apple: none.
- Reversible: yes. The contract is designed so an external app can later move into a dispatch namespace without
  changes.

**Code today.** `delivery: external` works. `isolated` is reserved in the manifest and refused. `native` is for
Sedra's own catalog entries.

## 2. Who may install

**Options.** A. Owner only. B. Managers too, with a per-member `apps.manage` permission.

**Recommendation: A** for now. Add B only if real merchants ask.

- Security: installing grants a third party scoped access to business data. That is the owner's call, like payment
  accounts.
- Spending: none.
- Sedra-Apple: A shows "Ask an owner" to other roles (already in the §11 brief). B needs a permission toggle.
- Reversible: yes.

**Code today.** `need(ctx, "owner", ...)` on install, activate, permissions change, upgrade, uninstall and private
app registration. Manager may change settings and pause. Operator may send test events and retry deliveries.

## 3. Public app credentials

**Options.** A. OAuth 2.1 authorization-code exchange on the existing gateway (mcp.sedra.one already runs OAuth
2.1 with consent, signed client identity and per-resource audiences). B. The connect-code pattern used for AI
connections.

**Recommendation: A.**

- Security: standard, PKCE-bound and audience-restricted. The credential never passes through a person or an AI.
  B makes the owner copy a code into a third-party site, which is a phishing pattern.
- Spending: none (existing Worker, KV and Durable Objects inside included amounts).
- Sedra-Apple: none. Consent happens on the web.
- Reversible: yes, until public apps exist.

**Code today.** Not built (Phase 1b). Public apps cannot receive a credential. Private apps get theirs through the
owner-only credential route, shown once; calling it again rotates the key.

## 4. Default AI access

**Options.** A. New "Read only" connections get `apps:read`; new "Assistant" connections get `apps:read` and
`apps:write` (proposals only). Existing connections are offered the scopes. B. Never by default.

**Recommendation: A**, the same rule as Business Partner Q1.

- Security: `apps:write` lets an assistant only **propose**. Every install, permission change, activation,
  upgrade, pause and removal is `humanApproval` and runs as the approving person. Secrets never pass through AI.
  `memory:*` scopes are non-grantable to apps.
- Spending: none.
- Sedra-Apple: the same "offer new permissions" action as Business Partner Q1.
- Reversible: yes.

**Code today.** Matches. Presets are derived from the scope list; stored scopes of existing connections do not
change.

## 5. Categories

**Options.** A. The owner's list plus `operations` (bookings, address intelligence) and `other`. B. The owner's
list only.

**Recommendation: A.**

- Security: none.
- Spending: none.
- Sedra-Apple: the app reads `categories[]` with English and Arabic labels from the API, so the list can change
  without an app release, as long as the app tolerates unknown values.
- Reversible: yes, while no third-party app uses a category.

**Code today.** `APP_CATEGORIES`: payments, accounting_erp_crm, shipping_delivery, marketing_communications,
analytics, ai_mcp, sales_channels, themes_components, hardware_devices, operations, other.

## 6. Approval screen

**Options.** A. Generic approvals (`config_change`; `destructive` for uninstall) with a rich preview. B. A
dedicated `app_install` review kind and screen.

**Recommendation: A** now. B together with Business Partner Q8, once with Sedra-Apple.

- Security: equal. The preview already shows `will_grant`, pricing and an explanation.
- Spending: none.
- Sedra-Apple: A needs no app change. B adds an enum value and a screen.
- Reversible: yes. B is additive later.

**Code today.** A.

## 7. Entitlement gate

**Options.** A. Enforce `features.ai_integrations` for third-party installs. B. A new `features.app_store`
entitlement. C. No gate.

**Recommendation: A** now (no new plan field). Use B only when plans are priced and need to separate the two.

- Security: limits third-party access to plans that already allow external integrations.
- Spending: none. Note that plans are not charged today, so this is a policy switch, not revenue.
- Sedra-Apple: an "Upgrade your plan" state when the gate refuses (reuse the existing entitlement error).
- Reversible: yes.

**Code today.** Recorded in the design, not enforced. First-party entries are bound to existing systems that have
their own gates (for example `custom_domains`).

## 8. Business country

**Options.** A. Add `country_code` to business settings at onboarding (default `BH`; editable by the owner). B.
Keep assuming Bahrain.

**Recommendation: A.** The same field also serves multi-domain eligibility (`countries` on platform domains) and
payment provider availability.

- Security: none.
- Spending: none.
- Sedra-Apple: one onboarding field (country picker), decoded as optional.
- Reversible: additive column. Today's behaviour is "every business is BH", which A keeps as the default.

**Code today.** Catalog entries carry `countries` (default `["BH"]`, some GCC or `*`). `apps.catalog.search`
accepts an optional `country` input; the business itself has no stored country.

## 9. Delivery at scale

**Options.** A. In-process job now (one-minute scheduled job, Postgres outbox, retries, auto-disable after 25
failures). Move to Cloudflare Queues when volume requires. B. Queues now.

**Recommendation: A.**

- Security: equal. Standard Webhooks signatures and the SSRF guard either way.
- Spending: A is $0. Queues are included in Workers Paid up to 1 million operations a month (Cloudflare audit §6.1;
  the Workers Paid plan itself still needs the owner's confirmation in Billing). B is also $0 at this volume, but
  adds a Worker to operate.
- Sedra-Apple: none.
- Reversible: yes.

**Code today.** A. Delivery is at least once; receivers deduplicate on `webhook-id`. Only `app.*` lifecycle events
are produced today.

## 10. Does Sedra sell any apps itself

**Options.** A. Not now; App Store lists free, included and developer-billed apps as information only. B. Sell
apps through in-app purchase on iOS (Guideline 3.1.1). C. Sedra-billed outside the app.

**Recommendation: A.**

- Security and compliance: Apple Guidelines 3.1.1, 3.1.3 and 3.2.2 constrain selling third-party add-ons in the app
  (design doc §11). A avoids any purchase button, price or buy link in the app.
- Spending: none. Live payments are off, so no Sedra billing can run anyway.
- Sedra-Apple: A keeps the TestFlight build compliant ("Integrations for your business", editorial, no prices).
- Reversible: yes. B or C needs a new owner decision and App Review confirmation first.

**Code today.** Pricing metadata only (`free_with_external_account`, `included_in_plan`, `external_subscription`,
`usage_based`). No charges.

## 11. Revenue share and listing fees

**Recommendation: decide later**, after decision 10 changes. No percentages proposed.

- Spending: none. Reversible: nothing to undo.

**Code today.** None. The design stores a rate on a plan version at sale time, as marketplace commission does.

## 12. First external integrations for Bahrain

**Candidates (design doc):** a local courier, WhatsApp Business notifications, Zoho Books or Odoo, Google Merchant
Center.

**Recommended order** (cheapest to Sedra and most useful first):

1. **Google Merchant Center product feed.** Free for merchants, read-only (`catalog:read`), and the feed code
   already exists on `wip/main-checkout-2026-11-30` (B5: `feeds/google.xml`).
2. **WhatsApp Business notifications through the merchant's own account.** The merchant pays Meta directly; Sedra
   pays nothing. Needs order events (Phase 1b).
3. **A local courier**, once one offers an API and terms.
4. **Zoho Books or Odoo**, for merchants who already use them.

- Security: each is an external app with least-privilege scopes. None receives payments scopes.
- Spending: none for Sedra, if each is billed to the merchant by the provider.
- Sedra-Apple: the native catalog cards already exist as "planned".
- Reversible: yes.

**Code today.** Three first-party entries are `planned` (not installable).

## 13. Developer programme terms, review SLA, certification tiers

**Recommendation:** private apps only for now (fully usable for a merchant's own integrations). Write programme
terms, a review checklist (design doc §13) and the privacy rules before accepting any public submission. Defer
certification tiers.

- Security: no public third-party app reaches merchants without review.
- Spending: none.
- Sedra-Apple: none.
- Reversible: yes.

**Code today.** No submission or review API. `apps_private_register` works for a business's own app.

## 14. Show planned "Coming soon" entries during TestFlight

**Options.** A. Hide them. B. Show them with a "Coming soon" badge.

**Recommendation: A** (keep the default). Show only what works.

- Security: none.
- Compliance: App Review dislikes placeholder features. Hiding them also follows the developer portal rule
  "describe only what exists".
- Sedra-Apple: none; the app may still render the badge if the API returns `planned`.
- Reversible: yes. Pass `include_planned: true` for internal builds.

**Code today.** `apps.catalog.search` has `include_planned` with default `false`.

## Follow-ups (not done here)

- Regenerate `mcp-coverage.md` and `mcp-tool-catalog.md` (0 `apps.*` rows today).
- Commit the Postgres smoke test as a repeatable script.
- QA review, then a Sedra-Apple brief for the §11 screens.
- Decision 7 A and decision 8 A are small code changes once approved.
