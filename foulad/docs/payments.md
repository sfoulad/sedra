# Payment provider architecture (Bahrain and GCC)

## Design

Payments are Medusa **payment module providers**. Each tenant lists its enabled
providers in `foulad_tenant.settings.payment_providers`. Regions enable providers
for checkout. Sedra never stores, receives or logs card data: hosted payment
pages and tokens stay with the PSP.

| Provider | Status | Notes |
| --- | --- | --- |
| `foulad-sandbox` | **Implemented and tested** | Deterministic scenarios (success, decline, pending + signed webhook), capture, partial refunds with over-refund protection, cancellation, HMAC-SHA256 webhook verification. Development only. |
| Tap Payments | Recommended first live provider | Hosted checkout and token API with BENEFIT debit, Apple Pay, mada, KNET, cards; Bahrain merchant onboarding. Needs merchant account and test keys. |
| BENEFIT Payment Gateway (BPG) | Via acquiring bank, or via Tap / other aggregators | Direct integration needs the bank-issued merchant kit and agreement; no public self-serve API. |
| BenefitPay (wallet) | Via the merchant programme or an aggregator | QR / in-app flows; requires merchant enrolment. |
| MyFatoorah | Option | REST API (initiate/execute payment, webhooks) with Bahrain support. Needs merchant account. |
| Amazon Payment Services | Option | Hosted checkout and API. Needs merchant account. |

**No live gateway was integrated:** that requires merchant agreements, sandbox
credentials and your approval. Nothing here invents a PSP API. Each live provider
will be a provider module implementing `AbstractPaymentProvider` with
authorize/capture/refund/cancel, webhook verification (`getWebhookActionAndData`)
and idempotency keys, tested against the PSP sandbox before any real transaction.

## Lifecycle (as implemented)

1. Checkout creates a payment collection and a session with the tenant's provider.
2. `authorizePayment` → order placed (Medusa `completeCartWorkflow`).
3. Capture by staff, by AI only through the approval flow, or by a device after dispensing.
4. Refunds: AI requests → human approval → `refundPaymentWorkflow`.
5. Webhooks: `/hooks/payment/foulad-sandbox_foulad-sandbox`, signature required.
6. Reconciliation: payments, captures and refunds are Medusa records; the sales and
   audit reports reconcile against PSP settlement files (provider-specific, planned).

## Capture: one choke point, a durable intent, no blind retry (2026-12-23)

Owner directive 2026-12-23: a payment is captured once, however many requests, entry points and retries reach it. Code:
`apps/backend/src/lib/foulad/payment-capture-guard.ts` (guard, state machine, reconciler), `payment-capture-key.ts` (key derivation, exact
amounts), `payment-capture-inquiry.ts` (provider inquiry). Tests: `payment-capture-key.unit.spec.ts`, `payment-capture-choke-point.unit.spec.ts` and
`integration-tests/http/payment-capture-concurrency.spec.ts` (real PostgreSQL). Lock order: `docs/contracts/order-credit-lock.md`.

### Entry points

| Entry point | Code | Guard |
| --- | --- | --- |
| Staff offline record (`payments.record`, also by approval) | `offline-payments.ts` `recordPayment` | explicit: order lock, then `capturePaymentGuarded`, key `record:<idempotency key>` |
| Device capture after dispensing | `devices.ts` `confirmDispensed` | explicit: order lock, vend re-read inside it, `capturePaymentGuarded` (the rest of the payment) |
| Booking deposit | `booking/engine.ts` `confirmHold` | explicit: booking keys, booking re-read inside, `capturePaymentGuarded`, key `booking:<id>:deposit` |
| Medusa admin capture route, payment webhook (and its redelivery), process-payment | Medusa core | the route and the webhook subscriber already hold order + payment locks (order-mutation-lock.ts, payment-webhook-lock.ts); the payment module's `capturePayment` is wrapped at the Sedra boundary (`installPaymentCaptureGuard`, installed by the `*` API middleware and by the locked webhook subscriber) and joins those locks |
| Cart completion / hosted gateway that reports the session already captured | Medusa `authorizePaymentSession` | pass-through by design, outside this guard: its guarantees do not cover this path |
| Redirect return | `payments/return/[session]` | records the return only; it never captures |
| Subscription billing charges | `subscriptions/tap-flow.ts` | not a Medusa payment and outside this guard (its guarantees do not cover this path): settled per invoice under the business lock |

### Guarantees (one payment, any number of requests)

