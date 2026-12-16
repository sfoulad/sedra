# Order preparation states (Build 15 contract, D8b)

Status: implemented on branch `feat/order-preparation-states`. Not deployed until Sedra Core announces the deployed commit. All changes are additive.

A business moves an order through preparation steps that customers and staff understand, then through the existing fulfilment, shipment and delivery steps:

```
placed -> accepted -> preparing -> ready (pickup | dispatch) -> fulfilled -> shipped -> delivered
any step -> canceled                                   (orders.cancel, reason required)
```

- The steps are Sedra data on the order (`metadata.sedra_preparation`). The Medusa order status does not change: an order stays `pending` until it is completed or canceled.
- Shoppers can read order metadata, so it holds no identities: only the step, `ready_for` and the timestamps. Who did each step comes from the Sedra audit log and is shown to staff in `orders.get` `history[]`.
- Marketplace vendor entries in that metadata are keyed by the opaque id of the vendor's share of the order (`vord_...`), never by the vendor id. Core maps them back to `vendor_id` for the business.
- **Fulfilment implies ready.** An order with an active fulfilment (not canceled) reads as `ready`, whatever step was recorded. `orders.fulfillment.create`, `orders.shipment.create` and `orders.delivery.mark_delivered` work from any step. Apps and businesses that skip the preparation steps keep working as before.
- **Reject at accept** is `orders.cancel` with a reason. It is a manager action, and for AI assistants it is a proposal that a person approves. Marketplace vendor seats cannot cancel.
- Nothing here moves money or stock.

## Endpoints

All three operations are capabilities. Call them the same way as other order writes:

- Sedra app: `POST /sedra/app/invoke/{capability}` with body `{ tenant, input, idempotency_key, dry_run? }`.
- Agent API: `POST /sedra/agent/invoke/{capability}`.
- MCP tools: `orders_accept`, `orders_prepare` and `orders_ready`.

| Capability | Input | Allowed from | Role |
| --- | --- | --- | --- |
| `orders.accept` | `{ order_id }` | `placed` | operator (same as fulfilment) |
| `orders.prepare` | `{ order_id }` | `accepted` | operator |
| `orders.ready` | `{ order_id, ready_for?: "pickup" \| "dispatch" }` | `preparing` | operator |

The rules are the same as for other writes:

- `idempotency_key` is required (8 to 128 characters). Use one UUID per tap, and reuse it when you retry the tap.
- `dry_run: true` validates the step without changing anything.
- Every call is audited.
- Inputs are strict: unknown fields are refused.

**Repeating the step the order is already at** succeeds with `already: true` and changes nothing. This includes a new idempotency key, a second staff member, or `orders.ready` on an order that is already fulfilled.

**Marketplace vendor seats** move only their own share of the order. The order-level step belongs to the business (the marketplace operator). A vendor's share reads as `ready` once that vendor's share is fulfilled.

**Marketplace semantics at order level:** the order-level step (what the business and the customer see) reads as `ready` as soon as the order has any active fulfilment, including one vendor's fulfilment while other vendors are still preparing. Each vendor's own step stays in `preparation.vendors[]` for the business. This is intended for now; a per-vendor customer view is listed under Next.

### Success response (`data`)

```json
{
  "order_id": "order_01...",
  "preparation_status": "ready",
  "preparation": {
    "status": "ready",
    "ready_for": "pickup",
    "accepted_at": "2026-12-01T09:00:00.000Z",
    "preparing_at": "2026-12-01T09:05:00.000Z",
    "ready_at": "2026-12-01T09:20:00.000Z",
    "implied_by_fulfillment": false
  },
  "already": false,
  "vendor_id": "ven_..."
}
```

`vendor_id` is present only for marketplace vendor seats.

The dry-run response is `data.preview`: `{ order_id, from, to, already, ready_for? }`.

### Errors

The error envelope is the standard one: `{ ok: false, status: "error", error: { code, message, details: { reason, ... }, user_message: { en, ar } } }`.

- Branch on `details.reason`.
- `user_message` is the generic title for the error code.
- The texts in the table below are the recommended in-app texts for each reason.

