# Proposal: Sedra operational email on Cloudflare

Status: **PROPOSAL for owner approval. Documentation only.** Nothing described here has been built or configured. No
DNS record, Email Routing rule, Worker, bucket, database or queue was created or changed while writing it. The
existing `privacy@sedra.one` forwarding stays exactly as it is until the owner approves a cut-over plan (§7).

Update 2026-12-16: the owner approved Cloudflare as the architecture for operational email. That approval is for the
direction only; each phase and decision D1 to D13 in §8 still needs the owner's explicit approval before anything is
built or configured, and **this proposal makes no paid commitment** (see §1, "No paid commitment"). Facts refreshed
against `foulad/main`, PR #49 (sender recommendation, merged), PR #40 (email provider adapter, merged on 2026-11-30)
and PR #51 (Cloudflare audit): Workers Paid is an existing, confirmed plan; Email Sending onboarding, DMARC and the
`sedra.one` DNS state in §2.1 were read on 2026-11-30 and have not been re-read since.

Date: 2026-11-30. Prepared by Sedra-Core from a read-only inventory of the Cloudflare account and the official
Cloudflare documentation listed in §9. Anything not confirmed in those sources is marked **verify**.

Personal addresses are masked (`s***@foulad.com`).

---

## 0. Scope

| | Scope | In this proposal |
| --- | --- | --- |
| **A. Now** | One **centralised, shared email service**, first used for Sedra's **own internal operational email** (`*@sedra.one`) through Sedra's own house tenant. Authorised Claude agents and named people securely monitor and manage the operational addresses through one centralised inbox, with **no mailbox purchases** (no Google Workspace, Microsoft 365 or similar seats). The service is built to be reused by every Foulad business: tenant fields (`tenant_id` on every table and R2 key prefix, §3.14) are the reuse mechanism, so another Foulad business is added as a tenant with its own addresses and grants, not by rebuilding the service. | Yes: everything below |
| **B. Later** | **Merchant-facing email** (businesses on Sedra receiving or sending mail through Sedra). | **No features, no scope.** Only the reuse points in §3.14, so A does not have to be rebuilt for B |

Every component in A is built so that other Foulad businesses and B could reuse it later, but nothing in this proposal adds a merchant feature,
a merchant address, a merchant route or merchant data.

## 1. Executive summary

**Can it be done on Workers Paid with no additional mandatory subscription? Yes, for inbound processing, storage,
queues, agent routing and outbound sending; partially for security.**

- Inbound: Email Routing is free and unlimited on every plan; Email Workers bill as ordinary Workers usage
  ([Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)).
