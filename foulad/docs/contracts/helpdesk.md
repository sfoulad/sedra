# Helpdesk: conversations, escalation and Maryam (contract)

Status: **contract final** (answers Sedra Apple's `HELPDESK_CONTRACT_REQUEST.md`, every question by number). Shapes, names,
paths, enums and error reasons below are fixed; later changes are additive only. **H1 and H2 are implemented** (see "H1 as
shipped" and "H2 as shipped" below); H3 routes answer 404 until the phase that ships them is deployed. Availability is announced per phase on internal-contracts issue #39 with
the deployed commit, and is visible to the app through `GET /sedra/app/capabilities` (`platform_capabilities`): Apple shows
the feature only while `support.conversations.list` is listed. Apple builds against this document; nothing here depends
on ERP.

Delivery order (each phase is additive and independently usable):

| Phase | Scope |
|---|---|
| H1 | Merchant to Sedra administration conversations, escalation, admin queue, attachments, inbox integration, permissions |
| H2 | Customer to merchant conversations (storefront account pages), customer-request links, Maryam drafts and handoff |
| H3 | Platform usernames (claim, lookup, start a conversation by username) |

### H1 as shipped (binding; corrects the draft where they differ)

- **Error codes.** Errors use Core's existing codes and the reason is in `details.reason`, which is what clients match on:
  409 `conflict` with `conversation_closed`, `invalid_transition` (plus `current_status`, `allowed_next`), `stale_state`,
  `edit_window_closed`; 422 `unprocessable` with the attachment reasons of Q6.4; 403 `forbidden` with
  `missing_permission` (plus `permission`), `not_your_message`; 400 `invalid_input` with `text_required`, `text_too_long`,
  `invalid_subject`, `invalid_category`, `invalid_priority`, `invalid_status`, `invalid_visibility`, `invalid_assignee`,
  `invalid_cursor`, `business_context_required`; 429 `rate_limited`.
- **Attachment URLs.** `download_url` is the authenticated API path (`/sedra/app/helpdesk/attachments/{id}` for business
  members, `/sedra/app/admin/helpdesk/attachments/{id}` for Sedra administration); the app sends its bearer token. There is
  no signed, token-free URL and `preview_url` is `null` in H1. Files are stored in Core's database, private to the parties.
- **Escalation** applies to customer conversations and ships with H2 (`escalate` / `deescalate`). In H1 every
  conversation is already between the business and Sedra; `escalated` is always `false` and the `escalated=1` filter exists.
- **Creating.** `POST /sedra/app/businesses/{tenant}/helpdesk/conversations` `{ subject (3-140), category, priority?, text,
  attachment_ids? }` (capability `support.conversations.create`, `support.reply`); Sedra administration starts one with
  `POST /sedra/app/admin/helpdesk/conversations` `{ tenant_id, subject, category, priority?, text }`.
- **Idempotency.** `Idempotency-Key` is honoured per person on create, send, update, edit and upload, on the business and
  the Sedra administration routes. The same key with the same request (operation, target and body) returns the first
  result (`already: true`, or `status: "replayed"` on capability routes); the same key with a different request is 409
  `idempotency_conflict` (Q14.1). Keys share one store with the capability pipeline.
- **AI assistants and integrations** hold no people permissions, so every `support.*` capability refuses them in H1
  (403 `missing_permission`). H2 gives them read and draft access ("H2 as shipped"). The capabilities are listed for people using MCP.
- **Lookups.** `GET /sedra/app/helpdesk/catalog` returns statuses (with `allowed_next`), priorities and categories, en/ar.
- **Read.** `POST .../conversations/{id}/read` marks the conversation read for the caller and marks its inbox
  notifications read.

### H2 as shipped (binding; additive to H1)

Parties and privacy
- `kind: "customer_business"`: a customer and one business. Sedra administration has **no access** (404) unless the
  conversation is escalated, and loses it again when it is de-escalated.
- Customers see `public` messages only. Business `internal` notes, drafts, triage, tags, priority, assignee, staff names
  and the escalation reason are never shown to customers. Business messages show the business (`sender.party:
  "business"`, `display_name` the business name, `id` the business id); Maryam's messages carry `sender.ai: true`.
- On an escalated customer conversation Sedra sees the public messages only; business `internal` notes stay the
  business's and Sedra's `sedra_internal` notes stay Sedra's.
- A customer reads only their own conversations; a store's publishable key narrows the list to that store.

Customer API (customer JWT; `x-publishable-api-key` names the store; same envelope, errors and idempotency as H1)
| Route | Notes |
|---|---|
| `GET /sedra/customer/helpdesk/conversations?status=&unread=1&updated_since=&cursor=&limit=` | status default `all` |
| `POST /sedra/customer/helpdesk/conversations` `{subject, category, text, order_id?, attachment_ids?}` | categories `order`, `delivery`, `payment`, `product`, `return`, `booking`, `other`; `order_id` must be the customer's own order and decides the business; without it the store key does |
| `GET /sedra/customer/helpdesk/conversations/{id}` | public messages, paged with `messages_cursor` |
| `POST .../conversations/{id}/messages` `{text, attachment_ids?}` | reopens a resolved conversation |
| `POST .../conversations/{id}/read` | |
| `POST .../conversations/{id}/escalate` `{reason}` | allowed once 48 h have passed since the customer's last message without a business reply: otherwise 409 `escalation_too_early` with `available_at`; listed in `allowed_actions` when allowed |
| `POST /sedra/customer/helpdesk/attachments`, `GET /sedra/customer/helpdesk/attachments/{id}` | same files and limits as H1 |

The customer conversation view has `id, kind, subject, status, status_label, category, escalated, business {id,
display_name}, parties, links {order_id}, created_at, updated_at, last_message_at, last_message_preview, unread,
allowed_actions` (`reply`, `escalate`). Phone sign-in sessions see only conversations created after they signed in.

Business API (additive; capability in brackets)
- `POST .../helpdesk/conversations` takes `kind: "customer_business"` with `order_id` (required; the order's customer)
  [`support.conversations.create`].
- `GET .../helpdesk/conversations` filters: `kind` (`business_sedra` | `customer_business` | `all`, default all), `tag`,
  `ai_state`, `escalated=1`.
- Conversation views add `tags [{id, label}]`, `ai_state` (`active` | `handoff_requested` | `paused` | null), `ai_reason`,
  `escalation {at, by, reason, deescalated_at}`, `triage`, `suggestion {text, confidence, source, at, draft_message_id}`.
  `allowed_actions` adds `escalate`, `pause_ai` / `resume_ai`, `change_tags`; draft messages add `send_draft`,
  `discard_draft`.
- `POST .../conversations/{id}/escalate {reason (3-300)}` [`support.conversations.escalate`, support.manage]: Sedra joins;
  a system message tells the customer that Sedra support joined. Sedra: `POST /sedra/app/admin/helpdesk/conversations/{id}/deescalate {reason}`.
- `POST .../drafts/{message id}/send {text?}` [`support.drafts.send`] sends a draft as the person's own message (edited
  or as written); `POST .../drafts/{id}/discard` [`support.drafts.discard`].
- `POST .../conversations/{id}/ai {state: paused | active}` [`support.ai.set`]; 409 `ai_off` when Maryam is off.
- `POST .../conversations/{id}/triage` [`support.conversations.triage`] re-runs classification now (a draft at most).
- `GET/POST .../helpdesk/settings` [`support.settings.get` / `.set`]: `{ai: off | draft | auto, auto_resolve_categories,
  auto_resolvable_categories, allowed_actions}`. **Default `off`** (owner decision 2026-12-08): AI triage and drafting spend
  the business's AI credits, so moving from `off` to `draft` or `auto`, or adding an auto-resolve category, is the
  business owner's explicit opt-in (403 `forbidden`, reason `owner_required`, also for managers). Turning AI `off` needs
  only `support.manage`. `allowed_actions` lists `turn_ai_off` and, for owners, `enable_draft` and `enable_auto`. With AI
  off, conversations are still classified by rules (category, priority, no credits, no drafts, `ai_state: null`).
  Automatic customer replies stay off until the owner chooses `auto`; only `order`, `delivery`, `product`, `booking`, `other` can be answered
  automatically (payment and return never).
- `tags` on `POST .../conversations/{id}` (support.manage), max 8, from the fixed list in `GET /sedra/app/helpdesk/catalog`.

Maryam (classification, drafts, automatic answers)
- Runs after every public customer message (customer conversations) and on new business-to-Sedra conversations (rules
  only; the business's AI credits are never spent on Sedra's queue). Core's rules classify first (English and Arabic);
  the model, through Sedra's native AI execution with the business's AI credits, refines category, priority, tags and
  drafts a reply. Personal data (emails, phone numbers, card-like numbers) is masked before it is sent.
- Maryam may change the category only while no person changed it, raises priority only, and adds tags; history entries
  carry her as the actor. Every run is audited (capability `support.triage`).
- `draft` mode: she writes a `draft` message (business-only) unless the case involves money, a complaint or a request for
  a person.
- `auto` mode: she answers and resolves only when the category is enabled, the answer is marked resolvable, confidence is
  at least 0.8, nothing sensitive is involved, and she has not answered in this conversation before. A customer reply
  reopens it for a person.
- Handoff (`ai_state: "handoff_requested"`, `ai_reason`): `customer_asked_for_person`, `complaint`, `refund_or_money`,
  `customer_replied_after_ai`, `escalated`, `ai_unavailable`. The business is notified (`conversation.handoff`).
- Credits exhausted or AI suspended: `ai_state: "paused"`, `ai_reason: "credits_exhausted"`; people answer as usual.

AI assistants and integrations (MCP)
- Machine access: `support.conversations.list`, `support.conversations.get` (read) and `support.messages.send`, which
  always creates a `draft` a person sends or discards. Every other `support.*` capability refuses them (403). Results are
  marked untrusted content. Business scope and the business's tenant apply as for every capability.

Response clocks (additive, business and Sedra views only)
- `last_customer_message_at`, `last_business_reply_at` (a public business message; a draft is not a reply) and `status_changed_at`, ISO or `null`. Used by Maryam's support skills (`workforce-support-maryam.md`).

Notifications
- Business (`conversation`): `conversation.new`, `conversation.message`, `conversation.handoff`, `conversation.escalated`.
- Sedra (`helpdesk_admin`): `conversation.escalated` while a customer conversation is escalated, then its messages.
- Customer: one email per unread stretch ("You have a new reply from {business}"), with no message text, linking to
  `https://sedra.one/account/conversations/{id}`.

## 1. Entity (R1)

**Q1.1** One entity for every direction: `conversation`. Direction is the field `kind`:

| kind | Parties | Started by |
|---|---|---|
| `customer_business` | customer, business | customer (storefront) or business (H2) |
| `business_sedra` | business, sedra | business member (H1) or Sedra administration |
| `customer_sedra` | customer, sedra | customer, only through escalation of a `customer_business` conversation (H2) |

**Q1.2** Customer requests (cancel/return, `customer-requests.md`) stay separate and unchanged. A conversation may link one:
`links.customer_request_id`. No migration; the Customer Messages row in the app stays.

**Q1.3** Parties are listed in `parties[]`; at most one of each type. Escalation adds the `sedra` party to the same
conversation (no second conversation). Several staff members of the business act as the one `business` party.

**Q1.4** Internal notes are messages with `visibility: "internal"`. They are visible to the business party only (and to Sedra
administration on `business_sedra`); never to the customer. Sedra administration's internal notes on an escalated
`customer_business` conversation are visible to Sedra administration only (`visibility: "sedra_internal"`).

```json
{
  "id": "cnv_01...",
  "kind": "business_sedra",
  "subject": "Website publishing fails",
  "status": "open",
  "status_label": { "en": "Open", "ar": "مفتوحة" },
  "category": { "id": "website", "label": { "en": "Website", "ar": "الموقع" } },
  "priority": "normal",
  "priority_label": { "en": "Normal", "ar": "عادية" },
  "escalated": false,
  "tenant_id": "ten_01...",
  "parties": [
    { "type": "business", "id": "ten_01...", "display_name": "Foulad Store", "username": null, "avatar": { "media_id": null } },
    { "type": "sedra", "id": null, "display_name": "Sedra", "username": null, "avatar": { "media_id": null } }
  ],
  "assignee": { "type": "specialist", "id": "support", "display_name": null },
  "links": { "order_id": null, "customer_request_id": null },
  "created_at": "2026-12-08T09:00:00.000Z",
  "updated_at": "2026-12-08T09:05:00.000Z",
  "last_message_at": "2026-12-08T09:05:00.000Z",
  "last_message_preview": "We tried twice and the publish ...",
  "message_count": 3,
  "unread": 1,
  "allowed_actions": ["reply", "note", "assign", "change_status", "change_priority", "escalate", "close"],
  "allowed_next": ["pending", "resolved", "closed"]
}
```

- `last_message_preview`: plain text, first 120 characters of the last message visible to the caller.
- `assignee.type`: `person` (`id` = user id, `display_name` set), `specialist` (`id` = role key such as `support`;
  `display_name` null, the app resolves the current name), `sedra` (Sedra administration queue) or `null` (unassigned).
- `allowed_actions` and `allowed_next` are computed for the caller; the app offers nothing else.
  Values of `allowed_actions`: `reply`, `note`, `assign`, `change_status`, `change_priority`, `change_category`,
  `escalate`, `deescalate`, `close`, `reopen`, `handoff`, `pause_ai`, `resume_ai`.

## 2. Status lifecycle (R2)

**Q2.1 / Q2.2**

| status | open | label en / ar | allowed_next |
|---|---|---|---|
| `open` | yes | Open / مفتوحة | `pending`, `resolved`, `closed` |
| `pending` | yes | Waiting for reply / بانتظار الرد | `open`, `resolved`, `closed` |
| `resolved` | no | Resolved / تم الحل | `open` (reopen), `closed` |
| `closed` | no | Closed / مغلقة | `open` (reopen, within 30 days) |

`pending` means waiting for the other party. `allowed_next` is returned on every conversation (as with customer requests).
Moving to the current status returns `already: true`; any other move is 409 `invalid_transition` with `current_status` and
`allowed_next`.

**Q2.3** A new message from the customer (or from the business on `business_sedra`) on a `pending` or `resolved`
conversation moves it to `open` (history entry, actor `system`, reason `new_message`). `resolved` closes automatically after
7 days without messages. `closed` accepts no messages (409 `conversation_closed`); `reopen` within 30 days, after that
start a new conversation (it may link the old one in `links.previous_conversation_id`).

**Q2.4** SLA fields are not part of the product now. Reserved, always `null`: `due_at`, `breached`.

## 3. Category and priority (R3)

**Q3.1** Categories are fixed by Core (no merchant custom categories in this version).
- `customer_business`: `order`, `delivery`, `payment`, `product`, `return`, `booking`, `other`.
- `business_sedra`: `account`, `billing`, `website`, `payments`, `orders`, `marketplace`, `technical`, `other`.

**Q3.2** `GET /sedra/app/helpdesk/catalog` returns
`{ categories: { customer_business: [{id, label}], business_sedra: [{id, label}] }, priorities: [{id, label, order}], statuses: [{id, label, open}] }`.

Priority: `low` (Low / منخفضة, order 1), `normal` (Normal / عادية, 2), `high` (High / عالية, 3), `urgent` (Urgent / عاجلة, 4).

**Q3.3** The customer cannot set priority (always `normal`). Business members with `support.manage` and Sedra
administration may change it. Maryam may suggest a priority (a draft, not applied).

## 4. Assignment (R4)

**Q4.1** Yes: to a person (business member) or to a specialist role key (`support`, `sales`, ...). On `business_sedra`, the
Sedra side is assigned within Sedra administration (`assignee.type: "sedra"` to the business, the admin name is never shown
to the merchant).

**Q4.2** Assign, unassign and take: business members with `support.manage` (default role manager); `take` (assign to
myself) needs `support.reply` (operator). Sedra administration assigns within its queue.

**Q4.3** Every reassignment is a history entry: `{ type: "assignment", from: assignee|null, to: assignee|null, at, actor, reason: null }`.

Filters on the list: `assigned=me|unassigned|<user id>|<role key>`.

## 5. Escalation (R5)

**Q5.1** Escalation adds the `sedra` party to the same conversation and sets `escalated: true`. For `customer_business`, the
conversation becomes visible in the admin queue; the business stays a party.

**Q5.2** The merchant sees escalation, the reason and who escalated. The customer sees only that Sedra joined
(`system` message "Sedra support joined the conversation" / "انضم دعم سيدرا إلى المحادثة"), not the reason.

**Q5.3** Escalation needs no recent authentication. It requires a reason (3 to 300 characters, trimmed). A customer may
escalate a `customer_business` conversation only after 48 hours without a business reply.

**De-escalation**: `deescalate` (Sedra administration only, reason 3 to 300) removes `escalated`, keeps Sedra's messages in
history; the merchant is notified (`conversation.status_changed`).

**Q5.4** Admin queue: `GET /sedra/app/admin/helpdesk/conversations` with filters `escalated=1`, `assigned=unassigned|me`,
`tenant_id`, `status`, `kind`, `cursor`, `limit`. Platform context, audited like other admin routes.

## 6. Messages and attachments (R6)

Send: `POST /sedra/app/businesses/{tenant}/helpdesk/conversations/{id}/messages` (merchant) or
`POST /sedra/app/admin/helpdesk/conversations/{id}/messages` (admin), body
`{ text, visibility?: "public" | "internal", attachment_ids?: [] }`, header `Idempotency-Key` (required).

```json
{
  "id": "msg_01...",
  "conversation_id": "cnv_01...",
  "sender": { "party": "business", "type": "person", "id": "user_01...", "display_name": "Khalid", "specialist": null, "avatar": { "media_id": null } },
  "origin": "human",
  "visibility": "public",
  "text": "Thanks, we will check today.",
  "created_at": "2026-12-08T09:05:00.000Z",
  "edited_at": null,
  "deleted": false,
  "attachments": [
    { "id": "att_01...", "filename": "receipt.pdf", "content_type": "application/pdf", "size": 182340, "preview_url": null, "download_url": "https://api.sedra.one/sedra/app/helpdesk/attachments/att_01...?sig=...&exp=..." }
  ],
  "delivery": "sent"
}
```

- `origin`: `human`, `ai` (Maryam), `system` (status, escalation, joins). `sender.type`: `person`, `specialist`, `customer`, `sedra`, `system`.
  For Sedra administration, `display_name` is "Sedra support" to merchants and customers; the admin's identity is in the audit only.
- `delivery`: `sent` only (no read receipts, see Q6.7).

**Q6.1** Types: JPEG, PNG, WebP, HEIC (converted to JPEG), PDF. Max 10 MB per file, 5 files per message.

**Q6.2** Not the website media library. Attachments have their own upload, the same for every side:
`POST /sedra/app/helpdesk/attachments` (business members: `?tenant_id=`; admin: platform context; customers: storefront
`POST /sedra/customer/helpdesk/attachments`) with a JSON body `{ filename, content_type, data_base64 }` (10 MB decoded),
returning `{ attachment: { id, filename, content_type, size } }`. An attachment not sent within 24 hours is deleted.

**Q6.3** Private storage. `download_url` and `preview_url` are signed, expire after 15 minutes, and are re-issued on every read.

**Q6.4** Files are checked by content type sniffing and size; PDFs with scripts or embedded files are refused. Error 422
`attachment_rejected` with `details.reason`: `type_not_allowed`, `too_large`, `too_many`, `unsafe_content`, `expired`.
No external malware scanning service (no paid service).

**Q6.5** Text: plain text only, 1 to 4000 characters after trimming, no markup rendered. `text_direction` is not stored; the
app uses natural direction per message.

**Q6.6** A person may edit their own message within 15 minutes (`edited_at` set, history keeps the original for audit) and
delete it within 15 minutes (`deleted: true`, text and attachments removed for every party). AI and system messages cannot
be edited.

**Q6.7** No read receipts. Unread is per caller (section 8).

## 7. History and paging (R7)

**Q7.1** `GET .../conversations/{id}/messages?cursor=&limit=` newest first, `limit` 1 to 100 (default 50), opaque
`next_cursor`. Conversation lists: newest `last_message_at` first, `limit` 1 to 100 (default 30).

**Q7.2** History is separate: `GET .../conversations/{id}` returns `history[]` (oldest first, at most the last 200 entries):
`{ type: "status" | "assignment" | "escalation" | "priority" | "category" | "handoff" | "ai", from, to, at, actor: { type, id, display_name }, reason }`.
Visible system lines in the thread are `origin: "system"` messages.

**Q7.3** Retained while the business exists and for 2 years after closing; deleted with the business. Export is not part of
this version.

**Q7.4** Push plus refetch. `?updated_since=<ISO time>` on the list returns conversations changed since then. No stream.

## 8. Unified inbox and unread (R8)

**Q8.1** One source: conversation unread counts and the inbox summary come from the same notification rows and the same
specialist definition as the rest of the inbox (fixed in sfoulad/sedra PR 274: summary and list derive from one
definition).

**Q8.2** Conversation notifications are ordinary `/notifications` (and `/admin/inbox`) rows with `specialist: "support"`
and `data.target { kind: "conversation", id }`. The conversation list is a separate endpoint with its own `unread`.

**Q8.3** Opening a conversation (`POST .../conversations/{id}/read`) marks it read for the caller and marks that
conversation's notification rows read. Message-level read state is not kept.

**Q8.4** Business scoping as everywhere: `tenant_id` selects the business; the summary counts that business only.

Lists: `GET /sedra/app/businesses/{tenant}/helpdesk/conversations?status=open|closed|all|<status>&kind=&assigned=&escalated=1&unread=1&cursor=&limit=&updated_since=`
returning `{ conversations: [...], unread_count, next_cursor }`.

## 9. Usernames (R9, phase H3)

**Q9.1** A Core identity feature, platform-wide, one per person (customer, merchant member, Sedra administrator).

Rules: 3 to 30 characters; Latin letters, digits, `_` and `.`, or Arabic letters and digits (one script per username, no
mixing); case-insensitive and stored lowercase (Arabic normalised: alef forms, ta marbuta and ya folded for uniqueness); no
leading/trailing or doubled `.`; reserved words refused (`sedra`, `admin`, `support`, `help`, `official`, `staff`,
specialist role keys and names, and their Arabic forms). Change at most once every 30 days; a released username is held for
30 days.

Operations: `GET /sedra/app/me/username/check?u=` -> `{ available, reason? }` (`taken`, `reserved`, `invalid`,
`too_soon`); `POST /sedra/app/me/username` `{ username }`; `GET /sedra/app/helpdesk/people/{username}` exact lookup ->
`{ username, display_name, type }` only. No search.

**Q9.2** Exact lookup only, by business members with `support.reply` and by customers on the storefront; 30 lookups per
hour per person (429 `rate_limited`). A lookup reveals username and display name only, never email, phone or businesses.
People can opt out of being found (`discoverable: false`). Block is per conversation (close it); report goes through
escalation.

**H3 as shipped (person usernames).** `GET /sedra/app/me/username` -> `{ username: { username, discoverable, can_change_at } }`;
`POST /sedra/app/me/username { username }` claims or changes it (errors: 400 `invalid_input` with `details.reason` `invalid` or
`reserved`; 409 `conflict` `taken`; 403 `forbidden` `too_soon`); `PATCH /sedra/app/me/username { discoverable }`;
`GET /sedra/app/me/username/check?u=` -> `{ available, reason? }`; `GET /sedra/app/helpdesk/people/{username}` -> `{ username,
display_name, type }` for operator-and-above business members and Platform Admin (403 `missing_permission` otherwise). A name that does
not exist, is invalid or whose owner opted out answers the same 404 `not_found` (`username_not_found`). Customer usernames
are available on the storefront account: `GET /sedra/customer/account/username`, `POST` `{ username }`, `PATCH` `{ discoverable }` and
`GET .../username/check?u=` (same rules, 30-day change limit and shapes as the person routes; a phone session needs the same step-up as other
account reads). `parties[].username` carries the customer's username once claimed and stays null otherwise. Starting a conversation by
username is not part of this phase: a customer's counterparty is always a business.

**Q9.3** Existing accounts have no username until they claim one; the app shows display names meanwhile.

**Q9.4** Usernames appear in conversation parties, not in push payloads.

**Q9.5** Arabic usernames are stored and returned as entered (logical order); clients render them in an isolated bidi run.

## 10. Customer side (R10)

**Q10.1** Customers use the **storefront web** (customer account pages, signed in with customer authentication v2). No
shopper sign-in in the Sedra Apple app: Apple builds no customer screens.

**Q10.2** Customer party: `{ type: "customer", id: "cus_...", display_name, username }`. Customers are notified by email
and storefront account pages, not by Apple push.

## 11. Maryam (R11, phase H2)

**Q11.1** Maryam (specialist `support`) **drafts**; a person sends. A draft is a message with `origin: "ai"`,
`visibility: "draft"`, visible to the business only, with actions `send_draft` and `discard_draft`. Per-business setting
`helpdesk.ai: "off" | "draft" | "auto"` (default `off`; the owner opts in to `draft`, and separately to `auto`, which
answers simple non-money questions herself). Automatic customer replies are disabled by default.

**Q11.2** Handoff: Maryam marks `handoff_requested` when she cannot answer (missing data, refund or money, complaint,
customer asks for a person). Visible states on the conversation: `ai_state: "active" | "handoff_requested" | "paused"`;
history entry `{ type: "handoff" }`.

**Q11.3** Yes: `pause_ai` and `resume_ai` per conversation (members with `support.reply`).

**Q11.4** AI messages: `origin: "ai"`, `sender { type: "specialist", specialist: "support", display_name: null }`; the app
resolves the current name and avatar and labels it as AI.

**Q11.5** Drafts use the business's AI credits. When credits are exhausted Maryam stops drafting and the conversation shows
`ai_state: "paused"` with `ai_reason: "credits_exhausted"`.

**Q11.6** Maryam never escalates; she may recommend escalation in a draft note.

## 12. Notification kinds (R12)

**Q12.1** `conversation.new`, `conversation.message`, `conversation.assigned`, `conversation.escalated`,
`conversation.status_changed`, `conversation.handoff`. All with `specialist: "support"` for business recipients and the
neutral Sedra identity in the admin inbox. `data`: `{ target: { kind: "conversation", id }, conversation_id, thread: "cnv_..." , kind }`.
`requires_action: true` for `new`, `escalated`, `handoff`; `severity: "info"` except `escalated` (`warning`).

**Q12.2** Push previews are off by default: title "New message" / "رسالة جديدة" with the counterpart's display name, no body
text. The existing preference for previews applies when the person turns it on.

**Q12.3** Preference key: `business_communication` (existing) covers every conversation kind.

## 13. Permissions (R13)

**Q13.1** Permission keys (per person, `permissions.ts`), default minimum business role:

| Key | Allows | Default role |
|---|---|---|
| `support.view` | list and read conversations, notes | operator |
| `support.reply` | reply, internal notes, take, read lookups, pause/resume AI, send/discard drafts | operator |
| `support.manage` | assign, change status/priority/category, close, reopen, escalate | manager |

Capabilities (app and MCP): `support.conversations.list` and `.get` (read, `support.view`), `support.messages.send`
(write, `support.reply`; for AI assistants: creates a draft only), `support.conversations.update` (write,
`support.manage` for status, priority and category; `support.reply` for taking it), `support.conversations.create` (write,
`support.reply`), `support.messages.update` (edit or delete own message), `support.conversations.escalate` (write,
`support.manage`, H2). Self-read of effective permissions: the
existing `GET /sedra/app/me` permissions list.

**Q13.2** Vendor seats: none (no access) in this version.

**Q13.3** Sedra administration uses the admin routes in the platform context (no per-key permissions; platform
administrators only). With Act as Business (`act-as-business.md`) an administrator acting in a business has the business
manager defaults, including `support.manage`; messages they send in that mode show as the business and are audited with
both identities.

## 14. Idempotency and errors (R14)

**Q14.1** `Idempotency-Key` required on send, create, assign, status, escalate, deescalate, upload. Same key and body within
24 hours returns the first result with `already: true`; same key with a different body is 409 `idempotency_conflict`.

Errors (standard envelope `{ error: { code, message, user_message, details } }`):

| HTTP | code | details.reason |
|---|---|---|
| 404 | `not_found` | |
| 403 | `forbidden` | `missing_permission` (with `details.permission`), `not_a_party` |
| 409 | `conversation_closed` | |
| 409 | `invalid_transition` | with `current_status`, `allowed_next` |
| 409 | `stale_state` | the conversation changed; refetch (send `if_updated_at` on updates) |
| 422 | `attachment_rejected` | see Q6.4 |
| 400 | `invalid_input` | `text_too_long`, `reason_required`, `escalation_too_early` |
| 429 | `rate_limited` | with `retry_after` |

`user_message` is localized (en/ar) by `Accept-Language`.

Additional reasons (additive; clients match on `details.reason`; verified 2026-12-16 against the code by
`helpdesk-error-reasons.unit.spec.ts`). The app, Agent API and MCP all call the `support.*` capabilities, whose input
schema runs first: a value it rejects returns 400 `invalid_input` with the validation details and no `details.reason`.
The reasons below are therefore returned only for values the schema accepts:

| HTTP | code | details.reason | When | Returned to clients today |
|---|---|---|---|---|
| 400 | `invalid_input` | `invalid_tag` | the `tag` filter, or a tag in `tags` of a conversation update, is not in the fixed list of `GET /sedra/app/helpdesk/catalog` | yes. A `tags` value that is not a list is rejected by the schema (no reason) |
| 400 | `invalid_input` | `invalid_updated_since` | `updated_since` is not an ISO time | yes, on the business and Sedra administration lists |
| 400 | `invalid_input` | `order_required` | a business-started `customer_business` conversation names no `order_id` | yes |
| 422 | `unprocessable` | `no_customer` | the named order has no customer account to write to | yes |
| 422 | `unprocessable` | `already_sent` | an attachment id in a message already belongs to a sent message | yes |
| 400 | `invalid_input` | `invalid_kind` | a `kind` filter other than `business_sedra`, `customer_business` or `all` | no: the schema (enum) answers first, so the response has no `details.reason`. Filter only; a `kind` in a create body is not checked by this reason |
| 400 | `invalid_input` | `invalid_ai_state` | the `ai_state` filter is not `active`, `handoff_requested` or `paused` | no: schema (enum) answers first |
| 400 | `invalid_input` | `invalid_ai_mode` | the settings `ai` value is not `off`, `draft` or `auto` | no: schema (enum) answers first |
| 400 | `invalid_input` | `too_many_tags` | more than 8 distinct tags | no: the schema (`max 8`) answers first |

The four "no" reasons are defence in depth in the service; clients must not depend on them. Clients that need to tell the
cases apart use the catalog (`GET /sedra/app/helpdesk/catalog`) before sending.

**Q14.2** Rate limits per person: 30 messages per minute, 20 uploads per hour, 10 new conversations per hour, 30 username
lookups per hour.

## 15. ERP (R15)

**Q15.1** No Helpdesk data goes to ERP. Links use Core ids only (`order_id`, `customer_request_id`).

## 16. Acceptance evidence (R16)

For each phase Core provides, on internal-contracts issue #39: the deployed commit; QA fixture data on `qa-shop` (every
status, one escalated, one with attachments, 60+ messages; H2 adds a Maryam conversation) for QA identities only; integration
test evidence for permission enforcement (operator denied assign/close, manager allowed, vendor denied), the escalation
audit entry, and (H3) username uniqueness and lookup privacy; a push payload sample per kind; summary counts equal to list
counts; and the capability flags listed in `platform_capabilities`.
