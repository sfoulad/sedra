# Sedra Support: research, architecture and proposed business rules

Status: proposal for owner approval (2026-11-29). Nothing here is implemented yet. Escalation policies need owner
decisions first (section 5).

## 1. Research

| Option | What it is | Fit |
| --- | --- | --- |
| **Mercur** (mercurjs/mercur, MIT, Medusa-based marketplace) | Buyer–vendor chat is **TalkJS**: a hosted chat SaaS embedded in the Next.js storefront (`TalkJsProvider`, `ChatBox`, `MessageButton`). The backend has no messaging data model. | Not usable. TalkJS is a paid service in production, and its conversations live outside Sedra (no tenant isolation, audit, MCP or native app API). |
| **Chatwoot** (open source, self-hosted) | Full helpdesk: inboxes, conversations, agents. | Too heavy for the PoC. It needs another always-on service (Rails, Postgres, Redis, Sidekiq), which is extra Railway cost, and has its own user and tenant model next to Sedra identity. |
| Zammad / FreeScout / osTicket | Self-hosted helpdesks | Same problems as Chatwoot, plus PHP or Ruby stacks. |
| Medusa core | Order changes, returns, claims, notifications | No tickets or messaging. Return and claim workflows stay the source for those operations. |

**Recommendation:** a native `foulad_support` module of three tables, built on what already exists:
- Sedra identity: merchant users, app sessions and shopper accounts
- tenancy
- notifications (APNs and the inbox)
- the audit log
- the capability pipeline (MCP)
- the private-attachment pattern used for verification documents and receipts

No new service and no paid dependency.

## 2. Scope

1. **Merchant → Platform Admin tickets:** business support, billing, verification, technical issues.
2. **Customer → merchant inquiries:** about an order, booking, product or the store in general.
3. **Customer escalation → Platform Admin:** when a merchant inquiry is unresolved (rules in section 5).

Customer cancel and return requests on orders, which exist today in `order.metadata.customer_requests`, stay a
separate, structured operation. A support thread can link to them, but never replaces cancel, return or refund decisions. Since D1 they are tracked and notified (`orders.customer_requests.*`, contracts/customer-requests.md).

## 3. Data model (module `foulad_support`)

- **SupportThread**:
  - `id`, `kind` (merchant_to_platform, customer_to_merchant), `tenant_id` (always set; it is the business the thread concerns)
  - `customer_id` (customer threads), `opened_by {type: user|customer, id}`
  - `subject`, `category` (configurable list), `status` (open, awaiting_merchant, awaiting_customer, awaiting_platform, resolved, closed), `priority`
  - `links[]` (`{type: order|booking|product|verification|invoice, id}`, each checked to belong to `tenant_id` and, for customers, to that customer)
  - `escalated_at`, `escalation_reason`, `assigned_to` (platform user or merchant user), `last_message_at`, `sla_due_at`
  - `channel` (app, storefront, mcp, email)
- **SupportMessage**:
  - `id`, `thread_id`, `tenant_id`, `author {type: customer|merchant_user|platform_admin|ai_assistant|system, id, display_name}`
  - `visibility` (`public`, or `internal`: notes visible only to the merchant team or the platform)
  - `body` (plain text, maximum length), `attachments[]`, `created_at`, `edited_at` (edits keep history)
- **SupportAttachment**: private and encrypted, served through 5-minute links (the same pattern as verification documents).
- Every state change is also written to the existing audit log.

## 4. API, apps and MCP

- **Customer** (`/sedra/customer/support/*`, shopper token):
  - open an inquiry to a store, optionally linked to their own order or booking
  - list and read their threads
  - reply
  - escalate (when the rules allow)
  - close
- **Merchant** (`/sedra/app/businesses/{t}/support/*`, permission `support.respond`, default role operator): an inbox of customer threads for the business, reply, internal notes, assign, resolve, and link to orders.
- **Merchant → platform** (`/sedra/app/businesses/{t}/support/platform-tickets`): open and follow tickets to Sedra.
- **Platform Admin** (`/sedra/app/admin/support/*`): queue of merchant tickets and escalations, with search, filters, counts, assignment, decisions and audit.
- **Notifications:** new message, waiting on you, escalated, resolved. Each deep-links (`sedra://business/{t}/support/{thread}`, `sedra://admin/support/{thread}`), with email for shoppers when an email provider is configured.
- **MCP capabilities:**
  - read: `support.threads.list` and `support.threads.get`, contact details masked
  - draft replies only: `support.reply.propose`, which creates an approval that a person sends
  - human-only: escalation, closing customer threads, and anything sent to a customer without approval
- **Isolation:** every query is scoped by `tenant_id`. Customers see only their own threads. Internal notes are never returned to customers.

## 5. Proposed business rules (owner decisions needed)

These are proposals only. Every value is a decision for you, not a choice I've made.

| Rule | Options to decide |
| --- | --- |
| Who can escalate a customer inquiry to Platform Admin | the customer only / the merchant too / both |
| When escalation becomes available | after N hours without a merchant reply (N = ?) / after the merchant marks it resolved and the customer disagrees / any time for certain categories (payment, safety, fraud) |
| What Platform Admin can do on an escalation | advise only / instruct the merchant / record a decision (no automatic refunds; money stays with the existing refund operations) |
| Response-time targets (SLA) shown to merchants | values per priority, or none for the PoC |
| Categories | list for customers and for merchants |
| Attachments | allowed types and size (proposal: PDF/JPEG/PNG up to 5 MB, like verification documents) |
| Retention | how long closed threads and attachments are kept |
| Abuse controls | rate limits per customer and per store; blocking a customer from messaging a store |
| AI assistance | AI may draft merchant replies (approval required) — yes/no |

## 6. Delivery plan once approved

1. Module, permissions, customer and merchant inquiry API, notifications, and MCP read and draft capabilities, with
   an acceptance suite covering isolation, internal notes, private attachments and audit.
2. Merchant → platform tickets and the Platform Admin queue.
3. Escalation, implemented exactly as the rules in section 5 are approved.
4. Contracts for Sedra Apple (customer and merchant screens) and the developer portal.