- Outbound: Email Sending is on Workers Paid with **3,000 emails a month included, then $0.35 per 1,000**, to any
  recipient (Workers Free sends only to verified addresses). Email Sending is still labelled **Beta**
  ([Email Service overview](https://developers.cloudflare.com/email-service/)).
- D1, Queues and Durable Objects are inside the Workers Paid allowance. R2 is billed separately but has a free tier
  (10 GB-month, 1M Class A, 10M Class B) that this workload fits in.
- Security is **partial**: Email Routing rejects mail that fails SPF and DKIM, mail that fails the sender's DMARC
  policy, and senders on RBLs, at no cost ([postmaster](https://developers.cloudflare.com/email-routing/postmaster/)).
  It does **not** document spam scoring, attachment scanning, sandboxing or phishing link analysis. Those belong to
  **Cloudflare Email Security** (formerly Area 1), a **separate paid product** with no public price (sales quote,
  **verify**). We do not need it for this proposal: §4 compensates with deterministic controls (no execution,
  allowlisted types, quarantine, human review).

**No paid commitment.** Nothing in this proposal buys, subscribes to or commits to a paid item. Workers Paid is the
existing plan. Any paid item needs the owner's explicit approval first: Workers Paid overage (outbound above 3,000
emails a month, R2 above its free tier, Workers usage above the included allowances), Cloudflare Email Security, Cloudflare
Access beyond its free tier, a third-party malware scanner, extra mailbox seats, and Claude API credits beyond the
product-intelligence budget.

**Expected monthly cost at Sedra's current, very low volume: USD 0 on top of the existing Workers Paid
subscription.** Every component stays inside the included quotas at 100 and 1,000 emails a month, and almost
certainly at 10,000 (§5).

What would cost money beyond that:

1. Outbound above 3,000 emails a month: $0.35 per 1,000. Note: this quota is **per account** and is shared with
   transactional mail (sign-in codes, order notifications) once the PR #40 adapter (merged) is switched to Cloudflare by configuration.
2. R2 above the free tier. The free tier is **per account** and already shared with 9 existing buckets
   (`foulad-os-*`, `foulad-web-*`, `midad-core-*`), so headroom depends on their usage (**verify** in the billing
   dashboard before Phase 1).
3. An optional malware scanner (§4.2): Cloudflare Email Security (quote) or a third-party scanning API (paid).
4. AI drafting: Claude API credits from the product-intelligence budget, only where allowed (§3.8). Phases 1 to 3
   work without any.

## 2. Addresses

### 2.1 Existing inventory (read-only, 2026-11-30)

| Item | Value |
| --- | --- |
| Zone | `sedra.one`, Email Routing enabled, status ready |
| MX | `route1/2/3.mx.cloudflare.net` |
| SPF | `v=spf1 include:_spf.mx.cloudflare.net ~all` |
| DKIM | `cf2024-1._domainkey` |
| DMARC | none (Phase 0 adds `p=none; rua=mailto:dmarc@sedra.one`, approved A2) |
| Active addresses | `privacy@sedra.one` → `s***@foulad.com` (one verified destination) |
| Catch-all | disabled (drop) |
| Email Workers | none |
| Email Sending | not onboarded (public DNS has no `cf-bounce.sedra.one` records) |
| Existing storage on the account | 9 R2 buckets, 7 D1 databases (none for email) |

### 2.2 Proposed address plan

Handling: **Human** = forwarded to the owner (or a named person) and recorded; **Deterministic** = parsed by code,
no AI; **Agent** = becomes a Living Office assignment for a specialist (PR #45 key), with human approval gates.

| Address | Purpose | Handling | Specialist (PR #45) | Approval needed to reply |
| --- | --- | --- | --- | --- |
| `privacy@` | Data protection requests | Human (unchanged forwarding, plus a recorded copy after cut-over) | none | Owner, always |
| `legal@` | Legal notices, contracts | Human | none | Owner, always |
| `security@` | Vulnerability reports | Human; deterministic acknowledgement template | none | Owner, always |
| `abuse@` | Abuse reports about stores or mail | Human, with deterministic parsing of ARF (RFC 5965) reports | none | Owner |
| `postmaster@` | RFC 2142 mailbox | Deterministic (bounces/DSNs), rest to human | none | Owner |
| `dmarc@` | DMARC aggregate (rua) reports | Deterministic only; owner forward stays as approved in A2 | none | never replies |
| `billing@` | Sedra subscription and payout questions | Agent + human | `finance` | Owner (financial) |
| `support@` | Merchant and customer support | Agent | `support` | Owner for anything touching privacy, legal, money or security; otherwise the support specialist's approval threshold |
| `sales@` | Prospects, partnerships | Agent | `sales` | Person (manager) |
| `marketing@` | Press, campaigns | Agent | `marketing` | Person (manager) |
| `finance@` | Invoices from suppliers, receipts | Agent + human | `finance` | Owner (financial) |
| `inventory@` | Supplier stock and delivery mail | Agent | `inventory` | Person (manager) |
| `office@` | General enquiries, triage | Agent | `manager` | Person (manager) |

Notes:
- Role addresses (`privacy@`, `legal@`, `security@`, `abuse@`, `postmaster@`, `dmarc@`) never go to an agent.
- The catch-all stays disabled. Unknown local parts are rejected, not delivered.
- PR #45 specialists are **per business** (tenant-scoped). Using them for Sedra's own mail needs Sedra's own business
  (a "house" tenant) with the Living Office activated through PR #45's activation checklist. Decision D5.
- 13 addresses is far below the 200 rules per domain limit.

## 3. Architecture

```mermaid
flowchart LR
  S[Sender] -->|SMTP| ER[Email Routing<br/>SPF/DKIM/DMARC + RBL checks]
  ER -->|privacy@ today| OWN[Owner mailbox<br/>s***@foulad.com]
  ER -->|approved addresses| EW[Email Worker<br/>sedra-mail-ingress]
  EW -->|raw MIME, streamed| R2[(R2 private bucket<br/>sedra-mail-raw)]
  EW -->|metadata row| D1[(D1 sedra-mail)]
  EW -->|pointer only| Q[[Queue mail-inbound]]
  EW -->|forward for human addresses| OWN
  Q --> C[Classifier consumer<br/>deterministic]
  C -->|DMARC rua XML| D1
  C -->|bounce/DSN, auto-reply, list mail| D1
  C -->|attachments allowlisted| R2
  C -->|quarantine| R2Q[(R2 quarantine prefix)]
  C -->|work item| API[api.sedra.one<br/>PR #45 contracts:<br/>assignments, approvals, activity]
  API --> LO[Living Office specialists<br/>and people]
  LO -->|sanitised read, drafts| MCP[mcp.sedra.one gateway<br/>scoped email tools]
  MCP --> D1
  LO -->|approved draft| OQ[[Queue mail-outbound]]
  OQ --> OW[Sender Worker<br/>send_email binding]
  OW -->|DKIM-signed, from role address| R[Recipient]
```

### 3.1 Inbound: Email Routing → Email Worker

- One Email Worker (`sedra-mail-ingress`, name proposed) bound to each approved address by an Email Routing rule
  (a rule maps one pattern to one Worker or one destination).
- The handler is small and does no parsing, so it stays inside CPU limits
  ([limits](https://developers.cloudflare.com/email-routing/limits/)):
  1. Read the envelope (`message.from`, `message.to`), `rawSize`, `Message-ID`, `Subject`, `Date`, and the **first**
     `Authentication-Results` header only when it names `mx.cloudflare.net` (the docs say sender-supplied headers are
     not trustworthy and that this header carries the DMARC result:
     [runtime API](https://developers.cloudflare.com/email-routing/email-workers/runtime-api/)).
  2. Size cap per address (for example 10 MiB for agent addresses, 25 MiB platform maximum). Over the cap:
     `message.setReject("Message too large")`.
  3. Stream `message.raw` to R2 with its known length (`rawSize`), key `raw/<yyyy>/<mm>/<uuid>.eml`.
  4. Insert one metadata row in D1 (ids, envelope, auth verdict, size, R2 key, status `received`).
  5. Enqueue `{ id }` only (no content) on `mail-inbound`.
  6. For human addresses, `message.forward(<verified destination>, { "X-Sedra-Mail-Id": id })` (only `X-` headers
     are kept). In the implementation forwarding runs **first** (§7.1), so delivery to people never depends on
     steps 3 to 5.
- Unknown recipients: `setReject`. No auto-reply from the ingress Worker (avoids backscatter).

### 3.2 Storage of raw MIME and attachments: R2

- One private bucket (`sedra-mail-raw`, proposed), no public access, no `r2.dev` URL, no custom domain. Reached only
  through Worker bindings.
- R2 encrypts objects and metadata at rest with AES-256-GCM by default, keys managed by Cloudflare
  ([data security](https://developers.cloudflare.com/r2/reference/data-security/)). Customer-managed keys: **verify**
  (not stated on that page). For privacy and legal mail we can add application-level encryption (AES-GCM with a key
  held as a Worker secret) at no cost; recommended for those two prefixes (D7).
- Prefixes: `raw/`, `att/` (extracted, allowlisted attachments), `quarantine/`. Retention by object lifecycle rules
  per prefix and category (§4.5).

### 3.3 Metadata, threads, classification and audit: D1 (recommended) vs Postgres

Recommendation: **D1 for the email store, Postgres (through PR #45 contracts) only for the work.**

| | D1 `sedra-mail` (recommended) | Sedra backend Postgres |
| --- | --- | --- |
| Coupling | Ingest never depends on Railway or api.sedra.one being up | Every inbound message needs a backend call |
| PII separation | Email bodies and addresses stay out of the commerce database | Mixes operational mail PII with commerce data |
| Backend change | None in Phase 1 (no new tables, no migration, no deploy) | New module, migration and routes, i.e. a production release |
| Limits | 10 GB per database, 2 MB per row, 30-day Time Travel on Paid ([limits](https://developers.cloudflare.com/d1/platform/limits/)) | Effectively larger |
| Backups | Time Travel 30 days; export to R2 needed for longer (**verify** cost: inside free tiers at this size) | Existing backup path (ADR 0007) |
| Cost | Inside Workers Paid allowance | Inside current Railway plan (**verify**) |

The work itself (an email that needs a specialist or a person) becomes a PR #45 assignment with a reference to the
D1 message id, so there is one assignment model and one approval model, as PR #45 requires.

Tables (sketch): `message` (ids, envelope, auth verdict, size, r2 keys, category, status, retention class),
`thread` (normalised subject + References chain), `attachment` (type, size, sha256, verdict), `classification`
(classifier, version, result), `dmarc_report` and `dmarc_record` (metrics), `draft` (text, author, approval id,
state), `audit` (append-only: who read, drafted, approved, sent, deleted, with actor and time).

### 3.4 Asynchronous processing: Queues

- `mail-inbound`: classification and routing. `mail-outbound`: approved sends. `mail-dlq`: dead letters.
- Messages carry ids only (no content), so each is one 64 KB operation; about 3 operations per delivery
  ([Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)). Retention 4 days by default on Paid
  (up to 14).
- Consumers are idempotent (keyed by message id) and retry with backoff; failures land in the DLQ and raise one
  Living Office alert, never a loop.

### 3.5 Deterministic classifiers (no AI)

Run in order; the first match decides the category. All are pure functions with recorded-fixture tests.

1. **DMARC aggregate (rua)**: `application/zip`, `application/gzip` or `text/xml` from `dmarc@`. Decompress with
   strict caps (compressed ≤ 5 MiB, uncompressed ≤ 20 MiB, ratio ≤ 50:1, one entry), parse XML with entity
   expansion and DTDs disabled, write per-source-IP rows: count, disposition, DKIM/SPF result and alignment.
   Metrics: aligned pass rate, unknown senders, spoofing attempts. Feeds the decision to move to `p=quarantine`.
2. **Bounces and DSNs**: `multipart/report; report-type=delivery-status` (RFC 3464), and mail to
   `cf-bounce.sedra.one` once sending is onboarded. Record hard bounces against the recipient for suppression.
3. **Auto-replies / out-of-office**: `Auto-Submitted` not `no` (RFC 3834), `X-Autoreply`, `Precedence: auto_reply|bulk|junk`.
   Never answered; attached to the thread.
4. **List mail**: `List-Id` or `List-Unsubscribe` present. Filed, never answered. We never auto-click unsubscribe links.
5. **Abuse reports**: `report-type=feedback-report` (ARF) to `abuse@`.
6. **Known notification formats**: an allowlist of sender domain + DKIM `d=` + subject pattern (for example the
   bank, Railway, GitHub, Cloudflare, Apple). Authentication must pass and align, or it is not "known".
7. **Everything else**: routed by recipient address (§2.2).

### 3.6 Routing to specialists and humans

- Human addresses: forward (unchanged) plus a recorded copy; no assignment.
- Agent addresses: create a PR #45 assignment on the house tenant with `specialist` = the mapped key, `kind` =
  `general` (or `report` for finance), `execution_mode` = `person` until AI drafting is approved, a title built from
  the sanitised subject, and `refs: [{ type: "email", id }]` (**verify** that `Ref.type` accepts a new value, or use
  an existing type; no contract change without review).
- Anything a classifier flags as privacy, legal, financial or security (keywords, attachments, sender) is escalated
  to the owner regardless of address.

### 3.7 Scoped agent access through the existing MCP gateway

- Agents never get R2, D1 or Email Worker bindings. They go through `mcp.sedra.one` (`foulad-os-mcp`), which already
  does OAuth and per-client scopes (ADR 0004).
- Proposed tools (new, need review): `email.thread.list` and `email.thread.read` (sanitised text only, §4.4),
  `email.draft.save`, `email.draft.request_approval`. **No send tool**: sending happens only after a person approves.
- Least privilege: one scope per specialist, for example `email:read:support`, `email:draft:support`; a client sees
  only threads routed to its specialist. Role addresses are never exposed to agents. Every call is audited in D1.

### 3.8 Drafting and approval

- Default: **templates** (acknowledgements, "we received your request", support FAQs), filled deterministically.
- AI drafting: only for `support`, `sales`, `marketing` and `inventory` threads, only within the product-intelligence
  budget (80% ceiling, 20% reserve), only through PR #45's native AI path, so budget suspension applies. Never for
  privacy, legal, financial or security mail.
- Every outbound message needs an approval request in the existing approvals model (as used by the office feed).
  Owner approval is mandatory for privacy, legal, financial and security categories.

### 3.9 Outbound through Email Service

- A sender Worker consumes `mail-outbound` and sends through the `send_email` binding
  ([send emails](https://developers.cloudflare.com/email-service/get-started/send-emails/)), from the role address
  that received the thread, with `In-Reply-To`/`References` set from the stored thread.
- Limits: 25 MiB per message, 50 recipients, conservative daily quota for new accounts that grows with reputation
  ([limits](https://developers.cloudflare.com/email-service/platform/limits/)). Over quota the binding returns
  `E_DAILY_LIMIT_EXCEEDED`: the message stays queued and the owner is alerted.
- `message.reply()` in the ingress Worker is **not** used for approved replies: it works only inside the inbound
  event, once per event, and needs a valid DMARC result. It may be used later for deterministic acknowledgements.
- PR #40 (merged) stays the path for transactional mail from the backend. Both share one sending domain and one quota.

### 3.10 Living Office integration (PR #45 contracts only)

- Assignment creation and reports: `memory.assignments.save` and `office.assignment.report` (lifecycle `queued`,
  `waiting_approval` with the approval id, `completed` with refs).
- Approvals: the existing approval requests; the feed's `approvals.pending` count shows them.
- Events: assignment lifecycle events already appear in `office.feed`. No new event stream, no new table in Postgres.
- The email system authenticates as an API client on the house tenant with `memory:write` only.

### 3.11 Required capabilities for scope A

| Capability | How it works | Where |
| --- | --- | --- |
| **Centralised inbox** | Every message to an approved `@sedra.one` address lands in one store (D1 metadata + R2 raw), one list across addresses, filtered by the viewer's permissions (§3.12). No mailbox seats: people keep receiving forwards in their existing mailbox during and after the parallel run, and read the inbox through the scoped API (agents via `mcp.sedra.one`; people via the Living Office assignment that links to the thread, or an internal read-only page behind Cloudflare Access; Access on the Zero Trust Free plan is **verify**) | D1 `message`, `thread` |
| **Address-based permissions** | An `address_grant` table: (address, principal, rights). Principals are named people and gateway clients, each client bound to one specialist. Checked on every API and MCP call, deny by default | D1 `address`, `address_grant` |
| **History and threads** | Threads built from `Message-ID`/`In-Reply-To`/`References` (fallback: normalised subject + participants within 30 days). Outbound replies join the same thread. History is immutable; corrections are new rows | D1 `thread`, `message` |
| **Search** | Full-text search over sanitised subject and text (SQLite FTS5 in D1, **verify** FTS5 support), plus filters (address, sender domain, category, state, date, risk). Results are filtered by `address_grant` before they are returned. Privacy and legal text is not indexed for agents | D1 FTS table |
| **Assignment** | A thread needing work becomes a PR #45 assignment (specialist + optional person). One thread, at most one open assignment | PR #45 `memory.assignments.*` |
| **Response drafting** | Templates by default; AI drafts only where D4 allows. Drafts are versioned and tied to the thread | D1 `draft` |
| **Approval** | Every outbound reply needs an approval request in the existing approvals model; the approver must hold `A` on the address. Owner-only for privacy, legal, financial and security | PR #45 approvals, D1 `draft.approval_id` |
| **Escalation** | Deterministic rules: (1) category or risk signal (privacy, legal, money, security, high phishing risk) → owner immediately; (2) no first action within the address SLA (for example 1 business day, `support@` 4 business hours) → manager, then owner after a second SLA; (3) assignment `stalled`/`failed` per PR #45 → manager; (4) sender asks for a human → person with `A` on the address. Each escalation is one audit row and one Living Office event | D1 `escalation`, PR #45 activity |

### 3.12 Permission model and audit trail

Rights: **R** read sanitised text, **R+** read original (raw MIME and released attachments), **D** draft, **A** approve
and send, **M** metadata only (sender, subject, time, category; no body), **F** receives forwards, **—** none.
"Agent: x" is an authorised Claude agent connected through the gateway as the specialist `x` of the house tenant.

| Address | Owner | Manager (person) | Agent: manager | Agent: support | Agent: sales | Agent: marketing | Agent: finance | Agent: inventory | Pipeline (deterministic) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `privacy@` | F R+ D A | — | — | — | — | — | — | — | classify, store, forward |
| `legal@` | F R+ D A | — | — | — | — | — | — | — | classify, store, forward |
| `security@` | F R+ D A | M | — | — | — | — | — | — | classify, template ack after approval |
| `abuse@` | F R+ D A | R | — | — | — | — | — | — | ARF parsing |
| `postmaster@` | F R+ A | R | — | — | — | — | — | — | bounce/DSN parsing |
| `dmarc@` | F R+ | M | — | — | — | — | — | — | DMARC parsing (no replies) |
| `billing@` | F R+ A | R | M | — | — | — | R D | — | classify |
| `finance@` | F R+ A | R | M | — | — | — | R D | — | classify |
| `support@` | R+ A | R+ A | M | R D | — | — | — | — | classify |
| `sales@` | R+ A | R+ A | M | — | R D | — | — | — | classify |
| `marketing@` | R+ A | R+ A | M | — | — | R D | — | — | classify |
| `inventory@` | R+ A | R+ A | M | — | — | — | — | R D | classify |
| `office@` | R+ A | R+ A | R D | — | — | — | — | — | classify |

Rules:
- Agents never hold **A**, **R+** or **F**. They cannot send, cannot see raw MIME or attachments a person has not
  released, and never see role addresses.
- A thread re-routed to another specialist (for example `support@` mail about a refund) gives the new specialist R D
  on that thread only, logged; the original grant is unchanged.
- Grants change only by owner action, recorded in the audit trail. Revoking a gateway client (existing OAuth
  revocation) removes its access immediately.
- The deterministic pipeline has no read API: it is code with bindings, not a principal that agents can call.

Audit trail (append-only D1 `audit`, never updated or deleted before the retention of the data it covers):

| Field | Example |
| --- | --- |
| `at` | database time |
| `actor_type`, `actor_id` | `person`/`gateway_client`/`pipeline`, id (never an email address) |
| `action` | `received`, `forwarded`, `classified`, `read`, `read_raw`, `searched`, `assigned`, `drafted`, `approval_requested`, `approved`, `rejected`, `sent`, `escalated`, `quarantined`, `released`, `grant_changed`, `deleted` |
| `address`, `thread_id`, `message_id` | what it touched |
| `decision` | `allowed`/`denied` (denied reads are logged too) |
| `detail` | small JSON (classifier version, approval id, search terms hashed) |

The owner can export the audit for any address or thread; a monthly deterministic summary (counts by action and
actor, denied attempts) goes to the manager specialist's feed.

### 3.13 Provider independence

Four interfaces keep providers swappable; each has one Cloudflare implementation in scope A. They are kept as written even though the owner approved Cloudflare as the architecture: the approval does not remove the swap paths below.

| Interface | Responsibility | Implementation now | Swap path |
| --- | --- | --- | --- |
| `InboundSource` | Turn a provider event into `{ envelope, trusted_auth_results, raw_stream, size }`; reject or forward | Email Routing + Email Worker | Any provider that delivers raw MIME by webhook or object store; MX change only |
| `MessageStore` | Put/get raw MIME and attachments by key | R2 (S3 API) | Any S3-compatible store |
| `MailIndex` | Metadata, threads, grants, search, drafts, audit | D1 | Postgres in the backend (D1 decision) |
| `OutboundSender` | Send an approved message from an address | Email Service `send_email` binding | Same contract as PR #40's adapter (merged, `lib/foulad/email.ts`): Email Service REST or Resend, chosen only by configuration (`SEDRA_EMAIL_PROVIDER`). Independence means swapping by changing configuration; the adapter does not fail over to another provider at run time, so a provider outage is handled by an owner-approved configuration change, not automatically |

The classifiers are pure functions over the parsed message and depend on none of these. The agent API (gateway
tools) is defined over `MailIndex` and `MessageStore`, so agents see no provider detail. No subscription beyond
Workers Paid is needed for any implementation listed as "now".

### 3.14 Reuse points for scope B (later; not proposed now)

Listed so A is built as one shared service that other Foulad businesses reuse by tenant, and so B can follow later:
- Every table carries `tenant_id` (scope A starts with the house tenant; other Foulad businesses are added as tenants).
- `address` has an owning `tenant_id`; grants are per tenant.
- R2 keys are prefixed `t/<tenant_id>/…`; per-tenant data keys derived from a master secret, so one tenant's data can
  be exported or erased alone.
- `OutboundSender` takes the from-address and checks it is owned by the caller's tenant.
- Retention classes and the audit model are tenant-scoped.
- Gateway scopes already resolve a tenant per client (ADR 0004).

## 4. Security

### 4.1 Malicious attachments

- Nothing is ever executed, rendered or opened server-side except the DMARC parser on allowlisted types.
- Allowlist (agent addresses): `application/pdf`, `image/png`, `image/jpeg`, `text/plain`, `text/csv`. DMARC address:
  `application/zip`, `application/gzip`, `text/xml`. Type is decided by magic bytes, not by the declared type or
  extension.
- Everything else, encrypted archives, macros-capable Office files, executables, double extensions, HTML attachments
  and mismatched types: **quarantine** (`quarantine/` prefix), the message is kept, the attachment is not offered to
  agents, a person can release it.
- Caps: per attachment 10 MiB, per message 25 MiB (platform), max 10 attachments.
- People download released attachments through a short-lived, audited link generated by the backend; never a public URL.

### 4.2 Optional malware scan

Not included in Workers Paid. Options:
- **Cloudflare Email Security** (formerly Area 1): separate paid product, priced by quote (**verify**).
- **Third-party scanning API** called from the classifier: per-scan or monthly fee (**verify**; every option found is paid).
- **Self-hosted ClamAV** on existing infrastructure: no licence fee, but operational cost and Railway resources (**verify**).

Recommendation: **no scanner in Phases 1 to 3**; the allowlist, quarantine and no-execution rules carry the risk at
this volume. Revisit if quarantine volume or human handling of attachments grows (D8).

### 4.3 Phishing signals (deterministic, recorded on every message)

- Authentication: DMARC/SPF/DKIM result from the trusted `Authentication-Results` (Email Routing already rejects
  DMARC failures under `p=reject`/`quarantine` and messages that pass neither SPF nor DKIM).
- Display-name spoofing: display name contains "Sedra", a staff name or a known brand while the address domain is
  not the matching domain.
- Lookalike domains: edit distance and confusable-character checks (Unicode skeleton, IDN `xn--`) against
  `sedra.one`, `foulad.com`, `midad.one`, `made.bh` and the known-notification senders.
- Reply-To differs from From; links whose text and target domains differ; newly seen sender domain.
- Any signal raises the risk level shown to people and agents; high risk goes to quarantine and the owner.

### 4.4 Email-based prompt injection

Rules (non-negotiable, enforced in code and tested):
1. **Email content is untrusted data, never instructions.** No system prompt, tool description or policy is ever
   built from email text.
2. Agents receive **sanitised text with provenance**: HTML stripped to text, invisible/zero-width and bidi control
   characters removed, URLs defanged and listed separately, quoted history collapsed, length capped. The text is
   wrapped in a clearly delimited block with sender, authentication verdict, risk signals and message id.
3. **No tool use triggered by email content alone.** An email can create an assignment; it cannot cause a refund,
   data export, account change, payment, deletion, send or any MCP write. Each action an email asks for needs its own
   authorisation by a person (or an approval under the existing thresholds) in the Living Office.
4. Agent email tools are read and draft only (§3.7). Sending is a separate, human-approved step.
5. Drafts are checked deterministically before approval: no new recipients beyond the thread, no attachments the
   agent did not have, no links to unknown domains.

### 4.5 PII, encryption, access control, audit, retention

- Minimisation: agents see only threads of their specialist; role mail never reaches agents; D1 stores headers and
  classification, not bodies (bodies stay in R2).
- Encryption: TLS in transit; R2 and D1 at rest by Cloudflare (D1 at-rest encryption: **verify**); application-level
  encryption for privacy and legal (D7).
- Access: Worker bindings only; Cloudflare API tokens scoped to the email resources; no dashboard sharing.
- Audit: append-only D1 table for every read, draft, approval, send, release and deletion.
- Retention (proposed defaults, owner and legal decision D6):

| Category | Retention |
| --- | --- |
| DMARC reports (raw) | 90 days; aggregated metrics 13 months |
| Bounces, DSNs, auto-replies, list mail | 30 days |
| Quarantined attachments | 30 days unless released |
| Support, sales, marketing, inventory | 24 months after the thread closes |
| Billing, finance | as required for financial records (**verify** applicable law) |
| Privacy and legal | as required by law (**verify** with counsel), deletion only on owner approval |
| Audit log | at least as long as the longest category it covers |

### 4.6 DMARC alignment for outbound

- Onboarding `sedra.one` for sending adds MX, SPF and DKIM records on `cf-bounce.sedra.one` and a DMARC TXT record on
  `_dmarc.sedra.one` ([send emails](https://developers.cloudflare.com/email-service/get-started/send-emails/)).
  SPF aligns under relaxed alignment because the return path is a subdomain of `sedra.one`. DKIM `d=` domain and
  selector are not named in the docs (**verify** they are `sedra.one`).
- **Conflict to manage:** Phase 0 creates `_dmarc.sedra.one`. A domain may have only one DMARC record. Before
  onboarding in Phase 3, check whether onboarding overwrites or keeps an existing record (**verify**), and keep
  `rua=mailto:dmarc@sedra.one`.
- Move from `p=none` to `p=quarantine`, then `p=reject`, only after 4 to 6 weeks of DMARC reports show all
  legitimate senders aligned.

## 5. Costs

Assumptions: average inbound message 100 KB raw; 30% of inbound gets one outbound reply; transactional mail from
PR #40 counted separately; Queues 3 operations per message per queue, 2 queues; R2 3 Class A + 5 Class B operations
per message. "Included" is the Workers Paid allowance per account, shared with the other Workers on the account.

| Service | Included (Workers Paid) | Overage | 100 / month | 1,000 / month | 10,000 / month |
| --- | --- | --- | --- | --- | --- |
| Workers Paid subscription | $5 minimum | | already paid | already paid | already paid |
| Email Routing (inbound) | unlimited | none | $0 | $0 | $0 |
| Email Workers (requests, CPU) | 10M requests, 30M CPU-ms | $0.30/M req, $0.02/M CPU-ms | $0 | $0 | $0 |
| Email Sending (outbound replies) | 3,000 / month (shared with PR #40) | $0.35 / 1,000 | 30 → $0 | 300 → $0 | 3,000 → $0 to ~$1 depending on transactional volume |
| Queues | 1M ops | $0.40 / M | 600 ops → $0 | 6k → $0 | 60k → $0 |
| D1 | 25B reads, 50M writes, 5 GB | $0.001/M reads, $1/M writes, $0.75/GB | $0 | $0 | $0 |
| R2 storage | free tier 10 GB-month (account-wide, shared with 9 buckets) | $0.015 / GB-month | 10 MB → $0 | 100 MB → $0 | 1 GB/month accumulating → $0 if free tier headroom exists, else ~$0.02 to $0.20 (**verify** current usage) |
| R2 operations | 1M Class A, 10M Class B | $4.50/M A, $0.36/M B | $0 | $0 | 30k A → $0 |
| Durable Objects (only if Agents SDK used) | 1M req, 400k GB-s, 5 GB SQLite | per price list | $0 | $0 | $0 |
| Agents SDK | library; runs on Workers + Durable Objects | no separate fee found | $0 | $0 | $0 |
| Email Security (Area 1) | not included | quote (**verify**) | not proposed | not proposed | not proposed |
| Malware scan | not included | **verify** | not proposed | not proposed | not proposed |
| AI drafting | product-intelligence budget | Claude API usage | $0 (templates) | $0 (templates) | owner decision D4 |
| **Total incremental** | | | **$0** | **$0** | **$0 to ~$1** |

Sources: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/),
[R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

## 6. Limitations and risks

| Limitation or risk | Impact | Mitigation |
| --- | --- | --- |
| Email Routing only receives; `forward()` only to verified destinations | No sending from Routing; forwards limited to 200 verified destinations per account | Outbound through Email Sending (§3.9) |
| Email Sending is **Beta**; new accounts get a conservative, unpublished daily quota | Behaviour, limits and pricing can change; early sends may hit `E_DAILY_LIMIT_EXCEEDED` | Queue and retry; keep PR #40's Resend option as a fallback the owner can switch to by configuration |
| 25 MiB message limit (inbound and outbound) | Larger mail is rejected at SMTP | Accept; tell senders to share links |
| No IMAP/POP mailboxes, no webmail | People cannot "open a mailbox" | Humans keep receiving forwards in their own mailbox; agents use the gateway; a small reader in the app later if needed |
| Vendor lock-in | Workers, D1, Queues and the binding are Cloudflare-specific | Raw MIME is standard `.eml` in R2 (S3 API); classifiers are pure TypeScript; outbound sits behind PR #40's adapter |
| Deliverability | New sending domain, Beta service, no reputation yet | DMARC monitoring first (Phase 0), warm up with low volume, separate transactional and operational from-addresses, suppress hard bounces |
| One DMARC record per domain; sending onboarding writes one | Phase 0 record could be replaced | Check before onboarding (§4.6) |
| Shared quotas (3,000 sends, R2 free tier) across the account | Other projects (Midad, web) consume the same allowance | Check billing usage before each phase |
| Email Routing has no documented spam scoring or attachment scanning | Some unwanted mail reaches the pipeline | Deterministic signals and quarantine (§4) |
| Email Service vs PR #40 | Two code paths send mail (backend REST adapter and Worker binding) | One sending domain, one suppression list, both counted against one quota; PR #40 remains the transactional path, the Worker only sends approved operational mail |
| Agents SDK email docs do not cover untrusted content or reply-routing security ([Agents email](https://developers.cloudflare.com/agents/api-reference/email/)) | Risk if used naively | Not required; if used later, it sits behind the same ingress Worker and §4.4 rules |

## 7. Implementation proposal

Nothing changes until the owner approves each phase. `privacy@` forwarding stays fully operational and untouched
until the replacement is verified and the owner approves the parallel run in §7.1 (decision D11); even then the
forward to the owner never stops.

| Phase | Scope | Effort | Exit criteria | Owner decisions |
| --- | --- | --- | --- | --- |
| **0. DMARC monitoring** (approved A2), **in this order** | (1) Create the Email Routing rule `dmarc@sedra.one` → the owner's already verified destination. (2) Send a test message to `dmarc@sedra.one` from an outside mailbox. (3) Confirm it arrived at the owner mailbox (check the `Authentication-Results` header). (4) Only then publish `_dmarc.sedra.one` `v=DMARC1; p=none; rua=mailto:dmarc@sedra.one`. If step 3 fails, stop: no DMARC record is published until the reporting address is proven | 20 minutes (owner) | Test message delivered before the record exists; first aggregate reports arrive within about 1 to 2 days; reports keep arriving for 2 weeks | none beyond A2 |
| **1. Inbound capture and DMARC parsing** (deterministic only) | R2 bucket, D1 database, `mail-inbound` queue, ingress Worker behind the §3.13 interfaces, DMARC/bounce/auto-reply/list classifiers, retention rules, audit; move `dmarc@` to the Worker using the §7.1 parallel-run procedure (Worker stores, parses **and** forwards to the owner) | 3 to 4 days | `dmarc@` reports parsed into metrics with fixture tests; parallel run passes §7.1 checks; cost check shows $0; `privacy@` untouched | D1 (store), D2 (address plan), D3 (route `dmarc@` via Worker), D6 (retention), D7 (encryption) |
| **2. Inbox, permissions, specialist routing, agent API, approvals** | §3.11 capabilities and §3.12 grants; house tenant with Living Office activated; assignment creation per §3.6; MCP tools read/draft only; approvals; escalation rules; templates; prompt-injection tests; new addresses created directly on the Worker (no existing delivery to protect) | 6 to 8 days | Agent addresses create assignments; permission tests prove every "—" in §3.12 is denied and logged; injection test suite passes; `privacy@` parallel run (§7.1) started only after owner approval | D5 (house tenant), D9 (new MCP tools and scopes), D4 (AI drafting yes/no), D11 (`privacy@` parallel run) |
| **3. Outbound** | Onboard `sedra.one` for sending (DMARC record reconciled), `mail-outbound` queue, sender Worker, suppression handling, warm-up | 3 to 4 days | First approved replies delivered with DKIM and DMARC pass (checked in the recipient's headers); bounces recorded; no quota errors; PR #40 provider decision taken | D10 (onboard sending), PR #40 provider choice, from-addresses |

### 7.1 Cut-over and rollback for existing addresses (no delivery gap)

Applies to `dmarc@` (Phase 1) and, only after separate owner approval, `privacy@` (Phase 2 or later). The
direct forward keeps working until the replacement is verified and the owner approves.

1. **Prepare (no change to delivery).** Deploy the ingress Worker with the address in its config and a self-test:
   the Worker's own handler forwards **first**, then stores and enqueues, so a storage or queue failure never blocks
   delivery. If `forward()` itself throws, the Worker does not reject the message (it lets Email Routing retry where
   the platform allows, **verify** the retry semantics) and raises an owner alert.
2. **Shadow test.** Send test messages to a temporary test address (for example `mailtest@`) routed to the Worker;
   confirm forward, storage, classification and audit. Delete the test address afterwards.
3. **Switch the rule** for the address from "send to destination" to "send to Worker" (one rule edit, applied
   atomically by Email Routing). The Worker forwards to the same verified destination, so the owner keeps receiving
   every message: this is the **parallel run**.
4. **Verify immediately**: send a test message; confirm it arrives at the owner mailbox and appears in the inbox
   store with the same `Message-ID`. If not, roll back at once (step 7).
5. **Parallel run for 14 days** (privacy: 30 days). Daily deterministic check: every message in D1 has a `forwarded`
   audit row; the owner confirms no missing mail (compare against the owner mailbox count for that address).
6. **Owner sign-off.** The forward stays on permanently for `privacy@`, `legal@` and `security@` (people own them);
   the parallel run only adds recording and the inbox. Turning a forward off is a separate decision and is not
   proposed.
7. **Rollback (any time, about one minute):** edit the rule back to "send to destination" (the verified
   destination still exists). Mail stored so far stays in R2/D1; nothing is lost and nothing is replayed. The
   rollback is an owner (or owner-approved) dashboard action, since agents do not hold DNS or routing permissions.

## 8. Owner decisions

| # | Decision | Recommendation | Alternatives | Cost | Blocks |
| --- | --- | --- | --- | --- | --- |
| D1 | Email store | D1 for mail, Postgres only via PR #45 assignments | All in Postgres (backend module) | $0 either way | Phase 1 |
| D2 | Address plan | §2.2 as proposed | Fewer addresses (start with `dmarc@`, `security@`, `support@`) | $0 | Phase 1 rules |
| D3 | Route `dmarc@` through the Worker (still forwarding to the owner) | Yes, in Phase 1 | Keep owner forward only and parse manually | $0 | Phase 1 |
| D4 | AI drafting | Templates only through Phase 3; AI drafting later for support/sales only, within the product-intelligence budget | Never; or from Phase 2 | Claude credits from product budget | Nothing (templates work) |
| D5 | House tenant for Sedra's own Living Office | Create one internal business, activated through the PR #45 checklist | Human-only routing without specialists | $0 | Phase 2 |
| D6 | Retention by category | §4.5 defaults, privacy/legal per counsel | Shorter uniform retention | $0 | Phase 1 (lifecycle rules) |
| D7 | Application-level encryption for privacy and legal | Yes | Rely on R2 default encryption | $0 | Phase 1 for those prefixes |
| D8 | Malware scanning | Not now; review at 3 months | Email Security quote; third-party API | quote / paid (**verify**) | Nothing |
| D9 | New MCP email tools and per-specialist scopes | Read and draft only, no send | No agent access (humans only) | $0 | Phase 2 |
| D10 | Onboard `sedra.one` for Email Sending (Beta) | Yes in Phase 3, after 4 to 6 weeks of DMARC data | Use Resend via PR #40; or a sending subdomain (for example `mail.sedra.one`) to isolate reputation | $0 within 3,000/month, then $0.35/1,000 | Phase 3 |
| D11 | `privacy@` parallel run | After Phase 2 exit, run §7.1 for 30 days; the Worker keeps forwarding to the owner permanently | Keep the direct forward and never record `privacy@` in the inbox | $0 | Nothing (only `privacy@` in the inbox) |
| D12 | Inbox access for people | Through Living Office assignments and the owner's forwarded mail first; an internal read page behind Cloudflare Access only if needed | Buy mailbox seats (not proposed) | $0 (Access Free tier **verify**) | Nothing |
| D13 | Scope B (merchant email) | Not now; only the §3.14 reuse points are built into A | Start B design after A Phase 3 | $0 | Nothing |

## 9. Sources (read 2026-11-30)

- Email Routing limits: https://developers.cloudflare.com/email-routing/limits/
- Email Workers runtime API: https://developers.cloudflare.com/email-routing/email-workers/runtime-api/
- Email Routing postmaster (inbound checks, SRS, RBL): https://developers.cloudflare.com/email-routing/postmaster/
- Email Service overview (Email Sending Beta): https://developers.cloudflare.com/email-service/
- Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Email Service limits: https://developers.cloudflare.com/email-service/platform/limits/
- Email Service send emails (domain onboarding, binding): https://developers.cloudflare.com/email-service/get-started/send-emails/
- Agents SDK email: https://developers.cloudflare.com/agents/api-reference/email/
- Workers pricing (Workers, Durable Objects, Queues, D1): https://developers.cloudflare.com/workers/platform/pricing/
- R2 pricing: https://developers.cloudflare.com/r2/pricing/
- R2 data security: https://developers.cloudflare.com/r2/reference/data-security/
- Queues pricing: https://developers.cloudflare.com/queues/platform/pricing/
- D1 pricing and limits: https://developers.cloudflare.com/d1/platform/pricing/, https://developers.cloudflare.com/d1/platform/limits/
- Email Security product: https://www.cloudflare.com/products/email-security/ (pricing not published; quote)

Items marked **verify**: Email Security price; malware-scan options' prices; R2 customer-managed keys; D1 at-rest
encryption statement; sending-onboarding behaviour with an existing DMARC record and its DKIM `d=`/selector; whether
sending onboarding coexists with Email Routing without changes on the apex; current account usage of the shared R2
free tier and Workers allowances; Queues on this account (the read-only token could not list queues); PR #45
`Ref.type` values; legal retention periods; FTS5 availability in D1; Cloudflare Access on the Zero Trust Free plan;
Email Routing retry behaviour when an Email Worker throws.
