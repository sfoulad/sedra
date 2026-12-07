# Business activity timeline (Beta)

Status: **definitive**, additive. Capability `operations.activity` (MCP `operations_activity`).
Requested by Sedra Apple (`docs/BUSINESS_ACTIVITY_CONTRACT.md`, internal-contracts issue #39).

## Routes

| Route | Notes |
|---|---|
| `GET /sedra/app/businesses/{tenant}/activity?limit=&cursor=&lang=` | Business path |
| `GET /sedra/app/activity?tenant_id=&limit=&cursor=&lang=` | Same response; `tenant_id` required (400 `invalid_input`, `details.reason: business_context_required` without it) |

`/foulad/app/...` aliases answer identically.

- `limit`: 1-100, default 50. Values outside the range are clamped.
- `cursor`: opaque string from `next_cursor`. Invalid: 400 `invalid_input`, `details.reason: invalid_cursor`.
- `lang`: `en` or `ar`. Without it, `Accept-Language` starting with `ar` selects Arabic; otherwise English.

## Access

- Members with role **manager or owner** (`minRole: manager`, scope `operations:read`). Operators and viewers get 403 `forbidden`; non-members 403.
- Tenant-scoped: only the named business's rows.
- Test businesses: callers who do not see test businesses (anyone outside a QA session or QA credential) get an empty page.

## Response

```json
{
  "events": [
    {
      "id": "act_aud_01...",
      "at": "2026-12-07T10:30:00.000Z",
      "kind": "order.accepted",
      "title": "Order accepted",
      "summary": null,
      "count": 1,
      "actor": { "type": "person", "id": "user_01...", "name": "Khalid", "specialist": null },
      "subject": { "type": "order", "id": "order_01...", "label": "#17" }
    }
  ],
  "next_cursor": "WyIyMDI2LTEy..."
}
```

- Newest first. `next_cursor` is `null` on the last page.
- `id`, `at`, `title` are always present. `kind`, `actor`, `subject` are always present from Core; `summary` is currently always `null` (reserved).
- `actor.type`: `person` (a team member; `name` is their name, else "A team member"), `specialist` (an AI Office specialist; `specialist` is its key, `name` its display name for this business), `assistant` (a connected AI assistant or credential; `name` is its name, else "Assistant"; Sedra's own AI is `{type: "assistant", id: null, name: "Sedra"}`), `system` (Sedra itself).
- `subject.type`: `order`, `booking`, `product`, `payment`, `customer_request`, `inventory`, `promotion`, `website`, `delivery`, `expense`, `purchase`, `quotation`, `approval`. `subject.id` is the record id when the audit holds it, else `null`; `subject.label` is set for orders (`#<display_id>`), else `null`. Never customer content.
- `count` > 1: a burst (same actor, same `kind`, each change within 10 minutes of the previous one) folded into one event; `title` is then the plural wording ("Stock updated for 12 items") and `subject.id` is `null`.

## What is listed

Only successful business changes, from an allow-list. Event kinds:

| kind | From |
|---|---|
| `order.created`, `order.accepted`, `order.preparing`, `order.ready`, `order.fulfilled`, `order.shipped`, `order.delivered`, `order.cancelled` | order lifecycle |
| `customer_request.decided` | return/cancel request answered |
| `payment.refunded`, `payment.recorded`, `payment.confirmed`, `payment.refund_recorded`, `payment.reversed`, `bank.cleared` | money |
| `booking.payment_recorded`, `booking.confirmed`, `booking.cancelled`, `booking.rescheduled`, `booking.assigned` | bookings |
| `inventory.updated` | stock |
| `product.created`, `product.updated`, `product.deleted`, `price.updated` | catalogue |
| `promotion.created`, `promotion.status_changed` | promotions |
| `website.published`, `website.rolled_back`, `website.unpublished` | website |
| `delivery.updated` | delivery options |
| `expense.recorded`, `expense.updated`, `expense.deleted`, `purchase.recorded`, `purchase.paid`, `quotation.sent`, `quotation.converted`, `quotation.lost` | finance |
| `approval.rejected` | a person declined an approval request |

Never listed: reads, previews, dry runs, failures, refusals by the permission system, pending approvals, sign-ins, discovery and polling. Clients must accept unknown `kind` values (new kinds are additive) and show `title`.

The complete record (every operation, including failures) stays at `operations.audit_log` (`GET .../ai/activity`).
