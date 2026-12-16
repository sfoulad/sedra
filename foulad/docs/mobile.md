# Mobile applications and the FluxStore migration path

Mobile apps use the same **Medusa Store API** as the web storefronts:

| Need | API |
| --- | --- |
| Customer auth | `POST /auth/customer/emailpass` (JWT), register `/auth/customer/emailpass/register` + `POST /store/customers` |
| Catalog | `GET /store/products?region_id=…` (publishable key selects the brand), `GET /store/sedra/categories` |
| Cart & checkout | `/store/carts`, `/line-items`, `/shipping-options`, `/payment-collections`, `/complete`; before asking for contact and address details, `GET /store/sedra/carts/{id}/checkout-policy` (sign-in required, reason, businesses; [ADR 0016](adr/0016-checkout-authentication-policy.md)) |
| Orders | `GET /store/sedra/orders` (brand-scoped history) |
| Availability | `variants.inventory_quantity` (Medusa) |
| Brand config | `GET /store/sedra/tenant` (theme tokens, content, locales) |
| Notifications | Medusa notification module + subscribers (push provider to be added) |
| Deep links | Product URLs are `/<storefront>/products/<handle>`, so apps map the same handles |

Secure token handling: keep JWTs in Keychain/Keystore, never in plain storage. Publishable keys are not secrets.

## FluxStore (WooCommerce) options

1. **Compatibility adapter** (a WooCommerce-REST-shaped facade over Medusa): fastest
   to ship, but it couples Sedra to WooCommerce's data model, needs broad
   endpoint emulation (products, variations, orders, coupons, customers, JWT plugin)
   and becomes a long-term liability.
2. **Native migration** (point the app at the Medusa Store API through a thin
   client layer): more app work once, then maintainable and feature-complete.

**Recommendation: native migration**, done per brand, with the adapter only as a
short-term bridge if an app release must ship first. No production app was modified.