| HTTP | code | details.reason | Extra details | EN | AR |
| --- | --- | --- | --- | --- | --- |
| 409 | `conflict` | `invalid_transition` | `current_status`, `allowed_next` (null when there is no next step) | This order can't move to that step from its current step. Refresh the order and try again. | لا يمكن نقل هذا الطلب إلى هذه المرحلة من مرحلته الحالية. حدّث الطلب وحاول مرة أخرى. |
| 409 | `conflict` | `order_canceled` | `current_status: "canceled"` | This order is canceled. | هذا الطلب ملغى. |
| 404 | `not_found` | - | - | Order not found. | الطلب غير موجود. |
| 403 | `tenant_forbidden` | - | - | You don't have access to do this in this business. | ليست لديك صلاحية للقيام بذلك في هذا النشاط التجاري. |
| 400 | `invalid_input` | - | - | Some details are missing or invalid. | بعض البيانات ناقصة أو غير صحيحة. |
| 400 | `idempotency_key_required` | - | - | The app needs an update to do this. | يحتاج التطبيق إلى تحديث للقيام بذلك. |
| 409 | `idempotency_conflict` | - | - | This request was already used with different details. | تم استخدام هذا الطلب سابقًا ببيانات مختلفة. |

- `404 not_found` covers an order that is not in this business, or not in the vendor's share. It never confirms that another business's order exists.
- `403 tenant_forbidden` means the caller's role is below operator.
- When two people act at the same time, one write wins. The other gets `already: true` for the same step, or `409` with the current step.

## Reading the status (additive fields)

### `orders.get` and `orders.list`

Each order adds two fields:

- `preparation_status`: one of `placed`, `accepted`, `preparing`, `ready`, `canceled`.
- `preparation`: the object shown in the success response above.

For the business, but not for vendor seats, `preparation.vendors[]` lists each vendor's recorded step: `{ vendor_id, status, ready_for, accepted_at, preparing_at, ready_at }`. It is present only when a vendor has recorded one.

Vendor seats see their own step.

`orders.get` `history[]` adds the event types `accepted`, `preparing` and `ready`:

- `at` is the time of the step.
- `actor` is who did it, for example `user:...` or `api_client:...`, taken from the audit log (a repeated step that changed nothing, and a vendor seat's step on its own share, are not attributed to the order-level event).
- On `ready`, `note` is the `ready_for` value.

`orders.list` adds the filter `preparation_status`:

- `ready` includes orders that already have a fulfilment.
- `placed`, `accepted` and `preparing` exclude fulfilled orders.
- `canceled` returns canceled orders.
- Vendor seats filter on their own step.

### My Account (customer)

The order list and order detail add `preparation_status` and `preparation`: `{ status, ready_for, accepted_at, preparing_at, ready_at }`. They never say who acted.

`delivery_status` does not change: `received`, `preparing` (fulfilled), `shipped`, `delivered` or `canceled`.

The web storefront's order page shows the store's step in EN and AR while the order is `received`:

| Step | EN | AR |
| --- | --- | --- |
| accepted | Accepted by the store | قبل المتجر طلبك |
| preparing | The store is preparing your order | يجهّز المتجر طلبك |
| ready, pickup | Ready for pickup | جاهز للاستلام |
| ready, dispatch | Ready, about to be sent out | جاهز، وسيُرسل قريبًا |

Staff labels for the app (suggested):

| Status | EN | AR |
| --- | --- | --- |
| placed | New | جديد |
| accepted | Accepted | مقبول |
| preparing | Preparing | قيد التجهيز |
| ready | Ready (pickup or dispatch) | جاهز (للاستلام أو للإرسال) |
| canceled | Canceled | ملغى |

## Notifications

- No push notification is sent for preparation steps. Core has no fulfilment push today: the only merchant push for orders is `order.placed`. Customer email is inactive.
- Each step emits the internal event `foulad.order.preparation_changed` with `{ order_id, tenant_id, vendor_id, status, ready_for }`, so a notification can be added later without changing this contract.

## Next (not in this change)

- Customer push or SMS when the order is ready for pickup.
- A merchant push to the marketplace operator when a vendor marks its share ready.
- Showing the steps in the Living Office feed.
- An "undo" step (for example back from ready to preparing).
- A per-vendor preparation view for customers of marketplace orders.
