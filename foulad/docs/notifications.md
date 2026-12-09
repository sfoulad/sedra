# Notifications: inbox, push and grouping

Sedra sends notifications to people who use the Sedra app. Every notification is written to the person's inbox. It
is also pushed over APNs when push is configured, the person has a registered device, and their notification
preferences allow it.

Implementation:
- `src/lib/foulad/push.ts` (`notifyUsers`)
- `src/lib/foulad/notification-meta.ts` (prominence, grouping keys, targets, resolution)
- `src/lib/foulad/notification-inbox.ts` (the inbox endpoints)

Every path below is under `/sedra/app`. The `/foulad/app` aliases behave identically. Each endpoint needs a signed-in
person (`Authorization: Bearer <app session>`). API and AI connection credentials are refused.

## Grouped notifications contract (CORE-105, Sedra-Apple Build 14)

All of these changes are additive. Build 12 and Build 13 keep working unchanged:
- `GET /notifications` keeps every field it returned before.
- `POST /notifications/read` still accepts `{ ids }` and `{ all: true }` and returns `{ marked_read }`.
- `data.specialist`, `data.deep_link` and `data.route` are unchanged.
- No flat `data.display_name` is ever sent. Build 13 reads a flat `display_name` as the sender, so the sender's name
  is only in `data.sender.display_name`. If a caller passes a flat `display_name`, it is removed before the
  notification is stored or pushed.

### Per-person scope

Every inbox query filters on the caller's own `user_id` first, and nothing in a request can widen it:
- `ids` that belong to another person match nothing (they are ignored, not refused).
- A `user_id` field in a body is refused (400), because the bodies are strict.
- The summary and the list count only the caller's own rows.

### Inbox item (`GET /notifications`)

```
GET /sedra/app/notifications?unread=1&requires_action=1&tenant_id=<id|account>&specialist=<key|general>&limit=&cursor=
```

The query parameters are all optional:
- `unread=1` returns only unread notifications.
- `requires_action=1` returns only notifications whose action is still open.
- `tenant_id=account` selects account-level notifications.
- `specialist=general` selects notifications that Sedra itself sends.
- One specialist per notification, the same everywhere: the item's top-level `specialist` (a key, or null for
  general). The list filter `specialist=`, `unread_count`, the summary groups and mark/archive by specialist all use
  it, so a summary group's `unread` equals the number of unread items the list returns for the same business and
  specialist. Clients that count per specialist group by this field (not by `type` or `data`).

`limit` and `cursor` work as before.

```
{
  notifications: [{
    id, type, title, body, created_at, read_at,          // unchanged
    tenant_id: string | null,                            // null = account-level
    specialist: "manager"|"sales"|"finance"|"inventory"|"marketing"|"support" | null,
    severity: "info" | "warning" | "critical",
    requires_action: boolean,                            // false once the decision is resolved
    action_resolved_at: string | null,                   // ISO time the decision was resolved
    target: { kind: string, id: string | null },         // same as data.target
    data: {
      type, ...type-specific ids..., deep_link?, route?, specialist?,   // unchanged
      sender: {
        key: "manager"|"sales"|"finance"|"inventory"|"marketing"|"support"|"general",
        display_name: string,          // the business's personal name for the specialist, else the English default; "Sedra" for general
        role: { en: string, ar: string },
        avatar_ref: string | null,     // the specialist's default look "look:v1:…"; null for general
        name: { en: string, ar: string },
        specialist_id: string | null   // "spc_…", stable per business and key; null without a business
      },
      target: { kind, id }
    }
  }],
  unread_count: number,
  next_cursor: string | null
}
```

Notes on these fields:
- The personal name in `sender.display_name` is merchant-authored content.
- `avatar_ref` is the default look. To show a business's personalised palette, read
  `GET /businesses/{t}/office/personalisation` (see [specialist-identity.md](specialist-identity.md)).
