# Enable by default: consolidated review of Core restrictions (2026-12-05)

Owner directive of 2026-12-05 (`sedra-internal-contracts/owner/enable-by-default-directive-2026-12-05.md`). This
is the single review of the restrictions that exist in Sedra Core. Each restriction is either removed or kept, and
a kept restriction names its security, financial or regulatory reason.

Production values were read by variable name only, from the deployment's settings.

## Removed (product availability only)

| Restriction | Before | Now |
| --- | --- | --- |
| Release flags `business_workspace`, `living_office`, `campaigns`, `living_workforce`, `erp_sync` (`lib/foulad/feature-flags.ts`) | Off unless `SEDRA_<NAME>` was set. Production had four on and Living Workforce off. | On by default. Each flag keeps an emergency kill switch, `SEDRA_DISABLE_<NAME>=1`. The old enable variables are ignored. |
| Living Office per-business activation (`native-ai/control.ts` `officeActivated`) | A business was served only after its Core checks passed, Sedra-Apple confirmed a minimum build, and the owner approved that business individually. | Every business that is not suspended is served. The automatic build gate stays (no human step; a failing build serves nobody). |
| Living Office background work (`servedTenants`, commerce-event feed) | Ran only for activated businesses. | Runs for every active business. It is deterministic and costs no AI. |
| Vending module (`devices.vending`, status `preview`) | Listed as "preview", with no label telling users the module is unfinished. | Shown with `beta: true` in module lists, sales channels and the catalogue's `capabilities` (additive). It can be enabled wherever the plan includes it. |

## Kept (genuine security, financial or regulatory reason)

| Restriction | Reason |
| --- | --- |
| Live payment collection and payouts (`SEDRA_LIVE_PAYMENTS_ENABLED`, `SEDRA_PAYOUTS_ENABLED` unset; live gateway accounts refused) | Financial. Real money needs verified live gateway accounts. Sandbox stays separate from real transactions, and test businesses stay sandbox-only. |
| ERP outbox for real merchants (`erp/outbox.ts` `erpEligible`: test businesses only) | Financial. Real accounting records need the documented operational activation gates; the owner confirmed on 2026-12-05 that real merchant ERP activation stays unchanged. The platform switch itself is now on by default. |
| Native AI spend (deploy switch `SEDRA_NATIVE_AI`, which is unset in production; platform control; AI allow-list; verified credits; platform, business and run ceilings; cost approvals) | Financial. This is real Claude API spend against the reserved monthly credits. Spend runs only against verified credits and within the ceilings. Next step: the per-package AI allowance from the commercial brief (`offer.internal.ai_monthly_ceiling_usd`: Start $0.25, Pro $3, Growth $8) should replace the manual allow-list in the commercial engine's next slice. That makes AI available to every package within its ceiling without per-business approval. |
| Business verification before transacting (commercial lock) | Regulatory. |
| Customer sign-in standard v2 (`SEDRA_CUSTOMER_AUTH_V2=1`, on) and the prohibition of guest checkout | Security and an owner rule. |
| Authentication, roles, permissions, tenant isolation, App Check and SMS abuse limits | Security. |
| Package entitlements and usage limits | Subscription entitlements. They decide what a package includes; they never hide a feature from users who are entitled to it. |
| Modules with status `planned` (digital products, memberships, customer subscriptions, events, food, POS) | Not built. They are listed as "coming soon" and cannot be enabled, because nothing exists to enable. |
| `SEDRA_DISABLE_SCHEDULED_JOBS` | An operational kill switch. It is unset by default. |

## Notes for other teams

- **Sedra-Apple:**
  - Show every screen whose Core capability is listed for the business, and label `beta: true` items as Beta.
  - The Living Office no longer needs Apple's minimum-build confirmation.
  - Packages, prices and limits come only from `GET /sedra/catalog/packages`.
- **Marketing:** use the same catalogue API.
- **Guardian:** a product availability decision is not a security finding. Gates that remain must state their
  security, financial or regulatory reason.
