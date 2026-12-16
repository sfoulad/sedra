Commercial engine: the public commercial catalogue API.

- New public, read-only `GET /sedra/catalog/packages?currency=bhd` (no sign-in, cached 5 minutes, any origin). It returns the active commercial packages in order, with bilingual names, monthly and yearly prices, trial, grace, public limits (null = unlimited), every capability with `included`, and public terms such as the Sedra Marketplace commission. Internal cost settings, custom allowances, businesses and non-commercial plans are never included. Contract: `docs/contracts/commercial-catalogue.md`.
- Plan versions gain `offer`, an additive column. `POST /sedra/app/admin/plans` accepts `offer`. New audited `PATCH /sedra/app/admin/plans/{code}/offer` changes presentation only; other keys need a new version.
- New limit keys `limits.products`, `limits.monthly_orders` and `limits.monthly_reservations`. They are configurable now and enforcement comes in the next slice.
- Migration script `seed-commercial-packages` creates Start, Pro, Growth and Enterprise version 1 with the owner's launch values, only for codes that do not exist yet. It assigns no business and changes neither the default plan nor the registration Free plan. Live billing stays off.
- Registration's Free plan check treats a configured price of zero as free.
