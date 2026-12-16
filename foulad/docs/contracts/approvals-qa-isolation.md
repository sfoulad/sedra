# Approvals list and QA isolation (contract note for the Sedra iOS app)

Status: Available (additive; the default response keeps its shape).

## Rule (enforced in Core)

Approvals of TEST businesses (`settings.test_business = true`; shown to the app as `is_test_business`) are visible only
to QA sessions. A platform administrator, a real owner, and a real API/AI credential never see them: not in
`GET /sedra/app/approvals`, not in `GET /sedra/app/me` `pending_approvals`, not in notifications (push, inbox, unread
count, summary), not in the daily briefing, the Living Office approvals summary, or the MCP `approvals.list`. A real
business's approval is never hidden. Merchant View (`X-Sedra-Context: merchant`) shows memberships only, as before.

## `GET /sedra/app/approvals`

Query: `status` (default `pending`), `tenant` (business id or handle; an unknown or hidden business gives an empty list),
`limit` (1-100, default 100), `cursor` (opaque; pass `next_cursor` back).

Response (existing fields unchanged; new fields are additive):

```json
{
  "approvals": [ { "id": "apr_...", "tenant_id": "ten_...", "can_decide": true, "...": "..." } ],
  "count": 12,
  "next_cursor": "MTAw",
  "by_business": [ { "tenant_id": "ten_...", "handle": "foulad-store", "name": "Foulad Store", "pending": 3 } ]
}
```

- `count`: total matching `status` and `tenant` for this person.
- `next_cursor`: null on the last page.
- `by_business`: pending approvals per business this person may see, ignoring `status` and `tenant`, so the app can offer
  a business filter and badge per business. Sorted by `pending` descending.
- `/me` `pending_approvals` equals the sum of `by_business[].pending`.

## `POST /sedra/app/approvals/{id}/decide`

Body: `{ "decision": "approve" | "reject", "reason"?: string (max 500) }`. A reject reason is stored in the audit row.

## Housekeeping

Pending approvals on test businesses older than 2 hours are expired by a scheduled job (audited). Automated suites reject
the approvals they create.
