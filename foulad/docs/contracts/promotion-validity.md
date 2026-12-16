# Promotion validity dates, edit and delete

Additive. Existing `promotions.list`, `promotions.create` and `promotions.set_status` keep working for current app builds.

Validity dates are stored on a native Medusa campaign (`starts_at`, `ends_at`), one campaign per promotion, named and identified by the tenant-prefixed code. Medusa's promotion module itself refuses a promotion whose campaign is not running when a cart is priced, so Core adds no date check of its own. A promotion without dates has no campaign and always applies while active.

- `promotions.list` rows gain `starts_at`, `ends_at` (ISO 8601 or `null`), `schedule_state` (`unscheduled`, `scheduled`, `running`, `ended`) and `used` (number of orders, any status, that carry the code on a line item or shipping adjustment; Medusa 2.x keeps no usage counter on the promotion, so this is read from the orders themselves).
- `promotions.create` gains optional `starts_at` and `ends_at`: ISO 8601 date-time with an explicit offset (for example `2026-12-20T00:00:00+03:00`). `ends_at` must be after `starts_at` and in the future; otherwise 400 `invalid_input`, `details.reason: promotion_window_invalid`, `details.field`.
- `promotions.update` (new, manager): `{ id, value?, starts_at?, ends_at? }`, at least one. `null` removes a date. The code, type and target do not change. Percentage at most 90; a fixed value is money in the business currency. A moved or new end date must be in the future. AI assistants and integrations: on an active promotion an edit that makes the discount larger or longer (higher value, earlier start, later or removed end) creates an approval; a narrowing edit and any edit of a draft or inactive promotion run directly. Approval kind `price_change`.
- `promotions.delete` (new, manager, sensitive): draft or inactive and unused promotions only. Active: 409 `details.reason: promotion_active`. Used by any order: 409 `promotion_used` (set it to inactive; past use stays in `promotions.performance`, which reads order adjustments). The tenant link and the campaign are removed with the promotion. AI: always an approval.
- Another business's promotion id is 404 `not_found`.
- MCP tools `promotions_update` and `promotions_delete`.

Apple: the promotions screen can show `schedule_state`, `starts_at`, `ends_at` and offer edit and delete; no old field changed. Until then the new fields are ignored by the current build.

Boundary (same as Medusa pricing, `@medusajs/promotion` active-promotion query): a window is running from `starts_at` inclusive until `ends_at` exclusive. Delete runs as one compensating workflow (tenant link, promotion, campaign): a failure at any step restores the earlier ones, so a promotion is never left half deleted and the call can be retried. Editing a used promotion's value or dates is allowed; it affects future carts only, never placed orders. Proof: `integration-tests/http/promotions-lifecycle.spec.ts`.