1. **One lock.** Everything runs inside the canonical per-payment key `sedra:refund:<payment>`, after the order credit lock (the same two keys `orders.refund`, Medusa's route middleware and the locked webhook subscriber take; a capture inside one of them joins its hold). State is re-read from committed rows inside it.
2. **Intent before provider.** A `foulad_payment_capture_attempt` row (`in_flight`) is committed before the provider is asked. States: `in_flight` -> `succeeded` | `failed` | `uncertain`; `uncertain` -> `succeeded` | `failed` only by reconciliation. Id: `capatt_` + sha256(payment id, attempt number). Unique indexes: one live attempt per (tenant, payment, key); one unresolved attempt per payment; one attempt per Medusa capture.
3. **Idempotent.** A request for "the rest" (no amount) has the key `full`: staff, webhook, device, retry and a different idempotency key all collapse into one capture. A fixed amount needs a deterministic identity: a caller key or a natural identity (a repeat replays), or being the whole authorised amount (treated as `full`; so is the webhook's session amount). A part capture with neither is refused before anything happens, 400 `capture_key_required`. On the Medusa admin capture route (platform administrators) the key is the `Idempotency-Key` header; the Medusa dashboard sends none, so a part capture there is refused, and a full capture is unaffected. A repeat returns the first result (`replayed`) and never captures, emits an event or asks the provider again.
4. **Amount.** Exact decimals (MathBN): a capture above what is left of the authorisation is refused, 409 `capture_exceeds_authorized`.
5. **Provider idempotency.** Medusa passes its capture id to the provider as the idempotency key. The Tap, CrediMax and BENEFIT adapters do not move money on `capturePayment` (a hosted checkout is a purchase captured at the provider; capture re-reads the status), so there is nothing to duplicate there. A provider that does move money on capture and has no idempotency key must never be retried blindly: an unclear answer makes the attempt `uncertain`, and the next request inquires first.
6. **No blind retry; the provider decides.** `in_flight` (a crash) and `uncertain` (answer lost, timeout, unclear error, provider has not decided) block every further capture of that payment until reconciled. For a gateway provider (Tap, CrediMax, BENEFIT) the provider is asked FIRST, read-only (Tap `GET /v2/charges/{id}`; CrediMax order retrieve with the matching result indicator; BENEFIT inquiry is PENDING CONFIRMATION on BENEFIT's test terminal, so BENEFIT stays `uncertain`; live gateway modes are never contacted), whatever the capture rows say: Medusa commits the capture row before it calls the provider, so a row alone is not proof that the provider took the money.
   - Provider shows the money for exactly the attempt's amount: the capture is finished once. A missing row is recorded (Medusa `is_captured`, the provider is not asked to capture again); an existing row gets `captured_at` (when the rows cover the authorisation), the collection totals, the order transaction and `payment.captured`. Each step is idempotent.
   - Provider gives a definitive negative status (`failed`, `declined`, `cancelled`, `timed out`, ...): the interrupted row is removed (as Medusa does when the provider refuses), the attempt is `failed`, and a retry may capture. A row Medusa had already marked captured contradicts a negative answer: the attempt stays `uncertain` for a person.
   - Anything else is `uncertain`, never "not captured": the provider cannot be asked, is still pending or only authorised, answers Tap `UNKNOWN` or CrediMax `NOT_FOUND`, returns an unrecognised status or a reference mismatch, or reports another amount than the attempt. An audit entry `payments.capture.uncertain` (operations.failed) puts it in front of a person, the open attempts are listed in `open_captures` of the reconciliation report (below), the request gets 409 `capture_uncertain` (`retryable: false`, `needs_review: true`), and the sweep asks again after a cooldown.
   - A provider with no state outside Sedra (offline, sandbox): a capture row is claimed only when Medusa's own step after it finished (`captured_at` set, or the collection's captured total includes the row); an interrupted row is removed and the attempt fails, so nothing is recorded as paid without evidence.
   - A request with an idempotency key that already has a captured result and a different amount is refused (409 `idempotency_conflict`); the same amount replays the first result.
7. **Recovery sweep, OFF by default.** Job `sedra-payment-capture-reconcile` (every 10 minutes) does nothing unless `SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED` is `1`/`true`/`on`/`yes`. The emergency kill switch `SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP` wins over it, in production too, and also stops a running sweep between two attempts. With the sweep off the guard is unchanged: an open attempt still blocks new captures until a later request or two people resolve it. When on, it reconciles attempts open for more than 5 minutes, each under its payment lock, at most 25 per run: attempts never reconciled first (oldest first), then those checked longest ago, each no sooner than 5 minutes after its last check, and a busy or failing attempt also goes to the back of the line, so attempts the provider cannot answer for cannot starve the rest. Nothing is retried.
   - **Report.** `GET payments/reconciliation` (capability `finance.reconciliation`) adds `open_captures` on its first page: this business's `in_flight` and `uncertain` attempts (attempt, payment, state, amount, last check, reason). Read-only and additive.
   - One audit entry per attempt and reason: a repeated check that finds the same thing adds none (the attempt counts the checks), a new reason is recorded.
8. **ERP.** Event ids are unchanged (`pay_<payment>:captured`, later captures `pay_<payment>:captured:<capture>`); one capture is one event, and a replay emits nothing. After a crash between the event and the close of the attempt, recovery announces `payment.captured` again: delivery is at least once, and consumers are idempotent (the ERP outbox by event id, the Living Office feed by a deterministic entry id).

### Uncertain captures: resolution by two people

`payment-capture-resolution.ts`; capabilities `payments.capture_resolutions.list`, `.propose`, `.approve`, `.reject`; table `foulad_payment_capture_resolution`.

| Step | Who | Rule |
| --- | --- | --- |
| Propose | `payments.capture_resolve_propose` (default: managers) | attempt `uncertain` or interrupted; evidence source, reference and note; an AI assistant or integration only creates an approval, and the person who accepts it is the proposer |
| Approve | `payments.capture_resolve_approve` (default: owners), a signed-in team member | never the proposer; human only; not available while acting as a business |
| Reject or withdraw | an approver, or the proposer | changes nothing about the payment |

- `captured` is accepted only when Sedra's own provider inquiry confirms the money for the attempt's amount, when proposed and again when approved. No document replaces it. The provider is never asked to capture.
- `not_captured` is refused when the provider shows the money or Sedra has recorded the capture, whole or part. A recorded capture is never removed; for a provider with no outside state the refusal also closes the attempt as captured.
- The approver's verification reference must differ from the proposer's evidence reference. The comparison cannot show that the two checks were independent.
- An approval is written to the audit trail before it takes effect; if that fails nothing changes (409 `audit_unavailable`).
- While a capture of a payment is open, refunds of it and cancellation of its order (capability, admin route, vending dispense failure) are refused, 409 `capture_unresolved`.
- Before rolling this code back, list `in_flight` and `uncertain` rows in `foulad_payment_capture_attempt` and resolve them; older code ignores them. Keep the tables.
- When the provider cannot be asked, `not_captured` needs independently verified financial evidence (statement, portal or written confirmation) and the approver's own verification reference. Nothing is retried; a later capture is a new request.
- A business with no second approver cannot propose (`no_independent_approver`). One live proposal per attempt. Proposals, approvals, rejections and refusals are audited (`payments.capture.resolution_*`) and proposal rows are kept.
- A provider that cannot confirm (for example BENEFIT until its inquiry is confirmed) can therefore never yield `captured` here: the attempt stays open for the owner.

Known limits: a capture whose provider call and database write are separated by a crash is recovered by reconciliation, not prevented; a partial capture on a gateway provider stays `uncertain` (the provider's captured total is compared with the whole session); BENEFIT cannot be recovered until its inquiry is confirmed; the guard serialises Sedra's own paths and Medusa's through the wrapper, but a capture made by another process that does not run the wrapper (a script that loads the payment module without the HTTP middleware) is protected only by Medusa's own row lock and amount check.

## Currency

BHD is the default store currency (3 minor digits). The Bahrain region applies 10%
VAT through Medusa's tax module. Storefronts format with `Intl.NumberFormat` and 3 decimals.

## Current WooCommerce gateways

Not determined: the public WooCommerce Store API of fouladstore.com did not respond
during this work (its migration was in progress), and nothing was changed on those
sites. Please confirm which gateways and merchant accounts each store uses.

## Merchant gateways: CrediMax, BENEFIT, Tap (updated 2026-11-29, hardening)

Status:
- **Tap and CrediMax:** implemented and aligned with the providers' public documentation. Still pending confirmation with test credentials.
- **BENEFIT:** server-side verification is implemented (see "BENEFIT server-side verification" below). Browser-delivered results are never trusted (see "Security review" below).
  - **Sandbox checkout is open** for authorized testing (owner policy, TestFlight-first). It runs against BENEFIT's test host only.
  - The catalog's `sandbox_state` reads `awaiting_benefit_test_terminal_confirmation`, and each sandbox account's `state` shows the same.
  - **Live checkout is closed** (`checkout_blocked_modes.live: "benefit_live_not_approved"`) until the owner approves live BENEFIT.

No provider has been contacted, and live collection and vendor payouts stay off (`SEDRA_LIVE_PAYMENTS_ENABLED` unset).

**Architecture.**
- **Providers:** each gateway is a Medusa payment provider in `src/modules/payment-gateways`, one per mode:
  - `pp_tap-sandbox_sedra` / `pp_tap_sedra`
  - `pp_credimax-sandbox_sedra` / `pp_credimax_sedra`
  - `pp_benefit-sandbox_sedra` / `pp_benefit_sedra`
  Sandbox ids contain "sandbox", so existing reports classify them as test data with no extra logic.
- **Whose credentials:** every payment uses the credentials of the business that owns the cart or booking. The business is derived on the server from the payment session, never from client input.
- **Adapters:** `lib/foulad/gateways/{tap,credimax,benefit}.ts` implement checkout, status lookup, refund, refund lookup, connection test and webhook verification.
- **Credentials:** stored AES-256-GCM sealed (`SEDRA_SECRETS_KEY`, Railway only) and write-only. Beyond that:
  - Payment session data (which the shopper can read) is sanitized.
  - Audit events are sanitized when they are written and again when they are read.
  - Provider error messages and reconciliation errors are redacted.
  - CrediMax keeps only a SHA-256 of `successIndicator`.
- **Sandbox can never transact for real (owner rule).** The adapters check this before every outbound call (checkout, status, refund, refund lookup, connection test), and credential saving checks it too: a live account refuses test credentials and a sandbox account refuses live ones.
  - **CrediMax:** sandbox and live share the gateway host, so the merchant id decides. A sandbox account needs a Mastercard Gateway test profile (merchant id starting with `TEST`, any case), and a live account must not use one.
  - **Tap:** `sk_test_` keys for sandbox, `sk_live_` keys for live.
  - **BENEFIT:** a sandbox account always uses the test host. Host overrides apply only in local development and only to loopback stand-ins.
- **Hosts:** CrediMax is limited to `*.gateway.mastercard.com`. The `TAP_API_URL`, `CREDIMAX_API_BASE` and `BENEFIT_*_HOST` overrides are ignored in production.

**Payment flow.**
1. The storefront creates a payment session with `data.return_url`, which must be on the business's own website.
2. The provider's hosted page takes the payment. CrediMax needs the gateway's Checkout script, so `/sedra/payments/pay/{session}` on the API host opens it.
3. The provider returns the shopper to `/sedra/payments/return/{session}`. That route records the allow-listed return parameters as `gateway_return`:
   - An identical repeat is recorded once, with at most 10 returns per session.
   - Nothing is recorded after a confirmed capture.
   - Nothing on this route marks a payment as paid.
4. Completing the cart runs `authorizePayment`, which asks the provider server-side about the payment this session created:
   - **Tap:** `GET /v2/charges/{id}`. The charge's `reference.transaction` must be this session. A different `tap_id` in the browser return is recorded (`return_mismatch`) and ignored.
   - **CrediMax:** `GET …/order/{id}`. A capture needs CAPTURED (or a later paid state) with a positive `totalCapturedAmount`. `resultIndicator` is compared with the stored hash and recorded as a signal; the order lookup decides.
   - **BENEFIT:** Sedra's own inquiry to BENEFIT (action 8, below), never the browser's `trandata` or `ErrorText`. Sandbox only for now.
5. The provider must report a finite, positive amount equal to the session amount (±0.0005) in the same currency. For a capture, the amount actually taken (`captured`, for example CrediMax `totalCapturedAmount`) must equal it as well, so a PARTIALLY_CAPTURED order never completes. Otherwise the payment fails closed and an `amount_mismatch` event asks the business to review it.
6. A confirmed capture is final: a later report of another status is ignored and recorded (`status_regression_ignored`). Reconciliation still shows the provider's own view.
7. Webhooks (`/hooks/payment/{provider}`):
   - **Verification:** Tap with the `hashstring` HMAC; CrediMax with `X-Notification-Secret`.
   - **Same rules as the return:** the status is re-read from the provider before anything changes.
   - **Redeliveries:** recorded once (Tap matched on charge id and status, CrediMax on `X-Notification-ID`). Recording is not the same as handling: until Sedra holds a captured payment for the session, a redelivery is processed again, so a first delivery that Medusa did not finish can still complete.
   - **Already captured:** once Sedra holds the capture, webhooks for that payment do nothing.
   - **Provider outage:** a webhook that arrives while the provider is unreachable is not recorded, so a redelivery can finish the job.
   - **Refund notifications (Tap):** recorded only.

**Audit history** (`GET …/payments/accounts/{id}/events`) covers all three providers with these events:
- `checkout_created`
- `gateway_return`
- `payment_checked` (once per outcome)
- `return_mismatch`
- `amount_mismatch`
- `status_regression_ignored`
- `webhook_received`
- `refund_requested` / `refund_failed`
- account lifecycle events

**Refunds.**
- `orders.refund` (approval required) runs Medusa's refund workflow.
- The provider reference comes from Medusa's refund idempotency key, so a retried refund cannot refund twice. Each provider uses it as follows:
  - **Tap:** as `reference.idempotent`.
  - **CrediMax:** as the REFUND transaction id.
- A refund already recorded on the payment is not sent again.
- Refund targets come only from server-side references.
- **BENEFIT** refunds are refused until a server-confirmed transaction id exists.

**Reconciliation** (`GET /sedra/app/businesses/{t}/payments/reconciliation` and MCP `finance.reconciliation`, paged with `limit`, `cursor`, `count` and `next_cursor`) is read-only:
- It compares captured and refunded amounts with the provider's records.
- Tap's charge object does not document a refund total, so each refund Sedra sent is looked up (`GET /v2/refunds/{id}`). CrediMax uses the order totals.
- `refunds_source` says which method was used.
- **Watch it for later reversals (R4).** Once Sedra confirms a capture, the result is final in Sedra (see payment flow step 6). A provider reversal after that (a void, a chargeback, a refund made in the provider's portal) does not change the Sedra order by itself. It appears only as a reconciliation mismatch (and a `status_regression_ignored` event when the session is checked again). Someone must review reconciliation regularly, at least before payouts or settlement checks, and act on each mismatch. Each mismatch also carries `mismatch_kinds` (`provider_reversal`, `captured_not_in_sedra`, `refund_not_in_sedra`, `refund_not_at_provider`) and `next_steps` naming the existing human step (for example `payments.refund_record_external` for a refund made in the provider's portal). Amounts compare as exact decimals (tolerance 0.0005); nothing is recorded, refunded or reversed automatically.

### BENEFIT server-side verification (branch `feat/benefit-server-verification`)

**Why.** BENEFIT's `trandata` is AES-CBC with a fixed IV and no MAC, so anything that reaches Sedra through the shopper's browser can be forged (security review B1). That also covers BENEFIT's "merchant notification" POST to the response URL: anyone can post the same kind of `trandata` there. A capture can only come from a request Sedra itself makes to BENEFIT.

**How** (`lib/foulad/gateways/benefit.ts`, `inquire`):
- **The request.** On every status check (authorize, capture, webhook nudge, reconciliation), Sedra sends the inquiry (action 8) for the session's track id, as the BENEFIT merchant kit's `performTransaction` does:
  - plain XML `<request>`, POSTed over HTTPS to `{BENEFIT host}/payment/tranPipe.htm?param=tranInit`;
  - fields: `id`, `password`, `action 8`, `amt`, `currencycode 048`, `trackid`, `transid` = track id, `udf5 TrackID`;
  - all values XML-escaped.
- **Why the answer can be trusted.** It arrives on Sedra's own TLS connection to BENEFIT's host, with certificates verified. Host overrides are honoured only in local development and only for a loopback stand-in (`localhost`, `127.0.0.1`, `::1`); anywhere else a sandbox account reaches only BENEFIT's test host. The transport never follows a redirect (the request carries the tranportal password) and reads at most 64 KB of the answer.
- **What counts as a capture.** Result `CAPTURED` or `APPROVED`, plus:
  - the same track id;
  - `amt` equal to the session amount (±0.0005);
  - currency BHD (`048`) when one is echoed;
  - `udf1` equal to the session when echoed.
- **Mismatches.** Any mismatch fails closed (`INQUIRY_AMOUNT_MISMATCH` / `INQUIRY_REFERENCE_MISMATCH`) and is recorded as a `provider_mismatch` event. The runtime's own amount and currency check still applies on top.
- **Declines and cancellations.** `NOT CAPTURED`, `DENIED BY RISK`, `HOST TIMEOUT` and similar results mean failed; `CANCELED` / `VOIDED` mean canceled. Both count only when the answer is about this payment.
- **Unclear answers.** "Transaction not found" (`IPAY0100263`), other errors, empty or unknown answers stay pending. An HTTP failure is a provider error, so Sedra retries later.
- **Browser data.** The return route still records what the browser brought, for the audit trail only. The browser's `trandata` and `ErrorText` are never decrypted, never sent in the inquiry, and cannot complete, fail or refund a payment.
- **Refunds** stay refused: BENEFIT certifies API refunds separately, and portal refunds work without integration.

**Checkout gates (two, per mode).** `BENEFIT_CHECKOUT` in `benefit.ts` is `{ sandbox: true, live: false }`. Each gate is a reviewed code constant, never an environment variable.
- **Sandbox gate (open):** implemented sandbox modes are enabled for authorized testing (owner policy, TestFlight-first).
- **Live gate (closed):** opens only after the owner approves live BENEFIT. Even then, a live payment also needs a verified live account (live accounts are refused today) and `SEDRA_LIVE_PAYMENTS_ENABLED=1`.

The gates control:
- the adapter's `createCheckout`;
- Medusa `initiatePayment` (checked before the platform-wide live switch);
- the catalog's `checkout_blocked_modes`;
- the storefront provider list (BENEFIT sandbox listed, BENEFIT live never listed).

In every mode, a capture still comes only from the server-side inquiry.

**Transport hardening (QA V1, V5)** applies to all gateways (`http()` in `gateways/types.ts`):
- Redirects are never followed (`redirect: "error"`). Requests carry credentials (the BENEFIT tranportal password in the body, the Basic auth or Bearer key in headers), and a redirect would resend them elsewhere. A refused redirect or a 3xx is a `provider_unavailable` error.
- Responses are read as a stream and capped at 1 MB; the BENEFIT inquiry is capped at 64 KB.

**Still to confirm on BENEFIT's test terminal (QA V2, V3, V4):**
- **V2:** whether the inquiry echoes `amt` for every result. Today a missing amount fails closed.
- **V3:** which attempt BENEFIT answers when a track id was paid more than once or retried. Sedra uses a new track id per payment session, so this needs confirming for retries within one session.
- **V4:** whether `udf1` is always echoed. Once the format is confirmed, it becomes mandatory; today it is checked only when echoed.

**Sources and what is still unconfirmed.** No BENEFIT document in Sedra's hands describes the inquiry. The implementation follows:
- the BENEFIT merchant kit PHP pipe (`iPayBenefitPipe`): `performTransaction` sends XML to `tranPipe.htm?param=tranInit`, and `parseResponse` reads flat tags. This is a public copy, read only;
- a third-party BENEFIT REST guide, which lists `action 8 = Inquiry`;
- the FSS iPay convention for inquiries (`transid` + `udf5 = TrackID`).

Before the owner approves live, confirm on BENEFIT's test terminal:
- the endpoint and the inquiry fields;
- the response tag names;
- whether the inquiry echoes `udf1` and the currency.

The merchant must also get the tranportal enabled for inquiry, if BENEFIT requires that.

### Verified from public documentation (no provider contacted)

| Item | Source | Result |
| --- | --- | --- |
| Tap API base and version | developers.tap.company (Charges, Refunds references) | `https://api.tap.company/v2`, Bearer secret key; sandbox and live share the host, `sk_test_` / `sk_live_`. Sedra now refuses a key that does not match the account mode. |
| Tap charge fields | Create a Charge, Tap WooCommerce plugin (github.com/Tap-Payments/Tap-WooCommerce-V2) | `amount`, `currency`, `customer` (first_name, email, `phone.country_code` + `phone.number`), `source.id`, `redirect.url`, `post.url`, `reference.transaction/order/idempotent`, optional `lang_code` header. **Fixed:** the phone number previously had no country code. |
| Tap idempotency | "Idempotency in Payment Processing" | `reference.idempotent`, valid 24 hours, for charges and refunds; no idempotency header. |
| Tap statuses | Charges reference | INITIATED, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, CAPTURED, VOID, TIMEDOUT, UNKNOWN. **Fixed:** UNKNOWN and unrecognized statuses are now pending (they were final failures); "NOT CAPTURED" (BENEFIT test cards) is a failure. |
| Tap webhook | Webhook guide | `hashstring` = HMAC-SHA256(secret key) over `x_id…x_amount…x_currency…x_gateway_reference…x_payment_reference…x_status…x_created…`. The amount is rounded to the currency's decimals (BHD, KWD, OMR, JOD 3; others 2). `created` is `transaction.created` for charges and `created` for refunds. Matches the existing implementation; refund notifications are now verified too. Tap's own plugin does not check the hash; Sedra does. |
| Tap refunds | Create / Retrieve a Refund | `POST /v2/refunds` {charge_id, amount, currency, reason, reference.merchant/idempotent}; `GET /v2/refunds/{id}`. |
| Tap BENEFIT and Apple Pay | Benefit and Apple Pay guides, test cards | `src_all` shows every method enabled on the account. `src_bh.benefit` opens the BENEFIT page (BHD only), now selectable with the optional `payment_source` field. Apple Pay on the hosted page needs Tap to enable it on the account. |
| Mastercard Gateway version and operations | API reference v100 (Initiate Checkout, Retrieve Order, Refund) | `INITIATE_CHECKOUT`; `interaction.operation` PURCHASE is valid; `merchant.name` is required (max 40); `order.id` max 40; description max 127; `successIndicator` is always provided; the gateway appends `resultIndicator` to `returnUrl` for successful payments only. **Added:** `cancelUrl` and `order.notificationUrl`. |
| Mastercard order statuses | Retrieve Order v100 | Full status list mapped. **Fixed:** AUTHENTICATION_UNSUCCESSFUL now fails; EXCESSIVELY_REFUNDED, DISPUTED and CHARGEBACK_PROCESSED are paid states. |
| Mastercard refunds | Refund v100 | `PUT …/order/{orderId}/transaction/{transactionId}` with `apiOperation` REFUND and `transaction.amount/currency`; result SUCCESS / PENDING / FAILURE. |
| Mastercard webhooks | Webhook Notifications guide | `X-Notification-Secret` (32 characters), `X-Notification-ID` (shared by duplicate deliveries), up to 20 attempts over 3 days. |
| Merchant's former CrediMax plugin (read-only) | Old WooCommerce MPGS plugin | API version 73, PURCHASE, `successIndicator` compared on return, no order lookup, no refunds, no webhooks. Nothing further to adopt. The older MIGS (VPC) plugin is a legacy, different protocol and is not relevant. |

### Security review (2026-11-29)

| Finding | Severity | Status |
| --- | --- | --- |
| **B1.** BENEFIT browser results are forgeable: AES-CBC with a fixed IV and no MAC, and the shopper sees their own encrypted request. | Critical | **Fixed.** No browser-delivered result (trandata or ErrorText) completes, fails or refunds a BENEFIT payment; every one returns `pending` / `AWAITING_SERVER_CONFIRMATION`, without decryption (no padding or matching oracle). The QA acceptance test `benefit-forgery.unit.spec.ts` passes. A capture will need the tranportal inquiry (action 8), which is **not implemented** until it is confirmed with BENEFIT. |
| **B2.** The amount check was skipped for a 0 or missing amount. | High | **Fixed.** Requires a finite, positive, equal amount and the same currency (fails closed). |
| **B3.** A confirmed capture could be downgraded; the rate limit keyed on spoofable `cf-connecting-ip`. | Medium | **Capture finality fixed** (runtime and return route). **Rate limit deferred:** marked `TODO(clientIp)` until the Core-wide `clientIp()` helper lands. |
| **B4.** BENEFIT host overrides were honoured in production; test cleanup used the wrong variable. | Low-medium | **Fixed.** |
| **B5.** Refund targets came from browser-derived data. | Low | **Fixed.** Server-side references only; BENEFIT refunds are refused. |

**Re-review (2026-11-29).** QA acceptance tests: `payments-hardening-qa.unit.spec.ts` (from `qa/security-review-payments-hardening`) and `benefit-forgery.unit.spec.ts`.

| Finding | Severity | Status |
| --- | --- | --- |
| **R1.** A CrediMax PARTIALLY_CAPTURED order counted as paid because the requested amount was compared, not the captured one. | Medium | **Fixed.** For every provider, a capture needs both the reported amount and the captured amount to equal the session amount (±0.0005). It fails closed. |
| **R2.** BENEFIT could take money that Sedra can never confirm. | Medium | **Fixed.** `benefit.createCheckout` and `initiatePayment` refuse with `benefit_server_confirmation_pending` before any BENEFIT call, and `/store/sedra/payment-providers` never lists BENEFIT. Credentials can still be saved and verified. The request builder stays as `buildBenefitCheckout` for the inquiry work. `benefit-forgery.unit.spec.ts` now gets its request ciphertexts from that builder; the attack and its assertion are unchanged. |
| **R3.** Webhook dedupe marked a notification handled before Medusa finished. | Low-medium | **Fixed.** A redelivery is processed again until Sedra holds a captured payment for the session. |
| **R4.** A provider reversal after a confirmed capture is not applied automatically. | Low | **Documented** (see Reconciliation). |
| **R5.** "Record once" was check-then-insert, not atomic. | Low | **Fixed.** Migration `Migration20261129210000` adds the partial unique index `IDX_foulad_merchant_payment_event_dedupe_unique` on (account, kind, session, dedupe key) for events that carry a dedupe key. A concurrent duplicate insert is treated as "already recorded". The migration is written by hand because the data model cannot declare jsonb expression indexes. It runs with the next `db:migrate` on deploy. |

### Still pending (provider side)

- **Tap** (test keys `sk_test_` / `pk_test_` from the Tap dashboard), confirm:
  - The charge, retrieve, refund and retrieve-refund responses, including whether a charge includes refunds.
  - The webhook `hashstring` on a real notification, including BHD's 3 decimals.
  - The `tap_id` redirect parameter.
  - BENEFIT and Apple Pay availability on the account.
  - The `/v2/charges/list` connection check.
- **CrediMax** (TEST merchant profile, API password, webhook secret):
  - Confirm API version 100 is enabled for the profile.
  - Confirm the Hosted Checkout page and `resultIndicator`.
  - Confirm the `totalCapturedAmount` / `totalRefundedAmount` fields.
  - Confirm the REFUND transaction and the webhook payload shape.
- **BENEFIT** (merchant kit and test terminal):
  - Validate the implemented inquiry (action 8) on the test terminal: endpoint, fields and response tags (see "BENEFIT server-side verification").
  - Confirm V2, V3 and V4 (amount echo, which attempt is answered, `udf1` always echoed).
  - After that, the owner decides whether to open the live gate (`BENEFIT_CHECKOUT.live`).
  - Confirm with BENEFIT, or the third-party guide, whether the hosted JSON response `result` is `paymentId:url` (the earlier format) or the whole URL. A third-party guide reports the whole URL; `buildBenefitCheckout` currently assumes `paymentId:url` for `hosted_json`.
  - Refunds (action 2) are a separate BENEFIT certification.
  - Other facts for the integration:
    - Default request: `PaymentHTTP.htm?param=paymentInit` with a hex AES-256-CBC `trandata` parameter string (IV `PGKEYENCDECIVSPC`, 32-character resource key).
    - Optional request format: hosted JSON (`protocol: hosted_json`).
    - Test host: `https://www.test.benefit-gateway.bh`.
    - Currency: BHD only.

**Tests.**
- `src/lib/foulad/__tests__/`:
  - `gateways.unit.spec.ts`: adapters.
  - `gateways-hardening.unit.spec.ts`: documentation alignment, statuses, hashstring, refunds and secret hygiene.
  - `payment-runtime.unit.spec.ts`: session data without credentials, amount fail-closed, capture finality, refund idempotency, webhook redeliveries and outages.
  - `benefit-forgery.unit.spec.ts`: the QA forgery test.
  - `benefit-inquiry.unit.spec.ts`: the inquiry's request format, matching rules and fail-closed cases, browser data being ignored, the two checkout gates, transport hardening (no redirects, size cap), and the runtime authorizing only from the inquiry.
  - `benefit-inquiry-qa.unit.spec.ts`: QA V1 test, unchanged.
  - `payments-hardening-qa.unit.spec.ts`: its BENEFIT case now guards the live gate. Under the new policy, sandbox checkout is open on purpose.
  All use fake fetch and fictional credentials.
- `tools/e2e/gateways-sandbox-acceptance.mjs`: local stand-ins only, including a BENEFIT tranPipe stand-in on `:9315` that answers inquiries.
  - **BENEFIT sandbox:** it checks that BENEFIT is offered, and that a browser CAPTURED result alone never completes. A matching inquiry completes once; an inquiry with another amount, a decline or another track id never completes. Audit events carry no key and include the mismatch record.
  - **Backend:** `TAP_API_URL=http://localhost:9311 CREDIMAX_API_BASE=http://localhost:9313 BENEFIT_SANDBOX_HOST=http://localhost:9315`. All three are ignored in production.
  - The lead must rerun it against a restarted local backend.

**Owner setup (when the test credentials are ready).** Never send credentials in chat or email to Sedra.
1. In the Sedra app: Business → Payments → Add gateway → choose **Sandbox**.
2. Enter the test credentials:
   - Tap: `sk_test_…` and `pk_test_…`. Optional: payment page `src_all`, `src_card` or `src_bh.benefit`.
   - CrediMax: the `TEST…` merchant id and API password. Optional: the webhook secret from Merchant Administration → Admin → Webhook Notifications, with notifications enabled.
   - BENEFIT: Tranportal ID, password and terminal resource key. Sandbox checkout is offered for testing. The account shows "awaiting BENEFIT test-terminal confirmation" until the inquiry format is confirmed. Refunds go through BENEFIT's merchant portal.
3. Choose **Verify**, then **Enable**. Test on the QA business or in a preview session with the providers' published test cards.
4. Live stays disabled until the sandbox results are reviewed and the owner approves. Then set `SEDRA_LIVE_PAYMENTS_ENABLED=1` and connect each live account separately.

## Controlled live payments (D18, prepared, not switched on)

Live collection stays off (all three variables unset). When the owner approves a controlled test, live is allowed per business and per transaction:

| Variable | Meaning | Unset |
| --- | --- | --- |
| `SEDRA_LIVE_PAYMENTS_ENABLED` | `1` is the platform switch | live off |
| `SEDRA_LIVE_PAYMENTS_BUSINESSES` | comma list of business **tenant ids** (`ten_…`) allowed live. Ids only: a handle never matches, because a released handle could be taken by another business | no business |
| `SEDRA_LIVE_PAYMENT_MAX` | per-transaction cap, a decimal string in BHD major units (e.g. `1.000`) | every live charge refused (fail closed) |

Rules (`src/lib/foulad/live-payments.ts`):
- **Allowlist.** Creating a live account and every live payment session need the switch and the business's tenant id on the list; otherwise the existing refusal `live_payments_not_authorized` (403) stays.
- **Provider list.** The app calls `GET /sedra/app/payment-providers` (no business in the path). Without `?tenant=` it lists `"live"` in `modes` when `SEDRA_LIVE_PAYMENTS_ENABLED` is on and the caller is a member of at least one allowlisted business. This is only a UI hint: account create, enable and live sessions still check the allowlist for the actual business, so a member of a second, non-allowlisted business still gets `live_payments_not_authorized`. `?tenant=` (members only) and `GET /sedra/app/businesses/{t}/payment-providers` scope the answer to one business.
- **Enabling.** The app has no enable for live accounts ("Live payments are turned on by Sedra after the provider verifies this business"). The merchant enable route refuses live (`live_enable_admin_only`). A super admin enables a verified live account with `POST /sedra/app/admin/payments/accounts/:id/enable`, body `{ "confirmed": true, "reason": "…" }`. It needs a live, verified account, the allowlist (switch and tenant id) and a configured cap; idempotent (an enabled account returns `changed: false`); audited as `payments.live_account.enable`. `POST /sedra/app/admin/payments/accounts/:id/disable` (same body, audit `payments.live_account.disable`) is never blocked by any live gate.
- **Cap.** At live session creation, before the gateway is called, the amount (rounded up to the currency's minor units) must not exceed the cap: `live_amount_over_cap` (403), or `live_cap_not_configured` while the cap is unset or invalid. Extra decimals in the cap are dropped, so it only ever shrinks.
- **BHD only.** The cap is one number, so every live charge in a currency other than BHD is refused (`live_currency_not_supported`) until per-currency caps exist.
- **Audit.** Each live session creation writes `payments.live_session.create` (business, gateway, amount, currency, cap, session id). If the audit write fails, the charge is not started.
- **Unchanged.** Sandbox is not affected; a test business (`qa-` handle or `test_business`) is never live, even if listed (`test_business_sandbox_only`); BENEFIT live stays closed by its checkout gate (`benefit_live_not_approved`).

**Controlled test procedure (Foulad Store, handle `foulad-store`; BHD 0.100 to 1.000).**
1. Core sets, on the production backend, only after the owner says go: `SEDRA_LIVE_PAYMENTS_BUSINESSES=<tenant id of foulad-store>` (Core looks the id up at setup time, for example in the admin tenants list; never the handle), `SEDRA_LIVE_PAYMENT_MAX=1.000`, then `SEDRA_LIVE_PAYMENTS_ENABLED=1` last, and redeploys.
2. The owner connects the live gateway in the Sedra app: Settings > Payments > Connect a gateway > Tap or CrediMax > credentials > Connect > Face ID. Credentials go only into that form (stored encrypted per business), never into chat, email or this repository. The app sends mode `live` for a real business; Connect is available only after step 1.
3. The owner taps **Check** (the provider verifies the account; no money moves).
4. Core enables it through the admin route: `POST /sedra/app/admin/payments/accounts/<account id>/enable` with `{ "confirmed": true, "reason": "controlled live test, foulad-store" }`.
5. Make one purchase of BHD 0.100 on the Foulad Store storefront; check the `payments.live_session.create` audit row, the order and the gateway portal. Refund it (Tap and CrediMax; BENEFIT live is not part of this test), then reconcile: the order, payment record, gateway dashboard and refund agree and BHD 0.100 nets to zero.
6. Roll back at any time: `POST …/admin/payments/accounts/<account id>/disable`, or unset `SEDRA_LIVE_PAYMENTS_ENABLED`. Raising the cap or adding a business is a new owner decision.

## Offline payments (2026-11-29)

Money a business receives outside an online gateway: cash on delivery, cash at pickup, bank transfer, card terminal and cash in store. One ledger serves orders and reservations, and later POS.

**Configuration (owners).** `payments.offline_methods.set`, or `POST /sedra/app/businesses/{t}/payments/offline-methods`, enables each method and sets its labels, customer instructions (en/ar) and, for bank transfer, the bank name, account name, IBAN (validated), SWIFT and reference instructions. Website checkout offers only enabled methods that fit the delivery choice:
- cash on delivery with delivery options;
- cash at pickup with pickup points;
- bank transfer with either;
- card terminal only with `offer_at_checkout: true`;
- cash in store never.

The server checks this again when the payment session is created. The store API returns them as `offline_methods` in `GET /store/sedra/payment-providers`.

**Placing an order** with an offline method (provider `pp_offline_sedra`, session data `{ method }`) creates the order with an *authorized* payment only: nothing is paid. The dashboard shows `awaiting_offline_payment`.

**Recording money (people only, never AI).**
- `payments.record` takes `{ order_id | booking_id | target, amount, method, reference?, received_at?, note?, attachment?, allow_duplicate? }`.
- Full or partial payments are accepted, never more than the outstanding amount (`409 exceeds_outstanding`).
- A recorded payment is refused (`409`) when:
  - it reuses the reference of an active payment with the same method (`duplicate_reference`);
  - it matches the same amount and method recorded within the last 10 minutes (`possible_duplicate`), unless `allow_duplicate` is set;
  - it is dated in the future (`received_at_in_future`);
  - it has more decimals than the currency allows.
- For orders, each record is a real Medusa capture on the order's offline payment, so `paid_total`, `outstanding` and reports follow recorded money. Payment status stays separate from order and fulfillment status.

**Corrections.**
- `payments.reverse { record_id, reason }` adds a reversal entry; the original stays and shows `reversed {by, at, reason}`. The amount is owed again: it uses a payment refund plus an order transaction, with no credit line, so the order value is unchanged. Reports exclude reversals from both paid and refunds.
- `payments.refund_record` records money given back offline (reason required). It is a normal Medusa refund, so the order value goes down and the refund shows in reports. It is limited to money that was recorded offline; gateway payments are refunded with `orders.refund`.
- `payments.confirm` marks a record as checked against the bank statement or cash drawer; amounts are unchanged.
- `payments.records.attach` adds a receipt (PNG, JPEG or PDF, at most 2 MB). Receipts are kept privately in the database and downloaded from `GET …/payments/records/{id}/attachment`. Only people who may record or confirm payments can download them.

**Refunds completed at the provider's portal (`payments.refund_record_external`, `payments.refund_external_confirm`).** A refund the business already made outside Sedra (for example in the BENEFIT merchant portal) is recorded with the provider's own refund reference and stays `pending_reconciliation` (no change to the order or the ledger) until it is confirmed. Independent confirmation is enforced by the server, in `confirmExternalRefund`, on every path (a direct call and an approved AI proposal run the same handler):
- The person who recorded the refund cannot confirm it. An AI proposal runs as the approving person, so `recorded_by` is the approver; the proposer (the AI or integration, with the approval id) is kept in a server-written marker at the end of the stored note, and the confirmer may be neither the recorder nor the proposer.
- The confirmer must be a signed-in person who holds `payments.refund_external_confirm` (default: owners). An AI assistant or API credential is refused with `403` `human_confirmer_required`.
- Self confirmation is refused with `403` `cannot_confirm_own_record` (en and ar `user_message`). When no other person in the business holds the permission (a one-person business) the refusal is `409` `no_independent_confirmer`, with guidance to add another owner or grant a second person the permission. There is no bypass and no override flag.
- The check runs inside the order lock on the freshly read row; two simultaneous confirmations apply once, a repeat returns `already_confirmed: true` and changes nothing.
- Every refusal writes an audit row (actor, business, record id, reason, approval id; no secrets) and changes nothing. The ledger row keeps `recorded_by`, `confirmed_by`, `confirmed_at` and the appended confirmation note; none is overwritten.
- Additive record fields (also in the `finance.reconciliation` `pending_external_refunds` list): `recorded_by {id, name}` (existing), `requested_by {type, id, approval_id} | null` and `independent_confirmation_required` (true while pending). Clients should hide the confirm action when the signed-in person's id equals `recorded_by.id` or `requested_by.id`; the server enforces it regardless. In `note`, the server marker is not returned. A provider-verified row carries the recorder's id in `confirmed_by`, so clients read `verification` (not `confirmed_by`) to tell a person's confirmation from the provider's.
- Unchanged: when the provider itself confirms the refund by reference and amount (`source: external_verified`, verification `provider_verified`) the refund is recorded at once with no person confirmation, because no person's word is being relied on.

**Every record** carries:
- business, order or reservation, kind (payment, refund or reversal) and method;
- amount, currency, `received_at`, reference and note;
- `recorded_by {id, name}`;
- `source: "manual"` and `verification: "manually_recorded"`; gateway payments are `provider_verified`;
- the Medusa payment, capture and refund ids.

Records are append-only, and every action is in the audit log.

**Permissions.** These are business permissions on top of roles (`lib/foulad/permissions.ts`):

| Permission | Default |
| --- | --- |
| `payments.record` | managers |
| `payments.confirm` | managers |
| `payments.refund_record` | managers |
| `payments.reverse` | owners |

Owners always hold every permission. They grant or withdraw a permission per team member, or return it to the default, with `team.permissions.set { member_id, permission, allowed: true | false | null }`. `team.permissions.list` and `team.members.list` show each member's effective permissions. Overrides are stored in the business settings (`permission_overrides`).

**Reports.**
- `reports/sales` and `reports/transactions` classify orders by offline method (`cash_on_delivery`, `bank_transfer`, …).
- Order money comes from Medusa's order summary: the original order total, captured money and refunds.
- Reservations use the booking's paid amount.
- All of it is merchant money, never Sedra revenue.
- Earlier, reports read the top-level `paid_total` and `refunded_total` fields, which the query engine leaves empty, so "paid" showed 0. That is fixed.

**Reservations.** `bookings.payment.record` (unchanged input) now writes to the same ledger. Prefer `payments.record { booking_id }`.