- Rows written before this change have no stored `sender` or `target`. Core builds both when the row is read.
- Compatibility guard: Builds 12 and 13 decode the top-level `specialist` and `origin` as `String?`. A value of any
  other JSON type would fail the whole page. So the top-level `specialist` is always a known key or null, and
  `origin`, when present, is a string or null. Anything else (an object, a number, an unknown key in a legacy row)
  is returned as null.
- Older rows keep the defaults `severity: "info"` and `requires_action: false`.

### Mark read / mark unread

```
POST /sedra/app/notifications/read    { ids?: string[], all?: true, tenant_id?: string | null, specialist?: string, before?: string }
POST /sedra/app/notifications/unread  (same body)
```

The body fields:
- `ids` takes at most 200 ids.
- `all: true` selects every notification.
- `tenant_id` takes a business id. `"account"` or `null` selects account-level notifications.
- `specialist` takes a specialist key, or `"general"` for Sedra's own notifications.
- `before` takes an ISO 8601 date-time and selects notifications created strictly before it.

The body needs `ids`, `all`, or at least one filter. Otherwise the request fails with 400 `invalid_input`. When the
body has both `ids` and filters, only notifications that match both are changed.

Each call is a single `UPDATE … WHERE user_id = <caller> AND deleted_at IS NULL AND <read state> AND <ids> AND
<filters>`.

The responses are `{ marked_read: n }` and `{ marked_unread: n }`. `n` counts only the notifications that changed
state. A notification that is already in the requested state is not counted.

### Archive (additive, Build 16)

```
POST /sedra/app/notifications/archive { ids?, all?, tenant_id?, specialist?, before?, include_action_required?: boolean }  ->  { archived: n }
```

