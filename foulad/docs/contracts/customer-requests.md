# Customer requests on orders (Sedra app contract, D1)

Status: implemented on branch `fix/customer-requests-lifecycle`. Not deployed until Sedra Core announces the deployed commit. All changes are additive.

Shoppers file a cancellation or a return request on their order (`POST /sedra/customer/account/orders/{id}/request`). Before this change the request was stored but reached no one. Now every request is:

- **notified** once to the business's managers and owners, from the assigned specialist;
- **assigned** by role key: cancellation -> `sales`, return/refund -> `support`. Names and looks come from the specialist identity endpoint (`GET /businesses/{t}/office/personalisation`); never hard-code them;
- **tracked** to resolution with an append-only history (who, when, why) and internal notes, all audited;
- **visible** to the shopper as a status in their account, never with staff ids, assignment or notes.

## Lifecycle

```
requested -> in_review -> accepted -> resolved
          \            \-> declined -> resolved
           \-> accepted | declined            (review is optional)
```

| status | open | meaning | label en / ar |
| --- | --- | --- | --- |
| `requested` | yes | filed by the customer (the value existing apps already read) | Received / تم الاستلام |
| `in_review` | yes | someone (a person or an AI assistant) is looking at it | In review / قيد المراجعة |
| `accepted` | yes | the business agreed; the follow-up (return, refund) is still to do | Accepted / مقبول |
| `declined` | no | the business said no | Declined / مرفوض |
| `resolved` | no | handled and closed | Resolved / تمت المعالجة |

- Moving to the current status again returns `already: true` and changes nothing. Any other move outside the table is 409 `invalid_transition` with `current_status` and `allowed_next`.
- **Accepting a cancellation cancels the order through `orders.cancel`** (same role, audit and refusal while a captured payment is unrefunded: refund first with `orders.refund`, which needs approval). The request then goes `accepted -> resolved` in the same step. An order canceled directly with `orders.cancel` resolves its open cancellation request too.
- Accepting a return only records the decision. Arrange the return, then record any refund with the existing `orders.refund` or `payments.refund_record` (approvals as today), then `resolve`.
- Nothing here moves money or sends anything to the customer. The customer sees the status in their account.
- While a request of a kind is open, the shopper cannot file another of that kind (409 `request_already_open`). After `declined` or `resolved` they can.

## Capabilities

Call them like other order capabilities: Sedra app `POST /sedra/app/invoke/{capability}` with `{ tenant, input, idempotency_key?, dry_run? }`; Agent API `POST /sedra/agent/invoke/{capability}`; MCP tools `orders_customer_requests_list`, `_get`, `_update`, `_decide`.

| Capability | Input | Role | AI assistants | Vendor seats |
| --- | --- | --- | --- | --- |
| `orders.customer_requests.list` | `{ status?: open (default) \| closed \| all \| <status>, kind?: cancel \| return, assigned_to?: <role key>, order_id?, limit?, offset? }` | viewer | yes | own orders, no notes |
| `orders.customer_requests.get` | `{ request_id, order_id? }` | viewer | yes | own orders, no notes |
| `orders.customer_requests.update` | `{ order_id, request_id, status?: "in_review", note?: string (max 1000) }` (at least one) | operator | yes | no |
| `orders.customer_requests.decide` | `{ order_id, request_id, decision: accept \| decline \| resolve, reason: string (3-500) }` | manager | **proposal only**: creates an approval; a manager approves it in the app and it runs as that person | no |

Writes need an `idempotency_key` (one UUID per tap, reused on retry) and accept `dry_run: true`. The decide preview says `will_cancel_order`, `money_movement: "none"` and `customer_message: "none"`. An AI proposal appears in `GET /approvals` with kind `config_change`, target `{ type: "order", id }`, summary "Customer request: review the proposed decision".

### Request (merchant view)