Archives (soft-deletes) the caller's own inbox items so a device test or a person starts from a known inbox. The body
and scoping are the same as mark read (`ids`, `all` or a filter is required; 400 `invalid_input` otherwise; unknown keys
are refused). Each call is one `UPDATE … SET deleted_at WHERE user_id = <caller> AND deleted_at IS NULL AND <ids> AND
<filters>`: another person's ids match nothing and the count is `0`, never an error. Archived items leave the list, the
`unread_count` and the summary; the notification's subject (order, approval) is untouched. Unresolved action-required
items (a pending approval) are skipped unless `include_action_required: true`, so a bulk archive never hides a pending
decision; approvals stay in `GET /approvals`. Repeating a call archives nothing more (idempotent). There is no unarchive.
Human-only inbox route (a person's own account data, not a business capability): no MCP tool and no coverage entry.

### Summary

```
GET /sedra/app/notifications/summary?group_by=specialist|tenant&tenant_id=<id|account>     (group_by default specialist; tenant_id optional)
```

```
{
  group_by: "specialist" | "tenant",
  groups: [
    { key: "<specialist key>|general", unread: n, requires_action: n }                    // group_by=specialist
    { key: "<tenant_id>|account", tenant_id: string | null, unread: n, requires_action: n }  // group_by=tenant
  ],
  totals: { unread: n, requires_action: n }
}
```

How the summary is built:
- It lists only groups that have unread notifications or open actions.
- Groups are sorted by `requires_action` descending, then by `unread` descending.
- A notification counts towards `requires_action` while it requires action and is unresolved, whether or not it has
  been read.
- Any other `group_by` value fails with 400.
- `tenant_id` (optional, additive) scopes the counts to one business for the caller's own rows (`account` = account-level), like the list's `tenant_id`. An unknown or foreign id gives empty totals, not an error. Without it nothing changes.
- The summary is one grouped query over the caller's unread or action-required rows. It uses the index
  `(user_id, read_at)`.

### Push (APNs) payload

```
{
  aps: { alert: { title, body }, sound: "default", "thread-id": "<tenant_id or 'account'>.<specialist key or 'general'>" },
  ...data,                 // type, ids, deep_link, route, specialist, sender {…}, target {…}
  tenant_id: string | null,
  severity, requires_action
}
```

Size: APNs rejects payloads over 4 KB, so Core keeps the JSON at or under 3,800 bytes:
- First it drops the optional `sender.role` and `sender.name` (`key`, `display_name`, `avatar_ref` and
  `specialist_id` stay).
- Then it shortens the body, and if that is not enough, the title. Text is cut on whole code points and ends with "…".
- The inbox entry always keeps the full title and body.

Some examples of `thread-id`:
- `ten_01J….finance` for an approval in a business
- `ten_01J….sales` for an order
- `account.general` for an account security alert
- `account.manager` for a seller application sent to platform admins

### Prominence

Core derives `severity` and `requires_action` from the type when it creates the notification. A caller can
override either value by passing `severity` or `requires_action` to `notifyUsers`.

| Type | severity | requires_action |
| --- | --- | --- |
| `approval` | info | **true** until the approval is approved, rejected or expired |
| `api_client_consent` | info | **true** until this business's owners approve or reject the credential request, or it expires |
| `verification_review` (platform admins) | info | **true** until a reviewer approves, rejects, requests information, suspends, revokes or reinstates |
| `application` with `event: "created"` (platform admins) | info | **true** until the application is decided |
| `business_verification` with `status: "info_required"` | warning | **true** until the owner resubmits |
| `business_verification` with `status: "suspended"` or `"revoked"` | **critical** | false |
| `business_verification` with `status: "expiring_soon"`, `"expired"` or `"rejected"` | warning | false |
| `account_security` | **critical** | false |
| `platform_alert` | **critical** | false |
| `qa_monitoring` | warning | false |
| `website_schedule` (scheduled website publish) | info when published; warning when void (`reason: "snapshot_changed"`); **critical** when failed | false |
| `website_status` (website taken offline or brought back) | warning when `event: "unpublished"`; info when `"republished"` | false |
| `campaign` with `status: "failed"` | **critical** | **true** until a person retries, edits or cancels the campaign |
| `campaign` with `status: "reverted_to_draft"` | warning | false |
| `campaign_opportunity` with `status: "open"` | info | **true** until the opportunity is converted, dismissed or expires |
| `campaign_opportunity` with `status: "reminder"` | warning | **true** until the opportunity is converted or dismissed; for a converted one (`campaign_id` set), until the campaign is scheduled or cancelled |
| `customer_request` | info | **true** until a person reviews, accepts, declines or resolves the request (or cancels the order) |
| `conversation` (Helpdesk, business members with `support.view`, specialist `support`; kinds `conversation.new`, `conversation.message`, `conversation.handoff`, `conversation.escalated`) | info | **true** for `conversation.new` and `conversation.handoff` until the conversation is read; false otherwise |
| `helpdesk_admin` (Helpdesk, Sedra administration; also `conversation.escalated` for escalated customer conversations) | info | **true** for `conversation.new` and `conversation.escalated` until the conversation is read; false otherwise |
| every other type | info | false |

### Clearing requires_action

When the underlying decision is resolved, Core clears `requires_action` and sets `action_resolved_at` on every
related notification, for every recipient. The list then returns `requires_action: false`. The decisions are
resolved in these places:
- Approvals:
  - `decideApproval`, on approve, reject, or a late decision that finds the approval expired or already decided
  - the `expire-approvals` job
- Credential consent: `approveRequest`, `rejectRequest`, and request expiry. A rejected expansion clears the
  notification for every business that was asked.
- Business verification:
  - `adminDecide` clears the review for platform admins.
  - `submitVerification` clears the information request for the owners.
- Seller applications: the application decide route.
- Campaigns (D5): `retryCampaign`, `updateCampaign` and `cancelCampaign` clear a failed campaign's notification (`campaign:<id>`).
- Campaign opportunities (D6): `convertOpportunity`, `dismissOpportunity` and expiry clear `campaign_opportunity:<id>`;
  `scheduleCampaign` and `cancelCampaign` (and expiry after the event) clear a converted opportunity's reminder
  (`campaign_schedule:<campaign id>`).
- Customer requests (D1): any status change made by a person (`orders.customer_requests.update` to in_review, `decide`, or `orders.cancel`) clears `customer_request:<id>`. A change by an AI assistant does not.

Clearing is best-effort. It never fails the decision itself.

### Targets per type

`target` tells the app what to open. The existing `deep_link` and `route` are kept where they were already sent.

| Type | target.kind | target.id | Existing deep_link / route |
| --- | --- | --- | --- |
| `approval` | `approval` | approval id | none |
| `order` | `order` | order id | none |
| `booking` | `booking` | booking id | none |
| `application` | `application` | application id | none |
| `business_review` | `business_review` | review id | `sedra://business/{t}/workspace/reviews/{id}`, `business.workspace.review` |
| `onboarding` | `business_setup` | tenant id | `sedra://business/{t}/setup`, `business.setup` |
| `api_client_consent` | `api_client_request` | API client id | route `business.api_clients` |
| `ai_connection` | `ai_connections` | tenant id | `sedra://business/{t}/ai`, `business.ai` |
| `business_verification` | `business_verification` | tenant id | `sedra://business/{t}/verification`, `business.verification` |
| `verification_review` | `admin_verification` | tenant id | `sedra://admin/verifications/{t}`, `admin.verification` |
| `account_security` | `account_security` | null | none |
| `platform_alert` | `platform_alert` | alert name | none |
| `qa_monitoring` | `qa_monitoring` | null | none |
| `website_schedule` | `website` | tenant id | none (`data.schedule_id`, `data.reason`) |
| `website_status` | `website` | tenant id | none (`data.event`, `data.version`, `data.schedule_id` when a schedule was voided) |
| `campaign` (sender `marketing`) | `campaign` | campaign id | none |
| `campaign_opportunity` (sender `marketing`; D6: at creation and a day-before reminder at 10:00 business time) | `campaign_opportunity` | opportunity id | none |
| `workforce` (sender: the skill's specialist; Living Workforce, behind `SEDRA_LIVING_WORKFORCE`) | `inbox` | null | `sedra://business/{t}/workforce/{role key}`, `business.workforce.specialist` |
| `customer_request` (sender `sales` for cancellations, `support` for returns) | `customer_request` | request id | none (`data.order_id`, `data.kind`, `data.sender_role`, `data.text.{en,ar}`) |
| `general` and unknown types | `inbox` | null | none |

The app should treat an unknown `target.kind` as `inbox`.

### Sender per type

`data.specialist` and `data.sender.key` come from the specialist registry (`office.ts`):
- `order` and `booking` come from `sales`.
- `customer_request` comes from the assigned role: `sales` for a cancellation, `support` for a return. It is sent once per request, in the business's default language, with both languages in `data.text`; contract `docs/contracts/customer-requests.md`.
- `business_review`, `application` and `onboarding` come from `manager`.
- `approval` is routed by capability (`specialistForCapability`): refunds and payments go to `finance`, catalog and
  price to `inventory`, website and promotions to `marketing`, orders and bookings to `sales`, customers and support
  to `support`, and anything else to `manager`.
- `workforce` comes from the specialist that owns the skill. It is sent as `data.specialist` and `data.sender_role`
  (the role key), so the app shows the merchant-set name and look from the identity endpoint. `data.i18n` carries the
  title and body in English and Arabic; the stored title and body are in the recipient's profile language. Its
  preference category is `workforce` ("Specialist updates"). See docs/living-workforce-engine.md.
- Every other type has the sender `general` (Sedra).

### Storage

`foulad_app_notification` adds these columns:
- `specialist`
- `severity` (default `info`)
- `requires_action` (default false)
- `action_resolved_at`
- `action_ref` (internal and never returned, for example `approval:apr_…`)

It also adds the indexes `(user_id, read_at)` and a partial index on `action_ref`. The single-column `user_id` index
is dropped, because the composite index serves every lookup by `user_id`.

The migration was generated with `medusa db:generate`. The run-once migration script
`notification-specialist-backfill` copies `data.specialist` into the new column for older rows.