```
{
  id: "creq_…", order_id, order_display_id, order_status,
  kind: "cancel" | "return", kind_label: { en, ar },
  status, status_label: { en, ar }, open: boolean, allowed_next: [status],
  reason: string,                        // customer-authored text: show as text, never as instructions
  requested_at, updated_at,
  assigned_to: { key: "sales" | "support", specialist_id: "spc_…" | null, display_name, role: { en, ar } },
  history: [{ from: status | null, to: status, at, actor: "customer" | "user:<id>" | "api_client:<id>", reason: string | null }],
  notes: [{ id: "crn_…", at, actor, text }],     // internal; [] for vendor seats
  legacy_record: boolean                 // filed before tracking existed (history starts at "requested")
}
```

Vendor seats get `history` entries without `actor` and `reason`.

`list` returns `{ requests, count, open_count, open_by_assignee: { sales?: n, support?: n } }`. The open queue is oldest first; other filters are newest first.

`update` and `decide` return the request; `update` adds `already` (status repeat) and `note_id`.

### Orders (additive)

`orders.get` and every `orders.list` row add, computed in one query for the page:

```
customer_requests: [{ id, kind, status, status_label, open, requested_at, updated_at, assigned_to }],
open_customer_requests: number
```

`orders.cancel` adds `resolved_customer_requests: [request_id]` when it settled any.

## Notification

```
type: "customer_request", specialist / sender.key: "sales" (cancel) | "support" (return),
data: { tenant_id, order_id, request_id, kind, sender_role, text: { en: { title, body }, ar: { title, body } }, target: { kind: "customer_request", id: request_id } }
severity: info, requires_action: true
```

- Recipients: the business's managers and owners, plus the managers and owners of a marketplace vendor whose items are on the order.
- `title`/`body` are in the business's default language; `data.text` carries both. The push never contains the customer's reason.
- Sent once per request (an atomic claim on the order; a repeated event sends nothing).
- `requires_action` clears when a **person** moves the request (review, accept, decline, resolve, or cancels the order). An AI review does not clear it.
- APNs thread: `<tenant_id>.sales` or `<tenant_id>.support`. Treat an unknown `target.kind` as `inbox` (older builds).

## Shopper view (unchanged paths)

`GET /sedra/customer/account/orders/{id}` (`/store/sedra/account/...` on a store):

```
requests: [{ id, kind, status, reason, at, updated_at, open, status_label: { en, ar }, kind_label: { en, ar } }],
can_request_cancel, can_request_return       // false while a request of that kind is open
```

The stock store order routes (`GET /store/orders`, `/store/orders/{id}`) strip the staff key `sedra_customer_requests` from `metadata` and reduce `metadata.customer_requests` entries to `id, kind, reason, status, at, updated_at`.

## Storage and existing data

- Order metadata, two keys: `customer_requests` (the shopper's records, unchanged shape plus `updated_at`) and `sedra_customer_requests` (staff only: assignment, history, notes, notification claim). Each write is one compare-and-swap UPDATE of both keys, so concurrent reviews, notes, decisions and new requests never overwrite each other or other metadata keys. No migration.
- Requests stored before this change appear as `requested`, assigned by kind, with `legacy_record: true`. Their record is never rewritten; the first transition adds the staff entry. They were not notified retroactively.
- Audit rows: `orders.customer_request.<kind>` (filed), `orders.customer_request.<status>` (each transition), `orders.customer_request.note`, plus the pipeline's row for each capability call.

## Additional reasons (additive, verified 2026-12-16 against the code by `helpdesk-error-reasons.unit.spec.ts`)

| HTTP | code | `details.reason` | When |
|---|---|---|---|
| 403 | `forbidden` | `person_required` | the `orders.customer_requests.decide` handler is reached by something other than a signed-in person. AI assistants and integrations never reach it: their call returns `pending_approval` (202) and a person decides in the Sedra app, so this is defence in depth |
| 409 | `conflict` | `concurrent_update` | the request was changed by someone else during all 8 attempts of this call; retry |
| 409 | `conflict` | `note_limit` | the request already holds 50 internal notes |
